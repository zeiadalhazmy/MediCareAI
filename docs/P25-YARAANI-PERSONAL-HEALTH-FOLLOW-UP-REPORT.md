# P25 — Yaraani Proactive Health Follow-Up & Personal Reminders Report

- **Product:** يرعاني (`Yaraani`) — «نرعاك بين أهلك» (`zeiadalhazmy/MediCareAI`)
- **Branch:** `feature/interactive-robot`
- **Draft PR:** [#14](https://github.com/zeiadalhazmy/MediCareAI/pull/14) (Draft, unmerged)
- **Base Checkpoint:** `c90b7a0ab2215dabc5d8e082548e6ce4394d2a8d` (P24-R01)
- **Scope:** G0 safety closure + shared fixtures, G1 owner-isolated personal reminders with deterministic scheduling & additive SQLite migration, G2 personal health follow-up reusing authorized summaries & confirmed exams, G3 proactive opt-in voice announcements & deterministic voice reminder intents, G4 integrated Arabic RTL personal health dashboard & settings, G5 privacy & notification limits, and G6 full deterministic + browser E2E verification.

---

## 1. G0 — Remaining Safety Cases Closed & Shared Regression Fixtures

Two additional audit findings were reproduced and fixed across both frontend (`voiceCommands.js`) and backend (`AssistantPolicy.cs`):

1. **`ابدأ الفحص وصعوبة في التنفس`** previously failed emergency detection because breathing-difficulty wording (`صعوبة في التنفس` / `عسر تنفس` / `كتمة في الصدر`) was missing from emergency patterns. Added full Arabic/Yemeni breathing-distress coverage with attached Arabic prefixes (`و/ف/ب/ل/ك`) in both `voiceCommands.js` and `AssistantPolicy.cs`, ensuring deterministic `emergency_override` (`0` Groq calls, `0` exam-start requests).
2. **`هل ترغب في قياس النبض وليس الحرارة؟`** previously expanded to `'full'` because the exclusion-clause splitter in `detectOfferedExamScope()` contained `وليس\s+` immediately before `(?=\s|$)`, preventing the exclusion split from matching single-spaced Arabic text. Fixed the exclusion splitter (`دون|بدون|وليس|وليست|ليس|بدلا\s+من|لا\s+قياس|غير\s+الحراره|غير\s+النبض|مو|مش|without|rather\s+than`) so negated metrics are excluded and exact scope `'pulse'` is returned.
3. **Unclear mixed-intent protection:** Added `UNCLEAR_MIXED_INTENT_PATTERN` in `voiceCommands.js` so hesitant or competing utterances (`ابدأ الفحص ولكن عندي سؤال`, `ابدأ الفحص أو اعطني نصيحة`, `ابدأ الفحص ولا أدري`, `ابدأ الفحص بس مو متأكد`) never unsafely initiate an examination.
4. **Shared regression fixtures:** Added `tests/fixtures/safety_intent_fixtures.json` consumed by **both** frontend (`tests/wwwroot/wwwroot.test.mjs`) and backend (`tests/MediCareAI.Tests/Program.cs` & `scripts/p25_reminders_followup_smoke.py`), plus real Chromium Playwright E2E checks in `tests/wwwroot/e2e_playwright.py`.

---

## 2. Architecture & Implementation Summary (Clean Architecture Preserved)

### Domain Layer (`MediCareAI.Domain` — Zero NuGet Dependencies)
- `src/MediCareAI.Domain/Reminders.cs`: Pure records (`PersonalReminder`, `ReminderListResponse`, `ReminderDueClaimResult`, `SymptomFollowUpCheckIn`, `FollowUpSymptomItem`, `PersonalFollowUpOverview`) and deterministic `ReminderScheduleRule` (timezone resolution supporting IANA IDs like `Asia/Aden`/`Asia/Riyadh`/`America/New_York`, Windows IDs, and fixed offsets `+03:00`; DST-safe local-to-UTC conversion; `once`/`daily`/`weekly`/`custom` scheduling; safe missed-occurrence counting without alert floods).
- `src/MediCareAI.Domain/Entities.cs`: Backward-compatible extension of `UserPreferencesRecord` with `ProactiveRemindersEnabled`, `BrowserNotificationsEnabled`, `SensitiveNotificationPreview`, `ShareRemindersWithAiConsent` (all default `false`), and `PreferredTimeZoneId`.

### Application Layer (`MediCareAI.Application`)
- `src/MediCareAI.Application/RemindersAndFollowUpUseCases.cs`: Injectable `TimeProvider` for deterministic scheduling tests; strict owner-isolated CRUD, enable/disable, complete, snooze (1–1440m), dismiss, delete, idempotency key deduplication, atomic `ClaimDueReminders`, background `EvaluateAllDueReminders`, and `GetPersonalFollowUp` / `RecordSymptomCheckIn` reusing only authorized summaries, symptom check-ins (respecting newer corrections & timestamps), and comparable confirmed exam deltas without diagnosis or medication fabrication.
- `src/MediCareAI.Application/ConversationMemoryUseCases.cs`: Persists P25 privacy/proactive preferences and surfaces newer symptom check-in updates inside relevant historical context snippets so the AI respects newer symptom corrections.

### Infrastructure & Persistence (`MediCareAI.Infrastructure` — Additive SQLite Migration)
- `src/MediCareAI.Infrastructure/Persistence/SqliteSimulationStore.Reminders.cs`: Additive `personal_reminders` table (with unique partial index `ux_personal_reminders_owner_idem` for duplicate prevention) and `health_followup_checkins` table, plus atomic `ClaimUnannouncedDueReminders` stamping `last_announced_at_utc` inside a single SQLite write transaction.
- `src/MediCareAI.Infrastructure/Persistence/SqliteSimulationStore.ConversationMemory.cs`: Safe additive `ALTER TABLE user_preferences ADD COLUMN` migration preserving all pre-P25 rows with privacy-by-default `0` flags.
- Preserved global examination capacity limit, all existing tables, `DeviceSecrets.h`, firmware, TLS certificates, SILMA/Faster-Whisper, and Groq streaming untouched.

### API & Realtime (`MediCareAI.Api`)
- Authenticated Cookie/AppAuth strictly owner-isolated REST endpoints:
  - `GET /api/v1/reminders`, `GET /api/v1/reminders/due`, `POST /api/v1/reminders/due/claim`
  - `POST /api/v1/reminders`, `PUT /api/v1/reminders/{id}`, `DELETE /api/v1/reminders/{id}`
  - `POST /api/v1/reminders/{id}/complete`, `/snooze`, `/dismiss`, `/enabled`
  - `GET /api/v1/health-followup`, `POST /api/v1/health-followup/check-in`
- `src/MediCareAI.Api/Realtime.cs`: Owner-scoped `ReminderChanged` and `ReminderDue` SignalR events (`AllowLegacyAdminKey = false`, strictly routed to `TargetOwnerUsername`'s active connections) plus periodic 1s due-reminder sweep.

### Frontend & Proactive Voice (`src/MediCareAI.Api/wwwroot/`)
- `js/reminderVoiceCommands.js`: Deterministic Arabic (MSA + Yemeni) & English voice reminder intent parser (`create_reminder`, `list_reminders`, `complete_reminder`, `snooze_reminder`, `dismiss_reminder`, `cancel_reminder`, and `clarify_reminder` on missing/vague time or ambiguous 12h AM/PM), emergency preemption, priority gate `canAnnounceProactiveReminders`, and privacy-safe `buildSafeBrowserNotificationPayload` (hides sensitive details by default).
- `js/productExperience.js`, `js/app.js`, `css/product.css`: Extended existing **الرئيسية** screen (preserving mobile above-the-fold exam services) with due reminder banner, personal reminders manager & inline form (focus-preserved during SignalR updates), personal health follow-up card with one-click symptom check-ins (`تحسّن` / `مستمر` / `تغيّر`) and comparable exam deltas, and extended **الإعدادات** with opt-in proactive voice, browser notification permission handling with graceful denial degradation, privacy preview toggle, and explicit LAN/browser-active operational disclaimer.

---

## 3. G6 Acceptance Matrix

| # | Acceptance Requirement | Automated Verification | Status |
|---|---|---|---|
| 1 | Reminder CRUD & recurring schedules (`once`, `daily`, `weekly`, `custom`) | `tests/MediCareAI.Tests`, `p25_reminders_followup_smoke.py`, `e2e_playwright.py` | **PASS** |
| 2 | Due-time correctness & timezone conversion (`Asia/Aden`, `Asia/Riyadh`, `+03:00`, `America/New_York` DST gap) | `tests/MediCareAI.Tests` (deterministic `FakeClock`), `p25_reminders_followup_smoke.py` | **PASS** |
| 3 | Persistence after server restart & additive SQLite migration | `tests/MediCareAI.Tests`, `p25_reminders_followup_smoke.py` (pre-P25 DB + restart), R05 SQLite compat | **PASS** |
| 4 | No duplicate announcements across refresh, reconnect, or concurrent tabs | Atomic server `POST /api/v1/reminders/due/claim` in `MediCareAI.Tests`, `p25_reminders_followup_smoke.py` & Chromium reload E2E | **PASS** |
| 5 | Two-user isolation through REST APIs & SignalR realtime channels | `p25_reminders_followup_smoke.py` (`patient1` vs `patient2` REST + live SignalR WSS) | **PASS** |
| 6 | Voice-based reminder creation, clarification & confirmation | `wwwroot.test.mjs` (`reminderVoiceCommands.js`) & Chromium E2E (`ذكرني بقياس الحرارة بعد ساعة` -> `هل أؤكد` -> `نعم` -> `201`) | **PASS** |
| 7 | Snooze, dismissal, completion, enable/disable & deletion | `tests/MediCareAI.Tests`, `p25_reminders_followup_smoke.py`, `e2e_playwright.py` | **PASS** |
| 8 | Historical symptom corrections respected in follow-up & AI context | `p25_reminders_followup_smoke.py` (`صداع` check-in `improved` reflected in `/health-followup` & `/assistant/voice`) | **PASS** |
| 9 | Reminder priority during conversation, active exam & emergency | `wwwroot.test.mjs` (`canAnnounceProactiveReminders`), `e2e_playwright.py` | **PASS** |
| 10 | Emergency precedence including G0 regressions (`صعوبة في التنفس`, `النبض وليس الحرارة`) | Shared `safety_intent_fixtures.json` in `wwwroot.test.mjs`, `MediCareAI.Tests`, `p25_reminders_followup_smoke.py`, `e2e_playwright.py` | **PASS** |
| 11 | Browser permission denial & graceful degradation + default hidden preview | `wwwroot.test.mjs` & `e2e_playwright.py` (mocked denied permission -> graceful Arabic alert, 0 crashes) | **PASS** |
| 12 | Responsive Arabic RTL desktop (`1280×860`) & mobile (`390×844`) dashboard | `e2e_playwright.py` (zero horizontal overflow, mobile exam services `< 540px`, screenshots captured in CI artifact) | **PASS** |

---

## 4. Screenshots & CI Verification

- **Playwright CI Screenshots (uploaded in `r04-wwwroot-ui-screenshots` GitHub Actions artifact):**
  - `p25-dashboard-desktop.png` (Arabic RTL personal health dashboard showing hero with active/due reminder summary `التذكيرات النشطة: 2 (1 مستحق)`, exam services, due reminder banner, personal reminders, follow-up section, and latest confirmed results)
  - `p25-dashboard-mobile.png` (`390×844` responsive mobile dashboard with zero horizontal overflow and exam services above the fold)
  - `p25-settings-reminders-desktop.png` (privacy-by-default reminder & notification preferences with graceful permission-denied state and honest LAN-only operational disclaimer)
- **Verified Code Commit:** `0a6603de90da7914c766238477c7a430d0b65223` (**3/3 GitHub Actions workflows green**):
  - **Backend CI (`pull_request`):** [Run #52104360256](https://github.com/zeiadalhazmy/MediCareAI/actions/runs/52104360256) — **success** (17/17 steps incl. Clean Architecture check, Release build `0 warnings`, `wwwroot.test.mjs` `59/59`, `tests/MediCareAI.Tests` deterministic clock/DST/SQLite suite, `p25_reminders_followup_smoke.py` incl. live SignalR WSS two-user isolation, `p24`/`p23`/`p20`/`p18`/`p17`/`p16` smokes, R05 SQLite compatibility from R01, P09-A HTTPS/WSS/MQTT TLS/RBAC, and Chromium Playwright E2E)
  - **Backend CI (`push`):** [Run #52104354416](https://github.com/zeiadalhazmy/MediCareAI/actions/runs/52104354416) — **success**
  - **P13 prototype UX (`pull_request`):** [Run #52104360193](https://github.com/zeiadalhazmy/MediCareAI/actions/runs/52104360193) — **success**

---

## 5. Operational Limits & Pending Physical Field Validation

- **Operational limit (explicitly documented in UI & settings):** Browser notifications and in-app reminders operate only while the local LAN ASP.NET Core server is running and the user's browser tab is open; no external push gateway, cloud notification service, or offline delivery is promised or used.
- **No medical/medication fabrication:** Yaraani never invents medication doses, drug schedules, or clinical treatment plans, and never presents experimental sensor deltas as clinical diagnosis or improvement.
- **Pending physical field validation (requires owner + physical devices):** Live microphone/speaker testing of voice reminder creation and post-greeting proactive reminder narration with real SILMA TTS + Faster-Whisper STT + physical ESP32 hardware. Firmware, `DeviceSecrets.h`, TLS certificates, local databases, and speech models were not modified.
