# Yaraani — P22-R01 Independent Product Experience Audit Closure Report

- **Product Identity:** يرعاني — نرعاك بين أهلك (`Yaraani` / internal codebase `MediCareAI`)
- **Branch:** `feature/interactive-robot`
- **Base SHA:** `066701a55a0ffb18fc14f2403c043ab099396542`
- **Draft PR:** `#14` (open, unmerged)
- **Scope:** Closure of all three confirmed functional and UX findings (`FIX-01`, `FIX-02`, `FIX-03`) raised by the independent P22 audit — without changing Clean Architecture, speech worker engines, Groq provider, ESP32 firmware, GPIO wiring, `DeviceSecrets.h`, TLS certificates, or existing SQLite data.

---

## 1. Root Causes & Implemented Fixes

### FIX-01 — Unified Scoped Exam Voice Lifecycle
- **Root Cause:** Clicking `start-scoped-exam` from Home switched directly to `state.mobileTab = 'voice'` and invoked `handleStartSession({ scope })` without running `autoInitializeVoiceExperience()`, without suspending the microphone before guidance/creation, without skipping the welcome greeting, and without a duplicate-launch guard. Because navigating away from the Robot tab intentionally stopped `voiceAssistantActive`, launching a scoped exam from Home left voice inactive and risked silently consuming step guidance or overlapping with greetings.
- **Fix (`src/MediCareAI.Api/wwwroot/js/app.js`):**
  - Introduced a single unified `launchScopedProductExam(rawScope, { fromUserGesture, opEpoch })` lifecycle used by Home scoped buttons (`full`, `temperature`, `pulse` for Pulse/SpO2), Exam quickbar buttons, Robot screen `start-session`, and voice exam commands (`startProductExamFlow`).
  - Added synchronous `examStartInFlight` + `state.busyAction` duplicate-launch protection so rapid double-clicks never create duplicate sessions.
  - Engages `state.examVoiceCyclePhase = 'starting'` and `syncExamMicSuspension(true)` **before** voice initialization, session creation, or exam intro speech.
  - Invokes `autoInitializeVoiceExperience(opEpoch, { fromUserGesture, skipGreeting: true })` automatically when allowed, strictly respecting explicit user stop (`voiceUserStopped`), mute (`voiceAssistantMuted`), one-time privacy consent (`voiceConsentModalOpen`), and browser microphone permissions.
  - Bounded `cloudSpeech.js` `prepare(timeoutMs = 250)` so a browser autoplay-blocked `AudioContext.resume()` Promise (which never settles without a user gesture after page reload in Chromium/Safari) can never permanently deadlock `voiceInitInFlight` and block subsequent scoped-exam or voice activation clicks; also aborts background voice init if the user leaves the Robot tab mid-flight.
  - Suppresses the welcome greeting (`skipGreeting` / active or starting exam) so exam intro and step guidance never collide with or duplicate session greetings.
  - When audio cannot run (explicitly stopped, muted, consent pending, mic denied, or TTS unavailable), writes step guidance to both `#product-guided-progress` and `#product-spoken-caption` so clear visual instructions remain available.
  - Preserves automatic listening recovery once authoritative result narration ends (`finishVoiceSpeakingCycle` -> `syncExamMicSuspension(false)` -> `scheduleVoiceAutoResume`).

### FIX-02 — Authoritative Latest Confirmed Examination
- **Root Cause:** `app.js` derived Home's latest results card from `state.lastCompletedSnapshot` with a fallback to `state.selectedSessionDetails.snapshot`, and `handleEndSession('cancelled')` cleared `state.lastCompletedSnapshot = null`. As a result, selecting an old session in History altered Home, cancelling a new exam wiped prior valid results, page reload lost results when the newest session was active/cancelled/empty, and load errors were indistinguishable from empty history.
- **Fix (`src/MediCareAI.Api/wwwroot/js/examNarration.js`, `src/MediCareAI.Api/wwwroot/js/app.js`, `src/MediCareAI.Api/wwwroot/js/productExperience.js`):**
  - Added pure authoritative helpers in `examNarration.js`:
    - `validateConfirmedCompletedSnapshot(snapshot, expectedDeviceId, expectedSession)` — enforces strict `deviceId`, `sessionId`, `sessionStatus === 'completed'`, finite `endedAtUtc`, and `confirmed_stable` metrics (rejecting `active`, `cancelled`, wrong-device, missing-timestamp, or unconfirmed `single_reading` snapshots).
    - `getCompletedSessionCandidates(sessions, deviceId, maxCandidates = 6)` — filters completed sessions for the selected device sorted newest-first by `endedAtUtc`, bounded to prevent unbounded API fan-out.
    - `resolveLatestConfirmedExam(deviceId, sessions, fetchSnapshot, { maxCandidates, isStale })` — scans bounded candidates via existing `GET /api/v1/simulation/sessions/{id}/snapshot`, aborts cleanly on stale races (device switch / logout), and explicitly distinguishes `'ready'`, `'empty'`, `'error'`, and `'stale'` (rethrowing `401` for auth expiry).
  - Added dedicated, History-independent state (`state.latestConfirmedExam`, `state.latestConfirmedExamStatus`, `state.latestConfirmedExamError`) guarded by `latestConfirmedLoadSeq` + `authEpoch` + `selectedDeviceId`.
  - Reloads authoritatively on login, page reload, `resyncAll`, device switch, and SignalR `SessionChanged (completed)`; updates immediately on local exam completion only when confirmed-stable and newer; **never** clears on History selection, new exam start, or exam cancellation.
  - Updated `productHome()` to distinguish confirmed results, loading, honest empty state, and explicit load-error alert (`.product-home-latest-error` with `role="alert"` and `إعادة المحاولة`).

### FIX-03 — Mobile UX Polish & Device Unavailability Clarity
- **Root Cause:** On `390×844` mobile, a tall Hero plus 3 vertically stacked latest-result cards pushed the entire «خدمات الفحص والمتابعة» grid below the fold; Pulse and SpO2 cards did not make their shared `MAX30100` finger sensor and single measurement cycle obvious; and selecting an exam when the device was offline/inactive gave no explicit inline explanation on Home.
- **Fix (`src/MediCareAI.Api/wwwroot/js/productExperience.js`, `src/MediCareAI.Api/wwwroot/css/product.css`, `src/MediCareAI.Api/wwwroot/js/app.js`):**
  - Compacted mobile Hero spacing and placed **خدمات الفحص والمتابعة** immediately after Hero (above the compact 3-column latest-results strip), making all 4 exam services immediately reachable above the fold on `390×844` (and visible starting in the initial viewport on `320×568`).
  - Clarified on both «قياس نبض القلب» and «قياس تشبع الأكسجين» cards (and Exam quickbar) that both measurements share the same finger sensor and measurement cycle (`حساس ودورة قياس مشتركة (النبض + الأكسجين)`).
  - Kept Home exam buttons actionable when the device is offline/inactive with subtle dashed offline indicators (`يتطلب اتصال الجهاز`) and an explicit inline alert (`#home-exam-notice`, `role="alert"`) with quick `تحديث الحالة` and `فحص الإعدادات` actions whenever selected while unavailable (without creating any session).
  - Preserved the P22 3D robot character, studio lighting, GPU caps, and visual identity untouched.

---

## 2. Modified Files

| File | Summary |
|---|---|
| `src/MediCareAI.Api/wwwroot/js/examNarration.js` | Added `validateConfirmedCompletedSnapshot`, `getCompletedSessionCandidates`, and bounded `resolveLatestConfirmedExam`. |
| `src/MediCareAI.Api/wwwroot/js/app.js` | Unified `launchScopedProductExam` + `autoInitializeVoiceExperience({ skipGreeting })` + visual fallback; added History-independent `latestConfirmedExam` state + `latestConfirmedLoadSeq` race protection + offline notice state. |
| `src/MediCareAI.Api/wwwroot/js/productExperience.js` | Updated `productHome()` with services-first layout, shared Pulse+SpO2 sensor cycle copy, explicit empty vs error latest-results states, and actionable `#home-exam-notice`. |
| `src/MediCareAI.Api/wwwroot/css/product.css` | Compact mobile Home hero, 3-column mobile latest-results strip, offline notice/tag styles, and error card styling. |
| `src/MediCareAI.Api/wwwroot/js/cloudSpeech.js` | Bounded `prepare(timeoutMs = 250)` so autoplay-blocked `AudioContext.resume()` never hangs `voiceInitInFlight` permanently after reload. |
| `tests/wwwroot/wwwroot.test.mjs` | Added 3 comprehensive P22-R01 unit test suites (`53/53` tests passing). |
| `tests/wwwroot/e2e_playwright.py` | Added live Playwright E2E coverage for FIX-01 (scoped full/temperature/pulse/oxygen launches from Home, duplicate-click guard, voice lifecycle, mic suspension/recovery, explicit stop + visual fallback), FIX-02 (History isolation, cancel preservation, per-device isolation, full reload recovery, snapshot 503 error vs empty + retry), and FIX-03 (offline notice + mobile `390×844` above-the-fold service accessibility & shared-sensor copy). |
| `docs/screenshots/p22/after_03_home_1280.png`, `docs/screenshots/p22/after_home_390.png` | Refreshed desktop and mobile Home visual evidence after P22-R01. |

---

## 3. Verification Results (Automated vs. Physical)

### Automated Software & Browser Verification
- **Clean Architecture Boundary Check:** `python scripts/check_architecture.py` — **PASS** (`Domain -> Application -> Infrastructure -> Api`).
- **Release Build:** `dotnet build MediCareAI.slnx -c Release` — **PASS** (`0 Warnings, 0 Errors`).
- **JavaScript Unit & Security Tests:** `node --test tests/wwwroot/wwwroot.test.mjs` — **PASS (`53/53`)**.
- **Local Backend Integration Smoke Suites (Release `MediCareAI.Api.dll`):**
  - `scripts/p16_exam_smoke.py` — **PASS**
  - `scripts/p17_journey_smoke.py` — **PASS**
  - `scripts/p18_speech_quality_smoke.py` — **PASS**
  - `scripts/p20_validation_smoke.py` — **PASS**
- **5-Viewport Visual Audit (`320`, `390`, `768`, `1280`, `1920`):** `0` horizontal overflows across all 30 screen×viewport pairs; visually verified refreshed `390×844` and `320×568` mobile Home screenshots confirm all exam services are immediately accessible without scrolling past large stacked cards.
- **GitHub Actions CI (Full Backend CI + Live Playwright Desktop/Tablet/Mobile E2E + Firmware Tests):** Verified on pushed P22-R01 commit (run links recorded in Draft PR `#14` and delivery summary).

### Pending Physical Hardware & Human Acceptance (Not Yet Executed by User)
1. Live physical test on the ESP32 kit (`MLX90614`, `MAX30100`, `HW-511`) launching `قياس الحرارة`, `قياس نبض القلب`, `قياس تشبع الأكسجين`, and `بدء فحص شامل` directly from Home with real SILMA TTS + Faster-Whisper STT on RTX A3000.
2. Physical verification on the user's real smartphone over LAN HTTPS confirming above-the-fold touch access on Home, shared Pulse/SpO2 sensor messaging, and offline-device notice clarity when ESP32 is powered off.
3. Physical verification of browser microphone permission prompts and explicit mute/stop preservation during a real multi-turn conversation + scoped exam session.
