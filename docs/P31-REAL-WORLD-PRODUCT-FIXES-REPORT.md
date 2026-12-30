# P31 — Critical Real-World Product Fixes & Field Acceptance Report

- **Project:** MediCareAI / يرعاني — نرعاك بين أهلك (`Yaraani`)
- **Repository:** `zeiadalhazmy/MediCareAI`
- **Branch:** `feature/interactive-robot` → PR `#14` (approved by owner for merge into `main`)
- **Baseline Checkpoint:** `2e9b74809d097e4f5e5644aebdc11f0c6bec3853` (`P30-D01`)
- **Hardware State Verified Live:**
  - **`COM5` (`ESP32 #1 Sensor Node`, `ESP32-D0WDQ6 rev v1.1`, `MAC: f8:b3:b7:74:aa:10`, `min_spiffs`):** Updated to **`0.16.6-p31-sensor`** (`Flash: 1,731,177 / 1,966,080 B = 88%`, `Static DRAM: 62,156 / 327,680 B = 18%`), preserving `NVS`, secrets, certificates, and persistent `IF_B2A` scale binding (`64:FB:01:38:D9:DF`).
  - **`COM13` (`ESP32 #2 Audio & Quad-LED Node`, `MAC: 0c:dc:7e:63:04:d0`, `default 4MB`):** **Completely untouched** (`0.16.1-p27b08-audio-led`, `MAX_DAC = 16`, `bench_limited`, dual `LM386` speakers, `GPIO 18` quad parallel reactive LEDs, `Hybrid Audio`); remained connected cleanly for `> 75 minutes` with `freeHeap = 121,172 B`.
- **Owner Field Acceptance:** **APPROVED** after live physical hardware testing on `COM5`, `COM13`, `IF_B2A`, `Faster-Whisper`, `SILMA`, and `Groq`.

---

## 1. Before vs. After Real-World Field Measurements

| # | Real-World Area | Before P31 (P28 Baseline) | After P31 (Live Physical Hardware) | Verdict |
|---:|---|---|---|---|
| **1** | **Automatic Startup Welcome** | Required opening browser UI; no automatic one-time speaker welcome on node boot | Spoken automatically **once** on `COM13` upon WSS `hello` readiness in **`41 ms` TTFA** (RAM cache), `startupWelcomeSpoken = true`, never repeats on refresh/reconnect, never auto-starts an exam | **PASS (Field)** |
| **2** | **Voice Latency (`COM13` Dual Speakers)** | Static exam prompts: `~2,563 ms`; live Groq + SILMA (post-STT): `3,193 ms` (sequential HTTP round-trips + double-speak on exam start) | Static exam/scale prompts (RAM cache): **`11–41 ms` TTFA** (`~200×` faster); overlapped live `POST /stations/station-01/voice-turn` (`Groq SSE → SILMA → COM13`): **`2,067 ms` TTFA** (`llmTtftMs = 556 ms`); direct history queries bypass Groq (`0 ms` LLM); leading short-clause merge closes `0.38 s` pause | **PASS (Field)** |
| **3** | **Yemeni Multi-Turn Context & Anti-Repetition** | 6-message ephemeral voice window; occasional repeated questions on short Yemeni follow-ups | Raised to **10 messages (5 turns)** across Backend/Groq/Frontend; 3-turn live Yemeni test on `COM13` achieved **0 repeated questions**, understood short follow-ups («من أمس بالليل، وما فيش حرارة ولا دوخة») and accurately recalled past weight (`59.70 kg`) without launching an exam | **PASS (Field)** |
| **4** | **Strict 5-Way Exam Intent Separation** | `markExamOfferActive` in `app.js` dropped `scope = 'weight'` and silently turned weight offers into `'full'` | Fixed `markExamOfferActive` + choice-reply handling (`choiceOfferActive`) + zero-LLM history fast path; verified live single-metric sessions (`weight` `67095c33`, `temperature` `938698ff`, `pulse`) stay strictly isolated and never upgrade to `full` | **PASS (Field)** |
| **5** | **Independent Sensor Examination (4/4)** | `MediCareAI.ino:249` wiped `surfaceFilter` every loop tick when `HW-511 == false`, and `LanTransport.h:496` + `ValidationRules.cs` + `reliability.js` + `guidedExam.js` forced `temperatureC = null` unless `HW-511 == true` | Decoupled mandatory `HW-511` & `HC-SR04` gating into auxiliary signals across all 4 layers:<br>• **Empty room:** `baseC = 20.06 °C`, `temp = null`, `status = empty` (**0 false readings**)<br>• **`MLX90614` alone (`hw511 = false`, `HC-SR04 = 2659 mm`):** **`34.9 °C`** locked in **`3.89 s`**<br>• **Full 4/4 exam (`f81c027f`, all steps `hw511 = false`, `distMm = 2654–2667`):** Temp **`38.0 °C` (`+2.83 s`, peak `41.9 °C`)**, Pulse **`65 bpm`**, SpO2 **`96%`**, Weight **`58.05 kg`** completed in **`54.42 s`** (`HTTP 200` report); Frontend requires explicit user confirmation when warm targets lack `HW-511`/`HC-SR04` corroboration | **PASS (Field)** |
| **6** | **Fast Intelligent BLE Scale (`IF_B2A`)** | `~3.0 s` discovery; `5 s` heartbeat + full GATT discovery often missed `0xA0` ramp and required stepping on twice | Adaptive `50/25 ms` priority scan during weight exams + NVS-persisted protocol with targeted `0xFFF0` GATT search + mid-speech stable-weight buffering in `guidedExam.js`:<br>• Single-metric weight exam (`67095c33`): captured **`59.4 kg`** on **first step-on** (`1:1` LCD match)<br>• Subsequent 4/4 exam (`f81c027f`): **`scanToAdvMs = 381 ms`**, **`advToReadyMs = 1,261 ms`**, **`0` failures** | **PASS (Field)** |
| **7** | **Long-Term Stability, Heap & Privacy** | Real 69-min field test exposed ESP32 TLS heap fragmentation (`maxAlloc = 18,420 B → tlsErr = -32512`) and `2.5 s` heartbeat tearing down MQTT during scale `measuring` | Tuned idle/exam heartbeat (`8 s`), deferred heartbeats during active scale `measuring`/`stable` + pending MQTT weight delivery, protected empty-room `baseC` against pre-exam warm spikes, added safe idle self-recovery restart if `maxAlloc < 20 KB`; `COM5` `maxPulseGapMs = 23 ms`, `freeHeap = 73,412 B`; `HTTP 428` privacy consent gate verified intact | **PASS (Field)** |

---

## 2. Root Causes Fixed by Layer

### 2.1 ESP32 #1 Sensor Firmware (`firmware/esp32/MediCareAI/` — `0.16.6-p31-sensor`)
- **`MediCareAI.ino` & `SensorQuality.h`:**
  - Removed the unconditional `if (!objectDetected) surfaceFilter.clear();` wipe inside `updateObject()` that cleared `MLX90614` thousands of times per second whenever `HW-511` was idle.
  - Added `500 ms` `serviceSurfaceTemp()` sampling (with `servicePulse()` immediately interleaved so `MAX30100` stays at `23 ms` gap).
  - Updated `SurfaceFilter::observe()` with dynamic empty-room resting baseline tracking (`baselineC_`, guarded against warm hand spikes before exam start via `surfaceC <= ambientC + 1.5`), active-exam independent acquisition (`allowIndependent = Lan::isTemperatureExamActive()`), and `HW-511` preserved as a helpful auxiliary signal. Never hardcodes an uncalibrated band as "proof of human presence".
- **`LanTransport.h`:**
  - Removed `&& s.objectDetected` from `makePayload()` so validated `MLX90614` readings publish while `objectDetected` continues reporting `HW-511` honestly.
  - Added lock-free `tempExamActiveState` synced from heartbeat `activeExamScope`.
  - Fixed MQTT TLS teardown thrashing (`HeartbeatMs = 8000`, `ActiveExamHeartbeatMs = 8000`) and deferred heartbeats while `scaleState` is `Measuring` / `StableMeasurement` or `stableDelivery.hasPending()`, plus safe idle self-recovery restart if `maxAlloc < 20 KB`.
- **`BleScaleProtocol.h` & `BleScaleAdapter.h`:**
  - Added dynamic `applyAdaptiveScanParams(bool priorityMode)` (`50/25 ms` priority during weight exams; `60/20 ms` background; gentle `8 s` deep-idle cadence).
  - Persisted verified scale protocol in NVS (`yaraani-scale`) and enabled targeted `0xFFF0` GATT service search (with automatic full-discovery fallback), preserving 100% of `P27-B01-R01/R02` stale-replay and connection-epoch guards.

### 2.2 Backend & Local Speech Worker (`src/` + `speech_worker/`)
- **`DeviceAudioWebSocketEndpoint.cs` & `Program.cs`:**
  - Added process-lifetime one-time `StartupWelcomeGuard` (`TryClaimStartupWelcome()`) and exposed `startupWelcomeSpoken` in `GET /api/v1/capabilities`.
  - Added `POST /api/v1/stations/{stationId}/voice-turn` + `SpeakStreamedToAudioDeviceAsync` overlapping `Groq SSE` → `IncrementalSpeechSegmenter` → pipelined `SILMA TTS` → `COM13` WSS with owner isolation (`403`/`409`), privacy consent (`428`), emergency 0-LLM override, and automatic browser fallback.
- **`ValidationRules.cs`:** Decoupled mandatory `HW-511` (`ObjectDetected == true`) from `MLX90614` surface temperature acceptance while preserving `25..45 °C` sensor plausibility, consecutive stability (`<= 1.5 °C`), and honest `latestObjectDetected` telemetry.
- **`AssistantUseCases.cs`, `VoiceWebSocketEndpoint.cs`, `GroqAiProvider.cs`:** Raised ephemeral voice history from `6 → 10` messages (`5` turns) and hardened system instructions against repeating answered questions or silently upgrading single-metric requests to full exams.
- **`SpeechTextFormatter.cs`:** Merged ultra-short leading clauses (`< 28` chars) into Segment 1 to eliminate the `~0.38 s` GPU lookahead pause noted in `P29-HW-01`.
- **`speech_worker/worker.py`:** Expanded privacy-safe digit-free `ALLOWED_STATIC_TTS_PHRASES` with non-blocking background warmup (`_bg_warm_secondary()`) so startup welcome and static exam/scale prompts stream in `11–41 ms`; tuned Silero VAD (`min_silence_duration_ms = 320`, `speech_pad_ms = 200`).

### 2.3 Frontend (`src/MediCareAI.Api/wwwroot/js/`)
- **`app.js` & `voiceCommands.js` & `api.js`:** Fixed `markExamOfferActive` weight-scope drop bug, added `choiceOfferActive` short-reply resolution, eliminated double-speak on exam start, added zero-LLM `parseDirectHistoryQuery` fast path, wired Hybrid Audio turns to `api.sendStationVoiceTurn`, raised history to 10 messages, suppressed duplicate browser startup greeting when `startupWelcomeSpoken === true`, and wired `confirmUserReady()` / `rejectTempConfirmation()` voice confirmation for uncorroborated warm `MLX90614` targets.
- **`guidedExam.js` & `reliability.js` & `voiceSocket.js`:** Decoupled mandatory `HW-511` and `HC-SR04` gating from `MLX90614`, added explicit user confirmation (`temp_confirm` / `awaitingTempConfirmation`) when `HW-511` & `HC-SR04` do not corroborate a warm target (preventing silent acceptance of warm non-human objects), added `pendingStableWeightReading` mid-speech buffering (eliminating double step-on during TTS), and tightened voice endpoint silence windows.

---

## 3. Automated Regression & CI Verification

- `scripts/check_architecture.py`: **PASS**
- `dotnet build MediCareAI.slnx -c Release`: **0 Warnings, 0 Errors**
- `tests/MediCareAI.Tests` (Release): **13/13 PASS**
- `tests/wwwroot/wwwroot.test.mjs`: **73/73 PASS** (including P31 5-way routing, weight offer fidelity, independent sensors, mid-speech weight buffering, and HW-511 auxiliary/warm-object confirmation guard)
- `tests/wwwroot/p27_b09_eval.mjs --strict`: **71/71 (100%) PASS**
- Backend Smoke Suites (**10/10 PASS**): `p31_product_fixes_smoke.py`, `p27_dual_esp32_smoke.py`, `p27_ble_scale_smoke.py`, `p26_reliability_capacity_smoke.py`, `p25_reminders_followup_smoke.py`, `p24_companion_acceptance_smoke.py`, `p23_health_records_smoke.py`, `p20_validation_smoke.py`, `p18_speech_quality_smoke.py`, `groq_mock_smoke.py`
- `COM5` ESP32 Core 2.0.17 (`min_spiffs`) build (`0.16.6-p31-sensor`): **PASS** (`88% Flash`, `18% RAM`)

---

## 4. Honest Remaining Product & Hardware Limitations

1. **Hybrid Audio Half-Duplex Boundary:** Yaraani uses verified **Hybrid Audio** (phone/laptop browser mic + physical `COM13` dual `LM386` speakers) with automatic mic suspension during speech/measurement and explicit cancellation (`audio_stop`). True ESP32 hardware full-duplex AEC is not claimed, and the faulty `MAX4466` (`GPIO 34`) remains excluded.
2. **Speaker Safety Cap:** `COM13` stays strictly at `MAX_DAC = 16` (`bench_limited`).
3. **Infrared Surface Temperature Honesty:** `MLX90614` measures surface infrared temperature (not core body temperature) and cannot cryptographically distinguish human skin from a warm non-human object inside `25..45 °C`; therefore Yaraani uses dynamic empty-room baseline rejection, auxiliary `HW-511`/`HC-SR04` cues, and explicit user confirmation when uncorroborated.
4. **Educational Prototype Scope:** All measurements are experimental prototype outputs, never clinical diagnoses. USB-C blood pressure integration remains deferred outside this release.
