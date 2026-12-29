# P27-B05 — Intelligent BLE Scale Discovery & Reconnection Report

- **Date:** 2026-12-29
- **Repository:** `zeiadalhazmy/MediCareAI` (`يرعاني — نرعاك بين أهلك`)
- **Branch:** `feature/interactive-robot` (Draft PR `#14` — unmerged)
- **Baseline Commit:** `ea5e1b8f0a8474284a0ce203e8e9fcf691ce55b0` (`P27-B04`)
- **Target Hardware:** `ESP32 #1` Sensor Node (`COM5`, `ESP32-D0WDQ6 rev v1.1`, `MAC: f8:b3:b7:74:aa:10`, `PartitionScheme=min_spiffs`) + Smart BLE Scale (`IF_B2A`, GATT `0xFFF0 / 0xFFF1`, `kg-only`)
- **Preserved Subsystems (Untouched):** `COM13` Audio Node (`0.14.8-p27b03-hybrid-audio`), `LM386` / `MAX_DAC=16`, `MAX4466` excluded, Hybrid Audio, full-exam structure (deferred to `P27-B06`), all device secrets, TLS certificates, and SQLite database.

---

## 1. Root Cause Analysis (Verified in Baseline `ea5e1b8f`)

1. **11-Second Idle Blind Spot (`BleScaleAdapter.h`):** Baseline used `kIdleScanIntervalMs = 15000 ms`, `kActiveWeightScanIntervalMs = 5000 ms`, and `kScanDurationSec = 4 s`. Outside an active weight-only exam, ESP32 #1 scanned for 4 s and stayed completely deaf for 11 s — frequently missing the `IF_B2A`'s ~10–15 s wake advertisement window. Furthermore, `LanTransport.h` only set `weightExamActive = (activeScope == "weight")`, leaving `full` exams on the 15 s idle interval.
2. **Rigid 4 s Backoff on Clean Sleep/Disconnect (`BleScaleProtocol.h`):** Even when the scale disconnected normally after weighing (`wasReady == true`, `countAsFailure = false`), `ConnectionWatchdog::currentBackoffMs()` still blocked re-scanning for `BaseBackoffMs = 4000 ms`.
3. **5-Second `Lan::worker()` Service Starvation & Slow Status Push (`LanTransport.h`):** `BleScaleAdapter::service()` was stalled for `5000 ms` during Wi-Fi/NTP wait delays, and status changes (`connected`/`disconnected`/`measuring`/`stable`) waited up to `5000 ms` for the next periodic heartbeat.
4. **No Passive Out-of-Exam Status Reception (`BleScaleProtocol.h`):** Outside an active exam, live (`0xA0`) frames were dropped silently, preventing the UI from showing `جاري قياس الوزن` or `تم قياس الوزن` when testing the scale outside an exam (while still keeping health-record persistence strictly gated to authenticated active exams).
5. **Partial Device Status Overwrites (`SqliteSimulationStore.cs` & `state.js`):** Unattached reading `PublishDevice` emitted a bare `DeviceInfo` without scale metadata, and `mergeDevice` overwrote omitted fields.

---

## 2. Previous vs New Behavior

| Aspect | Previous (`ea5e1b8f`) | New (`P27-B05`) |
|---|---|---|
| **Idle scan cycle** | 4 s scan every 15,000 ms (11 s blind spot) | Adaptive 3 s scan: `3500 ms` (boot/recovery/exam boost), `4500 ms` (normal background), `6500 ms` (deep idle > 3 min) |
| **BLE scan radio duty** | `interval=100 ms`, `window=30 ms` (30%) | `interval=60 ms (0x60)`, `window=18.75 ms (0x1E)` (31.25% duty; ~69% airtime free for Wi-Fi/MQTT TLS) |
| **Clean disconnect recovery** | 4,000 ms fixed delay | `800 ms` fast recovery delay, immediate background scan resume (`gLastScanStartMs = 0`) |
| **Failure backoff** | `4 s → 8 s → 16 s` | Adaptive `1.5 s → 3 s → 6 s → 12 s` cap; resets to `0` on `Ready` |
| **Known peer connect** | Stops scan on bound peer match | Stops scan immediately on bound/selected peer match + logs `scanToAdvMs` and `advToReadyMs` separately |
| **Exam priority scope** | `weight` only | Both `weight` and `full` exams snap immediately to `3500 ms` fast scan |
| **Scale status propagation** | Periodic 5 s heartbeat only (`bool scaleConnected`) | Event-driven heartbeat (rate-limited ≥ 1 s) carrying full 10-state `scaleState` via existing HTTPS → SQLite → SignalR path |
| **Out-of-exam weighing** | Ignored silently | Shows live/stable scale state (`جاري قياس الوزن` / `تم قياس الوزن`) without persisting to health records and without leaking into subsequent exams |
| **User UI labels** | 2 states (`الميزان متصل` / `في وضع الاستعداد`) | 5 simplified Arabic states (`الميزان متصل`, `الميزان غير متاح حاليًا`, `جاري البحث عن الميزان`, `جاري قياس الوزن`, `تم قياس الوزن`); zero BLE/MAC/GATT in patient views; zero voice spam |

---

## 3. Architecture & Lifecycle State Machine

```text
Disconnected / Boot
   └─► Searching (3s active BLE scan; adaptive 3.5s / 4.5s / 6.5s interval)
         └─► [Known NVS peer adv or single compatible candidate]
               └─► Discovered (StoppingScan -> immediate stop_scanning)
                     └─► Connecting (OpeningGatt; watchdog 7s)
                           └─► DiscoveringServices (GATT search; watchdog 6s)
                                 └─► Subscribing (CCCD 0x2902 write + ACK; watchdog 4s)
                                       └─► Connected / Ready (scanning stopped; backoff reset)
                                             ├─► Measuring (0xA0 live frame <= 4s)
                                             └─► StableMeasurement (0xAA / 0x2A9D <= 6s)
         ▲                                         │
         └────────── Recovering (800ms clean / 1.5..12s failure backoff) ◄─ [Disconnect / Error / Timeout]
```

- **NVS Identity Preservation:** Unchanged strict `BindingSelector` — bound MAC is restored on boot, never silently replaced, unrelated BLE devices are ignored, and 2+ unbound compatible scales require explicit one-time selection (`scale select`).
- **Data Integrity:** Unchanged `IF_B2A` (`kg-only`, bytes `7..8 / 100`, checksum `sum(4..12) mod 256`), `0.00 kg` unload rejection, fresh-cycle proof, duplicate suppression, and `StableDeliveryBuffer` durability until MQTT `PUBACK == 0x00`.

---

## 4. Modified Files

- `firmware/esp32/MediCareAI/BleScaleProtocol.h`
- `firmware/esp32/MediCareAI/BleScaleAdapter.h`
- `firmware/esp32/MediCareAI/LanTransport.h`
- `firmware/esp32/MediCareAI/MediCareAI.ino`
- `firmware/esp32/tests/ble_scale_protocol_test.cpp`
- `src/MediCareAI.Domain/Entities.cs`
- `src/MediCareAI.Infrastructure/Persistence/SqliteSimulationStore.cs`
- `src/MediCareAI.Api/wwwroot/js/state.js`
- `src/MediCareAI.Api/wwwroot/js/productExperience.js`
- `src/MediCareAI.Api/wwwroot/js/app.js`
- `tests/wwwroot/wwwroot.test.mjs`
- `scripts/p27_ble_scale_smoke.py`
- `docs/P27-B05-INTELLIGENT-BLE-SCALE-REPORT.md`

---

## 5. Automated Build & Test Results

| Verification | Result | Details |
|---|---|---|
| **COM5 Firmware Compile (`arduino-builder.exe`, ESP32 Core `2.0.17`, `PartitionScheme=min_spiffs`)** | **PASS (`0` errors, `0` warnings)** | Flash: `1,721,033 / 1,966,080 B (87%)`, DRAM: `61,964 / 327,680 B (18%)`, `265,716 B` free for locals |
| **COM5 Identity Probe (`esptool read_mac`, no flash)** | **PASS** | `COM5` = `ESP32-D0WDQ6 (rev v1.1)`, `MAC: f8:b3:b7:74:aa:10` |
| **Clean Architecture Check (`scripts/check_architecture.py`)** | **PASS** | 4-layer dependency boundaries preserved |
| **Backend Release Build (`MediCareAI.Api.csproj -c Release`)** | **PASS (`0` warnings, `0` errors)** | .NET 10 Release build |
| **Backend .NET Tests (`tests/MediCareAI.Tests`)** | **PASS** | All P25/P26/P27 deterministic tests green |
| **Frontend Unit & Security Tests (`tests/wwwroot/wwwroot.test.mjs`)** | **PASS (`67/67`)** | Includes P27-B05 simplified Arabic scale labels, zero BLE/MAC/GATT leakage, monotonic `mergeDevice` |
| **Live BLE Scale API + MQTT Smoke (`scripts/p27_ble_scale_smoke.py`)** | **PASS** | Verified `scaleState` (`searching` → `connected`), zero-weight rejection, MQTT QoS 1 stable weight, BMI, isolation |
| **Live Dual-ESP32 Hybrid Smoke (`scripts/p27_dual_esp32_smoke.py`)** | **PASS** | Verified Hybrid Audio, summaries, exam mic suspension, revocation |
| **GitHub Actions CI (incl. `g++ -std=c++11 ble_scale_protocol_test.cpp` + Playwright E2E)** | *Pending push verification* | Runs all 11 C++ BLE scale test groups including `testP27B05AdaptiveBackgroundDiscoveryAndLifecycle` |

---

## 6. Physical Hardware Acceptance & Latency Measurements

- **Status:** **PENDING OWNER APPROVAL TO FLASH `COM5` (`MAC: f8:b3:b7:74:aa:10`)**
- No physical discovery/reconnection latency values are claimed prior to flashing `COM5` and running the real `IF_B2A` scale tests. Once approved, we will flash `COM5` only and record real measured:
  1. `scanToAdvMs` (BLE Advertisement detection latency)
  2. `advToReadyMs` (GATT open + service discovery + CCCD subscription completion latency)
  3. Boot-before-scale, scale-before-boot, repeated disconnect/reconnect recovery, out-of-exam passive weighing, in-exam stable weight persistence, `Free Heap`, `maxPulseGapMs`, `MLX90614`/`MAX30100`/`HC-SR04`, and Wi-Fi/MQTT stability.

---

## 7. Remaining Limitations

- Physical `IF_B2A` discovery/reconnection timing remains to be measured on `COM5` after flash approval.
- `IF_B2A` hardware itself only advertises while awake (when stepped on or tapped) and sleeps automatically after inactivity; ESP32 #1 detects it immediately upon wake without user action in the app.
- Multi-scale disambiguation (`scale select`) uses Serial diagnostics by design; full exam flow integration is planned for `P27-B06`.
