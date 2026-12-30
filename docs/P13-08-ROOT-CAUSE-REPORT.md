# MediCareAI — P13-08: Product Experience Root-Cause Report

**Status:** Investigation & Architecture Review Complete (No product code modified)  
**Date:** 2026-12-23  
**Scope:** End-to-end root-cause analysis of all 12 field-test failures across Voice Architecture, Conversation Orchestration, Measurement Context, AI Behavior, ESP32 Sensor Pipeline, and Robot/Product UX.

---

## 1. Actual Repository State and HEAD

Verified directly against local workspace `D:\IoT Project\MediCareAI` and GitHub remote `zeiadalhazmy/MediCareAI`:

- **Branch:** `feature/interactive-robot` (base: `feature/groq-ai-integration`)
- **HEAD Commit SHA:** `6978cb281454ca6ebbc1e486efa5c331c52cc2a6` (`P13-07: retain interruption onset and keep guided examination progress visible`) — **matches expected checkpoint**.
- **Draft PR:** [#14 — P13 — Interactive Medical Robot Experience](https://github.com/zeiadalhazmy/MediCareAI/pull/14) (`OPEN`, `isDraft: true`, unmerged).
- **CI Status at HEAD (`6978cb28`):**
  - `push` run [51182232255](https://github.com/zeiadalhazmy/MediCareAI/actions/runs/51182232255): `success`
  - `pull_request` runs [51182245009](https://github.com/zeiadalhazmy/MediCareAI/actions/runs/51182245009) & [51182245034](https://github.com/zeiadalhazmy/MediCareAI/actions/runs/51182245034): `success`
- **Local Non-Destructive Verification Run (2026-12-23):**
  - `node --test tests/wwwroot/wwwroot.test.mjs`: **20/20 PASS** (`319.97 ms`)
  - `python scripts/check_architecture.py`: **PASS** (`Domain -> Application -> Infrastructure -> Api`)
- **Local Unstaged / Preserved State (untouched):**
  - `M firmware/esp32/MediCareAI/MediCareAI.ino`: single-line local hardware toggle `BuzzerEnabled = true` (line 28; preserved).
  - `firmware/esp32/MediCareAI/DeviceSecrets.h`: gitignored local ESP32 credentials (untouched, not read).
  - `?? src/MediCareAI.Api/Properties/launchSettings.json`: untracked local IDE file (untouched).
  - Certificates and `demo.db` in `%LOCALAPPDATA%\MediCareAI\lan-*`: untouched.

> **Why all 20 unit tests and CI passed despite 12 real field-test failures:** Existing automated tests mock `SpeechRecognition`, `speechSynthesis`, `AudioContext`, `GroqAiProvider`, `GroqSpeechProvider`, and `ESP32` telemetry with idealized happy-path payloads (e.g., synchronous `AudioContext.state === 'running'`, `objectDetected: true` on pulse ticks, single-chunk replies, deterministic mock AI responses). None exercise real browser audio policies, real Arabic OS voices, real Groq Orpheus terms/latency, sequential physical sensor separation, or post-exam conversational follow-ups.

---

## 2. Existing Architecture and Relevant Data Flows

### 2.1 Four-Layer Backend & Static Frontend Hosting
- **Domain (`src/MediCareAI.Domain`):** `Entities.cs`, `ValidationRules.cs` (`ReadingValidation`, `SessionContextEvaluator`, `DeviceConnectionRule`, `MeasurementIdRule`).
- **Application (`src/MediCareAI.Application`):** `Contracts.cs`, `TelemetryUseCases.cs`, `AssistantPolicy.cs`, `AssistantUseCases.cs`, `SpeechTextFormatter.cs`.
- **Infrastructure (`src/MediCareAI.Infrastructure`):** `SqliteSimulationStore*.cs`, `MqttSimulationBroker.cs`, `GroqAiProvider.cs`, `GroqSpeechProvider.cs`, `SimulationAiProviders.cs`, `NetworkSecurityConfig.cs`.
- **Api (`src/MediCareAI.Api`):** `Program.cs` (Minimal APIs, HTTPS/TLS, CSP, Cookie/Header RBAC), `AppAuth.cs`, `Realtime.cs` (SignalR `/hubs/simulation`), `MqttBrokerHostedService.cs`, and `wwwroot/` (Vanilla HTML5/CSS3/ES Modules + local `signalr.min.js` + local `three.module.min.js`).

### 2.2 End-to-End Measurement Data Flow

```mermaid
flowchart LR
  S["ESP32 Sensors<br/>HW-511 IR (GPIO 27)<br/>MLX90614 (I2C 100kHz)<br/>MAX30100 (I2C 100kHz)"] --> F["MediCareAI.ino + SensorQuality.h<br/>DebouncedObject (300/500ms)<br/>surfaceWindow (3/5, spread<=1.5)<br/>PulseWindow (3/5, bpm<=15, spo2<=4)<br/>ReportMs=1000ms"]
  F --> L["LanTransport.h<br/>HeartbeatMs=5000ms (HTTPS)<br/>PublishMs=2000ms (MQTT TLS 8883)<br/>Raw float surface -> JSON"]
  L --> M["MqttSimulationBroker.cs<br/>TryIngest -> SQLite readings + exam_readings<br/>RealtimeEventBus -> SignalR ReadingReceived"]
  M --> UI["app.js + guidedExam.js<br/>activeSession() + reliability.js<br/>#product-result (in-memory only!)"]
  M --> AI["AssistantUseCases.cs:158<br/>ONLY details.Readings[^1]<br/>+ ValidationRules.cs:65-113<br/>-> GroqAiProvider.cs:237-280"]
```

### 2.3 End-to-End Voice & Conversation Data Flow

```mermaid
flowchart TD
  Mic["Browser SpeechRecognition<br/>(continuous=false, interimResults=true)"] --> App["app.js<br/>handleVoiceAssistantTranscript()"]
  App -->|POST /api/v1/assistant/voice<br/>sessionId = activeSession()?.id ?? null| Backend["AssistantUseCases.VoiceAsync<br/>(transient, no DB write)"]
  Backend --> GroqLLM["Groq Chat Completions<br/>openai/gpt-oss-20b"]
  GroqLLM --> Formatter["SpeechTextFormatter.cs"]
  Formatter --> Speak["app.js: speakVoiceAssistant()"]
  Timer["1s Connectivity Timer + SignalR Events"] --> Guide["maybeTriggerExamGuidance()"] --> Speak
  Speak -->|allowCloud && consent && ctx.state==='running'| Cloud["cloudSpeech.js -> POST /api/v1/assistant/speech<br/>190-char chunks -> GroqSpeechProvider (Noura WAV)"]
  Cloud -->|Any error / ctx.state!=='running' / >7s| BrowserTTS["voice.js -> window.speechSynthesis<br/>220-char chunks, rate=0.95"]
  Speak -->|allowCloud=false (commands/confirm/policy)| BrowserTTS
  Speak --> BargeIn["bargeIn.js (getUserMedia + DelayNode 1.2s)<br/>Desktop Chrome/Edge 135+ only"]
```

---

## 3. Verified Root Causes (With File Paths & Line References)

### A. Voice Architecture (Defects #1, #2, #3)

1. **`AudioContext.resume()` Async Race Forces Immediate Fallback on Activation (`cloudSpeech.js:7-14, 34`; `app.js:825, 836`)**
   - `handleActivateVoiceAssistant()` (`app.js:825`) calls `cloudSpeech.prepare()`, which invokes `void context.resume().catch(() => {})` synchronously without awaiting.
   - On the very next line (`app.js:836`), `maybeGreetConnectedDevice()` → `speakVoiceAssistant()` → `cloudSpeech.speak()` checks `if (!ctx || ctx.state !== 'running')` (`cloudSpeech.js:34`).
   - Because `AudioContext.resume()` resolves asynchronously on a microtask/audio-thread tick, `ctx.state` is still `'suspended'`, causing **immediate silent fallback to browser TTS** on the greeting (reproduced empirically in §4).

2. **Groq Noura Disabled by Default & Unconfigured in LAN Script (`Program.cs:75-79`; `scripts/start_lan_demo.ps1:72-90`)**
   - `Program.cs:76` requires `MEDICARE_GROQ_SPEECH_ENABLED=true`; `start_lan_demo.ps1` does not set or prompt for it.
   - Even when enabled on the server, the UI hides Noura behind a second unchecked checkbox (`#cloud-speech-consent-toggle`, `app.js:98, 2288`) that resets on every page refresh or login.

3. **Silent Swallowing of Groq Orpheus Upstream Errors (`GroqSpeechProvider.cs:54, 61, 77-79`; `cloudSpeech.js:40-41, 64-68`)**
   - `GroqSpeechProvider.cs:61` maps **every** non-429 upstream HTTP status (including HTTP 400 `model_terms_required` for `canopylabs/orpheus-arabic-saudi`, 401, 403, 404) to `503` without reading or logging the response error body.
   - `Program.cs:365-371` returns a bare status code with zero `ILogger` diagnostics.
   - `cloudSpeech.js:40-41, 64-68` catches all failures silently and invokes `callbacks.onFallback(chunks.slice(index).join(' '))`, causing **mid-sentence voice switching** from Noura to browser TTS with no operator visibility.

4. **Chunk Fragmentation & Latency (`GroqSpeechProvider.cs:12, 50, 54`; `cloudSpeech.js:33, 45-61`; `voice.js:275, 306`)**
   - `GroqSpeechProvider.cs:12` enforces `MaxTextLength = 200` (matching Groq Orpheus's 200-char limit), forcing `cloudSpeech.js:33` to slice normal 220–400 char replies into 2–3 sequential HTTP WAV requests.
   - `cloudSpeech.js:53-58` plays chunk `i`, awaits `onended`, disconnects the `AudioBufferSourceNode`, and only then creates and starts chunk `i + 1` (no sample-accurate Web Audio `start(nextStartTime)` gapless scheduling). Each chunk is synthesized independently, breaking Arabic prosody/intonation across chunk boundaries and hitting the shared 24 req/min budget (`GroqSpeechProvider.cs:50`) after ~8–12 turns.
   - Browser fallback (`voice.js:306`) explicitly slows Arabic speech to `utterance.rate = 0.95` and plays 220-char chunks sequentially via `synth.speak()`, producing robotic inter-chunk pauses.

5. **Inconsistent Voice Gender & Provider Flip-Flopping (`app.js:330, 362, 627, 634, 641, 681, 701, 705, 711, 717, 723, 729, 803, 839, 2962`; `voice.js:54-55`)**
   - Even with Noura enabled and consented, `app.js` only sets `allowCloud: true` on greeting (`:330, 839`), non-offline guidance (`:362`), identity (`:729`), and Groq AI replies (`:803`). All command confirmations, exam start/finish/cancel feedback, and policy replies omit `allowCloud` (`false`) and drop to browser TTS — alternating voices within the same interaction.
   - In browser TTS (`voice.js:54-55`), male voices (`hamed`, `maged`) still receive `+10`, and on Windows Chrome only local SAPI5 Arabic voices (`Microsoft Naayf` / `Microsoft Hamed` — both male) are exposed because Edge's `Microsoft Zariyah Online (Natural)` is unavailable to Chrome.

6. **Hands-Free Listening Dies Silently & Misreports State (`app.js:564, 597-607, 2909-2914, 3123-3127`; `voice.js:190`)**
   - **Critical state bug (`app.js:597-607`):** Any `SpeechRecognition` error other than `no-speech` or `aborted` (e.g., transient `network`, `audio-capture`, or restart collision) sets `state.voiceAssistantActive = false` and calls `stopVoiceAssistantActivity('inactive')` (lines `600-603`), then **three lines later** line `606` overwrites `state.voiceAssistantStatus = 'ready'`! The UI shows `"جاهز"` while the assistant is actually deactivated and refuses to listen until the user clicks the button again.
   - **Dropped non-final transcripts (`app.js:564`):** `if (!productExperience && !submitted && latestTranscript.trim())` explicitly skips submitting `latestTranscript` on `onend` in `productExperience` mode! When mobile or desktop `SpeechRecognition` ends with interim text that never emitted `isFinal: true`, the user's spoken turn is silently lost.
   - **Tab navigation kills voice (`app.js:2909-2914`):** Clicking `"عرض الفحص"`, `"النتائج"`, or `"الرئيسية"` sets `state.voiceAssistantActive = false`, forcing manual reactivation upon return.
   - **Stream churn (`app.js:465, 766, 778`; `bargeIn.js:60-117`):** Every voice turn opens a fresh `getUserMedia` + `AudioContext` during thinking (`:766`), closes it in `finally` (`:778`), then immediately re-opens another `getUserMedia` + `AudioContext` during speaking (`:465`), then closes it again on `onEnd` (`:441`), then opens `SpeechRecognition` (`:396`) with `continuous = false` (`voice.js:190`). Rapid mic acquire/release cycles cause Android/Windows audio routing glitches, audible mic chimes, and `audio-capture` errors.

7. **Acoustic Barge-In Is Fragile & Non-Duplex (`bargeIn.js:3-11, 66-78, 86-111`; `app.js:485-495`)**
   - Buffered onset retention (`DelayNode(1.2s)` → `SpeechRecognition.start(audioTrack)`) is restricted to **desktop Chrome/Edge ≥ 135** (`bargeIn.js:3-9`); disabled on all mobile browsers, Safari, and Firefox.
   - `bargeIn.js:67, 75` requires `echoCancellation: { exact: true }` and aborts entirely if `getSettings().echoCancellation !== true`, silently disabling acoustic interruption.
   - Fixed RMS gate (`threshold = 0.055`, `sustainMs = 220`, `warmupMs = 350`, `bargeIn.js:11`) has no ambient calibration: quiet/normal voices fail to cross `0.055` under AEC attenuation, while speaker playback bleed can falsely trip it.
   - Without track handoff (mobile / non-135 browsers), `interruptVoiceReply(null)` (`app.js:494`) waits an extra `150ms` before starting STT, dropping the beginning of the interrupting sentence.

---

### B. Conversation Orchestration (Defect #4)

1. **No Unified Coordinator — Six Uncoordinated Speech Preemptors (`app.js:204, 330, 362, 400, 627, 803, 1000-1056`)**
   - `speakVoiceAssistant()` (`app.js:400`) blindly increments `voiceModeSeq`, aborts active STT (`:406`), and stops active TTS (`:407`) regardless of priority or owner.
   - Callers competing simultaneously: (1) `handleActivateVoiceAssistant`, (2) `startConnectivityTimer` every 1,000 ms (`:204`), (3) SignalR `onDeviceChanged` (`:1000-1002`), (4) SignalR `onSessionChanged` (`:1018`), (5) SignalR `onReadingReceived` (`:1055`), and (6) voice command/AI reply handlers (`:627-803`).
2. **Exam Start Race Truncates First Instruction (`app.js:622-627` vs `app.js:1018`)**
   - Confirming `"ابدأ الفحص"` runs `await handleStartSession()` (`:622`), which triggers SignalR `onSessionChanged` → `loadSessionContext().then(() => maybeTriggerExamGuidance())` (`:1018`, speaking step 1), while `:627` simultaneously calls `speakVoiceAssistant('تم بدء جلسة الفحص. سأرشدك خطوة بخطوة.')`. Whichever finishes second preempts and cuts off the other.
3. **15-Second Guidance Reminder Cuts Off Active Listening (`app.js:204, 344`; `guidedExam.js:64-67`)**
   - `app.js:344` reads: `(activeSttOp?.owner === 'voice-assistant' && (!productExperience || state.voiceInterimTranscript.trim()))`.
   - In `productExperience`, when the mic is actively listening and the user pauses before speaking (`voiceInterimTranscript === ''`), `startConnectivityTimer()` (`:204`) fires `maybeTriggerExamGuidance()` every second; at `cooldownMs = 15000`, `guidedExam.js:64` emits a reminder that **forcibly cancels the user's open microphone** (`app.js:406`) and speaks over them.
4. **Overloaded `'processing'` Status (`app.js:473, 749`)**
   - `speakVoiceAssistant()` sets `state.voiceAssistantStatus = 'processing'` while fetching cloud TTS WAV (`:473`), identical to LLM thinking (`:749`), causing the robot to switch to `"أفكر"` / furrowed-brow thinking pose between AI response arrival and audio playback.

---

### C. Measurement Context (Defect #5)

This defect is caused by **five compounding bugs** along the ESP32 → AI path:

1. **Completed Exams Send `sessionId: null` (`app.js:771-776`)**
   ```js
   response = await api.sendVoiceConversation({
     sessionId: activeSession()?.id ?? null,
     ...
   });
   ```
   `activeSession()` (`app.js:220-222`) only matches `status === 'active'`. The instant an exam is finished (`status === 'completed'`), `activeSession()` returns `null`. Even though the UI displays the completed session's readings (or the user asks "ما هي نتائجي؟"), the frontend sends `sessionId: null`, and `GroqAiProvider.cs:248` tells the LLM: *"No examination session is selected. Give general educational guidance; do not imply an examination has occurred."*

2. **Backend Reads Only the Single Final Telemetry Tick `details.Readings[^1]` (`AssistantUseCases.cs:158`; `ValidationRules.cs:67`; `GroqAiProvider.cs:241, 257-277`)**
   - `guidedExam.js` captures measurements **sequentially**:
     - Step 2 captures `temperatureC` (while finger is NOT on MAX30100 → `heartRateBpm: null, spo2Percent: null`).
     - Step 3 captures `heartRateBpm` & `spo2Percent` (while target is NO LONGER in front of IR/MLX90614 → `temperatureC: null, objectDetected: false`).
     - After Step 3 finishes, the user lifts their finger to speak to the robot, and ESP32 keeps publishing frames every 2 seconds with `temperatureC: null, heartRateBpm: null, spo2Percent: null, objectDetected: false`.
   - Meanwhile, `#product-result` (`app.js:2773-2779`) displays the **in-memory** `guidedExam.progress().results` object containing all three completed readings, while the backend only looks at `details.Readings[^1]` (which now has `null` vitals!) and reports `"missingFields: temperatureC, heartRateBpm, spo2Percent"` to Groq!

3. **Binary IR `objectDetected == false` Invalidates Separate Finger Pulse Readings (`ValidationRules.cs:89-95`)**
   ```csharp
   var noObject = latest.ObjectDetected == false;
   if (latest.HeartRateBpm is not null && (noObject || ...)) unreliable.Add("heartRateBpm");
   if (latest.Spo2Percent is not null && (noObject || ...)) unreliable.Add("spo2Percent");
   ```
   HW-511 (IR obstacle detector, GPIO 27) and MAX30100 (finger pulse oximeter, I2C) are physically separate sensors (`LanTransport.h:389` explicitly notes: *"HW-511 is a separate reflective detector, not a medical contact check"*). Yet `ValidationRules.cs:92-95` marks `heartRateBpm` and `spo2Percent` as `unreliable` whenever `objectDetected == false`, causing the AI to reject valid finger measurements.

4. **Completed Historical Exams Marked `isStale = true` / `unreliable` (`ValidationRules.cs:97-102`)**
   - `SessionContextEvaluator.Evaluate` applies live `staleThreshold` (300s) even when `details.Session.Status == "completed"`. Any completed exam older than 5 minutes is labeled `isStale: true, reliability: "unreliable"`.

5. **No Persisted Stage Summary (`SqliteSimulationStore.Sessions.cs:14-29`; `guidedExam.js:11, 54-56`)**
   - Captured stage values exist only in `guidedExam.js` closure state and are immediately wiped when `session.status !== 'active'` (`guidedExam.js:18`). No session-level aggregated summary is derived from `details.Readings` on the backend.

---

### D. AI Behavior (Defects #6, #7)

1. **System Prompt Actively Forces Repetitive Calibration Disclaimers (`GroqAiProvider.cs:226, 245, 255, 266, 269, 272, 275`; `AssistantPolicy.cs:120`; `SimulationAiProviders.cs:36, 130`)**
   - `GroqAiProvider.cs:226` instructs: *"Remind the user when discussing readings that they come from an uncalibrated educational prototype and are not clinical-grade measurements."*
   - `BuildAnonymizedContextBlock` (`:245-277`) repeats `(uncalibrated educational prototype)`, `MLX90614 non-contact surface ONLY, NOT core body temperature`, `(experimental optical estimate)`, `(binary IR presence ONLY...)`, and `safetyFlags: educational_simulation_only` on **every single turn** — even multi-turn conversational follow-ups where the disclaimer was already stated or no readings are being interpreted.
   - `FakeAiProvider` (`SimulationAiProviders.cs:36`) unconditionally prepends a 28-word disclaimer to every reply.

2. **No Anti-Echo Rule & Weak Conversational Turn Structure (`GroqAiProvider.cs:217-220`)**
   - `BuildSystemPrompt(isVoice: true)` (`:218`) lacks explicit instructions to:
     - Never repeat, echo, or paraphrase the user's question (e.g., forbidding `"بخصوص سؤالك عن..."` / `"تسأل عن..."`).
     - Keep ordinary voice replies to 1–2 concise natural sentences and ask at most **one** relevant follow-up question when helpful.
     - Mention the educational/experimental nature **briefly and naturally only when first interpreting measurements or when directly asked**, not on every ordinary conversational turn.
   - `GroqAiProvider.cs:15, 203` allows up to `1024` completion tokens even for `voice` channel (`DefaultMaxCompletionTokens = 1024`) while `SpeechTextFormatter.cs:12` truncates spoken output at 700 chars and `cloudSpeech.js:33` slices at 190 chars — encouraging verbose responses that get fragmented into multiple TTS calls.

3. **Limited Transient History Window (`app.js:775, 789`; `AssistantUseCases.cs:70`)**
   - Voice conversations retain at most 3 prior turns (`6` messages), and `stopVoiceAssistantActivity('muted'|'inactive')` (`app.js:285-286`) wipes `ephemeralVoiceHistory` immediately upon muting or switching tabs, breaking conversational continuity.

---

### E. Sensor Performance — Pulse Measurement Latency (Defect #8)

1. **CRITICAL BUG — Guided Exam Step 3 Rejects Valid MAX30100 Readings Whenever IR `objectDetected == false` (`guidedExam.js:37, 42-43`; `reliability.js:34-55`)**
   - `guidedExam.js:43` was written to only require `objectDetected === true` for Step 1 (`temperature`): `(step !== 1 || r.objectDetected === true)`.
   - **However**, line `42` simultaneously requires `!a.unreliableFields.includes(f)` where `a = assessReading(r, nowMs, 12000)` (`reliability.js:34-55`) **unconditionally adds `'heartRateBpm'` and `'spo2Percent'` to `unreliableFields` whenever `r.objectDetected === false`!**
   - Consequently, unless the user accidentally keeps their hand blocking the separate HW-511 IR sensor while placing their finger on MAX30100, **Step 3 rejects every single valid pulse reading indefinitely** (empirically reproduced in §4).

2. **Firmware `PulseWindow` Resets Entire Buffer on Any Single `spo2 == 0` Beat (`SensorQuality.h:71-78`)**
   - During MAX30100 warm-up (first 3–6 seconds of finger contact), the `MAX30100_PulseOximeter` library frequently reports a valid beat callback with `bpm > 0` while `spo2 == 0` (SpO2 ratio calculation lags behind beat detection).
   - `SensorQuality.h:73-74` executes `if (... || spo2 < 50 || spo2 > 100) { clear(); return; }` — wiping **both** `bpm_` and `spo2_` windows back to `count = 0` on every beat until `spo2 >= 50` stabilizes, AND resetting again if a single transient artifact beat occurs!

3. **Compounding End-to-End Timing Budget (Even Without Bug #1):**

| Stage | Source Reference | Current Setting | Added Latency |
|---|---|---|---|
| Active exam detection by ESP32 | `LanTransport.h:47` | `HeartbeatMs = 5000 ms` | `0–5 s` |
| MAX30100 IR LED drive current | `MediCareAI.ino:192` | `MAX30100_LED_CURR_7_6MA` (low current; weak PPG SNR on thicker/cool skin — *hardware hypothesis*) | `+3–10 s` lock-in |
| I2C bus sharing & service gap reset | `MediCareAI.ino:34, 96, 121-125, 188` | 100 kHz I2C shared with MLX90614; `MaxPulseServiceGapMs = 120 ms` clears `pulseWindow` | Resets if >120 ms stall |
| Firmware beat window | `SensorQuality.h:40, 72, 82` | 3 of 5 consistent beats (`bpm` spread ≤ 15, `spo2` spread ≤ 4) + full reset on single bad beat | `~3–6 s` (or much longer on resets) |
| Firmware sample & MQTT cadence | `MediCareAI.ino:32`; `LanTransport.h:48` | `ReportMs = 1000 ms`, `PublishMs = 2000 ms` | `1–3 s` per sample |
| Frontend guided stability gate | `guidedExam.js:46-53` | Requires **2 consecutive** distinct MQTT readings (`consecutive >= 2`, `spo2` diff ≤ 3, `bpm` diff ≤ 15) | `+4–6 s` after firmware lock |
| **Total (if IR also triggered)** | | | **~12–30 s** |
| **Total (normal finger placement, IR=false)** | `reliability.js:45, 52` | Rejected as `unreliable` | **Infinite / timeout** |

---

### F. Product UX, Robot Visuals & Formatting (Defects #9, #10, #11, #12)

1. **Unformatted Raw IEEE-754 Float on Robot Result Card (`app.js:2775-2777`; `LanTransport.h:390`) — Defect #11**
   - `app.js:2777` renders `escapeHtml(String(progress.results[field]))` instead of `formatMetricValue(progress.results[field], unit, decimals)`.
   - `LanTransport.h:390` serializes raw `float filteredSurface` (`double s.surface`) via `ArduinoJson` without rounding (`26.23001`), producing `26.23001 °C` on `#product-result` (empirically reproduced in §4).
   - Heart rate unit is inconsistently shown as `/د` (`app.js:2775`), `نبضة/د` (`app.js:2260`), and `نبضة/دقيقة` (`app.js:2117`).

2. **Robot 3D Visual Quality, Expressions, Gestures & Mouth Sync (`robotScene.js:40-130`; `voice.js:320, 376`) — Defect #9**
   - Geometry is assembled strictly from primitive `SphereGeometry`, `BoxGeometry`, and `CapsuleGeometry` (`robotScene.js:40-91`), yielding toy-like proportions (wide flat ovoid head `[.97, .69, .63]`, short legs `[.19, .35]`, rigid three-capsule fingers).
   - Eyes (`:62`) are flat cyan ovals with no iris/pupils, eye gaze/saccades, or emotional eyelid shapes; eyebrows (`:63, 118`) only angle on `processing`; blink (`:116`) uses a rigid periodic sine threshold (`Math.sin(t * .83) > .996`).
   - Mouth (`:64-70, 119-123`) hard-toggles visibility between a static smile tube and a glowing oval sphere, with no smooth expression blending.
   - Zero examination-step gestures (no beckoning/pointing toward presence, temperature, or pulse sensor during Steps 1–3; only a generic sinusoidal arm wave on `speaking` and a single raised right arm on `presented`).
   - When browser TTS fallback runs, `voice.js:376` drives mouth level exclusively from `utterance.onboundary` (`:320`), which does not fire on many Arabic OS/browser voices — freezing the mouth closed while speaking.

3. **Cluttered, Scroll-Heavy UI & Exposed Engineering Screens (`app.js:1614-1617, 2280-2295, 2354-2375, 2804-2806, 1830-2155`; `product.css:3-8`) — Defect #10**
   - Below the robot stage (`height: clamp(340px, 55dvh, 650px)`), the Robot view stacks **9 vertical elements** (header + legal line + 3 control buttons + AI consent checkbox + Noura speech consent checkbox + guided progress box + exam action button + privacy disclosure paragraph + alerts + fixed bottom nav), forcing vertical scrolling on both laptops (`1366×768`) and phones (`390×844`).
   - Consent checkboxes live permanently on the main robot face-to-face screen instead of a clean one-time onboarding sheet / Settings drawer.
   - The `"جلسة الفحص"`, `"الدردشة"`, `"النتائج"`, and `"الإعدادات"` tabs reuse the raw engineering dashboard HTML (`Heartbeat`, `HTTP أو MQTT`, `Session: ...`, `ID: ...`, `Fake Provider`, `simulation`, `Push-to-talk`, `1000 حرف`), violating `P13-01` §2 & §7.

---

## 4. Reproduction Steps and Supporting Evidence

### 4.1 Non-Destructive Empirical Reproduction (Executed 2026-12-23)

Executed directly against the unmodified ES modules in `src/MediCareAI.Api/wwwroot/js/` via Node.js (`repro_p13_08.mjs`):

```json
{
  "repro1_cloudSpeechPrepareRace": {
    "fellBackImmediately": true,
    "fallbackTextLength": 42
  },
  "repro2_windowsChromeArabicVoice": {
    "chosenName": "Microsoft Hamed - Arabic (Saudi Arabia)",
    "isMale": true
  },
  "repro3_chunkFragmentation": {
    "cleanedLength": 223,
    "cloudChunkCount": 2,
    "chunkLengths": [175, 47]
  },
  "repro4_pulseIrCouplingAndFormatting": {
    "enteredTempStep": "temperature",
    "enteredPulseStep": "pulse",
    "assessUnreliableWhenIrFalse": ["heartRateBpm", "spo2Percent"],
    "stepStillStuckAfter5ValidPulseReadingsWithIrFalse": 2,
    "completedOnceIrAlsoTrue": true,
    "rawStoredTemperatureForProductCard": "26.23001",
    "formattedTemperatureWithFormatHelper": "26.2 °C"
  }
}
```

### 4.2 Manual Reproduction Steps (Mapping to Field Test)
1. **Defect #1 (Silent Noura Fallback & Male Voice):** Enable `MEDICARE_GROQ_SPEECH_ENABLED=true`, open on Chrome/Windows, tick Noura consent, click `"تفعيل المساعد الصوتي"`. Observe `cloudSpeech.speak` fires before `AudioContext.resume()` resolves → falls back to `Microsoft Hamed` (male). Issue `"ابدأ الفحص"` → confirmation prompt omits `allowCloud` → falls back to browser TTS again.
2. **Defect #5 (AI Claims Readings Unavailable):** Complete a guided exam (or finish an active session), observe measurements on screen, then ask `"اشرح قياساتي"`. Inspect Network tab: `POST /api/v1/assistant/voice` sends `"sessionId": null` (after finish) or references a session whose `Readings[^1]` has `null` vitals (after lifting finger).
3. **Defect #8 (Stalled Pulse Step):** Start guided exam, complete Step 1 (presence) and Step 2 (temperature), then move hand away from HW-511 IR (`objectDetected=false`) and place finger on MAX30100. Observe valid BPM/SpO2 arrive in ESP32 Serial/MQTT, yet Step 3 remains stuck and emits the 15s reminder indefinitely until HW-511 is also blocked.
4. **Defect #11 (`26.23001 °C`):** Complete Step 2 with a raw float reading like `26.23001` from MLX90614; observe `#product-result` displays `26.23001 °C` verbatim.

---

## 5. Distinction: Confirmed Defects vs. Hypotheses vs. Browser/Platform Limitations

| Category | Verified Items |
|---|---|
| **Confirmed Code Defects (100% Proven in Code / Repro)** | • `cloudSpeech.prepare()` async `resume()` race (`cloudSpeech.js:12, 34`)<br>• `allowCloud` omitted on command/confirm/policy speech (`app.js:627-723, 803`)<br>• `GroqSpeechProvider.cs:61` swallows upstream HTTP status/body with zero logs<br>• `app.js:600-606` deactivates assistant on STT error then sets status `'ready'`<br>• `app.js:564` drops non-final transcripts on `onend` in `productExperience`<br>• `app.js:204, 344` 15s guidance reminders cut off active listening<br>• `app.js:622-627` vs `:1018` exam-start speech collision<br>• `app.js:772` sends `sessionId: null` after exam finishes<br>• `AssistantUseCases.cs:158` + `ValidationRules.cs:67` only inspect `Readings[^1]`<br>• `ValidationRules.cs:89-95` & `reliability.js:34-55` invalidate MAX30100 pulse/SpO2 when separate IR `objectDetected === false`<br>• `ValidationRules.cs:97` marks completed exams `isStale = true`<br>• `GroqAiProvider.cs:226, 245-277` forces repetitive calibration disclaimers and lacks anti-echo rule<br>• `SensorQuality.h:73-74` wipes entire `PulseWindow` on a single `spo2 == 0` beat<br>• `app.js:2777` dumps raw unrounded `String(progress.results[field])` (`26.23001 °C`)<br>• `app.js:2280-2295` stacks 9 controls/disclosures below robot stage + exposes raw engineering panels<br>• `robotScene.js` primitive geometry, no gaze/step-gestures, frozen mouth when `onboundary` absent |
| **Hypotheses (Require Physical Device / Live API Measurement)** | • Whether the operator's Groq account has accepted `canopylabs/orpheus-arabic-saudi` terms or hit rate limits during field testing (cannot verify without server logs / live request).<br>• Exact latency and naturalness of Groq Orpheus Noura vs. alternative Arabic female voices on the operator's LAN/ISP.<br>• Magnitude of MAX30100 lock-in speed improvement when raising `MAX30100_LED_CURR_7_6MA` (`MediCareAI.ino:192`) to `24.0 mA` or `27.1 mA` on the specific physical HW/MAX30100 board (some green/purple MAX30100 breakout boards have weak 1.8 V pull-ups or high LED resistance).<br>• Whether `bargeIn.js` RMS threshold (`0.055`) caused missed interruptions or false echo triggers on the specific laptop/phone speaker-mic geometry. |
| **Browser & Platform Limitations (Cannot Be Eliminated Purely in JS)** | • **Initial audio/mic gesture:** All modern browsers require one explicit user gesture before starting `AudioContext` / `getUserMedia` / `SpeechRecognition`.<br>• **True full-duplex STT + TTS in browser Web Speech API:** `SpeechRecognition.start(audioTrack)` (buffered barge-in) is desktop Chromium 135+ only — NOT supported on Android Chrome, iOS Safari, or Firefox.<br>• **Mobile `SpeechRecognition` continuous listening:** Android Chrome stops recognition after each phrase, plays an OS mic beep on restart, and can throttle background restarts.<br>• **OS/Browser TTS voice inventory:** Chrome on Windows/Android does not expose Microsoft Edge's `Zariyah Online (Natural)` voice; browser-only female Arabic quality varies drastically by OS/browser.<br>• **Groq Orpheus 200-char input limit:** Upstream model constraint; longer text must either be kept ≤ 180–200 chars by the LLM or gaplessly scheduled across Web Audio buffers. |

---

## 6. Alternative Solutions and Trade-Offs

### 6.1 Voice & TTS Architecture

| Option | Description | Pros | Cons / Trade-Offs |
|---|---|---|---|
| **Option V1 (Recommended Near-Term): Hardened Groq Noura + Seamless Audio Queue + Single-Sentence Prompting + Graceful Female Browser Fallback** | Keep Groq Orpheus Noura (`canopylabs/orpheus-arabic-saudi`, already integrated), fix async `await context.resume()`, log upstream errors safely, enforce concise ≤180-char voice replies (so most turns are **1 single WAV request**!), schedule multi-chunk buffers gaplessly via Web Audio `source.start(nextTime)`, use Noura consistently for all robot prompts (with in-memory session cache for fixed phrases like greeting/exam steps to save quota & eliminate latency!), and keep female-first browser fallback only on true failure. | Zero new providers; zero new API keys; near-instant cached static prompts (0 ms network wait for exam steps/greeting!); 1 WAV call per normal AI turn; consistent female voice; preserves no-raw-audio-upload privacy. | Requires `MEDICARE_GROQ_SPEECH_ENABLED=true`, one-time Groq Console terms acceptance for Orpheus, and explicit user opt-in; incurs Groq TTS usage against account quota; still relies on browser STT. |
| **Option V2 (Best Free Local Fallback): Edge Neural Voices / Local Piper/Kokoro Arabic TTS Sidecar** | Run an open-source local neural Arabic TTS server on the LAN PC (e.g., Piper/ONNX) alongside ASP.NET Core. | Zero cloud cost, zero internet latency, 100% local privacy, works offline, unlimited quota. | Adds native binary/model dependency (~60–150 MB), setup complexity, and Arabic female voice quality in open-source Piper is noticeably less natural than Orpheus/neural cloud voices. |
| **Option V3 (True Full-Duplex Realtime): OpenAI Realtime / Gemini Live WebRTC** | Replace cascaded STT → LLM → TTS with a single WebRTC speech-to-speech realtime model. | True full-duplex conversational feel, lowest barge-in latency, natural prosody. | **Blocked by current constraints:** requires new external paid provider, streams raw user microphone audio externally, changes privacy model, and requires architectural approval. |

### 6.2 Conversational Turn-Taking & Interruption

| Option | Description | Pros | Cons / Trade-Offs |
|---|---|---|---|
| **Option T1 (Recommended): Persistent Echo-Cancelled Mic Stream + Unified Turn Coordinator + Hybrid Barge-In** | Keep **one** persistent `getUserMedia` stream (opened once after activation, closed on mute/exit/logout) instead of churning streams every turn; keep adaptive ambient-noise VAD for barge-in; retain Chromium 135+ `DelayNode` onset capture where supported and clean instant-cut + fast STT resume on mobile; submit `latestTranscript` on `onend`; recover from transient STT errors with bounded backoff instead of killing `voiceAssistantActive`. | Eliminates stream churn & dead states; works on both desktop and mobile; no raw audio sent to backend/Groq; preserves strict privacy/logout cleanup. | Mobile browsers still cannot do true simultaneous STT-while-speaking (best-effort barge-in only); desktop Chromium 135+ remains strongest. |
| **Option T2: Server-Side VAD + Whisper STT (Groq Whisper)** | Record short user utterances locally via VAD and send audio chunks to Groq Whisper API. | Eliminates flaky browser `SpeechRecognition` restarts and Android mic beeps; far better Arabic/Yemeni dialect accuracy. | **Requires explicit approval:** uploads raw microphone audio to Groq externally, requires privacy disclosure update, and adds ~400–800 ms upload+STT latency. |

### 6.3 Robot Avatar Visual Upgrade

| Option | Description | Pros | Cons / Trade-Offs |
|---|---|---|---|
| **Option R1 (Recommended Phase 1): Upgraded Procedural / Sculpted Three.js Medical Robot OR Custom Local Rigged GLB (`GLTFLoader`)** | Either (a) upgrade `robotScene.js` with cohesive high-craft medical robot proportions, expressive CanvasTexture/shader animated face screen (blinking eyelids, pupils with smooth gaze/saccades, expressive eyebrows, smooth waveform/curve mouth driven by real audio RMS + synthetic cadence fallback when `onboundary` is absent), and dedicated step-specific arm/hand gestures; OR (b) load a lightweight local CC0/original rigged `.glb` (≤ 1–2 MB) using local Three.js `GLTFLoader`. | Zero CDN/external requests; crisp 60 fps on desktop & 30+ fps on mobile; full reduced-motion support; real audio-amplitude mouth + fallback cadence; authentic expressive face. | Procedural face-screen upgrade is faster and zero-asset-risk; a custom `.glb` yields higher silhouette polish if an original/verified-license model is supplied. |

---

## 7. Recommended Coherent Correction Plan

Execute in **5 tightly scoped, independently testable commits** (only after user approval):

### Phase 1 — Measurement Context, Formatting & Pulse Latency (Backend + Firmware + Frontend)
1. **Decouple MAX30100 pulse/SpO2 from binary IR `objectDetected`:**
   - Update `ValidationRules.cs:89-95` and `reliability.js:34-55` so `noObject` only flags `temperatureC` (non-contact MLX90614), never finger-contact `heartRateBpm` or `spo2Percent`.
   - In `ValidationRules.cs:97`, do not mark `completed` sessions as `isStale = true` / `unreliable` solely due to elapsed wall-clock time after completion.
2. **Session-Level Aggregated Measurement Summary (`Application` + `Domain`):**
   - Build a deterministic `SessionMeasurementSummary` from **all valid readings in `details.Readings`** (preserving per-field latest valid value, timestamp, and provenance, without fabricating missing fields), instead of only inspecting `details.Readings[^1]`.
   - Include both live latest reading and captured session measurements in `BuildAnonymizedContextBlock` (`GroqAiProvider.cs:237-280`), clearly distinguishing active vs. completed sessions.
3. **Fix Voice Session Context Selection (`app.js:772`):**
   - Pass `activeSession()?.id ?? latestCompletedOrSelectedSessionId` (strictly scoped to the currently selected authorized device, never another user's or wrong device's session) so the AI knows the exact measurements displayed on screen during **and** after an exam.
4. **Fix Professional Measurement Formatting Everywhere (`app.js:2775-2778`, `LanTransport.h:390`, `format.js`):**
   - Use `formatMetricValue(val, '°C', 1)` for temperature (`26.2 °C`), integer formatting for pulse (`76 نبضة/د`) and SpO2 (`98%`) across `#product-result`, exam dashboard, and history. Round `temperatureC` to 1 decimal place cleanly on display (and optionally 2 decimals on ESP32 JSON serialization).
5. **ESP32 Pulse Acquisition Optimization (Without Reducing Quality):**
   - In `SensorQuality.h:71-78`: do **not** wipe valid `bpm_` beats just because `spo2 == 0` during initial warm-up; maintain independent `bpm_` and `spo2_` outlier rejection (ignore a single noisy beat instead of clearing the whole window unless >3s elapsed).
   - In `LanTransport.h:47-48`: reduce active-exam `PublishMs` from `2000ms` to `1000ms` (and optionally `HeartbeatMs` to `3000ms` when idle) so 2 consecutive confirmed readings complete in `~2s` instead of `~4–6s` after sensor lock.
   - In `MediCareAI.ino:192`: evaluate raising `MAX30100_LED_CURR_7_6MA` to `MAX30100_LED_CURR_24MA` (or `27.1MA`) on physical hardware and verify SNR/stability with Serial diagnostics before locking in.

### Phase 2 — AI Conversational Quality & Safety Policy
1. **Rewrite Voice System Prompt (`GroqAiProvider.cs:215-235`):**
   - Explicitly forbid repeating/paraphrasing the user's question (`"لا تُعد صياغة سؤال المستخدم أو تكرره"`).
   - Target concise, warm, direct Arabic answers (1–2 natural sentences, `≤ 180 chars` when sufficient so Noura plays in **1 single WAV request**), plus at most **one** relevant follow-up question.
   - Lower `max_completion_tokens` for `voice` channel (e.g., `256–320`) while keeping full allowance for `text` channel.
   - State educational/experimental caveats **briefly and naturally only when interpreting measurements for the first time or when asked**, never on every ordinary conversational turn.
   - Keep emergency escalation (`AssistantPolicy.cs:95-133`), no-diagnosis/no-prescription boundaries, MLX90614 surface-vs-core honesty, and no-fabricated-readings intact.
2. **Streamline `BuildAnonymizedContextBlock` (`GroqAiProvider.cs:237-280`):**
   - Replace repetitive parenthetical warnings on every field with clean structured factual fields + concise system-level sensor rules.

### Phase 3 — Unified Conversation Coordinator & Hardened Voice Pipeline
1. **Create `wwwroot/js/conversationCoordinator.js`:**
   - Single state machine owning `idle | listening | thinking | speaking | guiding | confirming | muted | error` with explicit priority rules:
     - `Emergency > User Barge-In > User Voice Reply > New Exam Step Instruction > Idle Reminder`.
   - Reminders (`15s` cooldown) NEVER preempt active `listening`, `thinking`, or `speaking`; they wait until idle.
   - Deduplicate exam-start acknowledgement vs. Step 1 instruction into **one** coherent spoken cue (`"بدأت جلسة الفحص. اقترب من حساس الأجسام حتى يكتشف وجودك."`).
   - Separate `thinking` (waiting for LLM) from `speaking-prep` (fetching TTS) so the robot doesn't visually flip back to `"أفكر"` after answering.
2. **Fix `cloudSpeech.js` & `GroqSpeechProvider.cs`:**
   - `await context.resume()` inside `cloudSpeech.speak()` before checking `ctx.state !== 'running'`.
   - Schedule multi-chunk `AudioBufferSourceNode`s seamlessly (`start(nextScheduledTime)`) with prefetching.
   - Add **in-memory static phrase audio cache** in `cloudSpeech.js` (non-persistent RAM `Map`, cleared on logout/disable) for fixed Arabic greeting/exam prompts → 0 ms latency and zero redundant quota hits!
   - Route ALL robot speech (greetings, guidance, confirmations, AI replies) consistently through Noura when opted in.
   - Log sanitized upstream HTTP status & Groq error code (e.g., `model_terms_required`, `rate_limit_exceeded`) in `Program.cs` / `GroqSpeechProvider.cs` (never logging API keys or user text) and surface an honest, friendly status indicator when falling back to browser TTS.
   - Add optional `-EnableGroqSpeech` switch to `start_lan_demo.ps1`.
3. **Fix Hands-Free Listening & Persistent Mic Lifecycle (`app.js`, `voice.js`, `bargeIn.js`):**
   - Fix `app.js:600-606` state mismatch; retry transient STT errors (`network`, `no-speech`, `aborted`) with bounded backoff (e.g., 3 retries) instead of permanently deactivating.
   - Submit non-empty `latestTranscript` on `onend` in `productExperience` when no `isFinal` arrived.
   - Keep **one** persistent echo-cancelled `MediaStream` while voice mode is active (released immediately on mute/logout/tab-hidden) with adaptive ambient-floor VAD for barge-in.
   - Fix `voice.js:54-55` to strongly deprioritize male voices when female Arabic voices exist, and restore `utterance.rate = 1.0`.

### Phase 4 — Product UX Decluttering & Robot Avatar Upgrade
1. **Declutter Primary Robot Screen (`app.js`, `productExperience.js`, `product.css`):**
   - Fit the entire Robot screen cleanly within `100dvh` (zero vertical scrolling on laptop & mobile!):
     - Compact top bar (logo + subtle connection dot + compact menu/logout).
     - Large centered Robot stage (`~65–72dvh`) with clean subtitle caption and formatted result card (`26.2 °C`, `76 نبضة/د`, `98%`).
     - Minimal bottom action bar inside/just under stage: **Primary Mic/Interrupt pill**, **Mute**, **Start/Stop Exam**.
   - Move both external AI & Noura speech consent toggles, privacy disclosures, and device/voice preferences into **Settings** (plus a clean one-time first-use consent modal/sheet on first microphone activation, remembered for the authenticated browser session).
   - Hide technical dashboard jargon (`Heartbeat`, `MQTT`, `Session ID`, `Fake Provider`, `simulation`) from patient-facing `Home / Exam / Results / Chat / Settings` views, keeping them strictly under `?view=management` for admin diagnostics.
2. **Upgrade Robot Visuals, Expressions & Gestures (`robotScene.js`):**
   - Refine proportions and materials; replace flat primitive face ovals with a high-DPI dynamic **CanvasTexture face display** inside the visor featuring:
     - Expressive eyes with pupils, subtle natural gaze movement, randomized blinking, and distinct emotional eye shapes (warm smile, attentive listening, thinking, empathetic, speaking, muted/sleeping).
     - Smooth animated mouth curve/bars driven by real Web Audio RMS (`cloudSpeech.level()`) AND a natural syllable-cadence envelope fallback whenever browser TTS `onboundary` does not fire.
     - Step-specific articulated arm/hand gestures (welcoming wave on greeting, open-palm beckon on Step 1 detection, forward-pointing guide on Step 2 temperature, gentle finger-placement gesture on Step 3 pulse, presenting card on results).
     - Full `prefers-reduced-motion` support and clean SVG fallback if WebGL is unavailable.

---

## 8. Files and Components Requiring Modification (Proposed Scope)

| Layer | File(s) | Purpose |
|---|---|---|
| **Domain** | `src/MediCareAI.Domain/ValidationRules.cs` | Decouple pulse/SpO2 from `objectDetected == false`; add session-level aggregated measurement evaluation; exempt `completed` sessions from live staleness. |
| **Application** | `src/MediCareAI.Application/Contracts.cs`, `AssistantUseCases.cs`, `AssistantPolicy.cs` | Pass aggregated session measurements + completed-session context to `IAiProvider`; tune voice token budget & policy flags. |
| **Infrastructure** | `src/MediCareAI.Infrastructure/Ai/GroqAiProvider.cs`, `GroqSpeechProvider.cs`, `SimulationAiProviders.cs` | Direct/concise Arabic voice prompt (no question echo, no repetitive disclaimers); sanitized upstream speech error logging. |
| **Api** | `src/MediCareAI.Api/Program.cs` | Log sanitized Groq speech status codes; preserve existing RBAC/TLS/CSP contracts. |
| **Frontend (JS)** | `wwwroot/js/conversationCoordinator.js` *(new)*, `app.js`, `cloudSpeech.js`, `voice.js`, `bargeIn.js`, `guidedExam.js`, `reliability.js`, `productExperience.js`, `robotScene.js`, `format.js` | Unified coordinator, async `AudioContext.resume()` fix, gapless audio + static-phrase RAM cache, persistent mic stream, non-final transcript submission, completed-session context ID, formatted metrics (`26.2 °C`), decluttered views, upgraded expressive robot. |
| **Frontend (CSS)** | `wwwroot/css/product.css` | Single-viewport `100dvh` zero-scroll Robot layout, clean consent modal/settings placement, patient-friendly screens. |
| **Firmware** | `firmware/esp32/MediCareAI/SensorQuality.h`, `LanTransport.h`, `MediCareAI.ino` *(optional LED current tune pending hardware test)* | Stop clearing `bpm_` on transient `spo2 == 0`; faster active-exam `PublishMs = 1000ms`; keep `BuzzerEnabled` local config & `DeviceSecrets.h` untouched. |
| **Scripts & Tests** | `scripts/start_lan_demo.ps1`, `tests/wwwroot/wwwroot.test.mjs`, `tests/wwwroot/e2e_playwright.py`, `scripts/assistant_smoke.py`, `scripts/groq_mock_smoke.py`, `firmware/esp32/tests/*` | Optional `-EnableGroqSpeech` flag; regression tests covering all 12 defects. |

---

## 9. Dependencies, Risks, Privacy Implications, and Potential Costs

- **Dependencies:** **Zero new npm/NuGet/CDN packages required** for the recommended plan (reuses .NET 10 `HttpClient`, existing local `three.module.min.js`, local `signalr.min.js`, and Web Audio API).
- **Privacy Implications:**
  - Face-to-face voice conversations remain **strictly transient** (never persisted to SQLite, `localStorage`, or disk; cleared on mute/logout/tab close).
  - No raw microphone audio is uploaded to the server or Groq under Option V1/T1 (browser `SpeechRecognition` still uses the browser vendor's speech service, which must remain clearly disclosed once during onboarding/Settings).
  - Session measurement context sent to Groq remains anonymized (no deviceId, sessionId, username, or credentials) and strictly gated by explicit user consent (`428 Precondition Required` enforced server-side).
  - In-memory static-phrase WAV cache holds only generic Arabic UI instructions (never user text or medical readings) and is cleared on consent revocation or logout.
- **Potential Costs & Quotas:**
  - **Groq LLM (`openai/gpt-oss-20b`):** Shorter voice prompts + lower `max_completion_tokens` **reduce** token cost and latency.
  - **Groq Speech (`canopylabs/orpheus-arabic-saudi`, voice `noura`):** Billed per Groq pricing/free-tier quota when `MEDICARE_GROQ_SPEECH_ENABLED=true`. Keeping voice replies ≤ 180 chars (1 request/turn) + caching fixed greeting/step prompts in RAM reduces TTS API calls by **~60–75%**.
  - **If Option T2 (Groq Whisper STT) or Option V3 (Realtime WebRTC)** were chosen instead, costs and privacy surface would increase materially — **not proposed without explicit approval**.
- **Risks:**
  - Raising MAX30100 IR LED current too high on some clone boards can saturate the ADC or warm the sensor; must be verified on actual hardware with Serial diagnostics (`rawBpm`, `rawSpO2`, `pulseCandidate`).
  - Removing `objectDetected == false` invalidation from `heartRateBpm`/`spo2Percent` must **not** weaken MAX30100 range checks (`30–220 bpm`, `50–100% SpO2`) or firmware beat-consistency gating.

---

## 10. Acceptance Criteria for Every Reported Defect

| # | Reported Defect | Measurable Acceptance Criterion |
|---|---|---|
| **1** | Fragmented, slow, unnatural, inconsistent gender speech | With Noura enabled & consented, greeting, exam steps, confirmations, and AI replies all use Noura consistently (zero silent fallback on activation; ≤ 1 WAV request for normal replies ≤ 180 chars; gapless playback on multi-chunk replies; sanitized server logs on any upstream failure; female-first browser fallback when cloud disabled). |
| **2** | Must repeatedly press buttons to speak/interrupt | After one activation gesture, user can complete a ≥ 5-turn conversation + full exam without touching any button; transient STT errors recover automatically without setting `voiceAssistantActive=false`; returning from Results/Exam tab preserves or seamlessly restores active voice mode with clear visual state. |
| **3** | Unreliable auto-listening & turn-taking | Non-final transcripts emitted before `onend` are submitted cleanly; persistent mic stream avoids per-turn `getUserMedia` churn; barge-in stops playback within ≤ 300 ms on desktop Chrome/Edge 135+ and cleanly cuts playback on mobile without self-echo loops. |
| **4** | Speech, exam instructions, and AI replies interfere | Unified coordinator guarantees zero overlapping speech; exam start speaks one coherent prompt (no collision); 15s reminders never cut off active listening or AI replies; thinking vs. speaking states are distinct. |
| **5** | AI claims measurements unavailable while UI shows them | Asking `"اشرح قياساتي"` both during Step 3 completion (even after lifting finger) AND after finishing the exam accurately cites the exact captured `temperatureC`, `heartRateBpm`, and `spo2Percent` from that authorized device's session — never fabricating missing fields and never leaking another device/session. |
| **6** | AI repeats user's question before answering | Across 10 diverse Arabic health/measurement queries with live Groq, 0/10 replies begin by echoing or paraphrasing the user's question; replies answer directly in 1–2 concise sentences with at most 1 follow-up question. |
| **7** | AI repeatedly mentions calibration/limitations | Ordinary follow-up turns do not repeat uncalibrated/prototype disclaimers; experimental context is stated briefly once when first interpreting measurements, while emergency escalation and no-diagnosis/no-prescription safety remain 100% intact. |
| **8** | Pulse measurement takes too long | Step 3 accepts valid MAX30100 readings immediately when `objectDetected === false`; firmware `PulseWindow` does not wipe valid `bpm` on transient `spo2 == 0`; median time from finger placement to confirmed Step 3 completion on physical ESP32 drops to ≤ 8–12 s without bypassing range/consistency validation. |
| **9** | Robot appearance, expressions, gestures, animation | Expressive animated face (pupils, gaze, natural blinking, emotional eyes, smooth curve/bar mouth), step-specific gestures for all 3 exam stages + results, mouth moves smoothly on both cloud WAV and browser TTS (even without `onboundary`), ≥ 30 fps on mobile, reduced-motion respected. |
| **10** | Excessive text, buttons, consent controls, scrolling, tech details | Primary Robot view fits inside `100dvh` with **zero vertical scrolling** on desktop (`1366×768`) and mobile (`390×844`); consent & privacy settings moved to one-time sheet / Settings; zero raw protocol/API/ID jargon on patient screens; `?view=management` preserved for Admin. |
| **11** | Unprofessional formatting (`26.23001 °C`) | All temperatures formatted to 1 decimal (`26.2 °C`), pulse to integer (`76 نبضة/د`), SpO2 to integer (`98%`) across robot card, live exam, history, and spoken output. |
| **12** | Overall experience doesn't feel like natural robot conversation | End-to-end physical walkthrough (login → one-tap activate → greet → free Q&A → voice-started 3-step exam → result explanation → finish) feels fluid, calm, Arabic-natural, and requires no repeated coaching or button mashing. |

---

## 11. Automated and Physical Testing Strategy

### 11.1 Automated Tests (CI — Mocked/Deterministic)
- **Unit (`tests/wwwroot/wwwroot.test.mjs`):**
  - `cloudSpeech` awaits async `AudioContext.resume()` before fallback, caches static phrases in RAM, clears cache on dispose/consent revoke, and schedules multi-chunk buffers without overlap.
  - `conversationCoordinator` priority queue: prevents guidance reminders during `listening`/`speaking`, prevents exam-start double speech, cancels stale responses via generation IDs, recovers from transient STT errors without misreporting `'ready'` when inactive.
  - `guidedExam` + `reliability`: Step 3 accepts valid `heartRateBpm` & `spo2Percent` when `objectDetected === false`, still rejects out-of-range/stale values, and formats `26.23001` → `26.2 °C`.
- **Backend Smoke (`scripts/assistant_smoke.py`, `scripts/groq_mock_smoke.py`):**
  - Aggregated session measurement summary survives trailing `null` telemetry ticks and `completed` session status (including > 5 min post-completion).
  - Cross-device isolation & no-fabrication preserved when fields are genuinely missing.
  - Voice prompt rules & `GroqSpeechProvider` error mapping + sanitized logging verified against loopback mock server.
- **Firmware Host Unit Tests (`firmware/esp32/tests/`):**
  - `PulseWindow` unit test: transient `spo2 == 0` during warm-up does not wipe valid `bpm_` samples; stale gaps (> 3s) still clear properly.
- **Playwright E2E (`tests/wwwroot/e2e_playwright.py`):**
  - Assert zero vertical overflow on Robot screen at `1366×768` and `390×844`.
  - Assert formatted temperature (`26.2 °C`, never `26.23001`), non-final transcript submission on `onend`, completed-session `sessionId` passed to `/api/v1/assistant/voice`, and zero persisted voice rows in SQLite.
  - Preserve all existing R05 SQLite compatibility, P09-A HTTPS/WSS/MQTT TLS/RBAC, and management view tests.

### 11.2 Physical & Live Verification Matrix (Pending User Hardware Execution — Not Yet Performed)
1. **Groq Noura Live Check:** Run server with `GROQ_API_KEY` + `MEDICARE_GROQ_SPEECH_ENABLED=true`, verify HTTP `200 audio/wav` (or confirm if Groq Console Orpheus terms need acceptance), measure request-to-first-audio latency on desktop & phone.
2. **Acoustic & Barge-In Field Test:** Test Chrome/Edge desktop and Android/iOS mobile with real speakers + mic: verify 5-turn hands-free conversation, mid-sentence interruption, zero self-echo loops, and clean mute/tab-switch/logout stop.
3. **Physical ESP32 3-Step Exam Timing:** Measure wall-clock time from finger placement on MAX30100 to Step 3 completion (with HW-511 unblocked), log `rawBpm`, `rawSpO2`, `pulseCandidate`, and compare `7.6 mA` vs. `24 mA` IR LED current if needed.
4. **Live Groq Conversational Audit:** Run 10 Arabic questions (general health, active exam, post-exam results, off-topic, emergency) and verify zero question echoing, concise natural voice replies, accurate result recall, and preserved emergency escalation.

---

## 12. Outstanding Blockers and Decisions Requiring Approval

Before starting implementation, please confirm these **4 decisions**:

1. **Speech Engine Choice:** Approve **Option V1** (keep & fix Groq Orpheus Noura as primary opted-in Arabic female voice with RAM caching of static exam phrases + single-sentence replies + improved browser fallback), OR prefer adding a local offline TTS engine (Option V2) or external STT/Realtime provider (Option T2/V3 — noting T2/V3 would transmit raw audio externally and incur extra cost)?
2. **Groq Console Terms for Orpheus:** Please verify in your Groq Console that `canopylabs/orpheus-arabic-saudi` terms are accepted for your `GROQ_API_KEY` (once we add sanitized error logging, the server will also report the exact Groq error code if blocked).
3. **Robot Avatar Approach:** Approve **Option R1a** (upgraded procedural 3D robot + high-craft expressive CanvasTexture animated face + step-specific gestures — fastest, zero external asset/licensing risk) OR **Option R1b** (supply/approve an original rigged `.glb` model to load via local Three.js `GLTFLoader`)?
4. **Consent UX Placement:** Approve moving the external AI + Noura speech consent checkboxes out of the permanent Robot canvas into a **clean one-time activation consent dialog + Settings panel** (remembered per authenticated browser session, revocable anytime in Settings, while keeping backend HTTP `428` enforcement unchanged)?
