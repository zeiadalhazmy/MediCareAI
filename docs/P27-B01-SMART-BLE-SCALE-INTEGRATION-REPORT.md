# P27-B01 — Smart BLE Scale & Body Composition Integration Report

- **Product:** يرعاني (`Yaraani`) — «نرعاك بين أهلك» (`zeiadalhazmy/MediCareAI`)
- **Branch:** `feature/interactive-robot`
- **Draft PR:** [#14](https://github.com/zeiadalhazmy/MediCareAI/pull/14) (Draft — not merged)
- **Baseline Checkpoint:** `6c472a5a0dafc22d0d63a58e1d420e5420a9d171` (P27-A)
- **Production ESP32 Flashing Status:** **NOT FLASHED** (pending explicit owner approval and physical acceptance).

---

## 1. Verified Physical Hardware Evidence (G1)

All G1 evidence below was captured physically from the owner's Bluetooth scale using the isolated diagnostic sketch [BleScaleDiscovery.ino](file:///D:/IoT%20Project/MediCareAI/firmware/esp32/diagnostics/BleScaleDiscovery/BleScaleDiscovery.ino) without touching production firmware:

- **Observed Device:** `IF_B2A` (never hardcoded in production firmware)
- **GATT Service / Characteristic:** Vendor Service `0xFFF0`, Measurement Notification Characteristic `0xFFF1`
- **Standard Bluetooth SIG Services:** Weight Scale Service (`0x181D` / `0x2A9D`) and Body Composition Service (`0x181B` / `0x2A9C`) are **absent** on this physical scale (both remain supported in our reusable adapter for other scales).
- **Captured Traffic Volume:**
  - `481` BLE notifications captured
  - `471` weight frames passed checksum validation (`100%` of weight frames)
  - `244` zero-weight live frames observed and explicitly rejected as examination results
  - `35` stable (`0xAA`) frames across `5` distinct measurement cycles
  - `4` successful BLE connections, `11` failed connection attempts, `3` disconnections; automatic reconnection physically verified.

### Verified IF Protocol Frame Format (Zero-Based Byte Indices)

| Bytes | Meaning | Verified Rule |
|---|---|---|
| `0..3` | Frame header | `10 00 00 C5` |
| `4..6` | Message header | `0E 03 80` (`0x80` = weight frame; `0x82` rejected) |
| `7..8` | **Kilograms (authoritative)** | `uint16` big-endian divided by `100` (e.g., `0x0717 = 1815 -> 18.15 kg`) |
| `9..10` | Pounds (internal validation only) | `uint16` big-endian divided by `10` (e.g., `0x0190 = 400 -> 40.0 lb`); **never displayed, stored, or pronounced** |
| `11` | Display-unit indicator (`0x11` / `0x12`) | Varied between `0x11` and `0x12` across scale display modes; **kilogram decoding from bytes `7..8` is completely independent of byte 11** |
| `12` | Stability flag | `0xA0` = live/unstable measurement; `0xAA` = hardware-locked stable measurement |
| `13` | Checksum | `sum(bytes[4..12]) mod 256` |

### Physically Verified Stable Weight Cycles

| Cycle | Observed Scale LCD / Validation Pair | Verified Kilogram Value (`bytes[7..8] / 100`) | Sample Confirmed Raw Frame |
|---|---|---|---|
| 1 | `40.0 lb` (`18.15 kg`) | **`18.15 kg`** | `10 00 00 C5 0E 03 80 07 17 01 90 12 AA FC` |
| 2 | `24.7 lb` (`11.20 kg`) | **`11.20 kg`** | Validated across both `0x11` and `0x12` modes |
| 3 | `31.2 lb` (`14.15 kg`) | **`14.15 kg`** | Validated across both `0x11` and `0x12` modes |
| 4 | `131.1 lb` (`59.45 kg`) | **`59.45 kg`** | `10 00 00 C5 0E 03 80 17 39 05 1F 12 AA C1` |
| 5 | `11.8 lb` (`5.35 kg`) | **`5.35 kg`** | Validated across both `0x11` and `0x12` modes |

### Unverified `0x82` Messages (Strictly Ignored)
- Five reassembled 31-byte (`20 + 11` byte fragmented) `0x82` messages passed checksum validation, but their core payload remained identical across completely different weights.
- **Safety Decision:** `0x82` frames (both fragmented and reassembled 31-byte forms) are strictly rejected by `BleScale::decodeIfVendorWeightFrame` and **never** interpreted as body fat, muscle, impedance, or any other body composition metric.

---

## 2. Architecture Decisions & Measured ESP32 Resource Budget (G2–G5)

### 2.1 Mandatory Measurement Unit Policy (Kilograms Exclusively)
- **Kilograms (`kg`) ONLY** across firmware payloads, REST/MQTT contracts, SQLite persistence, BMI calculations (`kg / m²`), Arabic/English voice narration, charts, and printable PDF reports.
- Pounds (`bytes[9..10]`) are used strictly for internal cross-check validation in `BleScaleProtocol.h` (`|kg - lb * 0.45359237| <= 0.6 kg`) and are **never exported, stored, displayed, or pronounced**.

### 2.2 ESP32 Flash & RAM Evaluation (Measured with ESP32 Arduino Core 2.0.17)

| Build Configuration | BLE Implementation | Partition Scheme | Program Flash Used | Static RAM Used | Result |
|---|---|---|---|---|---|
| Baseline `MediCareAI.ino` (P11, no BLE) | None | `default` (`1,310,720 B`) | `954,777 B` (**72%**) | `47,752 B` (**14%**) | Fits `default` |
| Isolated `BleScaleDiscovery.ino` (G1) | Kolban C++ `BLE` + Bluedroid | `default` (`1,310,720 B`) | `1,132,641 B` (**86%**) | `39,076 B` (**11%**) | Fits `default` (no Wi-Fi/TLS) |
| Combined `MediCareAI.ino` + Raw ESP-IDF BLE | Raw ESP-IDF C GAP+GATTC (no Kolban C++ wrapper) + `esp_bt_controller_mem_release(ESP_BT_MODE_CLASSIC_BT)` | `default` (`1,310,720 B`) | `1,702,581 B` (**129%**) | `60,804 B` (**18%**) | Exceeds `default` by `391,861 B` |
| Combined `MediCareAI.ino` + Raw ESP-IDF BLE | Raw ESP-IDF C GAP+GATTC + Classic BT mem release | **`min_spiffs`** (`1,966,080 B`, preserves OTA) | **`1,702,581 B` (86%)** | **`60,804 B` (18%)** | **PASS (0 errors, 0 third-party BLE libs)** |

**Engineering Finding:** Even after eliminating the entire Kolban C++ `BLE` wrapper (~180–250 KB savings) and releasing Classic BT DRAM (~35 KB reclaimed at runtime), combining ESP32 Core 2.0.17 Wi-Fi + mbedTLS (`954 KB`) with the precompiled ESP-IDF BT stack (`+748 KB`) exceeds the `1,310,720 B` (`1.25 MB`) default partition. Partition layouts were **not** silently modified; flashing the combined production sketch requires explicitly selecting **`Minimal SPIFFS (1.9MB APP with OTA/190KB SPIFFS)`** in Arduino IDE (keeping OTA support and `266,876 B` dynamic RAM headroom before runtime Wi-Fi/BLE/TLS heap).

### 2.3 Non-Blocking Coexistence & Existing Sensor Preservation
- All existing sensors (`MLX90614 0x5A`, `MAX30100 0x57` on `SDA=21 / SCL=22`, `HW-511 GPIO 27`), LEDs (`18/19/23`), Active Buzzer (`GPIO 25`, `BuzzerEnabled=true`), `LanTlsClient` IPv4 SAN verification (zero `setInsecure()`), MQTT v5 QoS 1 TLS `8883`, and `DeviceSecrets.h` remain untouched.
- BLE GAP/GATTC callbacks and `BleScaleAdapter::service()` execute on **Core 0**, while Core 1 `loop()` reads only a microsecond spinlock-guarded snapshot at 1 Hz — preserving `MAX30100` `MaxPulseServiceGapMs = 120 ms`.
- Reusable discovery never hardcodes MAC or device name: connects only to candidates advertising `0x181D`, `0x181B`, `0xFFF0`, or scale hints; verifies a measurement characteristic (`0x2A9D`, `0x2A9C`, or `0xFFF1`); negative-caches non-scale peers; persists the verified scale MAC in NVS (`yaraani-scale`) for automatic reconnection; enforces `8 s` connect timeout and bounded exponential backoff (`4s -> 8s -> 16s`).

### 2.4 Backend, Examination, Voice & UI Decisions (G3–G5)
- **Additive SQLite Migrations (R05-compatible):** Added nullable `scale_connected`, `scale_protocol`, `scale_capabilities` to `devices` and nullable `height_cm` to `user_health_profiles`. Existing historical rows and backup/restore invariants are 100% preserved.
- **Provenance Separation:**
  - `direct_measurement`: confirmed stable `weightKg` (`unit="kg"`, `source="ble_scale_if_fff0"` or `"ble_scale_sig_181d"`).
  - `server_calculated`: `bmi` (`unit="kg/m²"`) calculated strictly from confirmed `weightKg` and recorded `heightCm` (`weightKg / (heightM * heightM)`); remains `null` when height is absent (never fabricated).
  - `scale_estimate`: optional `BodyCompositionMetrics` enabled ONLY when decoded from a verified source (e.g., standard `0x181B`); remains `null` and hidden in UI/reports for `IF_B2A`.
- **Voice & Guided Exam Flow:** Recognizes Yemeni/MSA/English weight requests («اشتي أقيس وزني», «قياس الوزن») while maintaining emergency priority, negation/diet rejection, automatic microphone suspension during weight acquisition (`exam_measurement`), natural Arabic kg-only narration (`SILMA` + `Faster-Whisper` preserved), and automatic listening resumption.
- **UX & Diagnostics Hygiene:** Added Weight examination card on Home, simple Arabic scale availability badge, Weight & BMI trend charts, side-by-side comparisons, Health Profile height input, printable RTL PDF report support, and tucked technical Bluetooth metadata (`scaleProtocol`, `scaleCapabilities`) strictly inside Settings -> Advanced Diagnostics (`<details class="advanced-ble-diag">`).

---

## 3. Changed Files

### Firmware & Diagnostics
- `firmware/esp32/diagnostics/BleScaleDiscovery/BleScaleDiscovery.ino` *(new — isolated G1 diagnostic)*
- `firmware/esp32/MediCareAI/BleScaleProtocol.h` *(new — pure C++11 protocol decoder & tracker)*
- `firmware/esp32/MediCareAI/BleScaleAdapter.h` *(new — non-blocking raw ESP-IDF BLE GAP/GATTC adapter)*
- `firmware/esp32/MediCareAI/LanTransport.h` *(additive heartbeat scale metadata, scope sync, kg-only MQTT payload)*
- `firmware/esp32/MediCareAI/MediCareAI.ino` *(non-blocking BLE scale snapshot integration)*
- `firmware/esp32/tests/ble_scale_protocol_test.cpp` *(new — C++11 regression suite)*

### Backend (Clean Architecture: Domain -> Application -> Infrastructure -> Api)
- `src/MediCareAI.Domain/Entities.cs`
- `src/MediCareAI.Domain/ValidationRules.cs`
- `src/MediCareAI.Application/Contracts.cs`
- `src/MediCareAI.Application/TelemetryUseCases.cs`
- `src/MediCareAI.Application/HealthRecordsUseCases.cs`
- `src/MediCareAI.Application/AssistantUseCases.cs`
- `src/MediCareAI.Application/AssistantPolicy.cs`
- `src/MediCareAI.Application/SpeechTextFormatter.cs`
- `src/MediCareAI.Infrastructure/Persistence/SqliteSimulationStore.cs`
- `src/MediCareAI.Infrastructure/Persistence/SqliteSimulationStore.HealthProfile.cs`
- `src/MediCareAI.Infrastructure/Mqtt/MqttSimulationBroker.cs`
- `src/MediCareAI.Infrastructure/Ai/GroqAiProvider.cs`
- `src/MediCareAI.Api/Program.cs`

### Frontend (`wwwroot`)
- `src/MediCareAI.Api/wwwroot/js/voiceCommands.js`
- `src/MediCareAI.Api/wwwroot/js/guidedExam.js`
- `src/MediCareAI.Api/wwwroot/js/examNarration.js`
- `src/MediCareAI.Api/wwwroot/js/speechFormat.js`
- `src/MediCareAI.Api/wwwroot/js/format.js`
- `src/MediCareAI.Api/wwwroot/js/reliability.js`
- `src/MediCareAI.Api/wwwroot/js/robotStateMachine.js`
- `src/MediCareAI.Api/wwwroot/js/productExperience.js`
- `src/MediCareAI.Api/wwwroot/js/healthCharts.js`
- `src/MediCareAI.Api/wwwroot/js/healthReport.js`
- `src/MediCareAI.Api/wwwroot/js/app.js`
- `src/MediCareAI.Api/wwwroot/css/product.css`

### Tests, Smoke Scripts & CI
- `tests/MediCareAI.Tests/Program.cs`
- `tests/wwwroot/wwwroot.test.mjs`
- `tests/wwwroot/e2e_playwright.py`
- `scripts/p27_ble_scale_smoke.py` *(new)*
- `.github/workflows/ci.yml`
- `docs/P27-B01-SMART-BLE-SCALE-INTEGRATION-REPORT.md` *(this report)*

---

## 4. Verification Summary (Hardware vs. Automated Strictly Separated)

### A. Verified on Physical Hardware (Owner's Scale `IF_B2A` + G1 Diagnostic Sketch)
- BLE discovery, `0xFFF0` / `0xFFF1` notification subscription, and automatic reconnection.
- `481` notifications, `471` valid weight checksums, `5` distinct stable weight cycles (`18.15`, `11.20`, `14.15`, `59.45`, `5.35 kg`), `244` zero-weight live frames, byte 11 (`0x11`/`0x12`), and static unverified 31-byte `0x82` payload behavior.

### B. Automated Verification (Local + GitHub Actions CI)
- **Clean Architecture Boundary Guard (`scripts/check_architecture.py`):** PASS.
- **ESP32 Core 2.0.17 Production Compilation (`arduino-builder.exe`, `min_spiffs`):** PASS (`1,702,581 B / 86%` flash, `60,804 B / 18%` static RAM, 0 errors).
- **ESP32 C++11 Firmware Tests (CI `g++ -std=c++11 -Wall -Wextra -Werror`):** `ble_scale_protocol_test.cpp` (all 5 physical cycles across both `0x11`/`0x12` modes, zero-weight rejection, bad checksum, fragmented + 31-byte `0x82` rejection, `0x2A9D`/`0x2A9C`, dedup, staleness, generation reset) + existing `mqtt5_packet_test`, `sensor_quality_test`, `indicators_test`, `tls_verify_test`, and `setInsecure()` prohibition.
- **.NET Unit & SQLite Integration Suite (`tests/MediCareAI.Tests`):** PASS (including P27-B01 weight validation, kg-only policy, BMI calculation, optional body composition provenance, heartbeat scale metadata, SQLite restart persistence, dedup conflict, and two-user isolation).
- **Frontend Unit & Security Suite (`node --test tests/wwwroot/wwwroot.test.mjs`):** **62/62 PASS**.
- **End-to-End API + MQTT + SQLite Smoke (`scripts/p27_ble_scale_smoke.py`):** PASS (verified locally and in CI).
- **Full Regression CI Suite (R05 SQLite backward compatibility, HTTPS/WSS/MQTT TLS, Playwright Chromium E2E):** Verified in GitHub Actions CI (links recorded in PR #14 and final checkpoint).

### C. Pending Physical Production Acceptance (Requires Owner Approval Before Flashing)
- Flashing the combined `MediCareAI.ino` onto the primary ESP32 using `Minimal SPIFFS (1.9MB APP with OTA/190KB SPIFFS)`.
- Verifying live Wi-Fi + mbedTLS + MQTT TLS + BLE scale coexistence, free heap (`freeHeap`), and `maxPulseGapMs < 120 ms` in Serial Monitor.
- Running a live voice-triggered weight exam («اشتي أقيس وزني») while stepping on the scale and verifying kg-only Arabic readout, BMI calculation (after entering height in Health Profile), and absence of regression on `MLX90614`, `MAX30100`, LEDs, and buzzer.

---

## 5. Remaining Limitations
1. **Body Composition on `IF_B2A`:** Because the scale's `0x82` payload did not vary across different weights, body fat/muscle/water/impedance remain **disabled** for `IF_B2A` (never fabricated). Scales exposing verified Bluetooth SIG `0x181B / 0x2A9C` automatically populate optional body composition estimates.
2. **Partition Scheme Requirement:** Combining Wi-Fi + mbedTLS + ESP-IDF BLE on classic ESP32 Core 2.0.17 (`1,702,581 B`) requires selecting `Minimal SPIFFS (1.9MB APP with OTA/190KB SPIFFS)` in Arduino IDE instead of `Default 4MB (1.2MB APP)`.
3. **Classic ESP32 Coexistence Stress:** Although Classic BT DRAM is released (`esp_bt_controller_mem_release(ESP_BT_MODE_CLASSIC_BT)`) and BLE scan duty cycle is bounded (`30 ms / 100 ms`), long-duration simultaneous BLE + HTTPS + MQTT TLS + `MAX30100` stability must be confirmed during physical acceptance.

---

## 6. Owner Launch, Physical Acceptance & Rollback Instructions

### A. Flashing Combined Firmware (ONLY After Owner Approval)
1. Confirm `firmware/esp32/MediCareAI/DeviceSecrets.h` is intact (do **not** regenerate certificates or re-register the device).
2. Open `D:\IoT Project\MediCareAI\firmware\esp32\MediCareAI\MediCareAI.ino` in Arduino IDE.
3. Select in **Tools**:
   - **Board:** `ESP32 Dev Module`
   - **Partition Scheme:** **`Minimal SPIFFS (1.9MB APP with OTA/190KB SPIFFS)`** *(required because combined Wi-Fi + TLS + BLE is `1.70 MB`)*
   - **Core Debug Level:** `None`
   - **Port:** primary ESP32 COM port (e.g., `COM5`)
4. Upload and open Serial Monitor (`115200` baud):
   - Confirm `BLE scale: adapter ready (freeHeap=...)`
   - Confirm `LAN heartbeat OK; exam=none ... scale=connected` after waking the scale
   - Confirm `maxPulseGapMs` remains `< 120` during live temperature/pulse readings
   - Say **«اشتي أقيس وزني»** (or tap **قياس الوزن** on Home), step onto the scale until stable, and confirm the kg-only spoken readout, UI card, and Health Records entry.

### B. Verified Rollback Path
- **Backend / UI:** No destructive schema changes exist (`height_cm` and `scale_*` columns are nullable additive). Restore prior SQLite snapshot via `scripts/backup_restore_sqlite.py` if needed, or check out `6c472a5a0dafc22d0d63a58e1d420e5420a9d171`.
- **Primary ESP32 Firmware:** Check out `6c472a5a0dafc22d0d63a58e1d420e5420a9d171` (or revert `MediCareAI.ino` / `LanTransport.h`), select **Partition Scheme: `Default 4MB with spiffs`**, and re-upload `MediCareAI.ino` with existing `DeviceSecrets.h` untouched (`954,777 B / 72%`).

---

## 7. P27-B01-R01 — Independent BLE Scale Audit Closure

Resumed from Checkpoint `f446752b53f7efd299fbee3e3805078f3073e08e`. The independent code audit identified and closed four concrete production defects while preserving the kg-only policy, existing sensors, local speech engine, SQLite backward compatibility, and ESP32 Core `2.0.17` support:

| Audit Defect | Root Cause Confirmed Before Fix | Fix Implemented | Regression Coverage |
|---|---|---|---|
| **1. Stale / Reconnect Replay & Duplicate Emissions** | `MeasurementTracker` accepted immediate cached `0xAA` replays after exam start or reconnect without verifying fresh cycle activity; `MediCareAI.ino` re-submitted the same stable reading 6 times across `ScaleFreshMs = 6000 ms` with new MQTT measurement IDs. | `BleScale::decodeIfVendorWeightFrame` flags valid-checksum `0.00 kg` frames as `isZeroUnload=true` (`valid=false`); `MeasurementTracker` gates stable acceptance by active exam generation, `connectionEpoch`, fresh unload/live-ramp activity, and `StaleReplayGuardMs = 2000 ms`; `MediCareAI.ino` tracks `(lastSubmittedStableGen, lastSubmittedStableEmitSeq)` so each stable cycle submits at most once per exam. | `testR01FreshCycleReconnectReplayAndDedup` (C++11), `wwwroot.test.mjs` (`acquisitionFloorTsMs` rejection). |
| **2. Cross-Cycle Weight & Body Composition Mixing** | Firmware `state_.bodyComp` and backend `acceptedBodyComp` were not cleared when a newer weight cycle arrived without body composition; unstable readings or unverified sources could attach body composition. | Bound weight and optional verified body composition atomically to `(generation, connectionEpoch, stableCycleId, capturedAtMs, source)` in `BleScaleProtocol.h` / `LanTransport.h` and `ValidationRules.cs` (`ReadingId`, `CapturedAtUtc`, `MeasurementCycleId`); explicitly clear `bodyComp` on every new weight cycle; accept body composition ONLY from verified `ble_scale_sig_181b` on confirmed stable readings with matching cycle ID. | `testR01NoCrossCycleBodyCompositionLeakage` (C++11), `tests/MediCareAI.Tests` (8a–8e), `wwwroot.test.mjs`. |
| **3. NVS Binding Overwrite & Multi-Scale Selection** | `gapCallback` connected to non-bound nearby scales and overwrote `gBound` in NVS; when unbound, it stopped scanning on the very first candidate instead of detecting multiple compatible scales. | Added `BleScale::BindingSelector`: when bound in NVS, strictly connects ONLY to the bound MAC and refuses NVS overwrite unless user runs `scale forget` or explicit `scale select <index\|MAC>`; when unbound, finishes full scan window (`4 s`), auto-binds ONLY when exactly 1 compatible scale is found, and sets `selectionRequired=true` without auto-connecting when `>= 2` scales are present. | `testR01NvsBindingPreservationAndMultiScaleSelection` (C++11). |
| **4. BLE/LAN Concurrency & GATT Discovery/CCCD Timeouts** | Shared BLE globals lacked `gMux` synchronization between Bluedroid callbacks and `medicare-lan`; `gConnecting` cleared on `OPEN_EVT` before service discovery or CCCD `0x2902` writes completed, leaving stalled discoveries unguarded. | Synchronized all shared state under `gMux` (never held across ESP-IDF/NVS I/O); validated `conn_id == gConnId` across all GATTC events; added `BleScale::ConnectionWatchdog` with bounded timeouts for `Scanning (7s)`, `StoppingScan (3s)`, `OpeningGatt (8s)`, `DiscoveringServices (6s)`, `SubscribingCccd (4s)`, exponential backoff (`4s -> 8s -> 16s`), and `Ready` transition strictly after `ESP_GATTC_WRITE_DESCR_EVT == ESP_GATT_OK`. | `testR01GattWatchdogTimeoutsAndBackoff` (C++11). |

### Measured ESP32 Core 2.0.17 Footprint After P27-B01-R01
- **Partition Scheme:** `Minimal SPIFFS (1.9MB APP with OTA/190KB SPIFFS)` (`1,966,080 B` max app)
- **Program Flash Used:** `1,710,301 bytes` (**86%**, `+7,720 B` vs. P27-B01)
- **Static Dynamic Memory (RAM):** `61,332 bytes` (**18%**, `266,348 B` free before runtime heap)
- **Primary ESP32 Flashing Status:** **NOT FLASHED** (pending explicit owner approval).

---

## 8. P27-B01-R02 — Final Measurement Integrity Closure

Resumed from Checkpoint `ff7acb84ade25357b5e94976f231245bdc26516f`. Closed the final two firmware measurement-integrity defects without expanding scope, changing architecture, or altering the kg-only policy:

| R02 Defect | Root Cause Confirmed Before Fix | Fix Implemented | Regression Coverage |
|---|---|---|---|
| **1. Strict Freshness & Proven Body-Composition Linkage (`BleScaleProtocol.h`)** | Elapsed time past `StaleReplayGuardMs` could accept an IF `0xAA` reading without explicit fresh cycle activity (`0xA0` / `0.00 kg` unload); standalone `0x2A9C` could attach across `connectionEpoch` boundaries, without matching Bluetooth SIG timestamps, or re-emit on duplicate notifications. | Unconditionally require `sawActivityInExam_ && sawActivityInConn_` for every IF `0xAA` acceptance (elapsed time NEVER proves freshness); preserve `priorStableSigTimestamp_` across exam transitions to block cached SIG replays; require identical `connectionEpoch`, `!hasVerifiedBodyComp`, `PairedBodyCompWindowMs`, and matching valid 7-byte Bluetooth SIG timestamp (plus compatible `userId`) before attaching standalone `0x2A9C`—leaving body composition unavailable whenever linkage cannot be proven; suppress all duplicate body-composition re-emissions. | `testR02IfNeverAcceptsElapsedTimeWithoutFreshCycleProof`, `testR02BodyCompCrossEpochDuplicateAndUnprovenLinkage`, updated `testR01NoCrossCycleBodyCompositionLeakage` (`ble_scale_protocol_test.cpp`). |
| **2. Durable Stable-Weight Delivery Until MQTT `PUBACK == 0x00` (`MediCareAI.ino` & `LanTransport.h`)** | `MediCareAI.ino` marked a stable weight as submitted as soon as it called `Lan::submit(...)` (`xQueueOverwrite(samples, ...)`), allowing a subsequent 1 Hz sensor sample or transient MQTT failure to overwrite/lose the confirmed weight permanently. | Removed premature submission flags from `MediCareAI.ino`; added `BleScale::StableDeliveryBuffer` owned by `Lan::worker()` (`StableWeightDeliveryMaxMs = 15000 ms`), reading directly from `BleScaleAdapter::snapshot()`, prioritizing unacked stable weight ahead of 1 Hz samples, preserving the exact `measurementId` across transient MQTT retries, marking accepted ONLY on `PUBACK == 0x00`, and immediately dropping unacked items on exam change, broker rejection, or freshness expiry. | `testR02StableDeliveryBufferDurabilityAndIdempotency` (`ble_scale_protocol_test.cpp`). |

### Measured ESP32 Core 2.0.17 Footprint After P27-B01-R02
- **Partition Scheme:** `Minimal SPIFFS (1.9MB APP with OTA/190KB SPIFFS)` (`1,966,080 B` max app)
- **Program Flash Used:** `1,714,253 bytes` (**87%**, `+3,952 B` vs. R01)
- **Static Dynamic Memory (RAM):** `61,340 bytes` (**18%**, `266,340 B` free before runtime heap)
- **Primary ESP32 Flashing Status:** **NOT FLASHED** (pending explicit owner approval).

