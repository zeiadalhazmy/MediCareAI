# P27-A — Yaraani Hardware Inventory, Audit & Compatibility Matrix

- **Product:** يرعاني (`Yaraani`) — «نرعاك بين أهلك» (`zeiadalhazmy/MediCareAI`)
- **Branch:** `feature/interactive-robot`
- **Verified Baseline SHA:** `8eca382897ef7603ff16ba32f967d9859a1807c6` (P26-R01 — 3/3 CI green: [Backend CI PR #52127629444](https://github.com/zeiadalhazmy/MediCareAI/actions/runs/52127629444), [Backend CI push #52127624394](https://github.com/zeiadalhazmy/MediCareAI/actions/runs/52127624394), [P13 prototype UX #52127629399](https://github.com/zeiadalhazmy/MediCareAI/actions/runs/52127629399))
- **Draft PR:** [#14](https://github.com/zeiadalhazmy/MediCareAI/pull/14)
- **Phase Type:** Architecture & integration preparation only (zero firmware flashing, zero wiring changes, zero production contract edits, zero hardware purchases).

---

## 1. G0 — Existing Implementation Audit (Verified Against Baseline `8eca382`)

### 1.1 Verified Existing ESP32 Firmware & GPIO Allocation

Inspected directly from `firmware/esp32/MediCareAI/MediCareAI.ino`, `Indicators.h`, `SensorQuality.h`, `LanTransport.h`, `Mqtt5Packet.h`, `TlsVerify.h`, and `firmware/esp32/README.md`:

- **Target Board & Toolchain:** ESP32 Dev Module (classic ESP32 dual-core Xtensa LX6; exact flash/PSRAM variant *Pending Owner Verification*), ESP32 Arduino Core `2.0.17`, `ArduinoJson 7.4.3`, `Adafruit_MLX90614`, `MAX30100_PulseOximeter`.
- **Execution Architecture:**
  - **Core 1 (`loop()`):** High-frequency `servicePulse()` (`pox.update()`), `updateIndicators(now)`, `updateObject(now)`, and 1 Hz `reportSensors(now)`. Enforces `MaxPulseServiceGapMs = 120 ms` (any gap `> 120 ms` clears `pulseWindow` to reject stale PPG buffers).
  - **Core 0 (`medicare-lan` FreeRTOS task, stack `12288` bytes, priority `1`):** Wi-Fi STA, NTP UTC clock sync (`MinValidEpochUtc = 1700000000`), HTTPS `5443` heartbeat every `5000 ms`, and MQTT v5 QoS 1 TLS `8883` publishing every `1000 ms` during active exams (single-item overwrite queue `samples`).

| Existing Component | Bus / Mode | Verified GPIO | Verified Logic / Address | Firmware Source |
|---|---|---|---|---|
| **MLX90614** (IR Surface Temp) | I2C (`100 kHz`) | `SDA = 21`, `SCL = 22` | `0x5A`; SMBus max `100 kHz` (re-asserted after `pox.begin()`) | `MediCareAI.ino` |
| **MAX30100** (Pulse / SpO2) | I2C (`100 kHz`) | `SDA = 21`, `SCL = 22` | `0x57` (Part ID `0x11`); `IR LED = 7.6 mA`; independent of HW-511 | `MediCareAI.ino`, `SensorQuality.h` |
| **HW-511** (IR Presence) | Digital Input | `GPIO 27` | Active-LOW (`digitalRead(27) == LOW`); `300 ms` on / `500 ms` off debounce | `MediCareAI.ino`, `SensorQuality.h` |
| **Red LED** | Digital Output | `GPIO 18` | Active-HIGH (`LedActiveHigh = true`); blink `300 ms` link lost, steady sensor init fail | `Indicators.h` |
| **Yellow LED** | Digital Output | `GPIO 19` | Active-HIGH; blink `500 ms` during active examination | `Indicators.h` |
| **Blue LED** | Digital Output | `GPIO 23` | Active-HIGH; blink `500 ms` startup, steady connected & ready | `Indicators.h` |
| **Active Buzzer** | Digital Output | `GPIO 25` | Active-HIGH (`BuzzerEnabled = true`, `BuzzerMode::Active`); 180 ms completion / 340 ms fault | `MediCareAI.ino`, `Indicators.h` |

### 1.2 Verified Existing Backend, Transport & Speech Components

| Subsystem | Current Verified Implementation | Reusability & Constraints for P27 |
|---|---|---|
| **Device Auth & Session Sync** | `POST /api/v1/simulation/devices/{id}/heartbeat` & `GET .../session` via `X-Device-Key` (SHA-256 constant-time check); returns `activeSession` & `lastEndedSession`. | Reusable as-is. Currently has **no patient binding** (`X-Device-Key` identifies hardware only, while P23/P26 sessions require `ownerUsername`). |
| **MQTT TLS Broker** | `MqttSimulationBroker.cs` (`MQTTnet.Server 5.2.0`) on TLS `8883`, clientId=username=`deviceId`, password=`deviceKey`, `cleanSession=true`, `retain=false`, max payload `4096 B`. | **Ingress-only today:** `InterceptingSubscriptionAsync` rejects all subscriptions. Extending to downlink commands requires either explicit per-device topic authorization or dedicated WSS/HTTPS control channel. |
| **TLS Verification** | `LanTlsClient` + `TlsVerify.h` keeps `MBEDTLS_SSL_VERIFY_REQUIRED` with RFC 5280 IPv4 SAN verification; `setInsecure()` forbidden in CI. | Fully reusable for any new TLS WebSocket or HTTPS endpoints on ESP32. |
| **Voice & Speech Pipeline** | `VoiceWebSocketEndpoint.cs` (`/ws/voice`, cookie-auth, 4-slot concurrency cap, `MaxBinaryFrameBytes = 32768`, `MaxPcmUtteranceBytes = 25s @ 16kHz 16-bit mono`), `speech_worker/worker.py` (`127.0.0.1:5109`: Silero VAD + Faster-Whisper `large-v3-turbo` + SILMA TTS FP16 NFE=12), Groq SSE `openai/gpt-oss-20b`. | Speech worker & AI pipeline stay 100% on the local server. `/ws/voice` requires browser cookie + Same-Origin today, so a hardware endpoint needs a parallel authenticated `/ws/device-audio` adapter reusing `AssistantUseCases`, `SpeechWorkerClient`, and `ConversationMemoryUseCases`. |
| **Data & Capacity Model** | SQLite WAL mode, `exam_sessions` (atomic `500`/owner, `5000`/global), `exam_readings` (max `1000`/session), `measurement_dedup`, `personal_reminders`, `backup_restore_sqlite.py`. | Reusable via additive schema/payload extensions without breaking existing `Reading` contracts or R05 backward compatibility. |

### 1.3 Key Hardware Limitations & Integration Risks Identified

1. **Classic ESP32 SRAM & TLS Context Exhaustion:** Each concurrent mbedTLS TLS 1.2/1.3 connection consumes ~40–65 KB of heap. Classic ESP32 without PSRAM has ~320 KB usable RAM total (~140–180 KB free after Wi-Fi + Arduino + JSON). Running HTTPS heartbeat + MQTT TLS + bidirectional WSS audio + I2S DMA buffers + BLE GATT on a single classic ESP32 is **high risk for OOM resets and TLS handshake failures**.
2. **`MAX30100` Real-Time Servicing Constraint (`< 120 ms`):** `MediCareAI.ino` drops the pulse window whenever `pox.update()` stalls beyond `120 ms`. Adding audio streaming, BLE scanning, or blocking sensor libraries on the same MCU/bus risks PPG dropouts and I2C clock-stretching conflicts (MLX90614 strictly caps SMBus at `100 kHz`).
3. **Classic ESP32 GPIO & Strapping Pin Limits:** Out of 34 physical pins, 7 are already used (`18, 19, 21, 22, 23, 25, 27`); `GPIO 6–11` are wired to internal SPI flash (unusable); `GPIO 0, 2, 12, 15` are boot-strapping pins (unsafe for buttons/outputs without care); `GPIO 1, 3` are USB UART0; `GPIO 34–39` are input-only with **no internal pull-ups**; `ADC2` pins cannot be read while Wi-Fi is active. Adding I2S mic (3 pins) + I2S stereo amp (3–4 pins) + HX711 (2 pins) + 5–6 buttons leaves almost zero safe headroom on a single board.
4. **Power Integrity & Analog/Optical Noise Coupling:** Dual 3W speakers (up to `1.2–1.5 A` peak @ `5V`) plus Wi-Fi TX bursts (`~400–500 mA`) sharing a single USB `5V` supply cause brownout resets and inject switching noise into `MAX30100` photodiodes and `HX711` microvolt load-cell bridges.

---

## 2. G1 — Hardware Inventory & Datasheet Compatibility Matrix

> **Honesty Rule:** Components marked **Verified in Repo** exist in committed firmware/docs. All expansion components are marked **Pending Owner Verification** until the owner confirms exact purchased part numbers, voltage ratings, and physical availability. No GPIO assignments for unpurchased hardware are finalized here (only *proposed* pins are shown for architecture sizing).

| # | Subsystem | Component / Recommended Candidate | Status | Interface & Voltage (Datasheet-Verified) | Compatibility Notes & Risks |
|---|---|---|---|---|---|
| 1 | **MCU (Existing)** | ESP32 Dev Module (classic ESP32-WROOM-32 class) | **Verified in Repo** (exact revision/PSRAM *Pending Owner Verification*) | `3.3V` logic (NOT 5V-tolerant); `5V` USB/VIN; 2× I2C, 2× I2S, Wi-Fi + BT/BLE | Proven with Core `2.0.17` & P11 TLS/MQTT/sensors. Limited SRAM for simultaneous TLS + audio + BLE. |
| 2 | **MCU (Second Board)** | Second ESP32 Dev Module **or** ESP32-S3-DevKitC-1 (with 8 MB Octal PSRAM) | **Pending Owner Verification** | `3.3V` logic; ESP32-S3 adds vector SIMD + PSRAM for larger audio ring buffers & optional ESP-SR AEC | **Recommended:** Use existing ESP32 for sensors/LEDs and a dedicated second ESP32 (prefer ESP32-S3 w/ PSRAM if available; classic ESP32 works in half-duplex). |
| 3 | **Surface Temp (Existing)** | Melexis **MLX90614** (GY-906 breakout) | **Verified in Repo** | I2C/SMBus `0x5A`, max `100 kHz`; verify `BAA` (3.3V) vs `AAA` (5V) suffix | Keep at `100 kHz`. Surface temperature ONLY — never mapped to core body temp. |
| 4 | **Pulse / SpO2 (Existing)** | Maxim **MAX30100** breakout | **Verified in Repo** | I2C `0x57`; `1.8V`/`3.3V` internal LDOs (check breakout pull-up resistor mod if bus hangs) | Must keep `pox.update()` gap `< 120 ms`. Never used to infer blood pressure. |
| 5 | **IR Presence (Existing)** | **HW-511** reflective IR module | **Verified in Repo** | Digital Active-LOW (`GPIO 27`); power at `3.3V` so `OUT` never exceeds `3.3V` | Binary presence only; not a distance meter. Can be superseded or complemented by ToF distance sensor in Gate 4. |
| 6 | **Indicators (Existing)** | Blue (`GPIO 23`), Yellow (`GPIO 19`), Red (`GPIO 18`) LEDs + Active Buzzer (`GPIO 25`) | **Verified in Repo** | `3.3V` Active-HIGH; verify `220–330 Ω` resistors on LEDs and NPN/MOSFET driver if buzzer draws `> 12 mA` | Keep existing `Indicators.h` state machine intact; do not repurpose these 4 GPIOs. |
| 7 | **Distance Sensor (Positioning)** | **Recommended:** ST **VL53L0X** Time-of-Flight (alt: VL53L1X). *Discouraged:* HC-SR04 (5V echo + ultrasonic mic interference) | **Pending Owner Verification** | VL53L0X: I2C `0x29` (no conflict with `0x5A`/`0x57`), `2.8V` regulator on `3.3V` breakout, `30–2000 mm`, Class-1 940 nm laser | Shares existing I2C bus cleanly at `100 kHz` (non-blocking polling). Used **strictly for positioning guidance** ("اقترب قليلًا / ابتعد قليلًا"), not medical measurement. |
| 8 | **Weight System** | **Recommended:** 4× 50 kg half-bridge load cells (Wheatstone bridge, 150–200 kg scale) + Avia **HX711** 24-bit ADC | **Pending Owner Verification** | HX711: `2.6–5.5V` (`3.3V` supply recommended for direct ESP32 logic compatibility), 2 digital pins (`DT` input, `SCK` output), `10 SPS` default (`80 SPS` optional) | **Caution:** Many Arduino HX711 libraries briefly disable interrupts during 24-bit clock-out; read only during active Weight step (never concurrently with MAX30100 PPG) and require documented known-mass calibration + tare. |
| 9 | **Blood Pressure Monitor** | **Recommended Option A:** Clinically validated upper-arm monitor supporting standard **BLE GATT Blood Pressure Profile (`0x1810` / `0x2A35`)** (e.g., Omron/Beurer BLE models — exact model *Pending Owner Verification*). **Option B:** Clearly labelled **manual entry** from a validated cuff. | **Pending Owner Verification** | Standard BLE GATT `0x1810` (read-only wireless transfer of validated cuff result) or authenticated UI/voice manual entry | **Hard Safety Boundary:** NEVER estimate BP from MAX30100; NEVER build DIY pump/valve/cuff pressure control. BLE GATT client belongs on Node B (or server BT host), never on the real-time Sensor Node A. |
| 10 | **Two Speakers + Amplifier** | **Recommended:** **2× MAX98357A** I2S Class-D mono amps (`3.2W @ 4Ω / 5V`, `3.3V` logic, L/R channel via `SD` resistor) + two `4Ω` or `8Ω` `3W` enclosed speakers. *Alt:* PCM5102A I2S DAC + PAM8403 stereo amp. | **Pending Owner Verification** (speaker Ω/W & amp model unconfirmed) | MAX98357A: `2.5–5.5V` power (`5V` dedicated rail), 3 shared I2S pins (`BCLK`, `LRCLK`, `DIN`) + optional `SD_MODE` mute pin; `16–96 kHz` | Two MAX98357A boards share **one** I2S TX bus (left + right or dual-mono), delivering clean digital audio without analog DAC hiss. Requires dedicated `5V` rail with `470–1000 µF` decoupling. |
| 11 | **Microphone + Audio Interface** | **Recommended:** TDK InvenSense **INMP441** I2S MEMS mic (alt: **ICS-43434**). *Avoid:* raw analog electret + ESP32 ADC. | **Pending Owner Verification** | INMP441: `1.8–3.3V` (`3.3V` ONLY — `5V` destroys it), I2S digital `24-bit` (`16 kHz` sampling), `61 dB SNR`, 3 pins (`SCK`, `WS`, `SD`) + `L/R` tied to GND | Digital I2S output eliminates Wi-Fi RF/ground buzz. Mount physically isolated (foam gasket) and away from speaker acoustic axis to reduce echo/vibration coupling. |
| 12 | **Physical Control Buttons** | **Recommended:** 6 momentary tactile buttons (5 standard + 1 visually distinct red/guarded **Emergency/Help** button) wired Active-LOW with `100 nF` RC or firmware debounce (`40 ms`) | **Pending Owner Verification** (count, enclosures, pull-ups unconfirmed) | `3.3V` Active-LOW to GND; use GPIOs with internal pull-ups (or external `10 kΩ` pull-ups on `GPIO 34–39`) — avoid strapping pins `0, 2, 12, 15` | Place on Node B (Audio/Interaction Node) so button presses trigger immediate local spoken feedback and server command dispatch without blocking sensor I2C. |
| 13 | **Power Supply** | **Recommended:** Regulated **5V / 3A–4A** DC adapter + star-distributed rails: (1) `5V` high-current rail for speaker amps (`470–1000 µF` + `100 nF` caps), (2) clean regulated `5V -> 3.3V` feeds for ESP32 boards & precision sensors (`MLX90614`, `MAX30100`, `HX711`, `INMP441`) | **Pending Owner Verification** | `5V DC`, `>= 3A` continuous (`4A` headroom for dual `3W` speakers + 2× ESP32 Wi-Fi TX bursts + sensors) | **Never** power dual 3W speakers from a laptop USB `500 mA` port or an ESP32 `3.3V` pin. Common ground star-point prevents audio pops from corrupting HX711/MAX30100 readings. |

---

## 3. Single-ESP32 vs. Dual-ESP32 Architecture Evaluation

| Evaluation Criterion | Option A: Single ESP32 (Classic ESP32-WROOM-32) | Option B: Single ESP32-S3 (with 8 MB PSRAM) | Option C: Dual-ESP32 Modular Split (**Recommended**) |
|---|---|---|---|
| **TLS + Audio SRAM Budget** | **Critical Risk:** HTTPS + MQTT TLS + WSS Audio + I2S DMA + BLE exceeds safe ~160 KB free heap; frequent OOM/fragmentation. | **Adequate** (~8 MB PSRAM absorbs audio ring buffers), but requires replacing verified P11 board & re-validating Core/libs. | **High Margin:** Node A keeps proven P11 TLS+MQTT footprint (~12 KB task); Node B dedicates full SRAM exclusively to WSS audio + buttons + optional BLE. |
| **`MAX30100` `< 120 ms` Real-Time Safety** | **High Risk:** Audio DMA interrupts, BLE radio sharing, and HX711 reads compete with `pox.update()`. | **Moderate Risk:** Dual-core helps, but Wi-Fi/BLE radio coexistence + I2S + I2C still share one MCU failure domain. | **Isolated & Deterministic:** Node A retains dedicated Core 1 loop for `MAX30100` + `MLX90614` + `VL53L0X` + `HX711` (time-sliced by active exam step). |
| **Safe GPIO Headroom** | **Exhausted:** 7 used + 6 audio + 2 HX711 + 6 buttons = 21+ GPIOs; collides with strapping pins (`0/2/12/15`) and input-only pins (`34–39`) unless I2C expander added. | **Good** (more GPIOs available), but requires full rewiring of verified P11 sensors. | **Abundant:** Node A uses only 9–11 GPIOs (7 existing + 2 HX711; VL53L0X shares I2C `21/22`). Node B uses ~12–13 GPIOs (I2S mic + I2S amp + 6 buttons). |
| **Existing P11 Preservation & Blast Radius** | **Poor:** Audio or BLE bug crashes/reboots vital sensor acquisition and indicator LEDs. | **Moderate:** Requires migrating and re-certifying existing P11 hardware onto new MCU. | **Excellent:** Existing P11 Sensor Node remains untouched during Gates 1–3; audio/button crashes never corrupt active sensor measurements. |
| **Acoustic / Electrical Noise Isolation** | **Poor:** Speaker PWM/Class-D currents & mic lines sit adjacent to `HX711` and `MAX30100`. | **Moderate:** Shared PCB ground plane. | **Superior:** Physical separation of high-current audio amp (Node B) from µV load-cell & optical sensors (Node A). |
| **Cost & Operational Complexity** | Lowest BOM cost, highest firmware debugging complexity. | Medium BOM cost, single firmware image, requires buying/verifying ESP32-S3. | Low incremental cost (1 additional ESP32 board), two small focused sketches, independently deployable & rollbackable per gate. |

### Architecture Decision (Recommended for Approval)

**Adopt Option C — Dual-ESP32 Modular Architecture:**
1. **Node A (`yaraani-sensor-01`, Existing ESP32 Dev Module):** Preserves all verified P11 wiring (`MLX90614`, `MAX30100`, `HW-511`, Blue/Yellow/Red LEDs, Active Buzzer), adds `VL53L0X` (shared I2C `0x29`, Gate 4) and `HX711` weight interface (Gate 5). Keeps HTTPS heartbeat + MQTT v5 TLS `8883` telemetry.
2. **Node B (`yaraani-audio-01`, Dedicated Second ESP32 — ESP32-S3 w/ PSRAM preferred if available, classic ESP32 supported in half-duplex):** Owns physical buttons (Gate 1), `2× MAX98357A` I2S stereo/dual-mono speakers (Gate 2), `INMP441` I2S MEMS microphone (Gate 3), optional BLE GATT validated BP monitor receiver (Gate 6), and authenticated bidirectional `WSS /ws/device-audio` to the LAN ASP.NET Core server.

*Note on Single-ESP32 fallback:* Only reconsider Single-ESP32 if the owner strictly requires a single enclosure PCB AND confirms an **ESP32-S3 with >= 8 MB PSRAM** plus an I2C GPIO expander (`MCP23017`) and dedicated power-rail filtering. Do **not** attempt full-stack audio + BLE + all sensors on a single classic ESP32 without PSRAM.

---

## 4. Unresolved Hardware Decisions Requiring Owner Verification Before P27-B

1. **Exact ESP32 Board Inventory:** Confirm exact model(s) on hand (classic ESP32-WROOM-32 vs. ESP32-S3, flash size, PSRAM presence, and whether 2 boards are available).
2. **Speaker & Amplifier Parts:** Confirm speaker impedance (`4Ω` vs `8Ω`), power rating (`W`), and whether `MAX98357A` (I2S) modules will be used.
3. **Microphone Module:** Confirm `INMP441` (or `ICS-43434`) availability.
4. **Distance Sensor:** Confirm `VL53L0X` availability (and whether `HW-511` stays wired alongside it).
5. **Weight System:** Confirm load-cell configuration (4× 50 kg half-bridge + combiner + `HX711`) and availability of a known calibration mass (e.g., `5–10 kg` reference weight).
6. **Blood Pressure Strategy:** Confirm whether a clinically validated BLE GATT `0x1810` monitor is available (provide exact brand/model) **or** whether Gate 6 should use clearly labelled manual cuff entry.
7. **Power Supply & Enclosure:** Confirm availability of a regulated `5V / 3A–4A` DC power supply and physical button count/mounting plan.
