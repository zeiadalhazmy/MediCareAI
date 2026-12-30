# P17 — Yaraani Intelligent Health Journey — Verification & Delivery Report

- **Product Identity:** **يرعاني** (`Yaraani`) — **نرعاك بين أهلك** (internal repository & technical identifiers preserved as `MediCareAI`)
- **Repository:** `zeiadalhazmy/MediCareAI`
- **Branch:** `feature/interactive-robot` (Draft PR `#14` — **kept unmerged**)
- **Baseline Checkpoint:** `20eeef5f4d5fb1bd7ce96cdb89be2597ef7e9ced` (P16 verified baseline)
- **Preserved Local Assets (Untouched):** `firmware/esp32/MediCareAI/DeviceSecrets.h`, TLS certificates, `BuzzerEnabled = true`, local speech models on `D:\IoT Project\MediCareAI-Speech`, user SQLite databases (all automated tests run strictly on isolated temporary DBs)

---

## 1. Confirmed Root Causes & Implemented Fixes

All 8 defects identified during the independent code audit were verified in source and fixed cleanly without adding frameworks, duplicating state, or altering ESP32 wiring/firmware/speech engines:

| # | Defect Confirmed in Baseline (`20eeef5f`) | Root Cause | Implemented Fix |
|---|---|---|---|
| **1** | Render path swallowed exam guidance cues | `updateProductRobot()` in `app.js` called `examGuidance.evaluate(...)` and discarded its return value; `render()` ran before `maybeTriggerExamGuidance()` in `onReadingReceived`, consuming readings before voice could speak them. | Removed `examGuidance.evaluate(...)` from `updateProductRobot()` completely (now pure read-only `examGuidance.progress()`). Consolidated evaluation into a single authoritative `processExamOrchestration()` invoked strictly from domain/transport events (`onReadingReceived` before `render()`, `onDeviceChanged`, `onSessionChanged`, exam start, instruction TTS end, timer tick). Protected by a static + behavioral regression test in `wwwroot.test.mjs`. |
| **2** | Natural Arabic/Yemeni intents missed while negations & questions misfired | `voiceCommands.js` only matched formal verb+noun patterns (`ابدأ الفحص`) and lacked negation, question, or robot-echo guards, causing `"لا أريد أن أبدأ الفحص"` and `"هل أبدأ الفحص؟"` to match `start_exam`. | Rewrote `voiceCommands.js` with deterministic Arabic/Yemeni intent classification: explicit full-exam (`فحص`, `اشتي أفحص`, `أبغى أفحص`, `اعمل لي فحص`, `ابدأ الفحص`, `خلينا نفحص`), single-metric scopes (`temperature` / `pulse`), contextual short affirmatives (`نعم`, `أيوه`, `تمام`) gated strictly on an active offer (`isExamOfferText`), strict negation/question rejection, and robot self-echo filtering (`isLikelyRobotEcho`). |
| **3** | Redundant confirmation for explicit voice exam start | `app.js` wrapped every `cmd.type === 'start_exam'` in `voiceConfirm.request(...)`. | Explicit exam requests in product mode start directly via `startProductExamFlow(scope)` without redundant confirmation; management/legacy view confirmation behavior remains preserved. |
| **4** | Mic suspension covered only steps 1–2 & Robot tab visibility | `shouldSuspendMicForExam` in `app.js` gated on `visible && isAcquiringMeasurement`, lifting suspension during presence, result narration, tab switches, or WSS reconnects. | Introduced full-cycle `examVoiceCyclePhase` (`starting` → `guiding` → `finishing` → `narrating_results`) engaging `MIC_SUSPEND_REASONS.EXAM_MEASUREMENT` **before** speaking `"بالتأكيد، لنبدأ الفحص. سأرشدك خطوة بخطوة."` and releasing it **only** after result narration completes (or on cancel/timeout/disconnect/emergency/logout). Preserved across tab navigation and WSS reconnects while never overriding `USER_MUTE`, `USER_STOP`, `LOGOUT`, or `PERMISSION_REVOKED`. |
| **5** | Exam completion stopped at a static prompt without finishing or narrating results | `guidedExam.js` ended at `complete` without calling server `finish`, fetching the authoritative snapshot, narrating results, or resuming listening. | Added idempotent `completeExamAndNarrateResults()` (guarded per `sessionId` so `POST /finish` executes once), server `ExamResultSnapshot` fetch, new deterministic `examNarration.js` (exact values + units + surface-temp distinction + brief educational guidance + pre-exam symptom follow-up), automatic summary exam linking (`linkExamId`), and automatic listening recovery after narration TTS ends. |
| **6** | Stability mismatch (`single_reading` vs `confirmed_stable`) | `ExamResultSnapshotEvaluator.Build()` fell back to `singleTemp`/`singleHr`/`singleSpo2` without surfacing explicit stability status, allowing an unconfirmed single reading to look complete. | Extended `ExamResultSnapshot` (`Entities.cs`, `ValidationRules.cs`) with backward-compatible `HasConfirmedStableMeasurement`, `StabilityStatus` (`confirmed_stable` / `partial_stable` / `unconfirmed` / `empty`), and `ConfirmedFields`. Updated `GroqAiProvider.cs` and `examNarration.js` so single unconfirmed readings are never announced as confirmed completed exam results. |
| **7** | `/ws/voice` processed `utterance_text` and late STT while mic suspended | `VoiceWebSocketEndpoint.cs` did not check `micSuspended` in `utterance_text`, did not cancel active conversational turns on `suspend_mic`, and did not re-check `micSuspended` after async STT completed. | Thread-safe `micSuspended` guard under `stateLock`: `suspend_mic` clears `pcmBuffer`, cancels active STT and active conversational turns (while preserving `speak_local` TTS); `utterance_text`, binary PCM, `speech_end`, and late STT/LLM completions are dropped cleanly whenever `micSuspended` is true. |
| **8** | Unrelated historical sessions leaked into fresh health conversations | `voiceContextSession()` automatically fell back to the latest completed session for the selected device, and `isMeasurementQuery()` matched the bare word `فحص`. | Scoped `voiceContextSession()` in product mode to the active session or `conversationExamSessionId` (the exam run during this conversation), tightening `isMeasurementQuery()` to explicit results/readings inquiries only. Also fixed `onSessionChanged` and `handleStartSession` so starting an exam preserves pre-exam symptom history (`ephemeralVoiceHistory`) instead of wiping it. |

### Additional Polish Confirmed via Visual Inspection & CI
- **Instruction-Speaking Gate (`guidedExam.js`):** Added `setInstructionSpeaking(bool, nowMs)` so multiple readings arriving while Yaraani is speaking a step instruction never skip or prematurely advance that step.
- **Per-Chunk Browser Fallback Captions (`voice.js`):** Emitted `callbacks.onSegmentStart(chunkIndex, chunk)` during browser fallback TTS so multi-sentence replies display synchronized per-chunk captions without overflowing `.product-subtitle`.
- **Just-Completed Result Card Label (`app.js`):** Distinguished just-completed exam results (`نتائج الفحص` — `قياسات مثبتة من الجلسة الحالية`) from older historical records (`نتائج فحص سابق` — `سجل تاريخي — ليست قراءة حالية`).
- **Reduced-Motion RAF Resume (`robotScene.js`):** Hardened `setVisible(true)` to call `resume()` when `!raf && !reduced.matches`, ensuring continuous WebGL animation resumes deterministically after toggling `prefers-reduced-motion` off.

---

## 2. Changed & Added Files

### Backend (.NET 10 — Clean Architecture Preserved)
- `src/MediCareAI.Domain/ProductIdentity.cs` — exact approved P17 Arabic greeting & exam-start phrase constants.
- `src/MediCareAI.Domain/Entities.cs` — backward-compatible `HasConfirmedStableMeasurement`, `StabilityStatus`, `ConfirmedFields` on `ExamResultSnapshot`.
- `src/MediCareAI.Domain/ValidationRules.cs` — deterministic computation of `StabilityStatus` & `ConfirmedFields` in `ExamResultSnapshotEvaluator.Build`.
- `src/MediCareAI.Infrastructure/Ai/GroqAiProvider.cs` — P17 conversational health journey system prompt (Yemeni symptom understanding, one follow-up per turn, natural exam suggestion without forcing exams, post-exam symptom linkage, priority for urgent symptoms) and `stabilityStatus` metadata in context block.
- `src/MediCareAI.Api/VoiceWebSocketEndpoint.cs` — full server-side `micSuspended` isolation (`utterance_text`, `speech_end`, binary PCM, late STT/conversation cancellation, `speak_local` preservation) and `linkExamId` summary linkage.

### Frontend (Vanilla HTML5 / CSS3 / ES Modules — Zero Frameworks/CDNs)
- `src/MediCareAI.Api/wwwroot/js/identity.js` — exact P17 welcome greeting & exam-start phrase.
- `src/MediCareAI.Api/wwwroot/js/voiceCommands.js` — deterministic Arabic/Yemeni intent classifier, targeted single-metric scopes, contextual offer detection, negation/question/self-echo guards.
- `src/MediCareAI.Api/wwwroot/js/guidedExam.js` — single-source-of-truth guided exam controller with `scope` (`full` / `temperature` / `pulse`), `setInstructionSpeaking()` mid-TTS gate, and `isExamCycleActive`.
- `src/MediCareAI.Api/wwwroot/js/examNarration.js` *(new)* — pure deterministic Arabic authoritative snapshot narrator & pre-exam symptom context extractor.
- `src/MediCareAI.Api/wwwroot/js/app.js` — unified `processExamOrchestration()`, idempotent `completeExamAndNarrateResults()`, direct `startProductExamFlow()`, full-cycle mic isolation across tab switches & WSS reconnects, zero historical leakage, and pre-exam symptom continuity.
- `src/MediCareAI.Api/wwwroot/js/voice.js` — `onSegmentStart` emission per chunk for synchronized captions in browser TTS fallback.
- `src/MediCareAI.Api/wwwroot/js/robotScene.js` — deterministic WebGL RAF resume on `setVisible(true)` after reduced-motion exit.

### Automated Tests & CI
- `tests/wwwroot/wwwroot.test.mjs` — 4 new P17 test suites (39/39 passing total).
- `scripts/voice_ws_smoke.py` — expanded step `4b` verifying `utterance_text` rejection + `speak_local` continuity during `suspend_mic`.
- `scripts/p17_journey_smoke.py` *(new)* — live end-to-end HTTP + `/ws/voice` + Groq SSE mock + SQLite integration verification.
- `tests/wwwroot/e2e_playwright.py` — full Chromium WebGL P17 health journey E2E (greeting, negation rejection, direct `"فحص"` start, full-cycle mic suspension, mid-speech reading gating, auto-finish, authoritative snapshot narration, auto-resume, and P17 screenshots).
- `.github/workflows/ci.yml` — added `scripts/p17_journey_smoke.py` to `Backend CI`.

---

## 3. Verification Matrix (Honest Distinction by Test Layer)

| Test Layer | Scope Verified | Evidence / Result |
|---|---|---|
| **Unit & Static Invariant Tests** (`node --test tests/wwwroot/wwwroot.test.mjs`) | 39/39 tests: Arabic/Yemeni intents, negation/question/echo rejection, single-metric scopes (`temperature`/`pulse`), static guarantee that `updateProductRobot()` never calls `examGuidance.evaluate()`, mid-TTS reading non-skipping, `confirmed_stable` vs `single_reading` narration, pre-exam symptom extraction, WSS `suspend_mic` preservation across reconnect, `micSuspension` sticky user controls (`USER_MUTE`/`USER_STOP`/`LOGOUT`/`PERMISSION_REVOKED`). | **PASS (39/39, ~0.41s)** |
| **Live Backend + `/ws/voice` + Groq-Mock + SQLite Integration** (`scripts/p17_journey_smoke.py`, `scripts/p16_exam_smoke.py`, `scripts/groq_mock_smoke.py`, `scripts/voice_ws_smoke.py`, `scripts/conversation_memory_smoke.py`) | Real compiled `MediCareAI.Api.dll` + real SQLite + loopback Groq SSE mock: single-reading `stabilityStatus='unconfirmed'`, fresh symptom chat zero historical leakage, `suspend_mic` dropping PCM/`speech_end`/`utterance_text` while `speak_local` runs, `confirmed_stable` snapshot accuracy, post-exam symptom history continuity, Groq 503 graceful recovery, structured summary linked to exact exam ID & symptoms with cross-user 404 isolation. | **PASS (all suites)** |
| **Real-Browser Chromium WebGL E2E** (`tests/wwwroot/e2e_playwright.py` over HTTPS/WSS + SignalR) | Real Chromium rendering `yaraani-character.glb` over HTTPS/WSS (`FakeSpeechRecognition` / `FakeSpeechSynthesis` browser hooks): one-time P17 opening greeting, negation rejected as conversation, direct `"فحص"` start without confirmation, immediate full-cycle mic suspension before Step 1, mid-speech presence readings not skipping Step 1, full Presence → Temp → Pulse auto-finish once, exact authoritative snapshot narration (`36.7 °C`, `76 bpm`, `98%`), current result card display, automatic listening recovery after narration, emergency escape & cancel, desktop/tablet/mobile zero-overflow layouts, reduced-motion RAF stop & resume, GLB fallback. | **PASS (Backend CI)** |
| **Full Regression & Platform Gates** (`Backend CI`) | Clean Architecture boundaries, `.NET 10 Release` build & standalone `dotnet publish`, ESP32 C++ unit & TLS IPv4 SAN tests (no `setInsecure()`), MQTT & MQTT TLS 8883, Device sync & idempotency across restart, R05 SQLite backward compatibility from R01 (`0558fa9b`), HTTPS/WSS/RBAC/CSRF/CSWSH security suite. | **PASS (17/17 steps)** |
| **Physical Hardware & Acoustic Field Testing** | Live ESP32 + MLX90614 + MAX30100 + HW-511 + LEDs/Buzzer + real microphone/speaker room acoustics + live Groq API + local RTX A3000 Faster-Whisper & SILMA TTS worker. | **PENDING OWNER FIELD TEST** (must not be conflated with mocked/automated runs) |

---

## 4. Latency Notes

- **Important Honesty Note:** P17 intentionally preserved the approved local speech pipeline (Faster-Whisper `large-v3-turbo-ct2` int8_float16 + SILMA TTS FP16 VRAM-ref `nfe=12` + Silero VAD + Groq SSE streaming) unchanged from P14/P16. No new live RTX A3000 speech-worker latency benchmark was executed during this P17 pass; therefore, no fabricated before/after acoustic latency figures are reported here.
- **Architectural Latency Preservation:**
  - All examination step instructions (`exam_intro`, `presence`, `temperature`, `pulse`, reminders, timeouts, disconnect notices) remain **100% deterministic local cacheable Arabic strings** — **zero Groq calls** are made during sensor readings, heartbeats, or step transitions.
  - Conversational replies retain P13-09/P14 Groq SSE streaming with `firstMaxSegmentChars: 64` incremental speech segmentation and gapless Web Audio scheduling.

---

## 5. Visual Verification (Playwright Real Chromium Screenshots)

Captured in CI (`r04-wwwroot-ui-screenshots` artifact) and visually inspected:
1. **`p17-greeting-desktop.png`** — Yaraani 3D GLB smiling & waving on login/open with the exact approved P17 Arabic greeting (`مرحبًا بك، أنا يرعاني، رفيقك الصحي الذكي. هل ترغب في إجراء فحص صحي، أم لديك مشكلة صحية تود الحديث عنها؟`), RTL layout, zero clutter.
2. **`p17-conversation-desktop.png`** — Natural voice conversation without forcing or leaking an active/historical examination.
3. **`p17-exam-guidance-desktop.png`** — Active guided examination displaying `الخطوة 2 من 3 — جارٍ القياس، يرجى الثبات.`, amber suspension badge `الاستماع متوقف مؤقتًا أثناء القياس`, and always-accessible `إلغاء الفحص` and `طوارئ / مساعدة` safety controls.
4. **`p17-results-desktop.png`** — Post-auto-finish authoritative result card (`نتائج الفحص`: `36.7 °C`, `76 نبضة/د`, `98 %`, `قياسات مثبتة من الجلسة الحالية`) synchronized with spoken narration while mic stays suspended until narration finishes.

---

## 6. Remaining Limitations (Disclosed Honestly)

1. **Physical Acoustic & Sensor Acceptance Pending:** End-to-end real-room testing with the physical ESP32 sensors (MLX90614 + MAX30100 + HW-511), real Arabic/Yemeni voice input through Faster-Whisper, SILMA TTS playback through laptop/phone speakers, and live Groq API has not yet been executed by the owner on this P17 commit.
2. **Browser Speech Fallback Voice Quality:** When the local SILMA TTS worker is stopped/unavailable and Groq cloud speech consent is off, browsers without an installed Arabic female OS voice deliberately display text captions cleanly rather than silently falling back to an OS male voice.
3. **Browser Autoplay / Microphone Permission First Gesture:** Standard browser security policies require one initial user gesture (login submit or clicking «ابدأ المحادثة» once) when microphone permission is still in the `'prompt'` state or `AudioContext` is blocked by autoplay policy.
4. **Hardware & Clinical Scope:** Measurements remain experimental educational prototype readings (MLX90614 surface temperature is not core body temperature; MAX30100 optical pulse/SpO2 is uncalibrated). The system never provides clinical diagnoses, prescriptions, or guarantees of health.

---

## 7. Local Launch & Physical Field-Testing Checklist

### Start Local Speech Worker (RTX A3000 — Terminal 1)
```powershell
cd "D:\IoT Project\MediCareAI"
.\scripts\speech\start_speech_worker.ps1 -BaseDir "D:\IoT Project\MediCareAI-Speech" -Port 5109 -Device cuda -TtsEngine silma
```

### Start MediCareAI LAN Demo Server with Groq + Local Speech Worker (Terminal 2)
```powershell
cd "D:\IoT Project\MediCareAI"
if ([string]::IsNullOrWhiteSpace($env:GROQ_API_KEY)) {
    throw "GROQ_API_KEY is not set in this shell. Set `$env:GROQ_API_KEY first without printing it."
}
$env:MEDICARE_AI_PROVIDER = "Groq"
$env:MEDICARE_GROQ_MODEL = "openai/gpt-oss-20b"
$env:MEDICARE_GROQ_SPEECH_ENABLED = "false"
.\scripts\start_lan_demo.ps1 -ServerIp 192.168.8.111 -AllowedCidr 192.168.8.0/24 -SpeechWorkerUrl http://127.0.0.1:5109
```

### Physical Field-Testing Checklist for Owner
1. **Login & One-Time Greeting:** Open `https://<LAN_IP>:5443`, log in, verify Yaraani greets once with the exact P17 greeting in SILMA female voice and begins listening automatically (and does not repeat on heartbeats).
2. **Negative & Question Safety:** Say `"لا أريد أن أبدأ الفحص"` and `"هل أبدأ الفحص؟"` — verify no exam starts.
3. **Symptom → Contextual Offer → Exam → Post-Exam Continuity:** Say `"عندي صداع وأحس بسخونة"`, answer one follow-up, wait for Yaraani to offer an exam, reply `"أيوه"` — verify immediate start with `"بالتأكيد، لنبدأ الفحص. سأرشدك خطوة بخطوة."`.
4. **Full-Cycle Mic Isolation:** Speak or make background noise during presence, surface temperature, pulse/SpO2, and result narration — verify zero accidental interruptions or STT triggers while Yaraani's instructions play clearly.
5. **Auto-Finish & Snapshot Accuracy:** Complete measurements on physical sensors — verify session finishes automatically once, Yaraani speaks exact values/units matching the card, links back to your headache/fever symptoms, and automatically resumes listening after finishing speech.
6. **Single-Metric & Escape Paths:** Test `"أريد أقيس الحرارة"` (completes after temperature without forcing pulse), `"إلغاء الفحص"`, `"طوارئ / مساعدة"`, mute/stop, and saving/retrieving the conversation summary linked to the completed exam.
