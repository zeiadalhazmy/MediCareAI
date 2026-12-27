# P27-A — Yaraani Incremental Hardware Integration & Acceptance Plan

- **Product:** يرعاني (`Yaraani`) — «نرعاك بين أهلك» (`zeiadalhazmy/MediCareAI`)
- **Branch:** `feature/interactive-robot`
- **Verified Baseline SHA:** `8eca382897ef7603ff16ba32f967d9859a1807c6` (P26-R01)
- **Purpose:** Define 8 safe, incremental, independently testable and rollbackable hardware integration gates (**P27-B+**) so existing verified P11–P26-R01 functionality is never broken during physical expansion.

---

## 1. Recommended Implementation Sequence

```mermaid
flowchart LR
    P27A["P27-A Approved: Hardware and Arch Sign-off"] --> G1["Gate 1: Physical Buttons"]
    G1 --> G2["Gate 2: Speaker Output"]
    G2 --> G3["Gate 3: Mic Input and Voice Loop"]
    G3 --> G4["Gate 4: Distance Positioning"]
    G4 --> G5["Gate 5: Weight HX711"]
    G5 --> G6["Gate 6: Blood Pressure"]
    G6 --> G7["Gate 7: Combined Exam and Audio"]
    G7 --> G8["Gate 8: Full Regression and Field Sign-off"]
```

**Guiding Principle:** Build the browser-independent **interaction spine first** (Gates 1–3 on Node B while leaving the verified P11 Sensor Node A completely untouched), then expand **sensing capabilities** one sensor at a time (Gates 4–6), then verify **full multi-surface orchestration and soak reliability** (Gates 7–8).

---

## 2. Incremental Integration Gates (G4)

### Gate 1 — Physical Control Buttons & Command Transport

- **Prerequisites:**
  - Owner approves Dual-ESP32 architecture (or ESP32-S3 alternative) and confirms button count & enclosure wiring.
  - Verified `5V` bench power and isolated SQLite backup created via `scripts/backup_restore_sqlite.py`.
- **Implementation Scope:**
  - Firmware (Node B): 6 debounced Active-LOW buttons (`40 ms` debounce, `> 10 s` stuck-button guard), monotonic `commandId` (`<bootId>-<seq>`).
  - Backend: Authenticated `POST /api/v1/stations/{stationId}/bind` (explicit patient lease) + `POST /api/v1/device-commands` (`X-Device-Key` + `commandId` dedup) mapping strictly to deterministic server actions (`start_exam`, `cancel_exam`, `select_scope`, `repeat_instruction`, `mic_mute_toggle`, `emergency_help`).
- **Measurable Acceptance Criteria:**
  - Button debounce rejects contact bounce `< 40 ms` with `0` duplicate exam starts across 50 rapid presses.
  - Replaying identical `commandId` returns idempotent `200` with zero duplicate sessions.
  - Emergency button works even when station is unbound and invokes deterministic `emergency_override` with `0` Groq calls in `< 150 ms` server latency.
  - Unbound station rejects personal exam/history commands (`409 station_unbound`) without exposing any user data.
- **Failure Scenarios Tested:** Contact bounce burst, stuck button (`> 10 s`), Wi-Fi drop during button press + retry with same `commandId`, revoked `X-Device-Key` (`401`), unauthorized cross-user binding attempt (`403`).
- **Rollback Procedure:** Disable Node B power/feature flag (`MEDICARE_PHYSICAL_STATION_ENABLED=false`), unbind station, keep Node A and Web UI operating on P26-R01 baseline unchanged.

---

### Gate 2 — Speaker Output & Hardware Audio Downlink

- **Prerequisites:**
  - Gate 1 passed.
  - Owner verifies speaker impedance/wattage, `2× MAX98357A` I2S amps, and dedicated `5V / >= 3A` power supply with bulk decoupling (`470–1000 µF`).
- **Implementation Scope:**
  - Backend: Authenticated `WSS /ws/device-audio` downlink streaming server-resampled `16 kHz 16-bit mono PCM` from existing `SILMA TTS v1`, plus `audio_start` / `audio_end` / `audio_stop` control frames and `audioOwner` arbitration with Web UI.
  - Firmware (Node B): I2S TX driver + `16–32 KB` ring buffer + software volume/mute + `playback_started` / `playback_ended` telemetry (wired into P26-R01 reminder delivery ack!).
- **Measurable Acceptance Criteria:**
  - Clean, intelligible Arabic female SILMA speech from both speakers with `0` audible buffer underruns across 10 consecutive multi-sentence responses.
  - Time-to-first-audio on hardware `< 1.5 s` for cached phrases (greeting/confirmations) and within `+250 ms` of existing browser latency for dynamic replies.
  - Zero ESP32 brownouts or Wi-Fi disconnects at `100%` volume; free heap remains `>= 60 KB` during continuous playback.
  - Press **Emergency** or **Cancel** flushes I2S TX buffer (`audio_stop`) within `< 100 ms`.
  - When Node B plays audio, an open companion Web UI displays live captions silently without double-speaking.
- **Failure Scenarios Tested:** Wi-Fi disconnect mid-sentence (clean silence fade, no looping noise), invalid/truncated PCM frame, speech worker `503` outage (graceful error + optional local flash tone), speaker mute toggle, rapid `Repeat Instruction` clicks.
- **Rollback Procedure:** Set `audioOwner = web_client` (or disconnect Node B speakers); Web UI browser audio continues uninterrupted.

---

### Gate 3 — Microphone Input & Browser-Independent Voice Loop

- **Prerequisites:**
  - Gate 2 passed; physical acoustic separation between `INMP441` MEMS mic (`3.3V` verified!) and speakers verified.
- **Implementation Scope:**
  - Firmware (Node B): I2S RX (`16 kHz`, 24-bit → 16-bit PCM + DC high-pass filter), `20 ms` (`640 B`) binary frames to `WSS /ws/device-audio`, strict half-duplex mute during speaker playback + `300 ms` echo guard, instant **Mic/Interrupt** button barge-in, and strict compliance with server `suspend_mic` (`exam_measurement`) & sticky `USER_MUTE`.
  - Backend: Feed hardware PCM uplink directly into existing `Silero VAD` → `Faster-Whisper` → `AssistantUseCases` (Groq SSE + `AssistantPolicy`) → `SILMA TTS` pipeline, with zero browser open!
- **Measurable Acceptance Criteria:**
  - Complete 5-turn Arabic/Yemeni health conversation with **zero browser tabs open**.
  - Zero self-echo loops across 20 consecutive spoken replies at `75%` speaker volume.
  - Physical **Interrupt** button stops robot speech and opens mic within `< 200 ms`.
  - `suspend_mic` (`exam_measurement`) drops `100%` of uplink PCM frames while active and automatically resumes afterward without overriding `USER_MUTE`.
  - Zero raw audio files persisted to disk (`0` `.wav`/`.pcm` artifacts created).
- **Failure Scenarios Tested:** Mic physically disconnected (silent zero-frame detection, no infinite Whisper hallucinations), loud room noise during exam measurement (mic suspended -> exam unaffected), `> 25 s` continuous speech (cleanly bounded by `MaxPcmUtteranceBytes`), mid-utterance WSS drop & automatic reconnect, Groq outage (recoverable Arabic spoken error).
- **Rollback Procedure:** Set Node B to speaker+buttons-only mode (disable I2S RX flag); conversation remains available via existing browser `/ws/voice`.

---

### Gate 4 — Distance Measurement (Positioning Assistance)

- **Prerequisites:**
  - Gate 3 passed; owner verifies `VL53L0X` module (`3.3V`, I2C `0x29`).
- **Implementation Scope:**
  - Firmware (Node A): Non-blocking `VL53L0X` polling (`5 Hz` max) on existing `100 kHz` I2C bus (`GPIO 21/22`), additive `distanceMm` & `positioningStatus` fields in telemetry/capabilities.
  - Backend/Guided Exam: Use `distanceMm` strictly to guide user positioning before/during `MLX90614` surface temperature step (*«اقترب قليلًا من حساس الحرارة»* / *«ابتعد قليلًا»*).
- **Measurable Acceptance Criteria:**
  - I2C scan confirms all 3 devices cleanly (`0x29`, `0x57`, `0x5A`) with `0` bus lockups over 30-minute continuous run.
  - `MAX30100` `maxPulseGapMs` stays strictly `< 120 ms` (verified in serial diagnostics).
  - Distance accuracy within `±15 mm` across `50–200 mm` against physical ruler target.
  - Existing P11 `MLX90614` & `MAX30100` acceptance criteria remain 100% intact.
- **Failure Scenarios Tested:** `VL53L0X` unplugged or I2C NACK (reports `distanceMm: null, positioningStatus: "unavailable"` without crashing `MLX90614` or `MAX30100`), out-of-range target (`> 2000 mm`), dark/reflective surface noise.
- **Rollback Procedure:** Revert Node A firmware to verified P11 sketch (preserving `DeviceSecrets.h`) and disconnect `VL53L0X`; `HW-511` continues binary presence gating seamlessly.

---

### Gate 5 — Weight Measurement System (Load Cells + HX711)

- **Prerequisites:**
  - Gate 4 passed; owner verifies 4× 50 kg load-cell bridge + `HX711` (`3.3V` logic), mechanical platform, and a known reference mass (e.g., `5 kg` or `10 kg`).
- **Implementation Scope:**
  - Firmware (Node A): Non-blocking `HX711` driver active **only during Weight exam scope/step** (never blocking `MAX30100`), explicit `tare` + `scaleFactor` storage in NVS (`Preferences`), 5-sample median stability check (`±0.2 kg`).
  - Backend & UI: Additive `weightKg`, `weightStability`, `weightCalibrationStatus` contract; clear Arabic display distinguishing calibrated user-tared readings from `untared`/`unavailable`.
- **Measurable Acceptance Criteria:**
  - Untared or uncalibrated scale reports `weightKg: null, weightStability: "untared"` (never fabricates or reports raw ADC counts as kg).
  - After tare + known-mass calibration, repeatability on known reference mass is within `±0.2 kg` across 5 consecutive weighings.
  - Stepping off scale clears stability window immediately (never carries previous user's weight into next session).
  - `MAX30100` `maxPulseGapMs` remains `< 120 ms` during Pulse step (HX711 idle).
- **Failure Scenarios Tested:** Load-cell wire open/disconnected (`HX711` `DOUT` stuck HIGH -> `weightStability: "unavailable"`), overload (`> 200 kg`), user swaying/stepping off mid-read (`unstable`), power cycle (NVS calibration retained cleanly).
- **Rollback Procedure:** Disable `weight` capability flag on Node A and revert sketch if needed; existing temp/pulse/SpO2 exams and historical SQLite records remain untouched.

---

### Gate 6 — Blood Pressure Integration (Validated BLE GATT or Manual Entry)

- **Prerequisites:**
  - Gate 5 passed; owner confirms either (A) exact clinically validated commercial BLE GATT `0x1810` monitor model, OR (B) manual validated-cuff entry mode.
- **Implementation Scope:**
  - **Option A (BLE GATT `0x1810`):** Node B (or server BLE adapter) bonds to the specific validated monitor MAC, parses IEEE-11073 SFLOAT `0x2A35` Blood Pressure Measurement notifications (systolic, diastolic, MAP, pulse, timestamp, status flags), and submits via authenticated `POST /api/v1/simulation/readings` with `bpSource = "validated_ble_cuff"` and `bpDeviceModel`.
  - **Option B (Manual Entry):** Authenticated UI form + confirmed voice entry storing `bpSource = "manual_validated_cuff"` with explicit educational disclaimer.
  - **Prohibited:** Zero PPG-to-BP inference; zero experimental cuff-pressure hardware control.
- **Measurable Acceptance Criteria:**
  - Parsed systolic/diastolic/pulse values match the commercial cuff's LCD display `100%` identically across 5 consecutive measurements.
  - Invalid/corrupt BLE packets or `sys <= dia` are rejected (`400`) and logged safely without storing fabricated numbers.
  - AI context and reports explicitly label the BP source (`جهاز ضغط معتمد عبر BLE` or `إدخال يدوي من جهاز قياس ضغط`) and never issue hypertension diagnosis or medication changes.
- **Failure Scenarios Tested:** Cuff powered off / BLE out of range (`ble_device_not_found`, clean spoken prompt to retry or enter manually), cuff reports movement/irregular-heartbeat flag (propagated honestly), duplicate BLE retransmission (deduplicated via `measurementId`).
- **Rollback Procedure:** Disable BLE BP listener / hide manual BP scope; all prior exam scopes and historical BP records remain preserved safely.

---

### Gate 7 — Combined Physical Examination, Conversation & Multi-Surface Arbitration

- **Prerequisites:**
  - Gates 1–6 passed individually.
- **Implementation Scope:**
  - End-to-end orchestration combining physical buttons, hardware voice (Mic + Speakers), Node A sensors (`MLX90614`, `MAX30100`, `VL53L0X`, `HX711`), Gate 6 BP, P25/P26 proactive reminders (with hardware `playback_started` ack!), and optional companion Web UI.
- **Measurable Acceptance Criteria:**
  - Complete browser-less end-to-end journey: User presses **Start** (or says *«اشتي أفحص»* to robot mic) → mic suspends automatically during measurements → distance guides temp → temp confirms → pulse/SpO2 confirms → weight/BP (when in scope) confirms → buzzer + spoken Arabic summary → user asks follow-up question by voice → structured summary saved under bound owner only.
  - Simultaneous Web UI + Physical Device test: `0` duplicate sessions, `0` double-spoken audio overlaps, SignalR mirrors live progress accurately.
  - Proactive due reminder is suppressed during active exam & active conversation, announces once after greeting/idle via hardware speakers, and acknowledges ONLY after `playback_started`.
  - Physical Emergency button interrupts active exam & active speech within `< 200 ms`, cancels exam progression, and delivers deterministic emergency guidance with `0` Groq calls.
- **Failure Scenarios Tested:** Node A disconnects mid-exam (accepted measurements preserved, clean recovery), Node B Wi-Fi drops mid-reply (recovers cleanly without cancelling Node A exam), user switches bound patient account (zero cross-user data/summary/reminder leakage), Groq `503` outage during conversation.
- **Rollback Procedure:** Restore pre-gate SQLite backup via `scripts/backup_restore_sqlite.py restore` (offline boundary enforced) and revert Node A/B firmware to last green gate tag.

---

### Gate 8 — Full Regression, Reliability Soak & Physical Field Acceptance

- **Prerequisites:**
  - Gate 7 passed; all automated CI suites updated with new P27 contract & hardware-mock tests.
- **Measurable Acceptance Criteria:**
  - **Automated CI (100% green, zero weakened assertions):**
    - `check_architecture.py` (Clean Architecture boundaries intact).
    - `dotnet build MediCareAI.slnx -c Release` (`0 Warnings, 0 Errors`).
    - All C++ ESP32 unit tests (`mqtt5_packet_test`, `sensor_quality_test`, `indicators_test`, `tls_verify_test`, plus new button/ring-buffer/HX711/BP parser unit tests).
    - `tests/MediCareAI.Tests`, `wwwroot.test.mjs`, `p26`–`p16` smokes, R05 SQLite compatibility from R01, P09-A HTTPS/WSS/MQTT TLS/RBAC, Chromium Playwright E2E, and new P27 station/audio/capability smokes.
  - **Bounded Hardware Soak Test:** 30-minute continuous run of Node A + Node B + Server + Speech Worker with `0` MCU watchdog resets, `0` heap leak trend, `0` TLS verification bypasses, and `0` lost accepted measurements.
  - **Physical Owner Acceptance Checklist:** Live verification with real sensors, speakers, microphone, buttons, and backup/restore drill on an isolated DB copy.
- **Rollback Procedure:** Full documented rollback to P26-R01 (`8eca382897ef7603ff16ba32f967d9859a1807c6`) preserving all existing SQLite data, `DeviceSecrets.h`, TLS certificates, and speech models.

---

## 3. P27-B Entry Checklist (Required Before Writing Any Implementation Code)

Before starting **P27-B**, the project owner should confirm:
1. Approval of **Dual-ESP32 (Node A + Node B)** architecture (or confirm ESP32-S3 single-board details).
2. Confirmation of actual purchased / available hardware models from `docs/P27-A-HARDWARE-INVENTORY-AND-COMPATIBILITY.md` Section 4.
3. Approval of **Station Patient Binding** mode (`timed_session` default vs. `dedicated_home_user` opt-in).
4. Approval of Gate 1–8 sequence (starting with Gate 1 physical buttons + Gate 2 speaker output on Node B).
