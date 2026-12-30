# Yaraani (يرعاني) — P16 Intelligent Examination, Sensor Integration & Automatic Microphone Isolation Report

## 1. Starting Checkpoint & Scope

- **Repository:** `zeiadalhazmy/MediCareAI`
- **Branch:** `feature/interactive-robot` (Draft PR `#14`, unmerged)
- **Starting Checkpoint:** `5e12aebe7168e7e6546a8a88e3cee797b7917640` (P15-B Original 3D Character & Natural Interaction)
- **Public Product Identity:** **يرعاني** (`Yaraani`) — **نرعاك بين أهلك**
- **Preserved Functionality:** Continuous hands-free voice outside measurement windows, natural interruption, optimized local female SILMA voice (`nfe=12`, FP16 VRAM-pinned ref), Faster-Whisper `large-v3-turbo`, Groq streaming, original self-hosted Yaraani GLB character, 11-state animation machine, conversation summaries, authentication/RBAC/privacy, HTTPS/WSS/MQTT TLS security, SQLite backward compatibility, `DeviceSecrets.h`, and local `BuzzerEnabled = true`.

---

## 2. Confirmed Root Causes (Hardware, Backend, AI & Voice Interruption)

Auditing the actual firmware, backend, and frontend code confirmed **9 concrete defects**:

1. **MAX30100 Heart Rate & SpO2 Rigid Coupling (`SensorQuality.h`, `LanTransport.h`, `guidedExam.js`):** `PulseWindow::estimate()` and `guidedExam.js` required BOTH `bpm` AND `spo2` simultaneously, hiding valid steady heart rate whenever `SpO2` was still locking (`spo2 == 0`) or low-perfusion.
2. **Single Motion-Artifact Wipe (`SensorQuality.h`):** A single transient motion/saturation beat (`bpm > 220` or `spo2 < 50`) called `clear()`, wiping out both `bpm_` and `spo2_` acquisition windows and forcing full restart.
3. **MLX90614 Ambient I2C Sanity & Single-Glitch Wipe (`MediCareAI.ino`):** Did not validate `ambientC` (`-10..60 °C`) as a shared-I2C health check, and a single transient NACK/`NAN` read cleared the entire 5-sample surface median window.
4. **Indicator Completion Beep Drop During Failure Chirp (`Indicators.h`):** If `completedExamSeq` incremented during the 340 ms `TechnicalFailure` chirp, `lastCompletedSeq_` was consumed while `activeEvent_ != None`, silently dropping the confirmed completion alert.
5. **Chronological Snapshot Ordering & Missing Partial Status (`ValidationRules.cs`, `Entities.cs`):** `ExamResultSnapshotEvaluator.Build()` iterated readings in insertion order without chronological sorting and lacked an explicit `CompletionStatus` (`complete` / `partial` / `empty`).
6. **Incomplete AI Measurement Metadata (`GroqAiProvider.cs`):** Prompt context omitted per-metric `capturedUtc` timestamps, explicit units, partial completeness status, and explicit unsupported-sensor scope (`no blood pressure, ECG, or glucose`).
7. **Missing Acquisition Timeout, Explicit Retry & Finger-Removal UI Flicker (`guidedExam.js`, `app.js`):** Active examination steps had no bounded timeout or explicit retry button; removing a finger after valid acquisition flipped metric cards to `"غير متاح"` instead of displaying accepted snapshot metrics.
8. **Voice / Noise Disruption During Physical Measurement (`voiceSocket.js`, `VoiceWebSocketEndpoint.cs`, `app.js`):** Unconditional PCM audio forwarding, VAD onset, acoustic barge-in, and browser STT stayed active during active sensor acquisition, allowing room speech/noise to trigger STT turns or interrupt measurement guidance; stale 700 ms pre-roll buffers could also bleed across transitions.
9. **Conflated Mute Flag & Missing Suspended-Mic Escape Controls (`app.js`, `VoiceWebSocketEndpoint.cs`):** Using a single `muted` flag risked overriding explicit user mute upon recovery, and server `case "mute":` cancelled TTS and cleared `ephemeralHistory`. Additionally, the Robot screen lacked immediately accessible UI escape buttons (`إلغاء الفحص` and `طوارئ / مساعدة`) while voice listening was paused.

---

## 3. Hardware & Firmware Audit

Verified against `firmware/esp32/MediCareAI/MediCareAI.ino` and `Indicators.h`:

| Component | Verified Pin / Bus | Configuration Preserved |
| :--- | :--- | :--- |
| I2C Bus (MLX90614 + MAX30100) | `SDA = GPIO 21`, `SCL = GPIO 22` (`100 kHz`) | Preserved unchanged |
| MAX30100 Optical Pulse Oximeter | Shared I2C (`MAX30100_LED_CURR_7_6MA`) | LED current & sampling rate preserved unchanged (no unverified electrical changes) |
| MLX90614 IR Surface Temperature | Shared I2C | Surface-only semantics preserved; never converted to core body temperature |
| HW-511 Binary IR Presence Sensor | `GPIO 27` (`INPUT`, active-LOW `LOW == present`) | Debounced `300 ms` on / `500 ms` off; binary presence ONLY (never infers distance/position) |
| Blue LED | `GPIO 23` (Active-HIGH) | Startup blink `500 ms`, steady when connected & ready |
| Yellow LED | `GPIO 19` (Active-HIGH) | Active exam blink `500 ms` |
| Red LED | `GPIO 18` (Active-HIGH) | Connection-loss blink `300 ms`, steady on sensor init failure |
| Active Buzzer | `GPIO 25` (Active-HIGH, `BuzzerMode::Active`) | Local `BuzzerEnabled = true` preserved in `MediCareAI.ino`; library default `false` preserved in `Indicators.h` |

`DeviceSecrets.h` and local TLS certificates were never modified, logged, or committed.

---

## 4. Implemented Corrections

### Firmware (`firmware/esp32/MediCareAI/`)
- **`SensorQuality.h`:**
  - Added `SurfaceFilter`: validates BOTH `ambientC` (`-10..60 °C`) and `surfaceC` (`0..60 °C`), clears immediately on `!objectDetected`, tolerates `1` transient shared-I2C glitch, and clears after `2` consecutive invalid reads.
  - Upgraded `PulseWindow`: independent `estimatePartial(now, bpm, hasBpm, spo2, hasSpo2)` (plus backward-compatible `estimate()`); distinguishes true finger removal (`!isfinite(bpm) || bpm <= 0` or `> 3000 ms` silence -> immediate full clear) from single transient motion/saturation artifacts (dropped; clears affected window on `2` consecutive artifacts); preliminary `spo2 == 0` preserves `bpm_` so valid HR reports immediately without fabricating SpO2.
- **`LanTransport.h` & `MediCareAI.ino`:**
  - Split `Lan::Sample` into independent `hasHeartRate` and `hasSpO2` flags; MQTT payload sends `heartRateBpm` and `spo2Percent` independently (`null` when unavailable — never fabricated, clamped, or interpolated).
  - Accepted `"timed_out"` in `heartbeat()` `lastEndedStatus` parsing (suppressing completion beep on timeout just like cancellation).
- **`Indicators.h`:**
  - Fixed completion-beep queueing so a server-confirmed completion arriving during a 340 ms `TechnicalFailure` chirp plays cleanly once the chirp ends instead of being silently dropped.

### Backend (`src/MediCareAI.Domain`, `Infrastructure`, `Api`)
- **`Entities.cs` & `ValidationRules.cs`:** Added backward-compatible `CompletionStatus` (`"complete"` / `"partial"` / `"empty"`) to `ExamResultSnapshot` and chronological `(ReceivedAtUtc, index)` sorting in `ExamResultSnapshotEvaluator.Build()` so out-of-order deliveries never corrupt stability windows.
- **`GroqAiProvider.cs`:** Enriched `BuildAnonymizedContextBlock()` with `measurementCompleteness`, per-metric `capturedUtc` ISO-8601 timestamps, explicit units (`°C surface only`, `bpm`, `%`), and `hardwareScope` explicitly prohibiting blood pressure, ECG, or glucose claims.
- **`VoiceWebSocketEndpoint.cs`:** Added `CancelActiveSttOnly()`, `micSuspended`, `case "suspend_mic":`, and `case "resume_mic":` — discards binary PCM frames and `speech_end` triggers while suspended WITHOUT closing the WebSocket, WITHOUT clearing `ephemeralHistory`, and WITHOUT interrupting `speak_local` TTS instructions!

### Frontend (`src/MediCareAI.Api/wwwroot/`)
- **`micSuspension.js` (new):** Deterministic, idempotent, epoch-guarded multi-reason suspension controller (`exam_measurement`, `user_mute`, `user_stop`, `logout`, `permission_revoked`, `privacy_restricted`).
- **`voiceSocket.js`:** Added `setSuspended(v, reason)` — stops PCM forwarding, VAD, and barge-in, clears pre-roll ring buffer on BOTH suspend and resume, keeps `WebSocket` and `MediaStream` open (zero repeated browser permission prompts, TTS preserved), and re-asserts `suspend_mic` if socket reconnects mid-measurement.
- **`guidedExam.js`:** Independent HR & SpO2 acceptance, chronological out-of-order & duplicate ID guard, bounded step acquisition timeout (`stepTimeoutMs = 45000 ms`, never auto-advancing on timer!), explicit `retryStep()`, reconnection preservation of accepted metrics, `isAcquiringMeasurement` signal, `acquiringBanner` (`"جارٍ القياس، يرجى الثبات."`), and concise Arabic guidance prompts.
- **`app.js`, `robotScene.js` & `product.css`:**
  - Wired `syncExamMicSuspension()` across all lifecycle boundaries; added subtle `"الاستماع متوقف مؤقتًا أثناء القياس"` pill (never covering Yaraani's face); added accessible `"إلغاء الفحص"` and `"طوارئ / مساعدة"` escape buttons during active exam (plus `"إعادة محاولة الخطوة"` in Exam UI and on timeout); preserved accepted measurements in Exam UI cards after finger removal; displayed clear `"نتائج جزئية"` badges for partial examinations.
  - Hardened `robotScene.js` reduced-motion lifecycle (`resume()`, `setState()`, `setAnimationState()`) to defensively cancel any active `requestAnimationFrame` handle immediately whenever `prefers-reduced-motion: reduce` is active, paired with a strengthened deterministic zero-extra-frame check in `tests/wwwroot/e2e_playwright.py` (eliminating the SwiftShader single-frame timing race seen in CI run `51781525224`).

---

## 5. Independent Examination Lifecycle & State Machine

Examination state (`guidedExam.js` + backend `ExamSession`) is decoupled from conversational voice execution:
- Voice turn cancellation, barge-in, STT errors, TTS fallbacks, and speech worker outages **never** cancel an active examination, reset accepted measurements, or close the session.
- State progression: `idle` -> `presence` (2 fresh `objectDetected=true` observations) -> `temperature` (`isAcquiringMeasurement=true`, 2 consistent MLX90614 readings within `1.5 °C` while `objectDetected=true`) -> `pulse` (`isAcquiringMeasurement=true`, independent MAX30100 HR within `15 bpm` and SpO2 within `4%`, independent of HW-511) -> `complete` (`isAcquiringMeasurement=false`).
- Exceptional transitions (all exit `isAcquiringMeasurement` cleanly):
  - **Timeout (`45 s` per step):** Enters `timed_out` without advancing; offers `retryStep()` or finishing with partial accepted results.
  - **Disconnection (`offline`):** Preserves already-accepted metrics; resumes active incomplete step upon reconnection.
  - **Cancellation / Completion:** Immediately releases measurement suspension and finalizes/immutably locks the server snapshot.

---

## 6. Automatic Microphone Suspension & Recovery Model

| Reason (`MIC_SUSPEND_REASONS`) | Activated When | Removed When | Can `exam_measurement` Resume Override It? |
| :--- | :--- | :--- | :---: |
| `exam_measurement` | Active online exam in `temperature` or `pulse` acquisition/stabilization/validation on Robot screen | Measurement accepted, failed, timed out, cancelled, completed, device disconnected, emergency help triggered, or Robot screen exited | N/A (self) |
| `user_mute` | User taps Mute or speaks mute command | User explicitly unmutes | **NEVER** |
| `user_stop` | User taps Stop (`إيقاف`) | User explicitly taps Start (`ابدأ المحادثة`) | **NEVER** |
| `logout` | Logout or 401 session expiration (`bumpEpoch()`) | Next authenticated login | **NEVER** |
| `permission_revoked` | Browser microphone track ends / permission denied | User explicitly re-activates and grants mic | **NEVER** |
| `privacy_restricted` | Privacy restriction active | User clears privacy restriction | **NEVER** |

- **During Suspension:** Zero PCM audio forwarded, zero VAD/barge-in/STT requests, pre-roll ring buffer cleared on both enter and exit, WSS & MediaStream kept alive (no repeated permission dialogs), concise Arabic TTS guidance continues playing, and **no internal mic state announcements are spoken aloud**.
- **Safety Escape Controls:** Because voice commands are paused during measurement, `"إلغاء الفحص"` and `"طوارئ / مساعدة"` remain immediately visible below the robot stage (desktop & mobile, never covering Yaraani's face). Tapping `"طوارئ / مساعدة"` immediately lifts measurement suspension, triggers deterministic local emergency guidance + calm coral-red `emergency` expression, and explicitly states that the device does not detect emergencies automatically while listening is paused.

---

## 7. Measurement Validation Rules & Rationale (Engineering Validity ≠ Clinical Accuracy)

- **MLX90614 Surface Temperature:** Firmware requires finite `ambientC ∈ [-10, 60] °C` AND `surfaceC ∈ [0, 60] °C` AND debounced `objectDetected == true`, 3 consistent samples within `1.5 °C` in a 5-sample median window (tolerating 1 shared-I2C glitch). Backend snapshot accepts `25–45 °C` with `objectDetected == true` and marks `confirmed_stable` on 2 consecutive readings within `1.5 °C`. Reported strictly as **surface temperature (`حرارة السطح`)**, never core body temperature.
- **MAX30100 Heart Rate & SpO2:** Firmware validates `bpm ∈ [30, 220]` (3 consistent beats within `15 bpm`) and `spo2 ∈ [50, 100]` (3 consistent beats within `4%`) **independently**, with zero dependency on HW-511. `bpm <= 0` or `> 3000 ms` silence clears immediately (finger removed); single motion/saturation glitches are dropped without nuking valid history (2 consecutive artifacts clear the affected window). Missing values remain `null` — never fabricated, clamped, or interpolated.
- **HW-511 Binary IR Presence:** Active-LOW (`LOW == present`), `300 ms` onset / `500 ms` release debounce; gates non-contact MLX90614 surface readings only; never infers distance or position.

---

## 8. Physical LED & Buzzer Behavior

| System / Examination State | Blue LED (GPIO 23) | Yellow LED (GPIO 19) | Red LED (GPIO 18) | Active Buzzer (GPIO 25) |
| :--- | :--- | :--- | :--- | :--- |
| Boot / Wi-Fi / NTP / TLS startup | Blinking (`500 ms`) | OFF | OFF | Silent |
| Connected & Ready (no active exam) | Steady ON | OFF | OFF | Silent |
| Active Examination Session (including during mic suspension) | Steady ON | Blinking (`500 ms`) | OFF | Silent (never affected by browser mic suspension) |
| Confirmed Exam Completion (`status == "completed"`) | Steady ON | OFF | OFF | Single short `180 ms` beep (queued safely if overlapping a failure chirp; never repeated) |
| Exam Cancelled / Timed Out (`cancelled` / `timed_out`) | Steady ON | OFF | OFF | Silent (completion beep suppressed) |
| Connection Lost (Wi-Fi / NTP / Heartbeat failure) | OFF | OFF | Blinking (`300 ms`) | One-time double chirp (`120-100-120 ms`, `15 s` anti-flap cooldown) |
| Sensor Initialization Failure (MLX90614 or MAX30100) | OFF | OFF | Steady ON | One-time double chirp latched once per boot |
| Cold Reboot with Historical Completed Session | Startup blink -> Steady | OFF | OFF | Silent (pre-boot sessions never buzz) |

*Note: LEDs and buzzer indicate engineering connectivity and examination lifecycle states only — they are NOT clinically validated medical alarms.*

---

## 9. Automated Verification & Regression Results

*(Automated & simulated verification — distinct from physical hardware testing below.)*

| Suite | Coverage | Result |
| :--- | :--- | :---: |
| `python scripts/check_architecture.py` | 4-layer Clean Architecture dependency boundaries | **PASS** |
| `dotnet build MediCareAI.slnx -c Release` | Full .NET 10 solution build (`0` warnings, `0` errors) | **PASS** |
| `node --test tests/wwwroot/wwwroot.test.mjs` | **35/35** tests including P16 independent HR/SpO2, timeout without auto-advance, explicit retry, out-of-order rejection, finger-removal & reconnect preservation, `micSuspension` multi-reason + epoch isolation, and `voiceSocket` zero-PCM/zero-barge-in/pre-roll-clear suspension & zero-reprompt recovery | **PASS (35/35)** |
| `scripts/p16_exam_smoke.py` | Cross-device ownership isolation (`409`), independent HR + null SpO2, HW-511 independence, finger-removal snapshot preservation (`completionStatus="partial"`), duplicate idempotency vs `409` conflict, post-completion immutability (`409`), server restart SQLite durability, and live Groq mock prompt verification (`capturedUtc`, units, `partial`, `hardwareScope`) | **PASS** |
| `scripts/wwwroot_smoke.py` + `scripts/voice_ws_smoke.py` | Standalone `dotnet publish` asset serving (`/js/micSuspension.js`, `/models/yaraani-character.glb`), strict CSP, cookie auth, RBAC, AND live `/ws/voice` `suspend_mic` dropping PCM/`speech_end` + `resume_mic` keeping socket alive + logout revocation | **PASS** |
| `xtensa-esp32-elf-g++ -fsyntax-only -std=c++11 -Wall -Wextra -Werror` | Local ESP32 toolchain strict syntax verification of `SensorQuality.h` and `Indicators.h` | **PASS** |
| GitHub Actions `Backend CI` (Linux `g++` native C++ firmware tests + full backend/MQTT/SQLite/HTTPS/WSS + Playwright E2E including P16 suspended-mic UI, emergency escape, and strengthened reduced-motion zero-extra-frame check) | Native execution of `sensor_quality_test.cpp`, `indicators_test.cpp`, `mqtt5_packet_test.cpp`, `tls_verify_test.cpp`, `wwwroot.test.mjs` (`35/35`), `p16_exam_smoke.py`, `groq_mock_smoke.py`, `voice_ws_smoke.py`, `wwwroot_smoke.py`, R05 SQLite compatibility, and Playwright E2E (`p16-exam-suspended-desktop.png` verified) | **PASS** ([Run #51785917178](https://github.com/zeiadalhazmy/MediCareAI/actions/runs/51785917178), `2m39s`) |

---

## 10. Measured Behavior & Remaining Limitations

- **Verified Automated Measurements:**
  - `wwwroot.test.mjs` (35 tests): `471.6 ms` total execution.
  - `voiceSocket` suspension & recovery: `0` binary PCM frames sent, `0` VAD/barge-in events fired, `0` extra `getUserMedia` permission calls, `0` stale pre-roll frames flushed upon recovery.
  - `ExamResultSnapshot` preservation: `100%` retention of accepted surface temperature (`36.7 °C`) and heart rate (`74 bpm`) across trailing all-null finger-removal frames and server restart.
- **Honest Limitations (Not Fabricated):**
  - Physical ESP32 acquisition time, rejection rate, and motion-artifact resilience on live skin/fingers have **NOT** been benchmarked in this pass because physical flashing is gated behind owner approval.
  - Sensors remain uncalibrated educational prototypes; MLX90614 measures surface temperature only, and MAX30100 SpO2 accuracy depends heavily on finger warmth, pressure, and ambient light shielding.
  - Browser microphone suspension silences audio capture inside the application during measurement (`45 s` bounded timeout per step); the device cannot detect voice emergencies while suspended (covered by the immediate UI `"طوارئ / مساعدة"` escape button).

---

## 11. Firmware Deployment Gate, Upload & Rollback Instructions

**Physical ESP32 was NOT flashed during this pass.**

### Changed Firmware Source Files
- `firmware/esp32/MediCareAI/SensorQuality.h`
- `firmware/esp32/MediCareAI/Indicators.h`
- `firmware/esp32/MediCareAI/LanTransport.h`
- `firmware/esp32/MediCareAI/MediCareAI.ino` (preserves `BuzzerEnabled = true`, all GPIO pins, `MAX30100_LED_CURR_7_6MA`, and `DeviceSecrets.h`)

### Wiring Compatibility Assessment
- **100% wiring-compatible** with existing hardware: zero pin changes, zero LED current changes, zero I2C clock changes (`100 kHz`), zero `DeviceSecrets.h` or TLS certificate regeneration required.

### Upload Instructions (Only After Owner Approval)
1. Open `D:\IoT Project\MediCareAI\firmware\esp32\MediCareAI\MediCareAI.ino` in **Arduino IDE** (`ESP32 Dev Module`, ESP32 Arduino Core `2.0.17`, `ArduinoJson 7.4.3`).
2. Confirm local `DeviceSecrets.h` is untouched and `BuzzerEnabled = true` in `MediCareAI.ino`.
3. Click **Verify / Compile** and confirm zero warnings/errors.
4. Connect ESP32 via USB, select the COM port, and click **Upload**.
5. Open Serial Monitor (`115200 baud`) and confirm `LAN heartbeat OK` and independent `"hasHeartRate"` / `"hasSpO2"` diagnostic JSON fields.

### Rollback Procedure
```powershell
cd "D:\IoT Project\MediCareAI"
git checkout 5e12aebe7168e7e6546a8a88e3cee797b7917640 -- firmware/esp32/MediCareAI/SensorQuality.h firmware/esp32/MediCareAI/Indicators.h firmware/esp32/MediCareAI/LanTransport.h firmware/esp32/MediCareAI/MediCareAI.ino
```
Then re-enable `constexpr bool BuzzerEnabled = true;` in `MediCareAI.ino` and re-upload via Arduino IDE.

### Physical Acceptance Checklist (Pending Owner Hardware Test)
- [ ] Cold boot ESP32: Blue blinks -> steady ON once Wi-Fi + NTP + HTTPS heartbeat succeed; buzzer silent on boot.
- [ ] Start exam on Yaraani desktop & mobile: Yellow blinks (`500 ms`), Yaraani instructs Step 1 (presence), Step 2 (surface temp), Step 3 (pulse/SpO2).
- [ ] Speak loudly / play background speech during Step 2 & Step 3: confirm top badge shows `"الاستماع متوقف مؤقتًا أثناء القياس"`, zero STT turns fire, measurement continues undisturbed, and TTS instruction finishes cleanly.
- [ ] Verify independent HR lock when SpO2 takes longer, and verify lifting finger after measurement preserves accepted results in UI & AI replies.
- [ ] Verify automatic listening recovery immediately after `"تم القياس بنجاح."` with zero mic re-prompt, AND verify explicit user Mute before/during measurement is NEVER overridden.
- [ ] Test `"طوارئ / مساعدة"` and `"إلغاء الفحص"` escape controls during active measurement.
- [ ] Finish exam -> single `180 ms` completion beep on GPIO 25; cancel exam -> silent; disconnect Wi-Fi -> Red blinks + single double-chirp.

---

## 12. Evidence-Based Future Hardware Expansion Proposal (Proposal Only — Not Implemented)

Based on observed limitations of the current educational hardware:

1. **Replace MAX30100 with MAX30102 / MAX30105 (or MAX30101):**
   - *Evidence:* MAX30100's 16-bit ADC and older ambient-light cancellation frequently yield preliminary `spo2 == 0` and drop SpO2 lock under low perfusion or minor finger motion. MAX30102 offers an 18-bit ADC, dedicated ambient-light cancellation, and higher SNR on the same I2C bus.
2. **Replace Binary HW-511 IR Sensor with VL53L0X Time-of-Flight (ToF) Distance Sensor:**
   - *Evidence:* HW-511 only outputs binary presence/absence and cannot verify MLX90614's field-of-view distance (`~3–5 cm`), causing surface temperature variance from target distance changes. VL53L0X provides millimeter-level standoff guidance over I2C so Yaraani can accurately guide target positioning.
3. **Optional Future Certified Peripheral Integration (BLE):**
   - If clinical-grade blood pressure, core temperature, or SpO2 is ever required in a future phase, integrate FDA/CE-cleared BLE medical peripherals rather than attempting clinical calibration of uncertified raw breakout modules.

---

## 13. Launching the Updated Application & Local Speech Worker

Run in two PowerShell terminals on the host workstation (`D:\IoT Project\MediCareAI`):

### Terminal 1 — Local Speech Worker (Faster-Whisper + SILMA TTS on RTX A3000)
```powershell
cd "D:\IoT Project\MediCareAI"
.\scripts\speech\start_speech_worker.ps1 -BaseDir "D:\IoT Project\MediCareAI-Speech" -Port 5109 -Device auto -TtsEngine auto
```
Optional readiness check in another shell:
```powershell
.\scripts\speech\check_speech_health.ps1 -Port 5109
```

### Terminal 2 — Updated Yaraani Backend & Web Application (LAN HTTPS/WSS + MQTT TLS)
*(Ensure `GROQ_API_KEY` is set in the server environment if using live Groq conversational intelligence; replace `-ServerIp` and `-AllowedCidr` with your LAN IP/subnet.)*
```powershell
cd "D:\IoT Project\MediCareAI"
$env:MEDICARE_AI_PROVIDER = "Groq"
.\scripts\start_lan_demo.ps1 -ServerIp 192.168.8.111 -AllowedCidr 192.168.8.0/24 -SpeechWorkerUrl http://127.0.0.1:5109
```
Then open `https://192.168.8.111:5443` on your laptop or mobile browser (with the local LAN CA trusted).

---

## 14. Final Verification Commits & CI Links

- **Code & Test Verification Commit:** `99cbe955b9446f17f8e35b6a71c0132f301ae41e`
- **Verified Green `Backend CI` Run:** [Run #51785917178](https://github.com/zeiadalhazmy/MediCareAI/actions/runs/51785917178) — **PASS** (`2m39s`, all 17 steps green including native C++ firmware tests, `35/35` JS unit tests, `p16_exam_smoke.py`, `voice_ws_smoke.py`, `wwwroot_smoke.py`, R05 SQLite compatibility, and Playwright E2E with `p16-exam-suspended-desktop.png`)
- **Draft PR:** [#14](https://github.com/zeiadalhazmy/MediCareAI/pull/14) (kept open and unmerged pending owner physical hardware acceptance)
