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
