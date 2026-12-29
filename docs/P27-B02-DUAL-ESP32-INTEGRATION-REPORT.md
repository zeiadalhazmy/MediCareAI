# P27-B02 — Yaraani Final Dual-ESP32 Hardware Integration Report

- **Product:** يرعاني (`Yaraani`) — «نرعاك بين أهلك» (`zeiadalhazmy/MediCareAI`)
- **Branch:** `feature/interactive-robot`
- **Draft PR:** [#14](https://github.com/zeiadalhazmy/MediCareAI/pull/14) *(remains Draft; NOT merged)*
- **Verified Starting Baseline SHA:** `a6c5e34097341e91bb438eae99e1620e4406a0bb` *(includes P27-B01 + R01 + R02, verified ahead of earlier `ff7acb84ade25357b5e94976f231245bdc26516f`)*
- **Flashing Status:** **NEITHER ESP32 BOARD WAS FLASHED** (pending explicit owner port/wiring review and flashing approval).
- **Field Acceptance Status:** **PENDING PHYSICAL ACCEPTANCE** — software, firmware builds, protocol tests, and CI verification are complete; physical acceptance requires live testing with the owner on `COM5` and `COM13`.

---

## 1. Honest Verification Matrix (Hardware vs. Software vs. Pending Field Acceptance)

| Subsystem / Capability | Verified on Physical Hardware | Verified in Software / CI | Pending Field Acceptance |
|---|---|---|---|
| **ESP32 #1 Core Sensors (`MLX90614`, `MAX30100`, `HW-511`, LEDs `18/19/23`, Buzzer `25`)** | Yes (P11–P16) | Yes (`sensor_quality_test`, `indicators_test`, Core 2.0.17 build) | Coexistence re-check after adding HC-SR04 + BLE scale (`maxPulseGapMs < 120 ms`) |
| **BLE Scale `IF_B2A` (`FFF0/FFF1`, kg-only, NVS binding, R01/R02)** | Yes (481 notifications, 5 physical weight cycles) | Yes (`ble_scale_protocol_test`, `p27_ble_scale_smoke.py`) | Production combined firmware live weigh-in on `COM5` |
| **`HC-SR04` Ultrasonic Positioning (`TRIG=32`, `ECHO=35` via 5V→3.3V divider)** | Not yet | Yes (non-blocking ISR + `DistanceFilter` median/No-Echo/stale tests + backend validation + UI cue) | Physical wiring check (divider verified `<= 3.3V`) + live echo/positioning test |
| **ESP32 #2 `MAX4466` Mic on `GPIO 34` (`8 kHz`, 12-bit, `ADC_11db`)** | Yes (isolated `AudioBench.ino` verified voice recording) | Yes (`audio_dsp_test`, Core 2.0.17 build, `p27_dual_esp32_smoke.py`) | Live wireless speech turn over `WSS /ws/device-audio` -> Faster-Whisper -> Groq |
| **ESP32 #2 `LM386` Speaker on `GPIO 26` (DAC2)** | Basic bench tone only (`MAX_DAC = 16` in `AudioBench.ino`; **NOT** proof of SILMA speech quality or conditioned input circuit) | Yes (`SafeDacMapper` strictly defaults to `bench_limited MAX_DAC=16`, 24 kHz WAV -> 8 kHz PCM16 server decimation) | **Verify physical AC coupling capacitor + voltage divider before enabling conditioned mode**; live SILMA voice clarity test |
| **Dual-ESP32 Station Pairing, `audioOwner`, `/ws/device-audio`, Browser Fallback** | Not yet | Yes (`MediCareAI.Tests`, `p27_dual_esp32_smoke.py`, `wwwroot.test.mjs` 63/63, GitHub Actions CI) | End-to-end two-board live demo with LAN HTTPS/WSS/MQTT TLS |
| **Unified Double-Click Launcher (`Launch-Yaraani.bat` + `scripts/start_yaraani.ps1`)** | Not yet | Yes (`-CheckOnly` pre-flight verified; strict speech-first gating implemented) | Owner double-click launch test on LAN host |

---

## 2. Final Electrical Wiring Table (Dual ESP32 Classic — No PSRAM Assumed)

### Board 1: Sensor Node (`yaraani-sensor-01` — Expected Port `COM5`)

| Component | Pin / Signal | ESP32 #1 GPIO | Supply / Electrical Requirement | Status / Notes |
|---|---|---|---|---|
| **MLX90614** (IR Surface Temp) | `SDA` / `SCL` (`0x5A`, `100 kHz`) | `GPIO 21` / `GPIO 22` | `3.3 V` + `GND` | Verified on hardware; surface temp ONLY |
| **MAX30100** (Pulse / SpO2) | `SDA` / `SCL` (`0x57`, `100 kHz`) | `GPIO 21` / `GPIO 22` | `3.3 V` + `GND` | Verified on hardware; keep `maxPulseGapMs < 120 ms` |
| **HW-511** (IR Presence) | `OUT` (Active-LOW) | `GPIO 27` | `3.3 V` + `GND` | **Preserved**; complementary to HC-SR04 |
| **Red / Yellow / Blue LEDs** | Anode via `220–330 Ω` resistor | `GPIO 18` / `19` / `23` | `3.3 V` Active-HIGH | Verified on hardware |
| **Active Buzzer** | Signal (`BuzzerEnabled = true`) | `GPIO 25` | `3.3 V` Active-HIGH | Verified on hardware |
| **HC-SR04** (Positioning) | `TRIG` | **`GPIO 32`** | `VCC = 5 V` (module), `GND` common | Non-strapping output; configurable via `YARAANI_HCSR04_TRIG_PIN` |
| **HC-SR04** (Positioning) | `ECHO` | **`GPIO 35`** *(input-only)* | **MANDATORY 5V → 3.3V Voltage Divider** (`1 kΩ` series from ECHO to GPIO 35 + `2 kΩ` from GPIO 35 to GND → `3.33 V`, or `1.8 kΩ + 3.3 kΩ` → `3.23 V`) | **NEVER connect 5 V ECHO directly to GPIO 35!** Non-blocking `CHANGE` ISR; positioning guidance only |
| **BLE Scale (`IF_B2A`)** | Bluetooth Low Energy (`FFF0/FFF1`) | Internal Radio | Scale batteries | Kilograms (`kg`) exclusively; NVS bound; R01/R02 integrity active |

### Board 2: Audio Node (`yaraani-audio-01` — Expected Port `COM13`)

| Component | Pin / Signal | ESP32 #2 GPIO | Supply / Electrical Requirement | Safety / Conditioning Requirement |
|---|---|---|---|---|
| **MAX4466** (Electret Mic + Preamp) | `OUT` | **`GPIO 34`** (`ADC1_CH6`) | **`VCC = 3.3 V`** (quiet regulated), `GND` | Input-only ADC1 (Wi-Fi safe); `12-bit`, `ADC_11db`; verified in `AudioBench.ino` |
| **LM386** (Audio Amplifier + Speaker) | `Audio IN` | **`GPIO 26`** (`DAC2`) | `5 V` rail for LM386 (separate decoupling `470 µF` + `100 nF` recommended), common `GND` | **CRITICAL:** LM386 absolute max input is `±0.4 V`. Firmware defaults to **`YARAANI_LM386_CONDITIONING_VERIFIED = 0` (`bench_limited`: `MAX_DAC = 16`, idle `0`)**. Enable conditioned mode (`1`) **ONLY** after adding an AC coupling capacitor (`1–10 µF`) + voltage divider (`10 kΩ` series + `1 kΩ` to GND or `10 kΩ` trimpot limiting input to `<= 0.30 Vpp`) |

> **Power & Grounding Rule:** Tie `GND` cleanly per board and avoid powering LM386 speaker peaks from the ESP32 `3.3 V` regulator. Keep ESP32 #1 and ESP32 #2 physically separated from speaker vibration/RF interference.

---

## 3. Firmware Architecture, Memory Footprint & Audio Safety

### A. ESP32 #1 — Sensor Node (`firmware/esp32/MediCareAI/`)
- **Additions in P27-B02:**
  - `SensorQuality::DistanceFilter` (`SensorQuality.h`): `20..2000 mm` validation, 5-sample median outlier filter (`±45 mm` spread), 3-miss No-Echo clearing, `3000 ms` stale expiry, positioning states (`too_close < 150 mm`, `in_range 150..450 mm`, `too_far > 450 mm`, `unavailable`).
  - Non-blocking `IRAM_ATTR` ISR (`MediCareAI.ino`) firing a `10 µs` trigger every `250 ms` — **zero `pulseIn()` blocking**, preserving `MAX30100` `maxPulseGapMs < 120 ms`.
  - Additive `distanceMm`, `positioningStatus` in MQTT payload and `nodeRole`, `stationId`, `firmwareVersion`, `mlxReady`, `maxReady`, `distanceReady`, `freeHeapBytes`, `maxPulseGapMs` in Heartbeat.
- **Measured ESP32 Core 2.0.17 Build (`Minimal SPIFFS 1.9MB APP with OTA/190KB SPIFFS`):**
  - **Flash:** `1,718,453 bytes` (**87%** of `1,966,080 B`) — `0` errors, `0` warnings.
  - **Static RAM:** `61,916 bytes` (**18%** of `327,680 B`, **`265,764 B`** free before runtime heap).

### B. ESP32 #2 — Audio Node (`firmware/esp32/YaraaniAudioNode/`)
- **Files:** `YaraaniAudioNode.ino`, `AudioDsp.h`, `AudioTransport.h`, `TlsVerify.h`, `AudioSecrets.h.example` (`AudioSecrets.h` gitignored).
- **Signal & Turn-Taking Pipeline:**
  - Verified **`8000 Hz`** default sampling rate (matching proven `AudioBench.ino`; configurable to `16000 Hz` via `YARAANI_AUDIO_SAMPLE_RATE` after field testing). Server `PcmAudioProcessor` resamples `8 kHz -> 16 kHz` for Faster-Whisper and decimates `24 kHz` SILMA WAV -> `8 kHz` PCM16 mono cleanly.
  - `AudioDsp::DcBlocker` (1st-order HPF `R=0.995`) + `MicSignalProcessor` (soft-limiter anti-clipping + gentle quiet-floor attenuation preserving Arabic consonants) + `AdaptiveVad` (`120 ms` onset, `240 ms` pre-roll buffer, `720 ms` hangover, `12 s` cap).
  - **Strict Half-Duplex (`HalfDuplexGate`):** Blocks mic during playback + `350 ms` room reverb tail + server `suspend_mic (exam_measurement)` + user mute. Full-duplex/acoustic barge-in is **NOT** claimed without proven AEC.
  - **Zero Heap Churn Streaming:** `16 KB` static `ByteRingBuffer` holds `~2.04 s` of pre-clamped DAC samples @ `8 kHz`, paced smoothly via `micros()` on Core 1 while Core 0 manages TLS 1.2/1.3 IPv4-SAN WSS `/ws/device-audio` + HTTPS Heartbeat + exponential reconnect backoff (`2s..15s`).
- **Measured ESP32 Core 2.0.17 Build (`Default 4MB with spiffs`):**
  - **Flash:** `925,477 bytes` (**70%** of `1,310,720 B`) — `0` errors, `0` warnings.
  - **Static RAM:** `76,176 bytes` (**23%** of `327,680 B`, **`251,504 B`** free before runtime heap).

---

## 4. Backend, Web UI & Unified Double-Click Launcher

- **Backend (Clean Architecture Verified by `scripts/check_architecture.py`):**
  - **Domain:** `PhysicalStationBinding`, `StationStatusSnapshot`, `StationRule`, `DeviceHardwareDiagnostics`, additive `DistanceMm`/`PositioningStatus` on `ReadingInput`/`Reading`.
  - **Application:** `PcmAudioProcessor` (pure C# PCM16 resampler + RIFF/WAVE parser), `StationUseCases` (strict per-user lease binding, 409/403 cross-user protection, `audioOwner` arbitration & automatic browser fallback).
  - **Infrastructure:** Additive SQLite table `physical_stations` + nullable columns on `devices` (100% R05 backward compatible).
  - **Api:** Authenticated `WSS /ws/device-audio` (`DeviceAudioWebSocketEndpoint.cs` + `DeviceAudioSocketRegistry`) with `X-Device-Id` + `X-Device-Key` constant-time SHA-256 auth, deterministic Emergency precedence (works even when unbound, 0 Groq calls), Arabic/Yemeni voice exam commands, automatic `suspend_mic`/`resume_mic` synchronized with Sensor Node exam sessions, instant socket termination on device revocation or station unbind, and owner-scoped SignalR `StationAudioEvent`.
- **Web UI (`src/MediCareAI.Api/wwwroot/`):**
  - Preserves Yaraani identity, 3D robot, and clean patient Home screen.
  - Adds Settings -> **محطة يرعاني ومخرج الصوت** card (`bind-station`, `unbind-station`, `audioOwner` selector, automatic browser fallback notice).
  - Adds separate collapsed **التشخيص التقني للوحين ESP32 ومحرك الصوت** diagnostics showing both boards, sensors, HC-SR04, BLE scale, MAX4466, LM386 `bench_limited` warning, Heap, and `maxPulseGapMs`.
  - Shows complementary HC-SR04 positioning cues during active presence/temperature steps without replacing HW-511 or auto-starting exams.
- **Unified Double-Click Launcher (11-Step Automated Orchestrator):**
  - **[Launch-Yaraani.bat](file:///D:/IoT%20Project/MediCareAI/Launch-Yaraani.bat)** invokes **[scripts/yaraani_dual_esp32_orchestrator.ps1](file:///D:/IoT%20Project/MediCareAI/scripts/yaraani_dual_esp32_orchestrator.ps1)** enforcing all 11 steps automatically without opening Arduino IDE or starting services manually:
    1. Checks `arduino-cli` (or verified installed `arduino-builder.exe` + `esptool.exe 4.5.1` + ESP32 Core `2.0.17`), `.NET 10 SDK`, libraries, LAN IP/CIDR, existing TLS certs & SQLite DB, Speech venv, and read-only GPU VRAM (never kills Ollama).
    2. Verifies `DeviceSecrets.h` / `AudioSecrets.h` gitignore isolation, preserves existing `DeviceSecrets.h`/`ca.pem`/`demo.db`, detects the active Sensor `DEVICE_ID`, and computes firmware source hashes.
    3. Inspects `COM5` (Sensor Node) & `COM13` (Audio Node) USB serial ports and verifies ESP32 Classic chip identity & MAC via `esptool.exe chip_id` (blocking swapped cables or non-Classic chips).
    4. Prints the complete wiring & electrical safety review table (HC-SR04 5V→3.3V divider on GPIO 35; LM386 `bench_limited MAX_DAC=16` on GPIO 26).
    5. On first-time setup (or explicit `Launch-Yaraani.bat --reflash`), builds & flashes both boards automatically after **one explicit `[Y/N]` user confirmation** and records verified hashes/MACs in `%LOCALAPPDATA%\MediCareAI\lan-<IP>\esp32-flash-state.json`.
    6. Skips compiling and flashing automatically on all subsequent double-click launches.
    7. Starts or reuses Local Speech Worker (`Faster-Whisper` + `SILMA`) without duplicates.
    8. Waits strictly for `/health` confirming **BOTH** `faster-whisper:*` AND `silma-tts*` before starting Backend.
    9. Starts ASP.NET Core Backend + MQTT TLS `8883` using existing certs/DB and in-memory credentials (zero printed secrets, zero duplicate instances).
    10. Waits for Backend `/health` (verified with `--cacert ca.pem`) and opens Yaraani Web UI automatically.
    11. Provisions `yaraani-audio-01` & `AudioSecrets.h` on first setup if missing, then polls live wireless status of ESP32 #1 (`MLX90614`, `MAX30100`, `HC-SR04`, BLE scale, Heap, `maxPulseGapMs`) and ESP32 #2 (`WSS /ws/device-audio`, `MAX4466`, `LM386` safety mode, `audioOwner`, browser fallback).
  - Supports flags: `Launch-Yaraani.bat --check-only` (read-only pre-flight), `--reflash` (force re-flash), `--skip-flash` (runtime only).

---

## 5. Exact Guide to Flash Each ESP32 Board (ONLY After Owner Approval)

### Step A: Register `yaraani-audio-01` & Create `AudioSecrets.h` (Keep Existing `DeviceSecrets.h` Untouched!)
1. Keep existing `firmware/esp32/MediCareAI/DeviceSecrets.h` (`yaraani-sensor-01`) **untouched**.
2. In Yaraani Admin Settings (or `POST /api/v1/devices` with `X-Admin-Key`), register `yaraani-audio-01` and copy its one-time 64-hex `deviceKey`.
3. Copy `firmware/esp32/YaraaniAudioNode/AudioSecrets.h.example` to `firmware/esp32/YaraaniAudioNode/AudioSecrets.h` (gitignored), filling `WIFI_SSID`, `WIFI_PASSWORD`, `SERVER_HOST` (`192.168.8.111`), `DEVICE_ID` (`yaraani-audio-01`), `DEVICE_KEY`, and the exact same `ROOT_CA` PEM from `DeviceSecrets.h`.

### Step B: Flash ESP32 #1 — Sensor Node (`COM5`)
1. Verify HC-SR04 wiring: `TRIG -> GPIO 32`, `ECHO -> 1 kΩ / 2 kΩ divider -> GPIO 35` (confirm divider voltage `<= 3.33 V` before power-on!), `HW-511` remains on `GPIO 27`.
2. Open `firmware/esp32/MediCareAI/MediCareAI.ino` in Arduino IDE (`ESP32 Core 2.0.17`, `ArduinoJson 7.4.3`).
3. Tools: **Board:** `ESP32 Dev Module` | **Partition Scheme:** **`Minimal SPIFFS (1.9MB APP with OTA/190KB SPIFFS)`** | **Port:** **`COM5`**.
4. Upload and verify in Serial Monitor (`115200`): `LAN heartbeat OK`, `mlxReady:true`, `maxReady:true`, `distanceReady:true`, `maxPulseGapMs < 120`, and `freeHeap`.

### Step C: Flash ESP32 #2 — Audio Node (`COM13`)
1. Verify `MAX4466` (`3.3V`, `GND`, `OUT -> GPIO 34`) and `LM386` (`IN -> GPIO 26`). Keep `YARAANI_LM386_CONDITIONING_VERIFIED = 0` until external AC coupling capacitor + voltage divider is physically verified!
2. Open `firmware/esp32/YaraaniAudioNode/YaraaniAudioNode.ino` in Arduino IDE (`ESP32 Core 2.0.17`, `ArduinoJson 7.4.3`).
3. Tools: **Board:** `ESP32 Dev Module` | **Partition Scheme:** **`Default 4MB with spiffs (1.2MB APP/1.5MB SPIFFS)`** | **Port:** **`COM13`**.
4. Upload and verify in Serial Monitor (`115200`): `Yaraani Audio Node (yaraani-audio-01) rate=8000Hz ... safety=bench_limited maxDac=16` and `Audio WSS connected (/ws/device-audio)`.

---

## 6. Field Acceptance Plan & Final University Demo Scenario

### Field Acceptance Sequence
1. **Board #1 Isolated (`COM5`):** Confirm Wi-Fi + TLS heartbeat, `HC-SR04` distance (`too_close`/`in_range`/`too_far`/`No Echo`), `HW-511` presence, `MLX90614` temp, `MAX30100` pulse/SpO2 (`maxPulseGapMs < 120 ms`), LEDs/buzzer, and `IF_B2A` BLE scale (`kg` only, no stale/duplicate frames).
2. **Board #2 Isolated (`COM13`):** Confirm `WSS /ws/device-audio` TLS handshake, `MAX4466` VAD capture -> Faster-Whisper Arabic transcript accuracy, `LM386` safe output playback without distortion/overheating, and half-duplex silence during playback (zero self-echo).
3. **Integrated Dual-ESP32 + Server + UI:** Double-click `Launch-Yaraani.bat`, sign in, bind `station-01` in Settings, verify `audioOwner = physical_device`, test unplugging ESP32 #2 -> automatic browser audio fallback -> replugging ESP32 #2 -> seamless recovery.

### Final University Demo Scenario (7 Minutes)
1. **Launch (0:30):** Double-click `Launch-Yaraani.bat` — show pre-flight check, Faster-Whisper + SILMA readiness, Backend startup, and automatic browser open.
2. **Station Pairing & Privacy (1:00):** Sign in, open Settings -> bind `station-01` to user account, show collapsed Technical Diagnostics confirming both ESP32 boards (`yaraani-sensor-01` & `yaraani-audio-01`), sensors, and BLE scale online.
3. **Natural Face-to-Face Greeting (0:45):** Approach Yaraani and say *«مرحبا يا يرعاني»* -> robot greets naturally in Arabic (*«أنا يرعاني، رفيقك الصحي الذكي. نرعاك بين أهلك»*) via SILMA with synchronized 3D robot animation.
4. **Guided Examination with Auto Mic Suspension & Distance Cue (2:30):** Say *«اشتي أقيس حرارتي»* (or *«ابدأ الفحص الشامل»*) -> show ESP32 #2 mic automatically suspended (`exam_measurement`), HC-SR04 positioning cue guiding distance alongside HW-511, MLX90614 + MAX30100 confirmed readings, buzzer completion tone, and Arabic spoken results.
5. **Smart BLE Scale & BMI (1:00):** Say *«اشتي أقيس وزني»* -> step on `IF_B2A` -> show stable kg-only readout + server-computed BMI (from optional Health Profile height) with zero fabricated body composition.
6. **Health Records & Emergency Safety Boundary (1:00):** Ask *«كيف كانت نتيجة الفحص؟»*, show Arabic RTL Health Report, demonstrate immediate deterministic emergency override (zero Groq latency) and unplugging ESP32 #2 to show instant browser audio fallback.

---

## 7. Deferred Expansions (Out of Scope for P27-B02)
Kept cleanly extensible without altering or breaking current functionality:
- Physical control buttons (6-button module on Node B).
- Local readings/eyes OLED/TFT display.
- Validated Bluetooth blood pressure monitor (`BLE GATT 0x1810` or clearly labelled manual entry — **NEVER inferred from MAX30100**).
- Second speaker / stereo Class-D I2S amplifier (`2× MAX98357A`) + `INMP441` I2S MEMS microphone.
- Mobile-controlled robot mobility wheels.

---

## 8. Rollback Plan
- **Git / Backend / Web UI:** Revert or check out verified P27-B01-R02 checkpoint `a6c5e34097341e91bb438eae99e1620e4406a0bb`. All P27-B02 SQLite changes (`physical_stations` table + nullable `devices` columns) are strictly additive and safe for existing databases.
- **ESP32 #1 (`COM5`):** Re-flash `MediCareAI.ino` from `a6c5e34097341e91bb438eae99e1620e4406a0bb` using `Minimal SPIFFS` (existing `DeviceSecrets.h` remains valid).
- **ESP32 #2 (`COM13`):** Unplug or re-flash `AudioBench.ino`; Yaraani Web UI automatically falls back to browser microphone/speaker (`audioOwner = web_client`) with zero downtime.

---

## 9. P27-B02-R02 — Physical Audio Routing & Station Integration Fix

Resumed from `47eeee19696dee48924daad407885002ff0d9264` after live Dual-ESP32 field testing on `COM5` (`esp32-medical-demo`) and `COM13` (`yaraani-audio-01`):

| Confirmed Field Defect | Root Cause | Fix Implemented | Verification |
|---|---|---|---|
| **1. Laptop Mic & Speaker Remained Active Under `physical_device`** | `app.js` updated `state.stations` and captions on `StationAudioEvent`, but `autoInitializeVoiceExperience`, `connectVoiceSocketAndMic`, `startVoiceAssistantListening`, `scheduleVoiceAutoResume`, `speakVoiceAssistant`, and text-chat voice handlers did not enforce `activeAudioOwner === 'physical_device'`. | Added `MIC_SUSPEND_REASONS.PHYSICAL_AUDIO_OWNER` (`micSuspension.js`) and authoritative `syncPhysicalAudioRouting()` in `app.js`: when `activeAudioOwner === 'physical_device'`, immediately stops browser TTS, closes `/ws/voice`, releases laptop mic, blocks all browser audio paths, and routes spoken guidance/results/replies exclusively through `POST /api/v1/stations/{stationId}/speak` to ESP32 #2; automatically restores browser fallback on disconnect and reclaims physical routing on reconnect. | `wwwroot.test.mjs` (`P27-B02-R02` real `mountApp()` integration test — 64/64 PASS). |
| **2. Station Card Showed Sensor Node Offline While Diagnostics Showed `esp32-medical-demo` Online** | `StationUseCases` defaulted `station-01.sensorDeviceId` to nonexistent placeholder `yaraani-sensor-01` instead of the real active Sensor Node (`esp32-medical-demo`). | Added `StationUseCases.ResolveEffectiveSensorDeviceId(...)` auto-healing `station-01` to the real active Sensor Node (`esp32-medical-demo`) across `ListStationsForActor`, `BindStation`, `FindStationForSensorDevice`, and `DeviceAudioWebSocketEndpoint` while preserving all existing device keys, sessions, and readings. | `MediCareAI.Tests` (`TestP27B02DualEsp32StationAndAudio` R02) + `p27_dual_esp32_smoke.py`. |
| **3. Guided Exam Cues / Results Needed Direct Physical Playback & Live State Sync Without Reboot** | Browser-generated exam guidance/results had no physical station speak endpoint, and `/bind` / `/unbind` / `/audio-owner` did not broadcast owner-scoped `StationAudioEvent` to open browser tabs. | Added owner-scoped `POST /api/v1/stations/{stationId}/speak` streaming SILMA WAV -> anti-aliased `8 kHz` PCM16 over live `/ws/device-audio` (preserving `bench_limited MAX_DAC=16` on ESP32 #2 with **zero firmware changes or re-flashing**), and broadcast both `ready` to ESP32 #2 and `StationAudioEvent` to the browser immediately on bind/unbind/audioOwner changes. | `p27_dual_esp32_smoke.py`, live GPU SILMA 24 kHz → 8 kHz → 16 kHz → Faster-Whisper round-trip (`3.08 s` WAV, `1345 ms` Arabic STT), live `COM13` telemetry (`8000 Hz`, `bench_limited`, `freeHeap=153,668 B`). |

> **Field Activation Step:** No ESP32 firmware change or re-flash is required (`COM5` and `COM13` stay untouched). Close the previously running Debug `MediCareAI.Api` console (PID `17116`), double-click `Launch-Yaraani.bat` to run the freshly compiled Release `MediCareAI.Api.dll`, hard-refresh the browser (`Ctrl+F5`), confirm `esp32-medical-demo` shows **متصلة** in the Station card, and run a live voice conversation through `MAX4466` + `LM386` with laptop audio/mic muted to complete physical field acceptance.

---

## 10. P27-B02-R03 — Physical Audio Quality & Speech Detection Fix

Resumed from `16f9fc1c0e873e4833959d3d12b3dd8f88d72d97` after live physical hardware field test on `COM13` (`MAX4466` on `GPIO 34`, `LM386` on `GPIO 26`, `bench_limited MAX_DAC=16`) reported:
- Speaker audio arrived from SILMA but was heavily distorted / unintelligible.
- Microphone did not trigger speech (`noiseFloor=166–177`, `RMS=174–194` with `466`, `inSpeech=false`).

### Measured Root Causes (Compared Directly Against `AudioBench.ino` + Real `.u16le` Hardware Capture & Real SILMA WAV)

| Subsystem | Observed Measurement | Confirmed Root Cause | Engineering Fix (Preserving `MAX_DAC=16`) |
|---|---|---|---|
| **Speaker (`LM386` / `GPIO 26`) — Quantization** | Real SILMA 24 kHz WAV had `RMS=4159.6`, `p95=9520`. Raw linear mapping to `0..16` crushed **65% of samples to level `8` and 89% to `{7,8,9}`** (~1.5-bit audio, **`12.66 dB`** in-band 300–3400 Hz SQNR; Faster-Whisper misheard *"صديقي"* as *"فضل"*). | No anti-alias FIR before 24→8 kHz decimation, no speech loudness normalization/DRC, and 4-bit quantization was performed *before* the ring buffer at `8 kHz` without noise shaping. | Added 15-tap Hann-windowed sinc anti-alias FIR + speech-active DRC normalization (`PcmAudioProcessor.NormalizeSpeechForDacPcm16`) on server; stored full 8-bit signed PCM (`int8_t`) in a **32 KB wait-free SPSC ring buffer** (`4.09 s` @ 8 kHz); added **4x oversampled `32 kHz` DAC linear interpolation + pure-integer Q12 1st-order error-diffusion noise shaping (`NoiseShapedDacMapper`)** strictly clamped `<= MAX_DAC=16` (**`26.03 dB`** in-band SQNR, **+13.37 dB**, 100% word-for-word Faster-Whisper match, dead-silent midpoint `8`). |
| **Speaker (`LM386` / `GPIO 26`) — DAC Clock & Transport Stalls** | `esp32-hal-dac.c` `dacWrite()` calls `dac_output_enable()` on every sample; Core 1 busy-loop suffered FreeRTOS 1 ms tick burst jitter; Core 0 `sendHeartbeat()` ran a blocking 1–2.5 s RSA-2048 TLS handshake every 5 s during playback. | Per-sample `dac_output_enable` + Core 1 busy-loop jitter + Core 0 heartbeat blocking WebSocket RX + cross-core `clearPlaybackBuffer` race. | Enabled `dac_output_enable(DAC_CHANNEL_2)` once in `setup()` with `dac_ll_rtc_sync_by_adc(false)`; drove GPIO 26 from an exact **`40 MHz / 1250 = 32,000.000 Hz` hardware timer ISR (`hw_timer_t`)** using IRAM-safe `dac_ll_update_output_value` + hard `MAX_DAC=16` clamp; deferred `sendHeartbeat()` during active playback/speech (`HeartbeatMs=10s`); added turn-guarded `finishPlaybackTurn(turnId)`. |
| **Microphone (`MAX4466` / `GPIO 34`) — VAD & Gain** | Real `AudioBench` capture (`microphone_20261228_183433_227265.u16le`): `actualRate=8000 Hz`, `late=3/48000`, `meanAdc=1848.63`, `quietRmsAdc=25.86`, `talkRmsAdc=222.99`, `clipped=0.0%`, `50Hz hum=1.1%`, `record_mic.py listenGain=16.99`. Production firmware used `gain=8.0` and `startThreshold=max(450, 2.4*nf)` with `MinOnsetFrames=3` and no startup calibration, missing normal-distance speech (`466@8x`). | Gain was ~2x lower than `record_mic.py`; single-frame startup noise initialization; conservative `startThreshold=450` + 3-frame onset; artificial `0.35x` noise gate; **and `uplinkQueue` had only 8 slots**, immediately saturated on `SpeechStarted` (`1 Start + 6 PreRoll + 1 Current = 8`), silently dropping PCM frames and `speech_end` during any Core 0 stall! | Raised `MicSignalProcessor` default gain to `14.0f` (with soft-limiter above `26000` and zero artificial noise gating); added **12-frame (480 ms) 60th-percentile ambient noise calibration** + asymmetric floor tracking + calibrated `AdaptiveVad` (`start=max(340, 2.15*nf, nf+200)`, `MinOnsetFrames=2`, verified 0 false positives on 5 s real quiet + 40 ms click and 100% detection down to `0.18x` speech including field `466@8x = 815@14x`); expanded `uplinkQueue` to `24` slots; blocked briefly on control frames (`SpeechStart`/`SpeechEnd`) so `speech_end` is never dropped; added detailed `[VAD]`/`[DAC]` + 2 s JSON serial telemetry (`actualRateHz`, `lateAdc`, `dcAdc`, `rms`, `peak`, `clippedAdc`, `startThr`, `starts`, `ends`, `pcmSent`, `pcmDrop`, `underruns`). |
| **8 kHz vs 16 kHz Evaluation** | Measured `8 kHz -> 32 kHz DAC (4x NS)` (`24.88–26.03 dB`) vs `16 kHz -> 32 kHz DAC (2x NS)` (`24.93 dB`) in the `300–3400 Hz` voice band (`+0.05 dB` delta). | Arduino `analogRead(34)` (~40–55 µs) leaves `70–90 µs` headroom at `8 kHz` (`125 µs`, 99.994% exact) but risks late-sample drift at `16 kHz` (`62.5 µs`) under Wi-Fi without I2S-ADC DMA, while doubling TLS bandwidth and halving jitter buffer. | Retain **`8 kHz` network/ADC rate** with **`32 kHz` (4x) oversampled hardware-timer DAC** as the verified production default; keep `YARAANI_AUDIO_SAMPLE_RATE` configurable for future I2S-ADC DMA 16 kHz upgrade. |

### Opt-In Diagnostic WAV Verification
- Added strictly **off-by-default** environment variable `YARAANI_DIAG_CAPTURE_WAV_DIR` in `DeviceAudioWebSocketEndpoint.cs` (writes zero bytes in normal operation, preserving the no-persistent-voice-recording guarantee; when explicitly enabled after owner approval, captures rolling temporary `latest_esp32_mic_16k.wav` and `latest_silma_tx.wav` for direct Faster-Whisper & waveform inspection).

### Pending Owner Approval Gates
1. **COM13 Firmware Flash Gate (NOT flashed yet; COM5 untouched):** Compile verified against ESP32 Core 2.0.17 + ArduinoJson 7.4.3. Ready for owner approval to flash `YaraaniAudioNode.ino` (`0.14.3-p27b02-r03-audio`) onto `COM13` only.
2. **Temporary Local WAV Capture Gate (NOT enabled yet):** Ready to capture one temporary local PCM16→WAV sample from `ESP32 #2` (`MAX4466`) and verify live Faster-Whisper transcription after owner approval.
3. **Final Physical Field Acceptance:** Remains pending live end-to-end spoken clarity verification through `LM386` + `MAX4466` after flashing `COM13` and restarting the Release Backend.

---

## 11. P27-B02-R04 — LM386 Speech Clarity Optimization (Zero Extra Hardware, `MAX_DAC=16` Preserved)

Following R03 bench verification, quantitative spectral & LM386 intermodulation analysis on real Arabic SILMA speech revealed three remaining sources of audible fuzz/muddiness on an unconditioned LM386 speaker (`0..16` DAC levels):

1. **Audible `4–16 kHz` Noise-Shaping Hiss at `32 kHz` (`-11.87 dB`):** Driving 1st-order noise shaping (`alpha = 15/16`) at `32 kHz` left strong quantization energy across `4–16 kHz` (fully audible as hiss/buzz through an unfiltered 300 kHz-bandwidth LM386 and causing nonlinear IMD fold-back).
2. **Wasted `< 300 Hz` Bass & Uneven Syllable Dynamics:** SILMA's studio low-end rumble consumed `0..16` headroom and rattled the small speaker cone while global static gain left quiet Arabic consonants (`س، ش، ت، ك، ح، ه`) near `±1` DAC step.
3. **Asymmetric Negative Zero-Crossing Quantization Bias in `AudioTransport.h`:** `(s + (s >= 0 ? 128 : -128)) >> 8` shifted negative samples by `-1 LSB` under arithmetic floor shift, injecting crossover grit.

### Measured Improvements (`MAX_DAC = 16`, Zero Extra Components)

| Pipeline (`MAX_DAC=16`) | Voice SQNR (`300–3400 Hz`) | Post-LM386 IMD SQNR | Audible Hiss (`3.6–16 kHz`) |
|---|---:|---:|---:|
| **R02** (`8 kHz` raw `0..16`) | `11.69 dB` | `11.30 dB` | `-20.23 dB` |
| **R03** (`StaticDRC -> 32 kHz 4x NS 15/16`) | `25.67 dB` | `19.05 dB` | `-11.87 dB` |
| **R04** (`21-tap FIR + 300 Hz HPF + +3.5 dB @ 2.1 kHz Presence + 4:1 Dynamic AGC -> 64 kHz 8x Ultrasonic NS 12/16`) | **`28.87 dB`** | **`20.05–20.83 dB`** | **`-20.49 dB` (`-8.62 dB` quieter than R03!)** |

### Key Implementation Additions
- **Backend (`PcmAudioProcessor.cs`):** Upgraded decimation to 21-tap Hann-windowed sinc FIR; added 300 Hz Butterworth HPF + `+3.5 dB @ 2100 Hz` consonant presence EQ + fast-attack (`4 ms`) / smooth-release (`65 ms`) 4:1 dynamic AGC + smooth silence gate + soft `tanh` ceiling.
- **ESP32 #2 (`0.14.4-p27b02-r04-audio`):**
  - Fixed symmetric `quantizePcm16ToInt8(s)` (`(s + 128) >> 8`).
  - Upgraded hardware timer ISR to exact **`64,000.000 Hz` (`40 MHz / 625`, `8x` bit-shift interpolation `>> 3`)** with `NoiseShapedDacMapper` (`alpha = 12/16`, `YARAANI_ALWAYS_INLINE`, hard `MAX_DAC=16` clamp), measuring exact `actualDacHz`, `maxTickGapUs`, `underruns`, `minDac`, `maxDac` on every playback.
  - Embedded a verified 2.14 s Arabic SILMA clip (`LocalSpeechClip.h` in `PROGMEM` Flash, 0 B DRAM; Faster-Whisper verified `"أنا يرعاني، نرعاك بين أهلك."`) with live Serial A/B/C/D Direct vs WSS benchmark commands (`1` = Local R03, `2` = Local R04, `3` = No-NS control, `4` = `-3 dB` gentle LM386 drive, `A` = back-to-back R03 → R04 A/B comparison).
- **COM13 Flash Gate:** Compiled cleanly against ESP32 Core 2.0.17 (`COM5` untouched; awaiting owner approval before flashing `COM13` and running live Direct vs WSS + R03 vs R04 listening comparison).

---

## 12. P27-B02-R05 — GPIO26 Hardware DAC Idle Silencing & Click-Free Transitions (`MAX_DAC=16` Preserved)

### Confirmed Physical Hardware Root Cause
Owner's physical isolation test proved:
- Connecting `LM386 IN` directly to `GND` **completely eliminates speaker hiss**.
- Connecting `LM386 IN` to `GPIO 26` **immediately restores hiss** — even during silence and even when writing `DAC = 0`, because `dac_output_enable(DAC_CHANNEL_2)` kept ESP32's internal RTC DAC2 analog output buffer powered ON (`xpd_dac = 1`), coupling `VDD3P3_RTC` switching/Wi-Fi rail noise directly into `LM386`'s high-gain input.

### Hardware-Level Firmware Fix (`0.14.5-p27b02-r05-audio`, Zero Extra Components)
1. **Default Idle Hardware Ground Clamp (`DacIdleMode::DisabledLow`):**
   - When idle/listening: `dacTimer` is stopped (`timerAlarmDisable`), `DAC2` analog buffer is powered OFF (`dac_output_disable(DAC_CHANNEL_2)`), pin is returned to the digital GPIO matrix (`rtc_gpio_deinit(GPIO_NUM_26)`), and `GPIO 26` is driven `OUTPUT LOW` (~25–40 Ω internal N-MOSFET clamp directly to `GND`).
2. **Pop-Free Playback Lifecycle (`beginDacOutputForPlayback` / `applyDacIdleMode`):**
   - **Onset:** Preloads DAC register to `0` (`0 V`, matching `LOW`), enables `DAC2` at `0 V` (zero voltage step), smoothly ramps `0 → 8` over `~12 ms` (`1500 µs/step`), applies a `16 ms` (`128`-sample) audio fade-in envelope (`applyFadeIn128`), and starts the `64 kHz` hardware timer ONLY during active speech.
   - **End:** Applies an `8 ms` (`64`-sample) smooth audio fade-out tail, stops `dacTimer`, smoothly ramps `8 → 0` over `~12 ms`, powers OFF `DAC2`, and clamps `GPIO 26 = OUTPUT LOW` (`GND`).
3. **Quiet WSS Pre-Buffer (`450 ms` / full short-reply buffer):**
   - Short Arabic replies (≤ 3.5 s) finish Wi-Fi/TLS transfer into the 32 KB SPSC ring BEFORE `DAC2` powers on (`fullBuf=true`), avoiding concurrent Wi-Fi RX bursts on `VDD3P3_RTC` during playback while preserving half-duplex mic protection (`350 ms` tail guard).
4. **Built-in Live Idle Noise A/B/C Test (`COM13` Serial):**
   - Command `I` cycles automatically through `4 s` of **`DAC=8` (`dac_mid8`)** → `4 s` of **`DAC=0` (`dac_zero`)** → `4 s` of **`DAC OFF + GPIO26=LOW` (`dac_disabled_low`)** (also individually selectable via `8`, `0`, `G`), alongside `2` (Local R05 speech) and live WSS speech.

### R05b Multi-Rate Field Listening Winner (`16 kHz → 64 kHz 4x`, `NS=8/16`, `MAX_DAC=16`)
After hardware quiet-baseline confirmation (Arduino Due separated power + `DAC OFF + GPIO26=LOW`), live physical listening on `COM13` across `8 kHz`, `12 kHz`, and `16 kHz` (plus `NS=12/16`, `NS=8/16`, `NS=0/16`) and 4-sentence live TLS WSS SILMA playback confirmed **`16 kHz → 64 kHz (4x)` + `Noise Shaping 8/16` + 25-tap anti-alias FIR + natural 2.8:1 Arabic vocal conditioning** as the clearest production configuration:
- Preserves `+8.6 dB` of Arabic sibilants (`3.4–5.5 kHz`: `س، ش، ص، ف، ت`) while lowering audible hiss (`-22.8 dB`).
- Verified across 4 repeated local runs (`63,729–63,743 Hz`, `maxTickGapUs=23–26 µs`, `0` underruns, `minDac=0..maxDac=16`) and 4 live end-to-end TLS WSS SILMA sentences (`63,655–63,735 Hz`, `maxTickGapUs=24–26 µs`, `0` underruns, `0..16`, `47–172 ms` API delivery).
- Added cross-language C#/JS/Python Arabic normalization parity for `BMI`, `kg/m²`, `kg`/`كجم`/`كغ`, `kcal`, `120/80 mmHg`, `mmHg`, and `cm`/`سم`, plus increased SILMA sentence-end safety margin (`+14` mel frames + `120 ms` clean zero tail in `speech_worker/worker.py`) to eliminate any final-syllable clipping.

---

## 13. P27-B02-R06 — Microphone & Voice Input Recovery (`MAX4466` on `GPIO 34`, Speaker Settings Preserved)

### AudioBench vs Production Diagnostic Findings
- `AudioBench.ino` (`microphone_20261228_183433_227265_report.json`): `actualRateHz = 8000`, `late = 3/48000`, `meanAdc = 1848.63` (`~1.65 V = 3.3V/2`), `quietRmsAdc = 25.86`, `talkRmsAdc = 222.99`, `clipped = 0.0%`.
- Production `COM13` telemetry (even after separating LM386 power via Arduino Due): `actualRateHz = 8006–8007`, `dcAdc = 3966–3971` (pinned near `~3.1 V` top non-linear knee of ESP32 ADC1 instead of `~1848`).
- ESP32 Core 2.0.17 `esp32-hal-adc.c` audit confirmed `analogRead(34)` re-runs `__adcAttachPin` + `pinMode(34, ANALOG)` + `adc1_config_channel_atten` on every single sample (8,000×/s).

### R06 Firmware Upgrades (`0.14.7-p27b02-r06-audio`, Zero Change to Approved Speaker Settings)
- **Speaker Preserved:** `16 kHz → 64 kHz (4x)`, `NS = 8/16`, `MAX_DAC = 16`, `DAC OFF + GPIO26 = LOW`, soft ramps untouched.
- **Direct ESP-IDF ADC1 Capture:** Configured `adc1_config_width(ADC_WIDTH_BIT_12)` + `adc1_config_channel_atten(ADC1_CHANNEL_6, ADC_ATTEN_DB_11)` once in `setup()` and switched frame capture to direct `adc1_get_raw(ADC1_CHANNEL_6)` (eliminating per-sample HAL overhead).
- **Fast DC/Hum Blocker + Bounded Speech AGC (`AudioDsp.h`):**
  - Raised `DcBlocker` pole to `r = 0.92` (`fc ≈ 106 Hz` @ `8 kHz`): settles 16× faster (`1.5 ms`), cuts quiet p95 spikes by `-19%`, and improves 50 Hz mains-hum rejection by `+4.95 dB` while preserving Arabic Faster-Whisper accuracy.
  - Added bounded active-speech AGC (`6.0x..22.0x`, adapting ONLY during confirmed speech so quiet room noise is never amplified) + `MicBiasHealth` (`ok` / `saturated_high` / `saturated_low`) telemetry + WS disconnect playback cleanup (`AudioTransport.h`).
- **Built-in Live Field Diagnostics (`COM13` Serial, zero extra flashes):**
  - `'D'`: 3-way GPIO34 ADC isolation test (`Current Wi-Fi ON + DAC OFF/LOW` vs `AudioBench DAC @ 0 + sync=1` vs `AudioBench Exact Wi-Fi OFF + DAC @ 0 + sync=1`) with eFuse calibrated millivolts (`analogReadMilliVolts`) to prove conclusively whether `dcAdc ~3970` is software/Wi-Fi/DAC or external GPIO34 DC voltage.
  - `'R'`: Raw unfiltered 3-second (`24,000` `u16le` samples @ `8 kHz`, CRC32) capture before any DSP/gain for direct waveform & Faster-Whisper verification.
  - `'B'`: Speaker-to-mic acoustic bleed ratio test (`idleRms` vs `speakerBleedMax`) to determine objectively whether acoustic barge-in is feasible or whether strict Half-Duplex (`350 ms` tail guard) must stay active.
- **COM13 Flash Gate:** Compiled cleanly against ESP32 Core 2.0.17 (`COM5` untouched; awaiting owner approval before flashing `0.14.7-p27b02-r06-audio` onto `COM13` to run `'D'`, `'R'`, `'B'`, and live hands-free WSS → Faster-Whisper Arabic conversation!).
