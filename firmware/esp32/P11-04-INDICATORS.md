# P11 — Local Indicators & Alerts

Date: 2026-12-22. Branch: `feature/esp32-firmware` (Draft PR #12).

## Hardware Mapping & Safety Defaults
- **Blue LED:** GPIO 23 (Active-HIGH) — blinking (500 ms) during startup, steady ON when connected and ready, OFF on connection loss or sensor init failure.
- **Yellow LED:** GPIO 19 (Active-HIGH) — blinking (500 ms) during an active examination session, OFF otherwise.
- **Red LED:** GPIO 18 (Active-HIGH) — blinking (300 ms) on connection loss, steady ON on sensor initialization failure (highest priority on Red LED).
- **Buzzer:** GPIO 25 — configurable Active/Passive mode and configurable polarity (`Active-HIGH` / `Active-LOW`), **disabled by default** (`BuzzerEnabled = false`, GPIO 25 kept `INPUT`) until physical buzzer type and wiring polarity are verified.
- No medical alarms are triggered from uncalibrated sensor readings (`Indicators::Input` has no access to temperature, BPM, SpO2, or object values).

## Backend Additive Contract (`lastEndedSession`)
To reliably distinguish server-confirmed `completed` sessions from `cancelled` sessions without modifying existing UI or SQLite schema:
- Added optional trailing nullable `ExamSession? LastEndedSession = null` (`lastEndedSession` in JSON) to `DeviceActiveSessionSync` (`POST /api/v1/simulation/devices/{deviceId}/heartbeat` and `GET /api/v1/simulation/devices/{deviceId}/session`).
- Scoped strictly to the authenticated device (`device_id=$device AND status IN ('completed','cancelled') ORDER BY ended_utc DESC, id DESC LIMIT 1`).
- `Indicators::SessionEventTracker` confirms completion **only** when a previously tracked active session transitions to `lastEndedSession.id == trackedActiveSession && lastEndedSession.status == "completed"`, suppressing cancelled sessions, pre-boot historical completions, and repeated heartbeats.

## Enabling the Physical Buzzer After Hardware Verification
In `firmware/esp32/MediCareAI/MediCareAI.ino`, verify the physical buzzer module on GPIO 25 first, then set:
- `BuzzerEnabled = true`
- `BuzzerType = Indicators::BuzzerMode::Active` (DC buzzer) **or** `Indicators::BuzzerMode::Passive` (piezo/tone buzzer via ESP32 Core 2.0.17 10-bit LEDC)
- `BuzzerActiveHigh = true` (Active-HIGH) **or** `false` (Active-LOW module)

## Verification Matrix
- **Automated (verified):**
  - ESP32 Arduino Core `2.0.17` + `ArduinoJson 7.4.3` compile (`MediCareAI.ino`).
  - Host C++11 unit tests (`indicators_test.cpp`, `sensor_quality_test.cpp`, `mqtt5_packet_test.cpp`, `tls_verify_test.cpp`).
  - Backend build, Clean Architecture check, `wwwroot` tests, `device_sync_smoke.py` (`lastEndedSession` completed/cancelled/isolation/restart), and full GitHub Actions CI.
- **Pending (physical hardware verification required):**
  - Upload updated sketch to ESP32 (`COM5`, `ESP32 Dev Module`, `115200`) without changing wiring or `DeviceSecrets.h`.
  - Observe Blue blinking at boot -> Blue steady after `LAN heartbeat OK`.
  - Start an exam session -> observe Yellow blinking alongside steady Blue.
  - Finish the exam session -> observe Yellow OFF and Serial log `LAN exam completed confirmed` + `IND buzzer event=exam_completed enabled=0`.
  - Start and Cancel a second exam session -> observe Yellow OFF and Serial log `LAN exam ended status=cancelled (completion alert suppressed)` with NO buzzer event.
  - Temporarily stop server or disconnect Wi-Fi -> observe Red blinking, Blue OFF, and single `IND buzzer event=technical_failure enabled=0` (no repeats while disconnected); restore connection -> Blue steady, Red OFF.
  - Verify sensor failure path (if tested by disconnecting an I2C sensor) -> Red steady ON and single `technical_failure` event.
  - After confirming buzzer hardware type/polarity, enable `BuzzerEnabled = true` and verify short one-time audible alerts.
