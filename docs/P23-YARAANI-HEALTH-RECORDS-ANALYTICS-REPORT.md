# P23 — Yaraani Personal Health Records, Analytics & Reports

- **Product:** يرعاني — نرعاك بين أهلك (`Yaraani` / `MediCareAI`)
- **Branch:** `feature/interactive-robot`
- **Base Checkpoint:** `38f1ccba0a80b222b51d6b5d3e642a57b4136232` (P22-R01)
- **Draft PR:** `#14` (unmerged)
- **Architecture:** Clean Architecture preserved (`Domain -> Application -> Infrastructure -> Api`), Vanilla JS ES Modules (`wwwroot`), Zero CDN / Zero external UI dependencies.

---

## 1. Executive Summary

P23 elevates Yaraani from a real-time examination companion into a privacy-first **Personal Health Records, Analytics & Reports** assistant while preserving the P22-R01 experience, local SILMA TTS, Faster-Whisper STT, Groq streaming, ESP32 firmware/MQTT flow, and existing SQLite databases.

### Implemented Tracks

| Track | Scope | Status |
|---|---|---|
| **Track A — Data Ownership & Privacy** | Authoritative server-side `owner_username` & `exam_scope` on `exam_sessions`; additive SQLite migration keeping legacy `NULL` rows untouched & excluded from personal records; strict owner-only isolation across REST, Readings, SignalR, `/ws/voice`, AI context, Summaries, Analytics, and Reports; explicit Admin access policy with zero implicit user data access; multi-user shared ESP32 verified. | Verified (Automated) |
| **Track B — Authoritative Examination History** | Closed both P22-R01 gaps (`incomplete_verification` & `incomplete_scan` in `resolveLatestConfirmedExam`); added authoritative server-side `/api/v1/health-records/latest-confirmed` and paginated/filterable `/api/v1/health-records/exams` + detail endpoint; distinguishes `complete`, `partial`, `cancelled`, `active`, `empty`; never substitutes `0` for missing measurements. | Verified (Automated) |
| **Track C — Health Analytics** | Added `/api/v1/health-records/analytics` and zero-dependency SVG charts (`healthCharts.js`) with 3 independent Y-scales (Heart Rate `نبضة/د`, SpO2 `%`, Surface Temp `°C`), explicit gap breaks & hollow markers for `null` measurements, time-range & exam-type filters, side-by-side 2-exam comparison, and strictly descriptive statistics without clinical diagnosis. | Verified (Automated) |
| **Track D — Personal Health Profile** | Added optional `/api/v1/health-profile` (`GET`/`PUT`/`DELETE`) in SQLite (`user_health_profiles`) with `preferredName`, `ageYears`, `birthDate`, `chronicConditions`, `allergies`, `currentMedications`, and `shareWithAiConsent` (default `false` — never sent automatically to Groq; when opted in, transmits anonymized clinical context only without username/preferredName/birthDate). | Verified (Automated) |
| **Track E — Arabic RTL Health Report** | Added `/api/v1/health-records/exams/{id}/report?includeSummary=&includeProfile=` plus Arabic RTL printable preview modal (`healthReport.js`) and `@media print` styling for browser Print / Save-as-PDF with opt-in checkboxes, confirmed measurements, timestamps, missing-metric notices, comparison, symptoms/summary, and educational disclaimer. | Verified (Automated) |
| **Track F — Historical Context Discussion** | Added «مناقشة هذا الفحص مع يرعاني» button in Exam Details binding an authorized owned exam (`linkExamId` / `sessionId`) to Robot Voice discussion with server-side ownership enforcement while keeping voice strictly isolated from persisted text chat. | Verified (Automated) |

---

## 2. Track A — Data Ownership & Explicit Admin Access Policy

### Server-Side Ownership Attribution
- `exam_sessions` records receive `owner_username` exclusively from the authenticated server actor (`AppActorContext.Username`) when a session is started via `POST /api/v1/sessions/start`. Client-supplied owner claims are never accepted.
- Optional `exam_scope` (`full`, `temperature`, `pulse`, `spo2`) is validated by `ExamScopeRule` in `MediCareAI.Domain/ValidationRules.cs`.

### Documented Admin Access Policy (No Unjustified Implicit Access)
1. **Strict Owner-Only Personal Data:** Neither another `User` nor an `Admin` (via web cookie or `X-Admin-Key`) can read, list, update, finish, cancel, chat on, stream voice against, receive SignalR session events for, summarize, or generate reports for any `ExamSession`, session-bound `MeasurementReading`, `UserHealthProfile`, or `ConversationSummary` owned by a different user (`owner_username != actor.Username`). Unauthorized access returns `404` to prevent resource ID enumeration.
2. **Legacy Pre-P23 Unattributed Rows (`owner_username IS NULL`):**
   - Existing pre-P23 databases migrate cleanly via additive `ALTER TABLE` (`owner_username TEXT`, `exam_scope TEXT`) plus index `ix_exam_sessions_owner_started`.
   - Legacy rows are **never deleted** and **never auto-attributed** to any user without proof of ownership.
   - Unattributed (`NULL`) rows are **strictly excluded** from all personal health endpoints (`/api/v1/health-records/*`, `/api/v1/health-profile`, `/api/v1/conversations/summaries/*`, `/ws/voice`, `/api/v1/assistant/voice`).
   - Only local server-operator maintenance using `X-Admin-Key` (`AuthMethod == "admin-key"`) retains low-level compatibility read/finish access to legacy unattributed (`NULL`) rows so pre-P23 operational compatibility (R05) remains intact.
3. **Hardware-Only Administrative Operations:** `Admin` retains device registry management (`POST /api/v1/devices`, `POST /api/v1/devices/{id}/revoke`), hardware status listing (`GET /api/v1/devices`), and device connectivity updates (`DeviceChanged`).
4. **Shared ESP32 Multi-User Support:** Two users (`user1`, `user2`, configurable via optional `MEDICARE_USER2_USERNAME` / `MEDICARE_USER2_PASSWORD` or multi-account credentials) can sequentially use the same physical ESP32 device without seeing each other's sessions, live session readings (SignalR), history, analytics, summaries, profiles, or reports. ESP32 firmware authentication (`X-Device-Key` + MQTT TLS) is unchanged.

---

## 3. Additive SQLite Schema & New API Contracts

### SQLite Migrations (`SqliteSimulationStore`)
1. `exam_sessions`: additive columns `owner_username TEXT NULL` and `exam_scope TEXT NOT NULL DEFAULT 'full'`, plus index `ix_exam_sessions_owner_started (owner_username, started_at_utc DESC)`.
2. `user_health_profiles`: new table storing per-user optional profile keyed by normalized `username` (`preferred_name`, `age_years`, `birth_date`, `chronic_conditions`, `allergies`, `current_medications`, `share_with_ai_consent`, `updated_at_utc`).

### New Authenticated REST Endpoints (Same-Origin Cookie / Owner-Scoped)
- `GET /api/v1/health-records/latest-confirmed?deviceId=...` — Single authoritative latest confirmed completed examination owned by the current user across all history (eliminates the 6-session client cap).
- `GET /api/v1/health-records/exams?deviceId=&scope=&status=&q=&fromUtc=&toUtc=&page=&pageSize=` — Paginated, searchable, filterable personal exam history.
- `GET /api/v1/health-records/exams/{sessionId}` — Owned exam detail with confirmed snapshot, missing metrics, linked conversation summary, and previous confirmed comparison deltas.
- `GET /api/v1/health-records/analytics?deviceId=&scope=&rangeDays=7|30|90|all` — Descriptive series and min/max/avg/delta summaries across up to 200 completed exams with explicit `null` values for missing metrics.
- `GET /api/v1/health-records/exams/{sessionId}/report?includeSummary=true|false&includeProfile=true|false` — Structured printable Arabic RTL report payload with explicit opt-in flags.
- `GET / PUT / DELETE /api/v1/health-profile` — Optional personal health profile CRUD (`shareWithAiConsent` defaults to `false`).

---

## 4. Visual Evidence (Captured via Playwright Against Release Build)

All 5 views were captured on Desktop (`1440×900`) and Mobile (`390×844`) with **0 horizontal overflow**, RTL layout integrity, and visually verified:

- **Personal Exam Records & Filters (Desktop):** ![Personal Exam Records](screenshots/p23/p23_records_desktop.png)
- **Health Analytics — 3 Independent SVG Scales & Explicit Null-Gap Markers (Desktop):** ![Health Analytics Desktop](screenshots/p23/p23_analytics_desktop.png)
- **Health Analytics — Responsive Mobile (`390×844`):** ![Health Analytics Mobile](screenshots/p23/p23_analytics_mobile.png)
- **Arabic RTL Printable PDF Report Modal (Desktop):** ![Arabic RTL Report Modal](screenshots/p23/p23_report_desktop.png)
- **Optional Personal Health Profile Settings (Desktop):** ![Personal Health Profile](screenshots/p23/p23_profile_desktop.png)

---

## 5. Modified & Added Files

### Backend (Clean Architecture)
- `src/MediCareAI.Domain/Entities.cs` — Extended `ExamSession` (`OwnerUsername`, `ExamScope`); added P23 records (`UserHealthProfile`, `HealthExamRecordSummary`, `LatestConfirmedExamResult`, `HealthExamPage`, `ExamComparison`, `HealthExamRecordDetail`, `HealthAnalyticsResponse`, `HealthReportPayload`).
- `src/MediCareAI.Domain/ValidationRules.cs` — Added `ExamScopeRule`, `OwnershipRule`, and `HealthProfileValidation`.
- `src/MediCareAI.Application/Contracts.cs` — Extended `SessionStart`, `ISimulationStore`, `IRealtimeEventBus`, and AI prompt context (`OptionalHealthProfileAiContext`).
- `src/MediCareAI.Application/HealthRecordsUseCases.cs` *(new)* — Authoritative latest-confirmed lookup, paginated personal records, comparison deltas, gap-aware analytics, printable report builder, and privacy-guarded profile use cases.
- `src/MediCareAI.Application/TelemetryUseCases.cs`, `AssistantUseCases.cs`, `ConversationMemoryUseCases.cs` — Strict per-user ownership checks across sessions, readings, snapshots, chat/voice, and summaries.
- `src/MediCareAI.Infrastructure/Persistence/SqliteSimulationStore.cs`, `SqliteSimulationStore.Sessions.cs`, `SqliteSimulationStore.HealthProfile.cs` *(new)* — Additive migrations, owner-scoped queries, `ReadingsForActor`, and `user_health_profiles` persistence.
- `src/MediCareAI.Infrastructure/Ai/GroqAiProvider.cs` — Opt-in anonymized health profile injection only when `ShareWithAiConsent == true` (strips PII).
- `src/MediCareAI.Api/AppAuth.cs`, `Realtime.cs`, `VoiceWebSocketEndpoint.cs`, `Program.cs` — Optional second user support, owner-isolated SignalR session/reading routing, `/ws/voice` ownership enforcement, and P23 endpoints.

### Frontend (`wwwroot` — Vanilla ES Modules)
- `src/MediCareAI.Api/wwwroot/js/examNarration.js` — Closed P22-R01 `incomplete_verification` and `incomplete_scan` edge cases.
- `src/MediCareAI.Api/wwwroot/js/api.js` — P23 Health Records, Analytics, Report, and Health Profile API client + `scope` forwarding on session start.
- `src/MediCareAI.Api/wwwroot/js/healthCharts.js` *(new)* — Zero-dependency gap-aware SVG charts & side-by-side 2-exam comparison card.
- `src/MediCareAI.Api/wwwroot/js/healthReport.js` *(new)* — Arabic RTL printable report document & opt-in modal renderer.
- `src/MediCareAI.Api/wwwroot/js/app.js` — Authoritative Home latest-confirmed card, Records filters/pagination/detail/report/Track-F discussion, Analytics sub-tab, and Profile form in Settings.
- `src/MediCareAI.Api/wwwroot/css/product.css` — P23 records, filters, SVG charts, profile inputs, report modal, and `@media print` Arabic RTL rules.

### Tests & CI
- `scripts/p23_health_records_smoke.py` *(new)* — 7-scenario end-to-end backend smoke suite (legacy DB migration, multi-user + admin isolation across REST/SignalR/WS, profile CRUD & Groq privacy, >6 sessions latest-confirmed, filters/pagination, analytics null gaps, report opt-in & channel isolation).
- `scripts/security_smoke.py`, `scripts/p17_journey_smoke.py` — Updated to assert P23 strict owner-only session & SignalR isolation.
- `tests/wwwroot/wwwroot.test.mjs` — Expanded to 55 unit tests covering P23 Track B/C/E behaviors.
- `tests/wwwroot/e2e_playwright.py` — Expanded with live P23 Profile, Records, Arabic RTL Report modal, 3-chart Analytics (desktop + mobile), and Track F historical discussion assertions.
- `.github/workflows/ci.yml` — Added `scripts/p23_health_records_smoke.py` to Backend CI.

---

## 6. Verification Summary

### Automated Verification (Executed & Passed)
- **Clean Architecture Boundary Check (`scripts/check_architecture.py`):** PASS
- **.NET 10 Release Build (`dotnet build -c Release`):** PASS (0 Warnings, 0 Errors)
- **Frontend Unit Tests (`node --test tests/wwwroot/wwwroot.test.mjs`):** **55/55 PASS**
- **P23 Health Records, Ownership & Analytics Smoke (`scripts/p23_health_records_smoke.py`):** **7/7 PASS**
- **Regression Smoke Suites (`p16`, `p17`, `p18`, `p20`):** ALL PASS locally; full Backend CI + Playwright E2E + P13 UX verified on GitHub Actions upon push.

### Pending Physical / Field Verification (Requires Hardware & Human Review)
- Physical two-account test sharing the live ESP32 on LAN (`192.168.8.111:5443`) confirming real MLX90614 / MAX30100 measurements route strictly to the logged-in user's personal record and never leak to a second logged-in browser.
- Real browser Print / Save-as-PDF check on desktop Chrome/Edge and mobile Safari/Chrome confirming Arabic RTL print pagination and page breaks.
- Live Groq + SILMA voice verification of Track F («مناقشة هذا الفحص مع يرعاني») and opt-in health profile context behavior.

---

## 7. Known Boundaries & Non-Goals (Deferred)
- ESP32 firmware, hardware wiring, SILMA TTS, Faster-Whisper STT, and Groq streaming architecture were intentionally left unchanged.
- Blood pressure, weight, distance sensors, and external microphone/speaker hardware remain deferred outside P23.
- Legacy pre-P23 database rows with `owner_username IS NULL` remain preserved in SQLite but intentionally excluded from personal health records; an explicit user-claim migration workflow can be added later if desired.
- Yaraani remains an educational health-support prototype, not a clinically validated diagnostic device.
