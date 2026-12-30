# P27-B05 — Intelligent BLE Scale Discovery & Reconnection Report

- **Date:** 2026-12-29
- **Repository:** `zeiadalhazmy/MediCareAI` (`يرعاني — نرعاك بين أهلك`)
- **Branch:** `feature/interactive-robot` (Draft PR `#14` — unmerged)
- **Baseline Commit:** `ea5e1b8f0a8474284a0ce203e8e9fcf691ce55b0` (`P27-B04`)
- **Pre-Flash Implementation Commit:** `ee39b646230322c5a17a72c5e7a48cecc1e99fb7` (`3/3` GitHub Actions CI green)
- **Target Hardware:** `ESP32 #1` Sensor Node (`COM5`, `ESP32-D0WDQ6 rev v1.1`, `MAC: f8:b3:b7:74:aa:10`, `PartitionScheme=min_spiffs`, `0.15.0-p27b05-sensor`) + Smart BLE Scale (`IF_B2A`, `MAC: 64:FB:01:38:D9:DF`, GATT `0xFFF0 / 0xFFF1`, `kg-only`)
- **Preserved Subsystems (Untouched):** `COM13` Audio Node (`yaraani-audio-01`, `MAC: 0c:dc:7e:63:04:d0`, `0.14.8-p27b03-hybrid-audio`), `LM386` / `MAX_DAC=16`, `MAX4466` excluded, Hybrid Audio, full-exam structure (deferred to `P27-B06`), all device secrets, TLS certificates, NVS binding, and SQLite database.

---

## 1. Root Cause Analysis

### A. Verified Software Root Causes in Baseline (`ea5e1b8f`)

1. **11-Second Idle Blind Spot (`BleScaleAdapter.h`):** Baseline used `kIdleScanIntervalMs = 15000 ms`, `kActiveWeightScanIntervalMs = 5000 ms`, and `kScanDurationSec = 4 s`. Outside an active weight-only exam, ESP32 #1 scanned for 4 s and stayed deaf for 11 s — frequently missing the `IF_B2A`'s ~10–15 s wake advertisement window. Furthermore, `LanTransport.h` only set `weightExamActive = (activeScope == "weight")`, leaving `full` exams on the 15 s idle interval.
2. **Rigid 4 s Backoff on Clean Sleep/Disconnect (`BleScaleProtocol.h`):** Even when the scale disconnected normally after weighing (`wasReady == true`, `countAsFailure = false`), `ConnectionWatchdog::currentBackoffMs()` still blocked re-scanning for `BaseBackoffMs = 4000 ms`.
3. **5-Second `Lan::worker()` Service Starvation & Slow Status Push (`LanTransport.h`):** `BleScaleAdapter::service()` was stalled for `5000 ms` during Wi-Fi/NTP wait delays, and status changes (`connected`/`disconnected`/`measuring`/`stable`) waited up to `5000 ms` for the next periodic heartbeat.
4. **No Passive Out-of-Exam Status Reception (`BleScaleProtocol.h`):** Outside an active exam, live (`0xA0`) frames were dropped silently, preventing the UI from showing `جاري قياس الوزن` or `تم قياس الوزن` when testing the scale outside an exam.
5. **Partial Device Status Overwrites (`SqliteSimulationStore.cs` & `state.js`):** Unattached reading `PublishDevice` emitted a bare `DeviceInfo` without scale metadata, and `mergeDevice` overwrote omitted fields.

### B. Critical Hardware Root Causes Discovered & Fixed During Live Field Acceptance on `COM5`

6. **ESP32 Arduino Core 2.0.17 `btInUse()` Premature BT RAM Release (`BleScaleAdapter.h`):**
   - On the first physical boot of `ee39b64` on `COM5`, `esp_bt_controller_init()` failed (`BLE scale: controller init failed`).
   - Root cause in Core 2.0.17 `esp32-hal-misc.c`: `initArduino()` calls `if (!btInUse()) esp_bt_controller_mem_release(ESP_BT_MODE_BTDM);` **before `setup()` runs**. Because raw ESP-IDF calls did not link `esp32-hal-bt.c` (which defines the strong `btInUse() { return true; }`), the weak stub returned `false` and freed all BT/BLE controller RAM prior to `setup()`.
   - Additionally, `BT_CONTROLLER_INIT_CONFIG_DEFAULT()` defaults `btCfg.mode` to `ESP_BT_MODE_BTDM` on Arduino Core 2.0.17, causing `esp_bt_controller_enable(ESP_BT_MODE_BLE)` to fail with `err=0x102` (`ESP_ERR_INVALID_ARG`).
   - **Fix:** Added `#include <esp32-hal-bt.h>`, guarded initialization with `if (!btStarted())` (linking `esp32-hal-bt.c` / strong `btInUse()==true`), released Classic BT RAM only (`esp_bt_controller_mem_release(ESP_BT_MODE_CLASSIC_BT)`), and explicitly set `btCfg.mode = ESP_BT_MODE_BLE;` before `esp_bt_controller_init(&btCfg)`.
7. **Concurrent MQTT TLS + HTTPS Heartbeat TLS DRAM Exhaustion (`-32512`) During Active Exam + BLE (`LanTransport.h`, `BleScaleAdapter.h`):**
   - During active physical weighing in an exam session, keeping a persistent `MqttLink` mbedTLS context (~42 KB) open simultaneously while opening a second `LanTlsClient` for HTTPS heartbeat (~42 KB) alongside active Bluedroid BLE GATT pushed `freeHeap` down to `13.4–22 KB` and triggered `tlsErr=-32512 (SSL - Memory allocation failed)`, blocking confirmed stable weights from publishing and causing BLE `phase=4` discovery timeouts.
   - **Fix:** Unified HTTPS heartbeat and MQTT TLS onto a **single shared `LanTlsClient`** inside `Lan::worker()`, explicitly closing `mqtt.close()` before every HTTPS heartbeat and during BLE GATT setup (`isMidConnectionSetup`, bounded deferral `≤ 2.5 s`), scoping `hbReq` serialization before TLS handshake, prioritizing staged stable-weight MQTT delivery ahead of routine heartbeats, reducing BLE local MTU from `185` to `64` bytes, debouncing minor `connected ↔ measuring` heartbeats (`3500 ms`), and requiring 2 consecutive transient network errors (while still failing closed immediately on `401`/`403` auth rejection or Wi-Fi loss) before sounding `technical_failure`.
8. **Windows Firewall Launcher Rule (`scripts/yaraani_dual_esp32_orchestrator.ps1`):**
   - Windows Firewall rules allow `MediCareAI.Api.exe` (Public + Private), not generic `dotnet.exe`. Updated the dual-ESP32 orchestrator to prefer `MediCareAI.Api.exe` over `dotnet MediCareAI.Api.dll` when present.

---

## 2. Previous vs New Behavior

| Aspect | Previous (`ea5e1b8f`) | New (`P27-B05` Final) |
|---|---|---|
| **BLE Controller Init (Core 2.0.17)** | Failed silently on real ESP32 without `esp32-hal-bt.c` link | `btStarted()` + `ESP_BT_MODE_CLASSIC_BT` release + `btCfg.mode = ESP_BT_MODE_BLE` (`freeHeap=144.6 KB` pre-Wi-Fi) |
| **Idle scan cycle** | 4 s scan every 15,000 ms (11 s blind spot) | Adaptive 3 s scan: `3500 ms` (boot/recovery/exam boost), `4500 ms` (normal background), `6500 ms` (deep idle > 3 min) |
| **BLE scan radio duty** | `interval=100 ms`, `window=30 ms` (30%) | `interval=60 ms (0x60)`, `window=18.75 ms (0x1E)` (31.25% duty; ~69% airtime free for Wi-Fi/MQTT TLS) |
| **Clean disconnect recovery** | 4,000 ms fixed delay | `800 ms` fast recovery delay, immediate background scan resume (`gLastScanStartMs = 0`) |
| **Failure backoff** | `4 s → 8 s → 16 s` | Adaptive `1.5 s → 3 s → 6 s → 12 s` cap; resets to `0` on `Ready` |
| **TLS + BLE DRAM Coexistence** | Separate `MqttLink` + `heartbeat` TLS sockets (~84 KB peak → `-32512` OOM) | Single shared `LanTlsClient`, mutually exclusive MQTT/HTTPS TLS + BLE GATT setup deferral (`0` OOM across 11-min soak) |
| **Exam priority scope** | `weight` only | Both `weight` and `full` exams snap immediately to `3500 ms` fast scan |
| **Scale status propagation** | Periodic 5 s heartbeat only (`bool scaleConnected`) | Event-driven heartbeat on major transitions + debounced minor updates carrying full 10-state `scaleState` + `scaleDeviceName` |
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

- **NVS Identity Preservation:** Strict `BindingSelector` — bound MAC `64:FB:01:38:D9:DF` persisted on first verified discovery and restored automatically at `+0.6 s` on every reboot and reflash (`BLE scale: loaded bound peer 64:FB:01:38:D9:DF (type=0)`), never silently replaced.
- **Data Integrity:** `IF_B2A` (`kg-only`, bytes `7..8 / 100`, checksum `sum(4..12) mod 256`), `0.00 kg` unload rejection, fresh-cycle proof, duplicate suppression, and `StableDeliveryBuffer` durability until MQTT `PUBACK == 0x00`.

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
- `scripts/yaraani_dual_esp32_orchestrator.ps1`
- `tests/wwwroot/wwwroot.test.mjs`
- `scripts/p27_ble_scale_smoke.py`
- `docs/P27-B05-INTELLIGENT-BLE-SCALE-REPORT.md`

---

## 5. Physical Hardware Acceptance & Real Measured Results (`COM5` + Physical `IF_B2A`)

### A. Initial Auto-Discovery, NVS Persistence & Repeated Reconnections (Outside Exam)

| Cycle | Scenario | `scanToAdvMs` | `advToReadyMs` | Total Wake → Ready | Result |
|---|---|---:|---:|---:|---|
| Run 1 — Connect #1 | Cold auto-discovery from `bound=none` (outside exam) | `3005 ms` | `1019 ms` | `4.02 s` | Verified `ble_scale_if_fff0`, auto-persisted `64:FB:01:38:D9:DF` to NVS |
| Run 1 — Connect #2 | Auto-reconnect after clean disconnect (`reason=0x08`, `retryMs=800`) | `2881 ms` | `2860 ms` | `5.74 s` | Reconnected automatically, live weights received |
| Run 1 — Connect #3 | Repeated auto-reconnect (`rssi=-83`) | `309 ms` | `1310 ms` | `1.62 s` | Reconnected automatically |
| Run 1 — Connect #4 | Auto-reconnect after `88 s` idle (`rssi=-74`) | `443 ms` | `1284 ms` | `1.73 s` | Reconnected automatically |
| Run 1 — Connect #5 | 5th repeated auto-reconnect (`rssi=-73`) | `2158 ms` | `2317 ms` | `4.48 s` | Live readings received (`2.05–6.30 kg`), `0` persisted health records |
| Run 2 — Reboot + NTP | NVS restore after reflash + RTS reset (`+0.6 s`) & connect during NTP wait | `1434 ms` | `2428 ms` | `3.86 s` | `loaded bound peer 64:FB:01:38:D9:DF`; passive stable `6.85 kg` shown (`scaleState=stable`), `0` persisted health records |

### B. Final Production Firmware — Active `weight` Exam + Deep-Idle Wake + Continuous 11-Minute Soak (`662.5 s`)

Continuous uninterrupted run on final `0.15.0-p27b05-sensor` flashed to `COM5` (`MAC: f8:b3:b7:74:aa:10`, Flash `1,722,781 / 1,966,080 B = 87%`, DRAM `61,988 / 327,680 B = 18%`), connected to live Release `MediCareAI.Api.exe` (`https://192.168.8.111:5443` + `MQTT TLS 8883`):

| Cycle | Timestamp (`+s`) | Scenario | `scanToAdvMs` | `advToReadyMs` | Outcome |
|---|---|---|---:|---:|---|
| Final — Connect #1 | `+86.0 s` | Active `weight` exam (`04dc704e-337d-4895-b0bb-f7ac3bee7f74`) | `2640 ms` | `2195 ms` | Confirmed stable `60.45 kg` (`cycle=1`) → `MQTT accepted [stable-weight]` (`ackMs=1353`) |
| Final — Connect #2 | `+132.6 s` | Reconnect after sleep (`reason=0x08`, `retryMs=800`) during active exam | `892 ms` | `961 ms` | Confirmed stable `59.15 kg` (`cycle=2`, `ackMs=1413`) & `60.20 kg` (`cycle=3`, `ackMs=1338`) → Backend snapshot: `completionStatus="complete"`, `stabilityStatus="confirmed_stable"`, `weightKg=60.2 kg`, `bodyComposition=null` |
| Final — Exam Finish | `+207.4 s` | `POST /finish` | — | — | `LAN exam completed confirmed` + one-time `exam_completed` buzzer |
| Final — Connect #3 | `+212.9 s` | Fast reconnect outside exam (`rssi=-77`) | `260 ms` | `1297 ms` | Reconnected automatically (`1.56 s` total), disconnected cleanly at `+243.9 s` |
| Final — Connect #4 | `+627.9 s` | **Wake after `384 s` (6 min 24 s) Deep Idle (`> 180 s` window)** outside exam | `1782 ms` | `1982 ms` | Automatic wake-from-deep-idle (`3.76 s` total), `passive stable weight=60.40 kg (outside exam, not persisted)` — verified **0** new sessions/records created |

### C. Continuous Stability & Resource Soak Metrics (`662.5 s` / `11 min 2.5 s`)

| Metric | Measured Result | Verdict |
|---|---|---|
| **Continuous Uptime** | `662.5 s` (`uptimeMs=662033`, `11 min 2.5 s`) | **PASS (`≥ 10 min`)** |
| **Unexpected Resets** | `0` (`1` planned initial RTS boot reset only) | **PASS** |
| **HTTPS Heartbeat Success Rate** | **`137 / 137` (`100.0%`)** — `0` `HTTP=-1`, `0` `-32512` OOM, `0` false buzzer alerts | **PASS** |
| **MQTT TLS QoS 1 Delivery** | **`118`** messages accepted, including **`3 / 3`** confirmed `[stable-weight]` readings | **PASS** |
| **Free Heap (post-TLS, `N=137`)** | `first = 77,244 B`, `min = 64,900 B` (BLE connected), `max = 77,244 B`, `last = 75,348 B` (`75,816 B` last JSON) | **PASS (0 leak)** |
| **Max Contiguous Heap (`maxAlloc`, `N=137`)** | `first = 38,900 B`, `min = 21,492 B`, `max = 40,948 B`, `last = 36,852 B` | **PASS (no fragmentation)** |
| **Min Free Heap (all samples, incl. mid-TLS)** | `16,916 B` | **PASS (safe headroom)** |
| **Sensors (`MLX90614` + `MAX30100`, `N=331`)** | `mlxReady: 331/331 (0 false)`, `maxReady: 331/331 (0 false)`, `maxPulseGapMs max = 44 ms` (budget `120 ms`) | **PASS (0 regression)** |
| **Audio Node `COM13` (`yaraani-audio-01`)** | Untouched (`0.14.8-p27b03-hybrid-audio`), remained online throughout soak | **PASS** |

---

## 6. Automated Build & Regression Test Results

| Verification | Result | Details |
|---|---|---|
| **COM5 Final Firmware Compile (`arduino-builder.exe`, ESP32 Core `2.0.17`, `PartitionScheme=min_spiffs`)** | **PASS (`0` errors, `0` warnings)** | Flash: `1,722,781 / 1,966,080 B (87%)`, DRAM: `61,988 / 327,680 B (18%)`, `265,692 B` free for locals |
| **Clean Architecture Check (`scripts/check_architecture.py`)** | **PASS** | 4-layer dependency boundaries preserved |
| **Backend Release Build (`MediCareAI.Api.csproj -c Release`)** | **PASS (`0` warnings, `0` errors)** | .NET 10 Release build |
| **Backend .NET Tests (`tests/MediCareAI.Tests`)** | **PASS** | All P25/P26/P27 deterministic tests green |
| **Frontend Unit & Security Tests (`tests/wwwroot/wwwroot.test.mjs`)** | **PASS (`67/67`)** | Simplified Arabic scale labels, zero BLE/MAC/GATT leakage, monotonic `mergeDevice` |
| **Live BLE Scale API + MQTT Smoke (`scripts/p27_ble_scale_smoke.py`)** | **PASS** | Verified `scaleState` (`searching` → `connected`), zero-weight rejection, MQTT QoS 1 stable weight, BMI, isolation |
| **Live Dual-ESP32 Hybrid Smoke (`scripts/p27_dual_esp32_smoke.py`)** | **PASS** | Verified Hybrid Audio, summaries, exam mic suspension, revocation |
| **GitHub Actions CI (incl. `g++ -std=c++11 ble_scale_protocol_test.cpp` + Playwright E2E)** | Verified on push (see final commit / PR #14 comment) | All 3 workflows green |

---

## 7. Remaining Limitations

- `IF_B2A` hardware itself only advertises while awake (when stepped on or tapped) and sleeps automatically after ~15–30 s of inactivity; ESP32 #1 detects and reconnects automatically upon wake (`0.26–2.64 s` advertisement catch even after `> 6 min` deep idle) without user action in the app.
- Multi-scale disambiguation (`scale select`) uses Serial diagnostics by design; full unified exam orchestration is deferred to `P27-B06`.
- `IF_B2A` does not expose a verified body-composition protocol (`0x82` remains constant across different weights), so `bodyComposition` honestly remains `null`.
