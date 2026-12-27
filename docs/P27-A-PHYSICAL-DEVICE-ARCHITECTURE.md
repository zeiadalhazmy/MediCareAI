# P27-A — Yaraani Physical Device & Audio Integration Architecture

- **Product:** يرعاني (`Yaraani`) — «نرعاك بين أهلك» (`zeiadalhazmy/MediCareAI`)
- **Branch:** `feature/interactive-robot`
- **Verified Baseline SHA:** `8eca382897ef7603ff16ba32f967d9859a1807c6`
- **Status:** Proposed Architecture (no production backend, frontend, or firmware code modified in P27-A).

---

## 1. End-to-End Physical System Topology

```mermaid
flowchart TD
    subgraph LAN["Private LAN (RFC1918 + Local CA TLS 1.2/1.3)"]
        subgraph NodeA["Node A: Sensor & Indicators ESP32 (Existing P11 + Extensions)"]
            S1["MLX90614 (I2C 0x5A)"]
            S2["MAX30100 (I2C 0x57)"]
            S3["HW-511 (GPIO 27) + VL53L0X (I2C 0x29)"]
            S4["Load Cells + HX711 (Weight)"]
            IND["LEDs (18/19/23) + Active Buzzer (25)"]
        end

        subgraph NodeB["Node B: Audio, Buttons & BLE ESP32"]
            BTN["6 Physical Buttons (incl. Red Emergency)"]
            MIC["INMP441 I2S MEMS Mic (16 kHz)"]
            SPK["2x MAX98357A I2S Amps + Dual Speakers"]
            BLE["Optional BLE GATT BP Cuff (0x1810)"]
        end

        subgraph Server["ASP.NET Core .NET 10 Server (MediCareAI.Api)"]
            API["REST /api/v1/* + Device Pairing & Command API"]
            MQTT["MQTTnet TLS 8883 (Sensor Ingress)"]
            DWS["Proposed WSS /ws/device-audio (X-Device-Key)"]
            WWS["Existing WSS /ws/voice (Cookie Auth)"]
            HUB["SignalR /hubs/simulation (Owner-Scoped)"]
            DB["SQLite WAL (Devices, Sessions, Readings, Reminders, Summaries)"]
            ORCH["Deterministic Exam, Safety & Audio-Owner Orchestrator"]
        end

        subgraph Speech["Isolated Local Speech Worker (127.0.0.1:5109)"]
            VAD["Silero VAD (CPU ONNX)"]
            STT["Faster-Whisper large-v3-turbo (CUDA)"]
            TTS["SILMA TTS v1 FP16 NFE=12 (CUDA)"]
        end

        WEB["Optional Companion Web UI (Phone / Laptop Browser)"]
    end

    GROQ["Groq API HTTPS (Consent-Gated, Anonymized Context)"]

    NodeA -->|"HTTPS 5443 Heartbeat + MQTT TLS 8883 QoS 1"| MQTT
    NodeA -->|"HTTPS 5443 Heartbeat & Capabilities"| API
    NodeB -->|"WSS 5443 Audio + Button Events (X-Device-Key)"| DWS
    NodeB -->|"HTTPS 5443 Validated BP Reading (Optional)"| API
    WEB <-->|"HTTPS Cookie + SignalR + /ws/voice"| WWS
    WEB <-->|"Live Sync & Patient Pairing"| HUB

    DWS --> ORCH
    WWS --> ORCH
    MQTT --> DB
    API --> DB
    ORCH <-->|"Loopback HTTP"| Speech
    ORCH <-->|"HTTPS SSE (Non-Emergency Only)"| GROQ
    ORCH --> HUB
```

---

## 2. G2 — Browser-Independent Physical Interaction Architecture

### 2.1 Explicit Authenticated Patient-to-Device Association (Privacy Prerequisite)

Under P23–P26 privacy guarantees, every `ExamSession`, `Reading`, `VoiceConversationSummary`, and `PersonalReminder` is strictly isolated by `OwnerUsername`. Because `X-Device-Key` authenticates a **hardware unit** (not a human account), browser-independent operation MUST NOT anonymously attribute readings or read another user's health history.

**Proposed Pairing & Active-User Binding Model:**
- **Device Group (`StationId`):** Node A (`yaraani-sensor-01`) and Node B (`yaraani-audio-01`) are linked on the server into a logical `PhysicalStation` (e.g., `station-01`), each retaining its own revocable `X-Device-Key`.
- **Authenticated Active Patient Lease:**
  - An authenticated user (or Admin for a single-user home deployment) binds their account to the station via `POST /api/v1/stations/{stationId}/bind` with an explicit lease mode:
    - `timed_session` (default: e.g., `30 minutes` idle expiry for multi-user/shared clinic/lab demos), or
    - `dedicated_home_user` (explicit opt-in by the account owner for single-resident home use, revocable anytime).
  - **Unbound Station Behavior:** When no valid patient lease is active, physical buttons for personal history/reminders are blocked with a polite spoken Arabic message (*«يرجى ربط حسابك بجهاز يرعاني أولًا لبدء الفحص الشخصي»*), while **Emergency/Help** ALWAYS works immediately without requiring login or binding.
  - **Revocation / Logout:** Unbinding or revoking either `X-Device-Key` immediately terminates active `/ws/device-audio` sockets and cancels any active unowned operations (mirroring `VoiceSocketRegistry.InvalidateSession`).

### 2.2 Physical Control Buttons & Deterministic Actions

| Button | Physical Style | Press / Hold Action | Deterministic Server Effect | Immediate Spoken Arabic Confirmation |
|---|---|---|---|---|
| **1. Start / Cancel Exam** | Green tactile | Short press: Start full exam (or advance/confirm). Hold `2 s`: Cancel active exam. | `POST /api/v1/device-commands` (`start_exam` / `cancel_exam`) | «تم بدء جلسة الفحص الشامل...» / «تم إلغاء جلسة الفحص الحالية.» |
| **2. Select Measurement** | Teal tactile | Short press cycles scope (`شامل` → `حرارة السطح` → `النبض والأكسجين` → `الوزن` → `ضغط الدم`) when idle; confirms selection after `1.5 s` or Start press. | Sets `selectedScope` (read-only until Start) | Announces exact scope: «نطاق الفحص: قياس حرارة السطح فقط.» |
| **3. Repeat Instruction** | Blue tactile | Short press | Re-plays latest authoritative exam instruction or last assistant reply (zero LLM call) | Re-speaks exact last instruction/reply cleanly. |
| **4. Mic Mute / Push-to-Interrupt** | White tactile + status LED | Short press while robot speaks: **Interrupt (barge-in)** and listen. Hold `1.5 s` (or toggle when idle): Mute / unmute hardware mic. | Sends `barge_in` or `mic_mute_toggle` (`USER_MUTE` sticky reason — never overridden by exam resume!) | «تم كتم الميكروفون.» / «تم تفعيل الميكروفون، أنا أستمع إليك.» |
| **5. Audio Mute / Volume** | Slate tactile (or +/- rocker) | Short press cycles volume steps (`50%`, `75%`, `100%`, `صامت`). | Local I2S software gain scaling on Node B + reports `speakerMuted` state to server | Short confirmation chime at new volume (silent when muted). |
| **6. Emergency / Help** | **Physically distinct Red / guarded button** | Single press (`>= 100 ms` debounce) | Immediately preempts active exam/speech/reminders; invokes deterministic `AssistantPolicy.BuildEmergencyReply("ar")` with **0 Groq calls**; falls back to locally cached flash alert tone/clip if server unreachable. | «تنبيه سلامة فوري... يرجى الاتصال بخدمات الطوارئ المحلية فورًا...» |

### 2.3 Debouncing, Idempotency & Multi-Surface Arbitration

1. **Hardware/Firmware Debouncing:** Every button uses a `40 ms` non-blocking `millis()` state debounce (matching `SensorQuality::DebouncedObject` style). Stuck-button detection (`> 10 s` held continuously) logs a hardware fault and suppresses repeat triggers.
2. **Duplicate-Command Prevention:** Every button press emits `{ "commandId": "<bootId>-<seq>", "stationId", "button", "action", "clientUptimeMs" }`. The server deduplicates `(deviceId, commandId)` in a bounded sliding window (and existing `ux_exam_active_device` unique index guarantees at most one active exam per device).
3. **Web UI + Physical Device Simultaneous Use (No Conflicting Audio or Duplicate Commands):**
   - **Single Source of Truth:** All exam transitions execute on the server (`TelemetryUseCases`), which broadcasts `SessionChanged` via SignalR to any open web UI and updates heartbeat/WSS state on Nodes A & B.
   - **Audio Output Arbitration (`audioOwner`):** Each bound station tracks an active audio sink (`physical_device` when Node B `/ws/device-audio` is connected and unmuted, vs. `web_client` when only a browser is active).
     - When Node B is connected, the server streams TTS to Node B and notifies the open web UI with `audioHandledBy: "physical_device"` so the browser displays **live synchronized captions & 3D robot lip-sync/expressions silently** (zero double-speaking echo across room and laptop!).
     - The user can explicitly toggle *"تشغيل الصوت من المتصفح بدل الروبوت"* in the web UI if desired.
   - **Automatic Microphone Suspension Preserved Identically:** When an exam starts (whether triggered by physical button, hardware voice, or web UI), the server emits `suspend_mic` (`reason: "exam_measurement"`) to **both** Node B and any connected web `/ws/voice` client. Node B stops forwarding I2S microphone frames and flushes its local pre-roll buffer while keeping speaker playback active for examination guidance.
   - **LLM Isolation:** The LLM (`GroqAiProvider`) can **never** directly trigger hardware commands, button states, exam mutations, or reminder DB writes; all mutations remain strictly deterministic authenticated server actions.

### 2.4 Physical Interaction Sequence Diagram

```mermaid
sequenceDiagram
    participant User
    participant NodeB as "Node B (Buttons + Mic + Speakers)"
    participant Server as "ASP.NET Core Server"
    participant NodeA as "Node A (Sensors + LEDs)"
    participant Speech as "Local Speech Worker (SILMA/Whisper)"

    User->>NodeB: Press Start Exam (40 ms debounced)
    NodeB->>Server: WSS button_event (commandId=boot-12, action=start_exam)
    Server->>Server: Verify X-Device-Key + active patient lease + dedup
    Server->>NodeB: WSS suspend_mic (reason=exam_measurement)
    NodeB->>NodeB: Halt I2S mic uplink & flush pre-roll
    Server->>Speech: Synthesize Arabic Step 1 guidance (SILMA)
    Speech-->>Server: WAV audio
    Server->>NodeB: WSS audio_start + 16 kHz PCM frames + audio_end
    NodeB->>User: Play Arabic guidance via 2x MAX98357A speakers
    NodeA->>Server: HTTPS Heartbeat -> receives activeSessionId
    NodeA->>Server: MQTT TLS 8883 QoS 1 readings (measurementId dedup)
    Server->>Server: Validate confirmed_stable snapshot & finish exam
    Server->>Speech: Synthesize authoritative results narration
    Server->>NodeB: WSS audio_start + PCM frames + audio_end
    NodeB->>User: Speak confirmed results
    Server->>NodeB: WSS resume_mic (exam complete; respects USER_MUTE)
```

---

## 3. G3 — Sensor & Audio Integration Contracts (Proposed)

### 3.1 Proposed Device Capabilities Contract

Reported on boot and configuration change via `POST /api/v1/simulation/devices/{deviceId}/capabilities` (`X-Device-Key`), allowing the backend, AI context builder, and UI to know which physical sensors exist without guessing or fabricating readings:

```json
{
  "deviceId": "yaraani-sensor-01",
  "stationId": "station-01",
  "nodeRole": "sensor",
  "firmwareVersion": "0.14.0-p27",
  "sensors": {
    "surfaceTemperature": { "installed": true, "model": "MLX90614", "unit": "°C", "calibrationStatus": "uncalibrated_prototype", "available": true },
    "pulseOximeter":      { "installed": true, "model": "MAX30100", "unit": "bpm/%", "calibrationStatus": "uncalibrated_prototype", "available": true },
    "presence":           { "installed": true, "model": "HW-511",   "available": true },
    "distance":           { "installed": true, "model": "VL53L0X",  "unit": "mm", "role": "positioning_only", "available": true },
    "weight":             { "installed": true, "model": "HX711",    "unit": "kg", "calibrationStatus": "user_tared_reference", "taredAtUtc": "2026-12-27T10:00:00Z", "available": true },
    "bloodPressure":      { "installed": false, "source": "manual_validated_cuff", "calibrationStatus": "external_validated_device", "available": true }
  }
}
```

### 3.2 Proposed Additive Measurement Contracts & Quality Semantics

Existing `ReadingInput` fields (`deviceId`, `sessionId`, `measurementId`, `temperatureC`, `heartRateBpm`, `spo2Percent`, `objectDetected`) remain **100% backward-compatible**. Proposed additive fields for P27-B+:

| Measurement | Proposed Fields | Units & Bounds | Quality / Calibration Rules | Safety Boundary |
|---|---|---|---|---|
| **Distance (Positioning)** | `distanceMm` (`int?`), `positioningStatus` (`too_close` \| `in_range` \| `too_far` \| `unavailable`) | `mm` (`30..2000`) | Optimal non-contact IR target band configurable (e.g., `40–100 mm`); noisy/timeout returns `null` + `unavailable`. | **Positioning assistance ONLY.** Never stored as a clinical vital sign; never implies clinical temperature accuracy. |
| **Weight** | `weightKg` (`decimal?`), `weightStability` (`stable` \| `unstable` \| `untared` \| `overload` \| `unavailable`), `weightCapturedAtUtc`, `weightCalibrationStatus` (`user_tared_reference` \| `uncalibrated`) | `kg` (`2.0..200.0`) | Requires `>= 3` consecutive samples within `±0.2 kg` after valid tare and non-zero calibration factor. Untared scale MUST return `weightKg: null, weightStability: "untared"`. | Experimental personal tracking only; never triggers automated dosing or clinical diagnosis. |
| **Blood Pressure** | `systolicMmHg` (`int?`), `diastolicMmHg` (`int?`), `cuffPulseBpm` (`int?`), `bpCapturedAtUtc`, `bpSource` (`validated_ble_cuff` \| `manual_validated_cuff`), `bpDeviceModel` (`string?`), `bpStatus` (`valid` \| `irregular_flag` \| `motion_error` \| `unavailable`) | `mmHg` (`sys 50..260`, `dia 30..160`, `sys > dia`) | Accepted **ONLY** from a validated BLE GATT `0x1810` characteristic payload or explicitly labelled manual user entry. | **Strict prohibition:** Never infer BP from `MAX30100`; never design automated cuff inflation/deflation control. Never diagnose hypertension or prescribe medication. |

**Standardized Error & Availability Codes:** `sensor_not_installed`, `sensor_init_failed`, `i2c_bus_fault`, `sensor_timeout`, `unstable_reading`, `calibration_required`, `untared_scale`, `ble_device_not_found`, `ble_parse_error`, `out_of_bounds`.

### 3.3 Proposed Bidirectional Hardware Audio Transport (`WSS /ws/device-audio`)

All heavy AI and speech engines (**Silero VAD, Faster-Whisper `large-v3-turbo`, SILMA TTS v1, Groq `openai/gpt-oss-20b`**) remain strictly on the existing local LAN server.

- **Security & Authentication:**
  - Endpoint: `wss://<LAN-IP>:5443/ws/device-audio`
  - Transport: TLS 1.2/1.3 using existing `LanTlsClient` with `MBEDTLS_SSL_VERIFY_REQUIRED` + RFC 5280 IPv4 SAN verification (never `setInsecure()`).
  - Auth: `X-Device-Key` + `X-Device-Id` headers validated via constant-time SHA-256 against active `devices` table + LAN CIDR allowlist (`security.IsIpAllowed`) + active `PhysicalStation` patient lease check.
  - Concurrency & Privacy: Dedicated bounded registry (max 2 hardware audio sockets), zero raw audio persistence on disk, zero transcript logging, immediate socket abort on device revocation or patient unbind.

- **Audio Wire Format & Bandwidth Budget:**
  - **Uplink (Node B `INMP441` -> Server):**
    - Format: `16 kHz`, `16-bit signed little-endian mono PCM` (converted from INMP441's 24-bit left-justified I2S frames via bit-shift + DC offset high-pass filter on ESP32).
    - Framing: `20 ms` binary WebSocket frames = `320` samples = `640 bytes/frame` (`50 frames/s` = **`32 KB/s` = `256 kbps`**).
    - Utterance cap: Existing `MaxPcmUtteranceBytes` (`25 s = 800 KB` on server RAM, streamed directly into existing `Silero VAD` -> `Faster-Whisper`).
  - **Downlink (Server `SILMA TTS` -> Node B `2× MAX98357A`):**
    - Format: Server converts SILMA `24 kHz` WAV to **`16 kHz`, `16-bit mono PCM`** (or `24 kHz` if Node B has PSRAM) before streaming raw PCM frames (no WAV parsing overhead on ESP32).
    - Framing: `40 ms` binary frames = `640` samples = `1280 bytes/frame` (`25 frames/s` = **`32 KB/s` = `256 kbps`**).
    - Node B Buffering: `16–32 KB` circular ring buffer (`500–1000 ms` jitter absorption at `16 kHz mono`) fits safely in Node B SRAM without PSRAM, using DMA I2S write (`i2s_write`) with underrun silence padding.
    - Total Bidirectional LAN Bandwidth: **`~512 kbps` (~0.5 Mbps)** — negligible on 802.11n 2.4 GHz LAN (`> 20 Mbps` practical throughput).

- **Control Frames (JSON text frames on `/ws/device-audio`):**
  - Device → Server: `hello` (capabilities, firmware version), `button_event` (`commandId`, action), `speech_start`/`speech_end` (optional local RMS hint), `barge_in` (button interrupt), `playback_started` / `playback_ended` (enables P26-R01 playback-bound reminder acknowledgement on hardware!), `ping`.
  - Server → Device: `ready` (station binding status, audio format), `suspend_mic` / `resume_mic` (`reason`), `audio_start` (`turnId`, `sampleRate`, `priority`), `audio_end` (`turnId`), `audio_stop` (`turnId`, immediate buffer flush on interrupt/emergency), `indicator_hint`, `error` (`code`, recoverable flag).

- **Echo Cancellation & Microphone Isolation Strategy (Honest Hardware Assessment):**
  - **Half-Duplex by Default (Reliable on Classic ESP32):** Classic ESP32 cannot reliably run full acoustic echo cancellation (AEC) alongside TLS + Wi-Fi. During active speaker playback (`audio_start` → `playback_ended` + `300 ms` room-reverb tail guard), Node B gates uplink PCM frames completely, eliminating speaker-to-mic feedback loops. Users interrupt instantaneously via the dedicated physical **Mic/Interrupt button** (which flushes the I2S TX buffer immediately and sends `barge_in`).
  - **Optional Full-Duplex AEC Upgrade Path:** If the owner supplies an **ESP32-S3 with >= 8 MB PSRAM** in P27-B+, `ESP-SR AFE` (with hardware I2S loopback reference channel) can be benchmarked behind a feature flag for hands-free acoustic barge-in; half-duplex + physical interrupt remains the mandatory safe fallback.
  - **Graceful Recovery:**
    - Wi-Fi / WSS drop: Node B flushes audio buffers, shows blinking Red LED (or status LED), reconnects with bounded exponential backoff (`1s → 2s → 5s → 10s`), and re-syncs `examActive` and `micSuspended` on `ready`.
    - Speech Worker (`503`) or Groq outage: Server sends deterministic local alert/error code; Node B plays a short pre-cached local fault tone/clip (if enabled) and preserves active sensor acquisition on Node A.

---

## 4. Safety Boundaries & Unresolved Architectural Decisions

### Hard Safety Boundaries (Non-Negotiable in P27-B+)
1. **No clinical diagnosis, prescriptions, or medication schedules** — educational prototype disclaimer remains mandatory across voice and visual surfaces.
2. **No BP estimation from PPG (`MAX30100`) and no experimental automated cuff-pressure actuation.**
3. **No `setInsecure()` TLS bypass** on any ESP32 node, REST call, MQTT socket, or WebSocket audio connection.
4. **No anonymous cross-user health data exposure** — unbound physical stations can trigger Emergency/Help, never read or write personal health records.
5. **No silent overwrite of accepted exam measurements** and **no interruption of active measurements by voice/reminders**.

### Unresolved Decisions Pending Owner Sign-Off Before P27-B
1. **Board Split Approval:** Confirm **Dual-ESP32 (Node A + Node B)** architecture vs. ESP32-S3 single-board alternative.
2. **Patient Binding Policy:** Confirm preferred default station binding (`timed_session` with 30-min idle expiry vs. `dedicated_home_user` opt-in).
3. **Audio Sample Rate on Node B:** Confirm `16 kHz mono` downlink (lowest RAM/bandwidth, classic ESP32 safe) vs. `24 kHz mono` (native SILMA rate, higher clarity, requires `32–48 KB` ring buffer / PSRAM).
4. **Local Flash Audio Fallback:** Confirm whether Node B should store 2–3 tiny ADPCM/PCM Arabic emergency/offline clips (~60 KB flash) so the physical Emergency button speaks even if the LAN server is completely down.
5. **Blood Pressure Interface:** Confirm BLE GATT `0x1810` commercial monitor model vs. manual-entry-only for Gate 6.
