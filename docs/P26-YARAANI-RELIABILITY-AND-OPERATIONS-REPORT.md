# P26 — Yaraani System Reliability, Capacity & Operational Readiness Report

- **Product:** يرعاني (`Yaraani`) — «نرعاك بين أهلك» (`zeiadalhazmy/MediCareAI`)
- **Branch:** `feature/interactive-robot`
- **Draft PR:** [#14](https://github.com/zeiadalhazmy/MediCareAI/pull/14) (Draft, unmerged)
- **Base Checkpoint:** `ae6914ec180ec8ad04f9806ac753027916090471` (P25)
- **Scope:** G0 P25 independent audit closure (5 confirmed concurrency/capacity/delivery/state defects), G1 configurable atomic examination storage capacity policy, G2 operational launcher resilience, G3 device & examination disconnect reliability, G4 online WAL-safe SQLite backup & restoration, G5 bounded performance & soak benchmarking with real before/after N+1 optimizations, G6 operational UX, and G7 full acceptance verification.

---

## 1. G0 — P25 Independent Audit Findings Closed

| # | Confirmed Audit Defect | Root-Cause Fix | Verification |
|---|---|---|---|
| 1 | Per-user reminder capacity bypassed when `IdempotencyKey` was supplied, and checked non-atomically outside SQLite transaction | Enforced `SELECT COUNT(*) < MaxRemindersPerUser` **atomically inside `SqliteSimulationStore.CreateReminder()` transaction** after checking existing `(owner_username, idempotency_key)` replay. Legitimate replays still succeed at full capacity (`200`), while new keys fail atomically (`429`). | `tests/MediCareAI.Tests` (fills to 100, replays existing key, rejects 101st with new key) |
| 2 | Separate read-modify-write paths allowed background due sweeps or concurrent edits to overwrite snooze, completion, dismissal, deletion, or schedule edits | Added additive `version` column + atomic `SqliteSimulationStore.MutateReminder()` running inside serialized lock + SQLite transaction with `WHERE version = $prevVersion` and monotonic `version + 1`. Background `EvaluateAllDueReminders()` and all user mutations execute through `MutateReminder()`. Exposed `ExpectedVersion` returning `409 reminder_version_conflict` on stale updates. | `tests/MediCareAI.Tests` (8-thread concurrent sweep vs snooze race + stale version rejection) & `p26_reliability_capacity_smoke.py` (`409`) |
| 3 | `maybeAnnounceProactiveReminders()` marked reminders announced before playback started, risking silent permanent loss if priority changed or TTS failed | Implemented recoverable 3-step delivery lifecycle: `POST /api/v1/reminders/due/reserve` (bounded 45s TTL + `reserved_token` + `announced_occurrence_key`), `POST /api/v1/reminders/due/ack` (called only once playback actually begins), and `POST /api/v1/reminders/due/release` (called immediately if preempted or TTS fails before playback). Unacked reservations safely expire for retry after crash/disconnect. *(Honest guarantee: at-least-once/best-effort after playback start; not falsely claiming exactly-once across hardware speaker/OS audio crashes.)* | `tests/MediCareAI.Tests` (reserve -> concurrent dedup -> release -> TTL expiry retry -> ack -> restart dedup), `p26_reliability_capacity_smoke.py`, and Chromium Playwright E2E (`/due/reserve` + `/due/ack` + reload dedup) |
| 4 | Priority guard checked `thinking` while active assistant requests also used `processing` | Unified conversation activity into `isConversationActive()` in `reminderVoiceCommands.js` covering `'thinking'`, `'processing'`, `'speaking'`, `'confirming'`, `'listening_user'`, `activeWsTurnId`, `activeTtsOp`, `pendingWsSpeakToken`, `sendingSessionId`, and `examStartInFlight`, preserving `emergency > exam/mic suspension > active conversation > routine reminders`. | `tests/wwwroot/wwwroot.test.mjs` (`P26 G0 & G3`) |
| 5 | `UpdateReminder()` overwrote `completed`, `dismissed`, `disabled`, and `snoozed` statuses on metadata-only edits (`title`/`notes`/`category`) | Short-circuited metadata-only updates (`!scheduleChanged && !enabledToggled`) in `RemindersAndFollowUpUseCases.UpdateReminder()` to preserve `Status`, `Enabled`, `SnoozedUntilUtc`, `NextDueAtUtc`, `AnnouncedOccurrenceKey`, and `MissedCount`. | `tests/MediCareAI.Tests` (all 4 states verified) & `p26_reliability_capacity_smoke.py` |

---

## 2. G1 — Configurable Atomic Examination Capacity Policy

Replaced the hardcoded global `100`-session ceiling with `SessionCapacityPolicy`:

- **Default Per-Owner Limit:** `MEDICARE_MAX_SESSIONS_PER_OWNER = 500` (configurable `1..10,000`). Supports >1.3 years of daily personal examinations per user while preventing single-user unbounded growth.
- **Default Global Safety Ceiling:** `MEDICARE_MAX_SESSIONS_GLOBAL = 5,000` (configurable `1..100,000`). Bounds SQLite storage footprint on LAN/laptop hosts (~1.13 MB measured at 600 sessions -> ~10 MB projected at 5,000 sessions with WAL).
- **Atomic Non-Destructive Enforcement:** Both limits are verified inside `SqliteSimulationStore.StartSession()`'s write lock + SQLite transaction. Overflow returns **HTTP `429 Too Many Requests`** (`owner_session_capacity_exceeded` / `global_session_capacity_exceeded`) and **never silently deletes old records**.
- **Legacy & Multi-User Integrity:** Pre-P23 unattributed rows (`owner_username IS NULL`) remain unattributed, count toward the global ceiling, and never leak into personal records. Shared ESP32 concurrent session starts resolve deterministically (1 winner, all others `409 Conflict`).
- **Bounded Scans & Indexing:** Added composite SQLite indexes (`ix_exam_sessions_owner_status_ended`, `ix_exam_sessions_device_status`), enabled SQLite `WAL` mode + `busy_timeout = 5000`, and bounded historical queries (`DefaultHistoryScanLimit = 500`) with fast paginated slicing in `HealthRecordsUseCases.ListPersonalExams()`.
- **Operator Visibility:** Added `GET /api/v1/health-records/capacity` returning only the authenticated user's own session count, limit, remaining quota, and boolean `globalCeilingReached` (never exposing other users' counts).

---

## 3. G2, G3, G4 & G6 — Operational Resilience, Recovery & UX

- **Hardened Unified Launcher (`scripts/start_yaraani.ps1`):**
  - Detects stale Release backend DLLs vs `src/**` timestamps and stale running `worker.py` processes vs source mtime.
  - Checks TCP port conflicts (`LoopbackPort`, `SpeechPort`, `5443`, `8883`), LAN IPv4/CIDR assignment, OpenSSL + TLS certificate expiry (`-checkend 86400`), local speech venv/model cache presence, and read-only GPU/VRAM status without ever modifying or terminating external processes (e.g., Ollama).
  - Never prints secrets, keys, passwords, or medical data; summarizes readiness explicitly as `READY`, `DEGRADED`, `RECOVERING`, or `UNAVAILABLE`.
  - Verified locally via `start_yaraani.ps1 -CheckOnly -AiProvider Fake -SkipSpeechWorker` -> `READY (errors=0, warnings=0)`.
- **Safe Online Backup & Offline-Enforced Restoration (`scripts/backup_restore_sqlite.py`):**
  - Uses SQLite's online backup API (`sqlite3.Connection.backup`), safe for live WAL databases, and refuses accidental overwrites of existing backup files unless `--overwrite` is explicitly passed.
  - Runs `PRAGMA integrity_check` and `PRAGMA foreign_key_check`, generates a `.manifest.json` with SHA-256 hash and per-table row counts.
  - **Offline restoration boundary (enforced in P26-R01):** Restore requires stopping Yaraani first, acquires exclusive SQLite ownership (`PRAGMA busy_timeout = 0`, `PRAGMA locking_mode = EXCLUSIVE`, `BEGIN EXCLUSIVE`, `PRAGMA wal_checkpoint(TRUNCATE)` with `busy == 0`, and `PRAGMA journal_mode = DELETE`), refuses immediately if ANY active connection holds a WAL/SHM lock, NEVER manually unlinks active WAL/SHM sidecars, saves a unique microsecond+random pre-restore safety snapshot, restores in-place under the exclusive lock, and verifies SHA-256 + integrity + table counts.
  - Standard backup & offline restore procedure:
    ```powershell
    # Online backup (safe while Yaraani is running; refuses accidental overwrite without --overwrite):
    python scripts/backup_restore_sqlite.py backup  --source data/medicare.db --dest backups/medicare-20261227.db
    python scripts/backup_restore_sqlite.py verify  --db backups/medicare-20261227.db
    # Offline restore (REQUIRED: stop Yaraani server first; tool enforces exclusive ownership):
    python scripts/backup_restore_sqlite.py restore --backup backups/medicare-20261227.db --target data/medicare.db --force-overwrite
    ```
- **Device & Exam Resilience + Operational UX (G3 & G6):**
  - Verified mid-exam disconnection & clean recovery across all 3 examination phases (`Step 0 presence`, `Step 1 temperature`, `Step 2 pulse/SpO2`), preserving accepted measurements across recoverable disconnects.
  - Added calm Arabic connectivity banner in `app.js` / `product.css` for `reconnecting`, `disconnected` (with retry), and brief `recovered` states without cluttering healthy screens or adding redundant tabs; technical diagnostics remain inside Settings -> Advanced.

---

## 4. G5 — Performance & Soak Benchmark Evidence (Before vs. After N+1 Optimization)

**Test Conditions:** Windows 11, .NET 10 Release build (`MediCareAI.Api.dll`), local loopback HTTP + live SignalR WebSockets (`3` concurrent authenticated connections: `patient1`, `patient2`, `admin`), SQLite WAL mode, deterministic `FakeAiProvider` (no SILMA/Faster-Whisper/Groq models changed), `n = 25` timed iterations per endpoint after warmup, `40` concurrent multi-user requests (`8` worker threads), `30`-turn sequential voice soak with bounded 6-message history.
**Host GPU Snapshot (read-only `nvidia-smi`):** `NVIDIA RTX A3000 Laptop GPU, 0 MiB used, 5989 MiB free, 6144 MiB total, 0% util`.

### Measured Latency & Resource Comparison (`600` sessions + `150` reminders, DB size `1,130.6 KB`)

| Metric | Before N+1 Fix (600 sessions) | After N+1 Fix (600 sessions) | Baseline After Fix (100 sessions, 30 reminders, `511.0 KB`) | Improvement (600 sessions) |
|---|---:|---:|---:|---:|
| `GET /health-records/exams?page=1&pageSize=15` (p50 / p95) | 143.37 / 167.58 ms | **16.24 / 40.62 ms** | 16.18 / 34.44 ms | **8.8× faster p50** (flat O(pageSize) scaling) |
| `GET /reminders` (p50 / p95) | 50.77 / 66.34 ms | **9.89 / 28.97 ms** | 5.33 / 29.83 ms | **5.1× faster p50** |
| `GET /health-followup` (p50 / p95) | 61.28 / 98.60 ms | **24.85 / 51.77 ms** | 13.82 / 41.03 ms | **2.5× faster p50** |
| `GET /health-records/latest-confirmed` (p50 / p95) | 16.63 / 40.14 ms | **12.06 / 35.25 ms** | 6.11 / 29.93 ms | **1.4× faster p50** |
| `GET /health-records/analytics?range=90d` (p50 / p95) | 169.54 / 190.68 ms | **134.61 / 168.99 ms** | 30.34 / 46.90 ms | **1.26× faster p50** (hydrates all 90d sessions for series) |
| 40 Concurrent Multi-User Requests (p50 / p95) | 182.87 / 210.65 ms | **29.01 / 49.48 ms** | 21.83 / 35.48 ms | **6.3× faster p50** |
| 30-Turn Voice Soak (p50 / p95) | — (26 validation rejects w/ 8-msg history) | **5.62 / 30.02 ms** | 6.46 / 31.58 ms | **0 errors** across 30 turns |
| SQLite Indexed Session Query (p50 / p95) | 0.11 / 0.28 ms | **0.07 / 0.18 ms** | 0.07 / 0.28 ms | Sub-millisecond |
| SignalR Concurrent Authenticated Connections | 3 / 3 | **3 / 3** | 3 / 3 | 0 drops |
| Server Process RSS / CPU | 134.56 MB / 27.36 s | **100.73 MB / 13.64 s** | 92.39 MB / 7.53 s | **-25% RAM / -50% CPU** |
| HTTP / Soak Errors | 26 (client 8-msg test bug) | **0** | **0** | Zero errors |

*Resource limitation noted:* `GET /health-records/analytics?range=90d` hydrates confirmed snapshots from reading payloads per completed session (134.6 ms p50 at 300 sessions/user, bounded by `DefaultHistoryScanLimit = 500`). For multi-thousand-session long-term deployments, pre-computed snapshot caching would be a future optimization if needed.

---

## 5. G7 — Verification Summary & Distinction of Evidence

- **Automated Unit & Deterministic Clock/Concurrency Tests (Verified locally & in CI):**
  - `python scripts/check_architecture.py` — **PASS** (`Domain -> Application -> Infrastructure -> Api`)
  - `dotnet build MediCareAI.slnx -c Release` — **PASS** (`0 Warnings, 0 Errors`)
  - `dotnet run --project tests/MediCareAI.Tests/MediCareAI.Tests.csproj -c Release` — **PASS** (G0 fixtures, DST/timezones, atomic reminder capacity, metadata preservation, optimistic concurrency, reserve/release/TTL/ack lifecycle, atomic per-owner & global exam capacity, shared ESP32 concurrency)
  - `node --test tests/wwwroot/wwwroot.test.mjs` — **PASS** (`60/60`, including `thinking` + `processing` priority guard & 3-phase disconnect recovery)
- **Automated Integration, Migration, Backup/Restore & Browser E2E Suites (Verified locally & in CI):**
  - `scripts/p26_reliability_capacity_smoke.py` — **PASS**
  - `scripts/p25_reminders_followup_smoke.py` — **PASS** (incl. live SignalR WSS two-user isolation)
  - `scripts/p24_companion_acceptance_smoke.py`, `p23_health_records_smoke.py`, `conversation_memory_smoke.py`, `p20_validation_smoke.py`, `p17_journey_smoke.py`, `p16_exam_smoke.py`, `p18_speech_quality_smoke.py`, `groq_mock_smoke.py` — **PASS**
  - `scripts/p26_perf_soak_bench.py` — **PASS** (`0 errors`)
  - `scripts/start_yaraani.ps1 -CheckOnly` — **PASS** (`READY`)
  - GitHub Actions CI (R05 SQLite compatibility from R01, P09-A HTTPS/WSS/MQTT TLS/RBAC, Chromium Playwright E2E including `/due/reserve` -> `/due/ack` & reload dedup) — recorded below after push.
- **Simulated vs. Live-Provider vs. Physical Verification:**
  - All automated suites above use deterministic mocked Groq/speech/browser harnesses and isolated temporary SQLite databases (never modifying real user databases, firmware, `DeviceSecrets.h`, TLS certificates, or speech models).
  - Live Groq/SILMA/Faster-Whisper acoustic field testing and physical ESP32 sensor testing with human participants remain pending physical field validation.

---

## 6. CI Verification Links

- **Verified Code Commit:** `73dcdd17616fe0b0b311e06e3a3119b347af4f27` (**3/3 GitHub Actions workflows green**):
  - **Backend CI (`pull_request`):** [Run #52122503387](https://github.com/zeiadalhazmy/MediCareAI/actions/runs/52122503387) — **success** (17/17 steps incl. `check_architecture.py`, Release build `0 warnings`, `wwwroot.test.mjs` `60/60`, `tests/MediCareAI.Tests`, `p26_reliability_capacity_smoke.py`, `p25`–`p16` smokes, R05 SQLite compat, P09-A TLS/RBAC, and Chromium Playwright E2E verifying `/due/reserve` -> `/due/ack` & reload dedup)
  - **Backend CI (`push`):** [Run #52122498371](https://github.com/zeiadalhazmy/MediCareAI/actions/runs/52122498371) — **success**
  - **P13 prototype UX (`pull_request`):** [Run #52122503373](https://github.com/zeiadalhazmy/MediCareAI/actions/runs/52122503373) — **success**
