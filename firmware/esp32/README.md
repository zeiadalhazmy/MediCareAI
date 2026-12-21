# ESP32 firmware — P11-01
Date: 2026-12-21. Base: `feature/measurement-idempotency` at `724d2801049a4dc7f3864cebb3c9dbfa733d454a`, Draft PR #11. Backend unchanged.

## Hardware evidence (user-reported)
- ESP32 Dev Module / COM5; I2C scan: MAX30100 0x57 (part ID 0x11), MLX90614 0x5A.
- Temperature responds to changes; pulse/SpO2 readings obtained, including startup artifacts. No clinical validation.
- HW-511 on GPIO27: active-low behavior reported after sensitivity adjustment; confirm serial true/false in this sketch.
- Wi-Fi hidden SSID connection and laptop-to-device ping passed (4/4). Laptop 192.168.8.111, gateway 192.168.8.1; these are observed LAN values, not hard-coded configuration.
- LEDs and buzzer previously wired by the user; safety/current specifications not verified. Disconnect them before testing. The firmware leaves those pins as inputs.

## Arduino IDE
Open `MediCareAI/MediCareAI.ino` as a sketch.
Board ESP32 Dev Module, select actual COM port, Serial Monitor 115200.
Already used libraries: Adafruit MLX90614 (and dependencies), MAX30100lib (OXullo Intersecans).
Confirm module supply and signal voltage compatibility before power. Test with an isolated low-voltage setup; not a diagnostic or clinical device.

## Acceptance for P11-01
- Both ready fields true; ambient/surface values vary as expected with a non-human test target.
- Object detected toggles true/false as target approaches/leaves; 40ms debounce.
- Pulse readings are experimental. No recent beat or invalid values become null. Three recent detected beats plus three consecutive in-range reports are required; this heuristic is not a signal-quality or contact guarantee. Raw estimates are diagnostic-only; a stale SpO2 estimate can still pass the heuristic. Do not use clinically.
- No secrets, network submission, automatic medical alarms, or external GPIO driving.
- Local host syntax/logic check with mock adapters passed (debounce, candidate qualification, expiry and timer wrap). Actual Arduino toolchain build and physical upload remain pending; existing .NET CI does not validate firmware.

## Next checkpoint: P11-02
Server code verified at base SHA: HTTPS heartbeat/sync POST /api/v1/simulation/devices/{deviceId}/heartbeat and GET .../session with X-Device-Key. Heartbeat response activeSession may be null; avoid starting a measurement upload when no active session.
REST ingestion POST /api/v1/simulation/readings with X-Device-Key; MQTT TLS TCP 8883 topic medicare/v1/simulation/devices/{deviceId}/readings, clientId=username=deviceId, password=device key, clean session, retain=false. For MQTT v5 QoS 1, inspect PUBACK reason; MQTT 3.1.1 ACK does not prove durable application acceptance.
Each sample must retain identical measurementId, sessionId and values on retry; exact duplicate success, conflicting payload rejected. No secrets in repo, no insecure TLS bypass. Use dedicated network worker or equivalent to keep pox.update serviced. Server LAN demo TLS and credentials must be configured and verified; real device integration not yet tested.
