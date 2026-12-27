# P23-R01 — Independent Health Records Audit Closure Report

- **Product:** يرعاني — نرعاك بين أهلك (`Yaraani` / `MediCareAI`)
- **Branch:** `feature/interactive-robot`
- **Base Checkpoint:** `109723c10d8f1cabad4078203480d9007f207bb3` (P23)
- **Verified Implementation Commit SHA:** `7d59796330568076804831fa23812cea9b173699`
- **Draft PR:** `#14` (kept Draft & unmerged)
- **Architecture:** Clean Architecture preserved (`Domain -> Application -> Infrastructure -> Api`), Vanilla JS ES Modules (`wwwroot`), Zero CDN / Zero external UI dependencies.

---

## 1. Confirmed Root Causes & Implemented Closures

### 1. Exam Scope Semantics (`ValidationRules.cs`, `HealthRecordsUseCases.cs`, AI Context, UI & Reports)
- **Root Cause:**
  - `ExamResultSnapshotEvaluator.Build()` and `HealthRecordsUseCases.ProjectSummary()` always evaluated all 3 physiological metrics (`temperatureC`, `heartRateBpm`, `spo2Percent`), computed `missingFields` over all 3 fields, and required `confirmedFields.Count == 3` for `"complete"` / `"confirmed_stable"`.
  - Consequently, a successful `temperature`-only or `pulse`-only examination was misclassified as `"partial"` / `"partial_stable"`, out-of-scope sensor fields arriving in the same ESP32 packet could be promoted into accepted exam results, and client `validateConfirmedCompletedSnapshot()` hardcoded `'full'` scope.
- **Fix:**
  - Added canonical scope helpers to `ExamScopeRule` (`RequiredFields`, `UnrequestedFields`, `IncludesField`): `temperature` requires `temperatureC` only; `pulse` requires `heartRateBpm` + `spo2Percent`; `full` requires all three.
  - Updated `ExamResultSnapshotEvaluator.Build()`, `SessionContextEvaluator.Evaluate()`, `HealthRecordsUseCases.ProjectSummary()`, `GroqAiProvider`, `FakeAiProvider`, `examNarration.js`, `healthReport.js`, and `app.js` so:
    - Out-of-scope measurements are **never** accepted into snapshots, history, latest-confirmed results, analytics, reports, or AI context.
    - Completion (`complete` / `partial` / `empty`), stability (`confirmed_stable` / `partial_stable` / `unconfirmed` / `empty`), `confirmedFields`, and `missingFields` are computed strictly against the requested scope's `requiredFields`.
    - `unrequestedFields` / `unrequestedMetrics` are explicitly exposed and rendered in Arabic UI & PDF reports as **«غير مطلوب في هذا الفحص»** (distinct from missing required measurements **«غير متاح»**) and marked `not_requested` in Groq AI prompts.
  - Corrected `scripts/p23_health_records_smoke.py` and `tests/wwwroot/wwwroot.test.mjs` so a completed `temperature`-only exam is asserted as `complete` / `confirmed_stable` with `missingFields == []` and `unrequestedFields == ["heartRateBpm", "spo2Percent"]`.

### 2. Historical Comparisons (`FindPreviousComparison` & `ComputeDelta`)
- **Root Cause:**
  - `ComputeDelta()` returned a non-null `ExamMetricDelta(current, previous, delta: null)` whenever **either** `current` or `previous` was non-null (instead of requiring **both**).
  - As a result, `FindPreviousComparison()` stopped on the very first earlier completed exam even when it shared **zero** comparable confirmed metrics (e.g., a `temperature`-only exam stopped on an intervening `pulse`-only exam and emitted `delta: null` across all metrics instead of skipping it to compare against an earlier `full` or `temperature` exam).
- **Fix:**
  - Restricted `ComputeDelta(CapturedMetric? current, CapturedMetric? previous, int decimals, string unit)` to return an `ExamMetricDelta` **only** when both `current` and `previous` are confirmed non-null values — otherwise returns `null` (never fabricating deltas or substituting `0`).
  - Preserved exact metric provenance timestamps and units (`currentCapturedAtUtc`, `previousCapturedAtUtc`, `unit`) alongside `previousSessionId` and `previousEndedAtUtc`.
  - Updated `FindPreviousComparison()` to return `null` immediately for unconfirmed exams and to skip earlier exams with zero shared comparable metrics until a truly comparable historical exam is found (or return `null` if none exists).

### 3. Unattached Physiological Readings Privacy Gap & Optional Profile Consent Honesty
- **Root Cause:**
  - `SqliteSimulationStore.ReadingsForActor()` only checked ownership when `reading.SessionId is Guid sid`, allowing unattached readings (`SessionId == null`) to be returned to ordinary users and web cookie admins on `/api/v1/simulation/readings/{deviceId}/latest` and `/history`.
  - `RealtimeEventBus.PublishReading()` and `RealtimeBroadcaster` broadcast unattached `ReadingReceived` events (`SessionId == null`) via `hub.Clients.All` to every logged-in web session sharing the ESP32.
  - Profile consent copy in `app.js` and prompt annotations in `GroqAiProvider.cs` described optional profile notes as `"المجهّلة"` / `"anonymized, no PII"`, even though free-text notes (`chronicConditions`, `allergies`, `currentMedications`) are user-authored and could contain identifying information typed by the user.
- **Fix:**
  - **REST (`SqliteSimulationStore.ReadingsForActor`):** Blocked unattached physiological readings (`SessionId == null`) whenever `includeUnownedLegacy == false` (all web `User` and `Admin` cookie sessions). Only explicit local `X-Admin-Key` maintenance (`AllowLegacyUnownedAccess == true`) may inspect unattached operational readings, while still never accessing any user-owned session reading.
  - **SignalR (`Realtime.cs`):** Treated **all** `ReadingReceived` events as owner-scoped; unattached readings route **strictly** to explicit local `X-Admin-Key` connections (`tracked.IsAdminKey`) and never broadcast to web cookie users or web cookie admins.
  - **Legitimate Connectivity Preserved (`SqliteSimulationStore.TryIngest`):** When an unattached device frame advances `last_seen_utc`, the server publishes non-sensitive `DeviceChanged` (`deviceId`, `active`, `lastSeenUtc`, `connectionStatus` — zero physiological metrics) so hardware online status stays live across clients.
  - **Honest Consent Language (`app.js`, `GroqAiProvider.cs`, `HealthRecordsUseCases.cs`):** Removed overbroad full-anonymization claims; clearly stated that structured identifiers (`username`, `preferredName`, `birthDate`) are excluded automatically while reminding users not to write personally identifying details in free-text fields.

---

## 4. Historical Storage Capacity Audit & Migration Recommendation

Per P23-R01 requirement #4, no existing resource limits were silently removed and zero historical records were deleted. Current SQLite storage limits verified in code:

| Table / Limit | Current Location | Current Cap | Impact on Long-Term Personal Health Records |
|---|---|---|---|
| `exam_sessions` | `SqliteSimulationStore.Sessions.cs:114` | **Global `< 100` rows** across all users, statuses, and pre-P23 legacy rows | **Primary bottleneck:** Shared multi-user households/prototypes hit `409 Conflict` after 100 cumulative sessions total (e.g., 2 users × 2 exams/day fills capacity in ~25 days). Cancelled/empty sessions and unattributed legacy rows permanently consume global quota, and one user can exhaust another user's ability to start exams. |
| `exam_readings` | `SqliteSimulationStore.Sessions.cs:176` | `< 1,000` rows per session | Adequate for bounded single-exam acquisition (~15+ min at 1 Hz); protects against runaway firmware loops. |
| `readings` | `SqliteSimulationStore.cs:336-337` | Rolling `LIMIT 100` rows per `device_id` | Short-term per-device diagnostic buffer only. Does **not** impact personal exam history or analytics because confirmed exam readings live in `exam_readings` and idempotency lives permanently in `measurement_dedup`. |
| `devices` | `SqliteSimulationStore.cs:107` | Global `< 32` rows | Appropriate for prototype/household scale. |
| `voice_conversation_summaries` | `SqliteSimulationStore.ConversationMemory.cs:251` | Per-user rolling retention (`200` summaries/user); query limit `50–100` | Scales per user cleanly, though linking to >100 summaries would need pagination if long-term volume grows. |
| `measurement_dedup` | `SqliteSimulationStore.cs:316` | Unbounded append-only per `(device_id, measurement_id)` | Preserves idempotency indefinitely; negligible size at prototype volume, future archival optional. |

### Recommended Safe Migration Strategy (Deferred to P24+)
1. **Materialized `exam_snapshots` Table (Additive Migration):** Persist each completed session's authoritative confirmed `ExamResultSnapshot` (~500 bytes/row) on session completion so History, Analytics, Latest-Confirmed, and Reports read O(1) summaries without replaying `exam_readings` on every request.
2. **Per-User Quota Replacing Global 100-Session Cap:** Replace `WHERE (SELECT COUNT(*) FROM exam_sessions) < 100` with a configurable per-user quota (e.g., `MEDICARE_MAX_SESSIONS_PER_USER`, default `1000`) plus a separate global safety ceiling (e.g., `10000`) so one user's cancelled or frequent exams cannot starve another user on the shared ESP32.
3. **Explicit User-Controlled Archival / Export (Never Silent Deletion):** Offer JSON/CSV personal record export and optional raw-frame compaction (retaining materialized confirmed snapshots indefinitely while pruning raw high-frequency `exam_readings` older than a user/operator-configured window, e.g., 180 days, only after snapshot persistence is verified).

---

## 5. Changed Files

- **Domain:**
  - `src/MediCareAI.Domain/Entities.cs` — Extended `ExamResultSnapshot`, `HealthExamRecordSummary`, `ExamMetricDelta`, and `HealthReportPayload` with backward-compatible scope, unrequested-field, timestamp, and unit metadata.
  - `src/MediCareAI.Domain/ValidationRules.cs` — Added `ExamScopeRule` field-membership helpers; made `ExamResultSnapshotEvaluator` and `SessionContextEvaluator` strictly scope-aware and out-of-scope-excluding.
- **Application:**
  - `src/MediCareAI.Application/HealthRecordsUseCases.cs` — Scoped `ProjectSummary`, shared-metric-only `ComputeDelta`, skip-incomparable `FindPreviousComparison`, report `UnrequestedMetrics`, and honest profile context comment.
- **Infrastructure & API:**
  - `src/MediCareAI.Infrastructure/Ai/GroqAiProvider.cs` — Scope-aware prompt context (`not_requested` vs `missing`) and honest profile notes header.
  - `src/MediCareAI.Infrastructure/Ai/SimulationAiProviders.cs` — Scope-filtered `FakeAiProvider` measurement extraction.
  - `src/MediCareAI.Infrastructure/Persistence/SqliteSimulationStore.cs` — Closed unattached physiological reading leak in `ReadingsForActor`; publish non-sensitive `DeviceChanged` on unattached ingest when `last_seen_utc` advances.
  - `src/MediCareAI.Api/Realtime.cs` — Restricted unattached `ReadingReceived` strictly to `X-Admin-Key` connections; kept `DeviceChanged` non-sensitive broadcast intact.
- **Frontend (`wwwroot`):**
  - `src/MediCareAI.Api/wwwroot/js/examNarration.js` — Scoped `validateConfirmedCompletedSnapshot` to honor `examScope` and reject out-of-scope measurements.
  - `src/MediCareAI.Api/wwwroot/js/healthReport.js` — Distinguished `غير مطلوب في هذا الفحص` from `غير متاح` and scope-accurate completion label.
  - `src/MediCareAI.Api/wwwroot/js/app.js` — Distinguished unrequested vs missing metrics in exam detail card, forwarded `examScope`/`unrequestedFields`, and updated profile consent wording honestly.
- **Tests:**
  - `scripts/p23_health_records_smoke.py` — Added regressions for temperature/pulse/full scope semantics, out-of-scope rejection across snapshot/history/analytics/report/Groq, historical comparison skipping incomparable exams, null comparison on zero shared metrics, and unattached reading privacy across REST & SignalR for two users + web admin + `X-Admin-Key`.
  - `scripts/security_smoke.py` — Verified unattached readings do not leak over SignalR or REST to user or web admin while `DeviceChanged` connectivity and WSS logout revocation remain intact.
  - `tests/wwwroot/e2e_playwright.py` — Updated Admin focus-preservation SignalR test to use an Admin-owned session.
  - `tests/wwwroot/wwwroot.test.mjs` — Updated P23 report test and added P23-R01 scoped `validateConfirmedCompletedSnapshot` unit test (56/56 PASS).

---

## 6. Verification Evidence

### Automated Verification (Executed & Passed)
- **Clean Architecture Boundary Check (`scripts/check_architecture.py`):** PASS
- **.NET 10 Release Build (`dotnet build -c Release`):** PASS (0 Warnings, 0 Errors)
- **Vanilla `wwwroot` Unit & Security Tests (`node --test tests/wwwroot/wwwroot.test.mjs`):** **56/56 PASS**
- **P23 / P23-R01 Smoke Suite (`scripts/p23_health_records_smoke.py`):** **7/7 PASS**
- **P17 Intelligent Journey & Groq Mock Smoke (`p17_journey_smoke.py`, `groq_mock_smoke.py`):** ALL PASS
- **Full GitHub Actions CI (3/3 Green on `7d59796330568076804831fa23812cea9b173699`):**
  - `Backend CI (pull_request)`: https://github.com/zeiadalhazmy/MediCareAI/actions/runs/52091788183 — **PASS** (Clean Architecture, .NET 10 Release build, 56/56 `wwwroot` unit tests, ESP32 native + TLS IPv4 SAN tests, API/MQTT/Session/Realtime/AI/DeviceSync/Idempotency/GroqMock/P16/P17/P18/P20/P23-R01 smoke suites, R05 SQLite backward compatibility from R01, HTTPS/WSS/MQTT TLS/RBAC `security_smoke.py`, and desktop + mobile Playwright E2E)
  - `Backend CI (push)`: https://github.com/zeiadalhazmy/MediCareAI/actions/runs/52091781479 — **PASS**
  - `P13 prototype UX (pull_request)`: https://github.com/zeiadalhazmy/MediCareAI/actions/runs/52091788155 — **PASS**

### Pending Physical / Field Acceptance (Requires Hardware & Human Validation)
- Physical two-user shared ESP32 test on LAN (`192.168.8.111:5443`) confirming:
  - A live temperature-only exam with MLX90614 marks `مكتمل` without accepting stray MAX30100 values or flagging HR/SpO2 as missing.
  - Idle sensor readings emitted when no exam is active never appear on any logged-in user's or web admin's screen while hardware online status remains live.
- Real desktop/mobile browser Print / Save-as-PDF inspection verifying Arabic RTL report layout for temperature-only, pulse-only, and full exams.
- Live Groq + SILMA voice verification of scoped exam discussion and updated optional profile consent UX.

---

## 7. Preserved Invariants & Remaining Limitations
- ESP32 firmware, `DeviceSecrets.h`, TLS certificates, real SQLite databases, SILMA TTS, Faster-Whisper STT, Groq streaming architecture, product identity («يرعاني — نرعاك بين أهلك»), and Clean Architecture remain untouched.
- Global 100-session SQLite cap remains documented and unchanged pending explicit P24 capacity migration.
- Yaraani remains an educational health-support prototype, not a clinically validated diagnostic device.
