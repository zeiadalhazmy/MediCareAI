# P26-R01 — Independent Reliability & Data Integrity Audit Closure Report

- **Product:** يرعاني (`Yaraani`) — «نرعاك بين أهلك» (`zeiadalhazmy/MediCareAI`)
- **Branch:** `feature/interactive-robot`
- **Draft PR:** [#14](https://github.com/zeiadalhazmy/MediCareAI/pull/14) (Draft, unmerged)
- **Base Checkpoint:** `8fcf559824f1d97996be7f5974744ff3af3408b6` (P26)
- **Scope:** Close both independently reproduced reliability and data-integrity defects (**FIX-01** safe offline-enforced SQLite restoration; **FIX-02** playback-bound reminder delivery acknowledgement) with focused fixes, regression tests, updated operational docs, and full CI verification.

---

## 1. Reproduced Defects, Root Causes & Verified Fixes

### FIX-01 — Safe Offline-Enforced SQLite Restoration (`scripts/backup_restore_sqlite.py`)

- **Before-Fix Reproduction:**
  - `restore_database()` restored into a temporary file, manually unlinked `target-wal` and `target-shm`, and called `tmp_target.replace(target)` without establishing exclusive SQLite ownership. On POSIX, replacing an open file swapped the inode underneath existing active connections (causing split-brain reads and silent lost writes while reporting `verified: true`); on Windows, it threw a raw mid-operation `PermissionError`.
  - `backup_database()` silently overwrote an existing backup destination (`RC=0`) without requiring `--overwrite`.
  - Pre-restore safety snapshots used 1-second timestamp granularity (`.pre-restore-%Y%m%dT%H%M%SZ.db`), allowing filename collisions on repeated restores within the same second.
- **Fix Implemented:**
  - **Online backups preserved + overwrite protection:** `backup_database()` continues using SQLite's online WAL-safe `Connection.backup()` API with unique temp filenames, and now refuses to overwrite an existing destination unless `--overwrite` is explicitly passed.
  - **Enforced offline maintenance boundary for restoration:** `_acquire_offline_exclusive_connection()` acquires `PRAGMA busy_timeout = 0`, `PRAGMA locking_mode = EXCLUSIVE`, `BEGIN EXCLUSIVE`, verifies `PRAGMA wal_checkpoint(TRUNCATE)` returns `busy == 0`, and transitions `PRAGMA journal_mode = DELETE` (which SQLite rejects immediately with `OperationalError` if ANY other connection holds a WAL/SHM lock on Linux or Windows).
  - **Zero manual WAL/SHM unlinking & zero inode swap:** Never calls `unlink()` on active `-wal`/`-shm` sidecars; restores in-place via `src_conn.backup(target_conn)` while holding the SQLite `EXCLUSIVE` lock, then verifies `PRAGMA integrity_check`, `PRAGMA foreign_key_check`, manifest SHA-256, and exact restored `tableCounts`.
  - **Collision-proof safety snapshots:** Uses microsecond UTC timestamp + random hex suffix (`<stem>.pre-restore-YYYYMMDDTHHMMSS_ffffffZ-<rand>.db`) with its own SHA-256 manifest.
- **After-Fix Verification:**
  - Live server active connection -> restore refused (`rc != 0`).
  - Idle open WAL connection after `SELECT` -> restore refused (`rc != 0`), WAL/SHM preserved intact.
  - Active WAL `BEGIN IMMEDIATE` write transaction -> restore refused (`rc != 0`), in-flight write commits cleanly and persists.
  - Accidental backup overwrite -> refused without `--overwrite`.
  - Rapid back-to-back offline `--force-overwrite` restores -> both succeed with distinct non-colliding safety snapshots, verified `integrity == "ok"`, `manifestVerified == True`, and exact restored rows after server restart.

---

### FIX-02 — Playback-Bound Reminder Delivery Acknowledgement (`reminderDelivery.js` & `app.js`)

- **Before-Fix Reproduction:**
  - In `src/MediCareAI.Api/wwwroot/js/app.js`, the WSS `onAudioChunk` handler called `pendingReminderDelivery.onStart()` immediately upon receiving raw audio bytes — BEFORE `localSpeech.enqueueWavBuffer()` finished decoding WAV data or `src.start()` started playback.
  - Fault-injecting invalid WAV bytes into `decodeAudioData()` produced `{"acks": 1, "starts": 0, "errors": 1}` (permanent false acknowledgement despite zero audible playback).
  - Furthermore, `pendingReminderDelivery` was not strictly bound to `(authEpoch, speakToken, turnId)`.
- **Fix Implemented:**
  - Created `src/MediCareAI.Api/wwwroot/js/reminderDelivery.js` (`createReminderDeliveryTracker`) binding each reminder reservation to `{ reservationToken, reminderIds, speakToken, authEpoch, turnId }`.
  - Removed acknowledgement from `onAudioChunk` completely; `onAudioChunk` now ONLY calls `localSpeech.enqueueWavBuffer(buf, wsStreamToken, meta)`.
  - Wired `reminderDelivery.bindTurn({ speakToken: mySpeakToken, authEpoch: opEpoch, turnId: myTurn })` in `onAudioStart` and `reminderDelivery.confirmPlaybackStarted(...)` strictly inside `localSpeech.beginStream`'s `onStart` callback (which `cloudSpeech.js` invokes ONLY after `decodeAudioData` succeeds, `AudioContext.state === 'running'`, and `src.start(startAt)` begins playback) and direct/fallback TTS `onStart`.
  - Wired immediate reservation release (`reminderDelivery.abort(...)`) on decode error, suspended `AudioContext`, stream ending without playback, `onAudioStop`, WSS `onError`, WSS `onClose`, `stopTtsOps()` (emergency/exam preemption, mute, cancel, logout), and TTS fallback errors.
  - Duplicate and stale callbacks (mismatched `turnId`, `speakToken`, or `authEpoch`) are strictly ignored and cannot acknowledge or release unrelated reminders.
- **After-Fix Verification (`tests/wwwroot/wwwroot.test.mjs` — `61/61 PASS`):**
  - Invalid WAV bytes -> `{"acks": 0, "starts": 0, "errors": 1, "releases": 1}`.
  - Suspended `AudioContext` -> `{"acks": 0, "starts": 0, "errors": 1, "releases": 1}`.
  - Interrupted playback / WSS disconnect before decode finishes -> `{"acks": 0, "releases": 1}`.
  - Normal valid WAV playback -> `acks: 1` after `src.start()`; duplicate start callback ignored; stale callbacks from old `turnId`/`speakToken`/`authEpoch` ignored and never release a newly armed reminder.
  - Static assertion ensures `onAudioChunk` in `app.js` contains zero acknowledgement calls.

---

## 2. Changed Files

- `scripts/backup_restore_sqlite.py` — FIX-01: offline exclusive-lock restoration, zero active WAL/SHM unlinking, backup overwrite protection, collision-proof safety snapshots, table-count & manifest verification.
- `src/MediCareAI.Api/wwwroot/js/reminderDelivery.js` — FIX-02: turn/token/epoch-bound reminder delivery tracker.
- `src/MediCareAI.Api/wwwroot/js/app.js` — FIX-02: removed chunk-arrival ack; bound ack to real playback `onStart` and release to decode/suspend/cancel/disconnect/preemption paths.
- `scripts/p26_reliability_capacity_smoke.py` — Added FIX-01 regressions (live server refusal, idle WAL connection refusal, active WAL write transaction refusal, backup overwrite refusal, collision-free snapshot filenames, offline restore success).
- `tests/wwwroot/wwwroot.test.mjs` — Added FIX-02 regressions (invalid WAV, suspended AudioContext, interrupted/disconnected decode, normal playback, duplicate & stale turn/token/epoch callbacks, static `onAudioChunk` guard).
- `docs/P26-YARAANI-RELIABILITY-AND-OPERATIONS-REPORT.md` — Updated operational backup & offline restoration instructions.
- `docs/P26-R01-INDEPENDENT-AUDIT-CLOSURE-REPORT.md` — This audit closure report.

---

## 3. Verification & Remaining Limitations

- **Automated Verification:** Architecture boundaries, Release build (`0 warnings`), `tests/MediCareAI.Tests`, `wwwroot.test.mjs` (`61/61`), `p26_reliability_capacity_smoke.py`, `p25`–`p16` smoke suites, R05 SQLite compatibility, P09-A HTTPS/WSS/MQTT TLS/RBAC, ESP32 C++ protocol/TLS tests, and Chromium Playwright E2E.
- **CI URLs (Verified Code Commit `c2223a5a75691c0142a4a8cc5fec1cfe22a6f3de` — 3/3 GitHub Actions workflows green on Linux Ubuntu):**
  - **Backend CI (`pull_request`):** [Run #52127012600](https://github.com/zeiadalhazmy/MediCareAI/actions/runs/52127012600) — **success** (17/17 steps incl. POSIX/Linux FIX-01 active-connection refusal, `wwwroot.test.mjs` `61/61`, `tests/MediCareAI.Tests`, ESP32 C++ protocol/TLS tests, R05 SQLite compat, P09-A HTTPS/WSS/MQTT TLS/RBAC, and Chromium Playwright E2E)
  - **Backend CI (`push`):** [Run #52127006167](https://github.com/zeiadalhazmy/MediCareAI/actions/runs/52127006167) — **success**
  - **P13 prototype UX (`pull_request`):** [Run #52127012829](https://github.com/zeiadalhazmy/MediCareAI/actions/runs/52127012829) — **success**
- **Remaining Limitations:**
  - Reminder delivery acknowledgement guarantees at-least-once / best-effort recovery up to browser audio playback start (`AudioBufferSourceNode.start()` / `SpeechSynthesis.onstart`); hardware speaker muting or OS audio driver crashes after browser playback start cannot be observed by web apps.
  - Offline SQLite restoration requires stopping the local Yaraani server process during maintenance; online live-swap restoration is intentionally refused to guarantee data integrity.
  - Physical hardware, firmware, `DeviceSecrets.h`, TLS certificates, real databases, speech models, and external AI processes were not modified.
