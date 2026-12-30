# P27-B07 — Intelligent Distance & Positioning System (`HC-SR04`) & Physical Full-Examination Closure Report

- **Date:** 2026-12-29
- **Product:** يرعاني (`Yaraani`) — «نرعاك بين أهلك» (`zeiadalhazmy/MediCareAI`)
- **Branch:** `feature/interactive-robot`
- **Draft PR:** [#14](https://github.com/zeiadalhazmy/MediCareAI/pull/14) *(remains Draft; NOT merged)*
- **Verified Baseline Commit:** `269b590d63c45a437823074aafc831d3e698b188` (`P27-B06`, 3/3 CI green)
- **Target Hardware:**
  - **`ESP32 #1` Sensor Node (`COM5`, `ESP32-D0WDQ6 rev v1.1`, `MAC: f8:b3:b7:74:aa:10`):** Updated with owner approval to **`0.16.0-p27b07-sensor`** (`ESP32 Core 2.0.17`, `PartitionScheme=min_spiffs`, **Flash `1,729,509 / 1,966,080 B` (`87%`)**, **Static DRAM `62,140 / 327,680 B` (`18%`)**, NVS & BLE scale binding `64:FB:01:38:D9:DF` preserved).
  - **`ESP32 #2` Audio Node (`COM13`, `MAC: 0c:dc:7e:63:04:d0`, `yaraani-audio-01`):** **UNTOUCHED** (`0.14.8-p27b03-hybrid-audio`, `online`, Hybrid Audio preserved, `LM386` `bench_limited MAX_DAC=16`, `MAX4466` excluded, `freeHeap = 122,440 B`).

---

## 1. Existing Implementation Audit & Root Causes Confirmed on Physical Hardware

Field investigation on `COM5` before and during `P27-B07` uncovered **four concrete engineering root causes**, all fixed cleanly without changing GPIO assignments, wiring, secrets, NVS, or `COM13`:

1. **`HC-SR04` False `distanceReady:false` & Clone `No-Echo` Latch:**
   - The previous `echoUsToDistanceMm()` ceiling of `12000 µs` (`2000 mm`) classified the real room background (`~2630 mm` / `15310 µs`) as invalid `No-Echo`, leaving `distanceReady:false` whenever no hand was close.
   - Real `HC-SR04` clones also hold `ECHO` `HIGH` for `~38 ms` on angled/soft-surface `No-Echo`; checking `ECHO == HIGH` right at `26 ms` falsely triggered `sensor_fault`.
   - Calling `estimateDetailed()` only at `1 Hz` introduced a `1–2 s` transition lag between `distanceMm` and `positioningStatus`.
   - In `app.js`, `state.latestReading` was never populated, preventing `formatPositioningGuidanceAr()` and Advanced Diagnostics from displaying live distance cues.
2. **`MAX30100` Cold-Boot FIFO Overflow Deadlock (Root Cause of `rawBpm=null` in P27-B06):**
   - Direct register inspection (`pulse status`) immediately after cold boot proved `partId=0x11`, `rev=0x05`, `mode=0x03`, `spo2Cfg=0x47`, `i2cErr=0`, **`fifoWr=0, fifoRd=0, fifoOvf=15`**.
   - Because `BleScaleAdapter::begin()` runs for `> 160 ms` *after* `pox.begin()` in `setup()`, the 16-sample `MAX30100` FIFO overflows and wraps `fifoWr` back to `0`. `oxullo/MAX30100lib` computes `(fifoWr - fifoRd) & 15 == 0` without checking `FIFO_OVF (0x03)`, permanently deadlocking sample reads while the red LED remains lit and `maxReady == true`.
3. **BLE GATT Open vs. MQTT TLS DRAM Fragmentation (`-32512` OOM):**
   - When `IF_B2A` opened GATT on Core 0 *while* an active `42 KB` MQTT mbedTLS context was open (`freeHeap = 32,368 B`), Bluedroid allocated GATT buffers from fragmented heap, reducing `maxAlloc` to `17–20 KB` and causing subsequent `HTTPS` handshakes to fail with `tlsErr=-32512`.
4. **Two-Stage `IF_B2A` Wake Experience & `HW-511` Alignment:**
   - Stepping directly onto a sleeping `IF_B2A` scale can emit `0xAA` before BLE GATT/CCCD completes (`~1.0–2.1 s`), causing `P27-B01-R02` anti-replay protection to reject the unproven `0xAA` frame.
   - `HW-511` (`GPIO 27`, Active-LOW) functioned cleanly (`pin27=LOW(active)`, `lowEdges=4`) when aligned over its IR emitter/receiver pair; validation was strictly preserved (never bypassed).

---

## 2. Electrical Wiring & Safety Verification (Unchanged)

| Component | Pin / Signal | ESP32 #1 (`COM5`) GPIO | Supply / Electrical Requirement | Status |
|---|---|---|---|---|
| **HC-SR04** | `TRIG` | `GPIO 32` | `5 V` VCC, common `GND` | Verified on `COM5` |
| **HC-SR04** | `ECHO` | `GPIO 35` *(input-only)* | Mandatory `5V → 3.3V` voltage divider (`1 kΩ / 2 kΩ`) | Verified on `COM5` (`echoPin=0` idle, `ok=2059`) |
| **HW-511** | `OUT` (Active-LOW) | `GPIO 27` | `3.3 V` + `GND` | Verified (`pin27=LOW(active)`, complementary) |
| **MLX90614** | `SDA` / `SCL` (`0x5A`) | `GPIO 21` / `GPIO 22` (`100 kHz`) | `3.3 V` + `GND` | Verified (`33.5 °C confirmed_stable`) |
| **MAX30100** | `SDA` / `SCL` (`0x57`) | `GPIO 21` / `GPIO 22` (`100 kHz`) | `3.3 V` + `GND` | Verified (`14.2 mA`, `68 bpm`, `96%`) |
| **LEDs & Buzzer** | Red / Yellow / Blue / Buzzer | `GPIO 18 / 19 / 23 / 25` | Active-HIGH (`BuzzerEnabled=true`) | Preserved |
| **IF_B2A Scale** | BLE `FFF0 / FFF1` | Internal BLE Radio | Scale batteries | Preserved (`64:FB:01:38:D9:DF`, NVS) |

---

## 3. Unified Distance & Positioning Architecture (`SensorQuality.h` → Backend → UI)

### A. Reliable Acquisition & Filtering (`firmware/esp32/MediCareAI/SensorQuality.h`, `MediCareAI.ino`)
- Non-blocking `IRAM_ATTR` `CHANGE` ISR (zero `pulseIn()` blocking), `120 ms` sampling interval (`>= 60 ms` echo decay), `32000 µs` echo timeout, valid HC-SR04 band **`20..4000 mm`** (`115..23400 µs`). Never converts `No-Echo` to `0 mm`.
- Single-frame jump outlier guard (`outlierJumpMm = 350 mm`) + 5-sample median filter (`steadySpreadMm = 50 mm`) + boundary hysteresis (`±20 mm`) + transition debounce (`300 ms`) ticked at full `120 ms` cadence (`tickDebounce()`).
- Calibrated physical measurement positioning band: **`80..350 mm`** (runtime-tunable via `dist range <minMm> <maxMm>`), general presence band `<= 1500 mm`, idle interaction band `<= 1000 mm`, sustained presence hold `800 ms` (ignores rapid walk-by).
- Distinguishes healthy open-room `no_target` (`missClearCount = 4`), `unstable` (jitter > `50 mm`), stale (`> 3000 ms`), and `sensor_fault` (`stuckHigh >= 8` at `120 ms` intervals ~`1 s` with periodic unlatch trigger pulse, or `>= 12` initial no-echoes), with automatic recovery when valid echoes resume.

### B. Semantic States & Separation of Concerns
All 11 semantic states are unified across Firmware, Domain (`PositioningStatusRule` in `ValidationRules.cs`), `DeviceHardwareDiagnostics` (`Entities.cs`, `SqliteSimulationStore.cs`), and Frontend (`productExperience.js`, `guidedExam.js`, `app.js`):
`unknown`, `no_target`, `target_detected`, `approaching`, `moving_away`, `too_close`, `in_range`, `too_far`, `unstable`, `sensor_fault`, `unavailable`.

- **Idle Proximity (`proximityState`):** Published via Heartbeat diagnostics (`DeviceHardwareDiagnostics`) without polluting physiological readings; `createProximityGreetingGuard` (`holdMs = 1000 ms`, `cooldownMs = 120000 ms`, `absenceResetMs = 2000 ms`) prevents rapid walk-by greetings, never repeats on minor movement, never interrupts active conversations or exams, and **never auto-starts examinations**.
- **Guided Examination Integration (`guidedExam.js`):**
  - During `presence` / `temperature`, healthy `HC-SR04` pauses temperature stabilization on actionable out-of-position cues and resumes automatically on `in_range` without cancelling the exam; off-axis bench mounts where `HW-511` locks on skin while `HC-SR04` sees room background (`> 1000 mm`) never block `MLX90614`.
  - **`pulse` (`MAX30100`) and `weight` (`IF_B2A`) are 100% independent of `HC-SR04`** and never blocked by `no_target`, `too_far`, or `sensor_fault`.
  - **Two-stage BLE scale guidance (`guidedExam.js`):** When the scale is asleep (`scaleConnected === false`), prompts a light tap-wake first and announces readiness (`تم اتصال الميزان الآن. تفضل بالوقوف بثبات حتى تستقر القراءة.`) immediately upon GATT+CCCD connection, eliminating double step-ons while preserving all `P27-B01-R02` anti-replay guarantees.
- **Clean Arabic UI & Voice Cues (`productExperience.js`):**
  - Main UI displays human-friendly Arabic labels only (`وضع مناسب`, `تحتاج إلى الاقتراب`, `تحتاج إلى الابتعاد`, `يرجى الثبات`, `المسافة غير متاحة`) and short deduplicated Arabic voice cues (`اقترب قليلًا`, `ابتعد قليلًا`, `خلك ثابت لحظة`, `ممتاز، الوضع مناسب للقياس`, `لم أتمكن من تحديد المسافة، حاول مرة أخرى`, `7 s` cooldown).
  - Raw `mm`, `prox`, `noEcho`, and `distanceReady` stay strictly inside **Settings → Advanced Diagnostics**.

---

## 4. `MAX30100` Root-Cause Fix & Empirical 4-Current Comparison on `COM5`

### A. Root-Cause Fix (`MediCareAI.ino`)
- Added `max30100ResetFifo()` at the end of `setup()` (after `BleScaleAdapter::begin()` and `Lan::begin()`) plus a 1 Hz `FIFO_OVF (0x03)` watchdog in `servicePulse()` (`fifoOvfRecoveries` counter) so `MAX30100` can never deadlock on FIFO overflow.
- Replaced `Serial.setTxBufferSize(1024)` with an inline `servicePulse()` mid-print, cutting `maxPulseGapMs` from **`43 ms` → `22–23 ms`** without fragmenting DRAM.

### B. Measured No-Finger Baseline vs. Steady-Finger 4-Current Sweep (`COM5`, `i2cErr = 0`, `fifoOvf = 0`, `sat = 0`)

| IR Current | `ledCfg` | Samples (2s) | No-Finger `IR DC / p2p` | Finger `IR DC / p2p` | Finger `RED DC / p2p` | Beats (8s) | Filtered HR | Filtered SpO2 | Verdict |
|---|---|---:|---:|---:|---:|---:|---:|---:|---|
| `7.6 mA` | `0x32` | `201` | `3 / 11` | `8,799 / 417` | `28,086 → 9k / 1,104` | `10` | `68.9–70.1 bpm` | `96%` | Lower IR DC; longer RED bias settling |
| **`14.2 mA` (Adopted)** | **`0x54`** | **`201`** | **`7 / 17`** | **`18,903 / 389`** | **`14,506 / 172`** | **`13`** | **`71.8–73.3 bpm`** | **`97%`** | **Lowest optimal current: balanced mid-scale DC, 0 saturation, stable lock** |
| `20.8 mA` | `0x86` | `200` | `11 / 15` | `28,398 / 365` | `23,921 / 277` | `13` | `70.4–80.1 bpm` | `96–97%` | Higher power, slightly wider HR swing |
| `27.1 mA` | `0xB8` | `201` | `16 / 18` | `37,932 / 532` | `30,545 / 248` | `12` | `73.4–73.7 bpm` | `96%` | Double IR power, no accuracy benefit over `14.2 mA` |

---

## 5. BLE GATT + MQTT TLS Heap Coordination Fix (`BleScaleAdapter.h`, `LanTransport.h`)

- Added atomic `BleScaleAdapter::setTlsBusy(bool)` + included `StoppingScan` in `isMidConnectionSetup`.
- `Lan::worker()` immediately closes the `42 KB` shared `LanTlsClient` when `isMidConnectionSetup` begins, and `initiateGattOpen()` waits up to `450 ms` on Core 0 BTC task until `gTlsBusy == false` before calling `esp_ble_gattc_open()`.
- **Measured Field Result:** Opening GATT heap rose from `32,368 B` (causing `maxAlloc = 17,396 B` / `-32512` OOM) to **`71,504 B`**, maintaining **`maxAlloc = 36,852–38,900 B`** throughout active BLE scale connection + `MQTT TLS 8883` + `HTTPS 5443` with **`0` `-32512` OOM errors** and **`0` `HTTP=-1` errors**.

---

## 6. Physical Hardware Acceptance & Complete 4-Metric Full Examination Proof

### A. Physical `HC-SR04` Scenarios Verified on `COM5`
- **Open background (`~2.63 m`):** `distanceReady=true`, `distanceMm=2625–2639 mm`, `echoUs ≈ 15310 µs`, `positioningStatus="too_far"`, `proximityState="no_target"`.
- **Close range (`65–93 mm`):** Verified `too_close` below `80 mm`, immediate calibrated `in_range` at `75–232 mm` (`echoUs = 358–1355 µs`), `moving_away` trend (`269 → 299 mm`), `unstable` on rapid motion, `no_target` (`distanceNoEcho=4`) on target loss, and instant automatic recovery back to `2629 mm` with **`ok=2059`, `outliers=0`, `stuckHigh=0`**.
- **Sensor timing & coexistence:** `maxPulseGapMs = 22–34 ms` (well below `120 ms` budget even with `DistanceEchoTimeoutUs = 32000 µs`).

### B. Complete Single-Session Physical Full Examination (`scope="full"`) — **4/4 CONFIRMED STABLE**
- **Session ID:** `aec5e70f-580c-4562-b09c-9531b6ddc6ec` (`ownerUsername: "operator"`, `status: "completed"`, `181/181` MQTT TLS readings accepted, `0` OOM, `0` `HTTP=-1`, `freeHeap = 64,856–76,684 B`, `maxAlloc = 36,852–61,428 B`).
- **Authoritative Server Snapshot & Health Report (`GET /api/v1/health-records/exams/aec5e70f-580c-4562-b09c-9531b6ddc6ec/report` — `HTTP 200`):**
  - `completionStatus: "complete"`, `stabilityStatus: "confirmed_stable"`, `missingFields: []`, `confirmedFields: ["temperatureC", "heartRateBpm", "spo2Percent", "weightKg"]`.

| Metric | Physical Sensor | Confirmed Server Value | Reading ID | Provenance & Verification |
|---|---|---|---|---|
| **Surface Temperature** | `MLX90614` + `HW-511` (`GPIO 27 LOW`) | **`33.5 °C`** | `507e5826-cae0-4f84-83df-a0281f441067` | `confirmed_stable` (`mlx90614`, surface temp only) |
| **Heart Rate** | `MAX30100` (`14.2 mA`, `fifoOvf=0`) | **`68 نبضة/د`** | `8dfc000d-f4c8-4b17-bb41-daa1388325b4` | `confirmed_stable` (`max30100`, `maxPulseGapMs=23 ms`) |
| **SpO2** | `MAX30100` (`14.2 mA`, `fifoOvf=0`) | **`96%`** | `8dfc000d-f4c8-4b17-bb41-daa1388325b4` | `confirmed_stable` (`max30100`) |
| **Weight** | `IF_B2A` BLE Scale (`FFF0/FFF1`, kg-only) | **`59.30 kg`** | `18d0008f-b565-4f7e-a188-a397f3029ddf` | `confirmed_stable` (`ble_scale_if_fff0`), **1-step tap-wake (`advToReadyMs=1159 ms`)**, **exact `0.00 kg` delta vs. owner same-moment LCD reading `59.30`** |

- **`COM13` Audio Node (`yaraani-audio-01`):** Verified `online` throughout (`0.14.8-p27b03-hybrid-audio`, untouched).

---

## 7. Automated Test & CI Verification

| Suite | Result | Coverage |
|---|---|---|
| **Clean Architecture (`scripts/check_architecture.py`)** | **PASS** | 4-layer dependency boundaries verified |
| **Native C++ Firmware Tests (`MSVC` + `xtensa-esp32-elf-g++ -std=c++11 -Wall -Wextra -Werror`)** | **PASS (`5/5`)** | `sensor_quality_test` (all 11 HC-SR04 scenarios: 20..4000 mm, outliers, hysteresis, debounce, trends, walk-by filter, stuck-HIGH fault/recovery, stale, custom band), `ble_scale_protocol_test`, `indicators_test`, `mqtt5_packet_test`, `audio_dsp_test` |
| **Backend Release Build & `.NET` Tests (`tests/MediCareAI.Tests`)** | **PASS** | Includes `TestP27B07DistanceAndPositioning` (20..4000 mm, 11 semantic states, heartbeat diagnostics stale clear, pulse independence) |
| **Frontend Unit & Security Tests (`tests/wwwroot/wwwroot.test.mjs`)** | **PASS (`69/69`)** | Includes `P27-B07` Arabic labels, short voice cues, temperature pause/resume, off-axis bench rule, pulse/weight independence, idle proximity greeting guard, and 2-stage BLE scale guidance |
| **Integration Smoke Suites (`p16`, `p17`, `p18`, `p20`, `p23`, `p24`, `p25`, `p26`, `p27_ble_scale`, `p27_dual_esp32`, `groq_mock`, `groq_benchmark`)** | **PASS (`12/12`)** | Zero regressions across entire platform |
| **ESP32 Core 2.0.17 Firmware Build (`COM5`)** | **PASS (`0` errors, `0` warnings)** | `1,729,509 / 1,966,080 B` (`87%` Flash), `62,140 / 327,680 B` (`18%` DRAM) |

---

## 8. Modified Files

- `firmware/esp32/MediCareAI/SensorQuality.h`
- `firmware/esp32/MediCareAI/MediCareAI.ino`
- `firmware/esp32/MediCareAI/LanTransport.h`
- `firmware/esp32/MediCareAI/BleScaleAdapter.h`
- `firmware/esp32/tests/sensor_quality_test.cpp`
- `src/MediCareAI.Domain/ValidationRules.cs`
- `src/MediCareAI.Domain/Entities.cs`
- `src/MediCareAI.Infrastructure/Persistence/SqliteSimulationStore.cs`
- `src/MediCareAI.Api/wwwroot/js/productExperience.js`
- `src/MediCareAI.Api/wwwroot/js/guidedExam.js`
- `src/MediCareAI.Api/wwwroot/js/app.js`
- `src/MediCareAI.Api/wwwroot/css/product.css`
- `tests/MediCareAI.Tests/Program.cs`
- `tests/wwwroot/wwwroot.test.mjs`
- `docs/P27-B07-INTELLIGENT-DISTANCE-POSITIONING-REPORT.md`

---

## 9. Honest Hardware & Medical Prototype Limitations

- **Ultrasonic Physics (`HC-SR04`):** Measures acoustic time-of-flight to the nearest reflective surface (`~15°` cone); it **cannot** prove human presence, identity, or intent to start an examination. Soft clothing, sharp oblique angles, or narrow off-axis targets can produce `No-Echo` or bounce off background walls (`~2.63 m` on a flat bench mount).
- **Educational Prototype Disclaimer:** `MLX90614`, `MAX30100`, `HW-511`, `HC-SR04`, and `IF_B2A` are educational prototype sensors and **not** clinically calibrated or certified medical diagnostic instruments. Surface temperature does not equal core body temperature, and no measurement replaces licensed clinical evaluation.
- **Unverified Body Composition:** `IF_B2A` does not expose verified body-composition data (`bodyComposition: null`); `BMI` is computed strictly on the server only when the user records height in their personal Health Profile (`bmi: null` when absent).
