# P11-02B — device transport
Date 2026-12-21. User screenshots: Windows server listening HTTPS 5443; /health ready, lan-demo and version 0.9.0 with private CA; TCP 8883 reachable from laptop; admin login and esp32-medical-demo registration succeeded; key stored in LOCALAPPDATA, not shared. TCP reachability does not itself verify MQTT TLS/protocol or ESP-to-server access.

## Prepare and upload
Current branch feature/esp32-firmware, leave server running. Pull latest. Install ArduinoJson 7.x in Arduino IDE; existing MLX90614 and MAX30100 libraries unchanged. From repo PowerShell:
```powershell
.\scripts\provision_esp32.ps1 -ServerIp 192.168.8.111
```
Enter exact Wi-Fi SSID and password locally. Config generated as ignored DeviceSecrets.h beside sketch; never add it to Git or share it. The sketch builds in local-only mode when config is absent. Open entire local sketch directory and upload MediCareAI.ino. COM5, ESP32 Dev Module, 115200.

## Protocol
Network worker separate from sensor loop (FreeRTOS), one-slot sample queue. TLS verifies CA and server host, no setInsecure. NTP (configurable via -NtpServer) syncs UTC for TLS certificate validity; default pool.ntp.org requires external NTP access but no measurement data leaves LAN. Without valid clock, no TLS attempts. Heartbeat over HTTPS with X-Device-Key, device's active session returned. No publish until active exam; after session switch discard old pending payload and use fresh sample. MQTT 5 bounded single-message transaction over WiFiClientSecure: clean start, device ID as client ID and username, key as password, QoS 1, no retain, matching PUBACK packet ID, explicit reason. Broker uses application-specific success 0x00; other reasons logged and not treated as durable success. Retry unknown delivery in RAM using same exact serialized payload and measurementId for up to 45 seconds. No durable offline queue; server-side idempotency remains authoritative. No new firmware actuator control. MLX surface temperature is not core temperature, and the MAX30100 heuristic is not clinical quality verification. Readings are experimental.

## Verification
Host g++ C++11 codec tests pass: CONNECT, PUBLISH, variable length, minimal/explicit PUBACK, mismatch, malformed properties and size bounds. Previous local-only logic mocked tests pass. Actual Arduino compile, TLS, NTP, ESP network access, heartbeat, MQTT PUBACK and persisted reading require physical verification. Windows provisioning script not executed by agent. No server changes or external AI provider in this increment.

Expected first output after Wi-Fi and clock: LAN heartbeat OK; exam=none. Then create an exam through the server UI as admin/operator and check active and MQTT accepted plus actual REST/history. If firewall blocks remote client, inspect specific private-interface access rather than disabling firewall. Never share keys or passwords in screenshots.

## P11-02B TLS Fix Checkpoint (2026-12-22)

### Root Cause of ESP32 TLS `-9984` (`MBEDTLS_ERR_X509_CERT_VERIFY_FAILED`)
- ESP32 Arduino Core `2.0.17` bundles **Mbed TLS `2.28.7`** (`MBEDTLS_VERSION_STRING`).
- In Mbed TLS `2.28.7`, `mbedtls_x509_crt_verify()` only matches `dNSName` entries in Subject Alternative Name (SAN) extensions (RFC 5280 `iPAddress` SAN verification was not implemented until Mbed TLS 3.x).
- `scripts/start_lan_demo.ps1` generates a valid RSA 2048 / SHA-256 leaf certificate (`CN=192.168.8.111`, `subjectAltName=IP:192.168.8.111`). Because a SAN extension is present, Mbed TLS `2.28.7` does not fall back to Subject CN, finds no matching `dNSName` SAN, sets `MBEDTLS_X509_BADCERT_CN_MISMATCH` (`0x04`), and aborts the TLS handshake with `-9984`—even though OpenSSL verifies the exact same certificate cleanly.
- Intermittent NTP synchronization was compounded by `LanTransport.h` previously calling `configTime(...)` only once with a single pool host.

### Fix Implemented (No `setInsecure()`, No Certificate Regeneration)
- Added `firmware/esp32/MediCareAI/TlsVerify.h`: pure C++11, zero-allocation, bounds-checked RFC 5280 DER parser (`parseIpv4`, `certDerMatchesIpv4San`, `applyIpv4SanVerification`).
- Updated `firmware/esp32/MediCareAI/LanTransport.h`:
  - Added `LanTlsClient : public WiFiClientSecure` overriding `connect(...)` to register `mbedtls_ssl_set_verify(&sslclient->ssl_ctx, &LanTlsClient::verifyCallback, &_verify)` while preserving `MBEDTLS_SSL_VERIFY_REQUIRED` (no `setInsecure()`).
  - At `depth == 0` only, if the target host is a canonical IPv4 literal and the signed leaf DER certificate contains an exact RFC 5280 `iPAddress` (`tag 0x87`, length 4) SAN matching that IPv4 address, clears **only** `MBEDTLS_X509_BADCERT_CN_MISMATCH` (`0x04`). All other X.509 checks (pinned CA chain trust, expiration, future validity, key usage, algorithm profile, non-matching IP, DNS hostnames, `depth > 0`) remain strictly enforced.
  - Applied `LanTlsClient` to both HTTPS heartbeat (`5443`) and MQTT TLS (`8883`).
  - Added safe, credential-free TLS diagnostics (`logTlsDiagnostics`): ESP32 UTC timestamp/epoch, endpoint host/port/mode, pinned CA SHA-256 fingerprint, `lastError` code/string, verification flags (`caFlags`, `leafRawFlags`, `leafFinalFlags`, `ipSanMatch`), decoded `mbedtls_x509_crt_verify_info`, and leaf certificate validity window + SHA-256 fingerprint.
  - Added multi-server NTP fallback (`NTP_SERVER`, `time.google.com`, `time.cloudflare.com`) with 60s retry while `time(nullptr) < 1700000000` and reset on Wi-Fi reconnect, without weakening UTC clock gating.
- Added `firmware/esp32/tests/tls_verify_test.cpp` and wired both `mqtt5_packet_test.cpp` and `tls_verify_test.cpp` (including real OpenSSL-generated IP SAN DER verification + `setInsecure()` prohibition check) into `.github/workflows/ci.yml`.

### Verified vs Pending Hardware Tests
- **Verified (automated / local build):**
  - Compiled `firmware/esp32/MediCareAI/MediCareAI.ino` cleanly against ESP32 Arduino Core `2.0.17` and `ArduinoJson 7.4.3` (0 errors, 0 warnings in firmware headers).
  - `tls_verify_test.cpp` (synthetic DER + flag preservation + real OpenSSL `IP:192.168.8.111` DER cert) and `mqtt5_packet_test.cpp` + `setInsecure()` guard in GitHub Actions CI.
  - Full backend, Clean Architecture, `wwwroot`, R05 DB compatibility, HTTPS/WSS/MQTT TLS security smoke, and Playwright E2E CI suite.
- **Pending (physical hardware verification required):**
  - Upload updated sketch to ESP32 on `COM5` (`ESP32 Dev Module`, `115200`) without modifying `DeviceSecrets.h`, certificates, database, or device registration.
  - Confirm Serial Monitor shows synchronized UTC clock, `LAN TLS config ... mode=ipv4-san caSha256=...`, `LAN heartbeat OK; exam=none` (then `exam=active`), and `MQTT accepted id=...`.
  - Confirm live readings persist in server UI / REST history for `esp32-medical-demo`.

## P11-03 — live measurement stability and transport cadence (2026-12-22)

Physical P11-02B evidence from the user: COM5 showed NTP synchronization,
"Certificate verified", HTTP 200 and two successful heartbeats with no active
exam. Browser screenshots showed the registered device online and non-null
experimental readings in active sessions. The new symptom is slow, intermittent
and inconsistent readings. The screenshots are not clinical validation.

Confirmed code-level causes: the previous worker slept 10 seconds after every
HTTPS heartbeat and fresh MQTT TLS handshake; one raw surface sample depended
on a 40 ms reflective detector gate; pulse candidates were counted at report
ticks without checking the spread of distinct beat estimates. REST snapshots
could overwrite newer SignalR readings.

Changes on the existing firmware branch (no certificate, secret, database,
pin, API or architecture change):
- One-second acquisition slots, optical service continuously with a measured
  maximum service gap. Clear the estimate window after a gap above 120 ms.
  Serial diagnostics every two seconds; use Arduino Core Debug Level None for
  hardware timing checks. Check maxPulseGapMs, rawBpm/rawSpO2 and filteredSurfaceC.
- Require a stable IR detection (300 ms on / 500 ms off). Clear the temperature
  window when the target disappears; report the median of up to five recent surface reports only when at least
  three values around the median agree within 1.5 C. The detector must actually view
  the same target as the thermometer.
- Median of up to five distinct valid beat estimates; require at least three
  recent estimates around the median within 15 BPM / 4 SpO2 percentage points, clear on invalid signal,
  on a 3-second beat timeout or upon session-change generation. These are
  **experimental engineering stability heuristics**, not validated clinical
  thresholds, finger-contact detection or calibration. Do not force normal values.
- During an active exam, target a 2-second publication interval and 5-second
  HTTPS session/heartbeat check. Reuse one verified MQTT TLS clean connection,
  one QoS1 packet in flight; close on unknown ACK, rejected publish, session
  change, Wi-Fi loss, heartbeat failure or idle timeout. Retry identical
  measurement ID/payload only if still in the same verified exam and less than
  8 seconds old at attempt start; longer transport waits can still delay
  acceptance. No offline durable queue or catch-up burst. Server idempotency
  and TLS identity checks remain in force. No guarantee of exact update interval.
- Merge readings by device/session, ID and server receipt timestamp rather than
  allowing old responses to replace newer ones. Show live received age and
  stale notice after 12 seconds during an active exam. Missing values remain
  missing; old or prior-session data must not masquerade as current readings.

Local checks for this change: C++11 sensor stability/debounce/timeout/rollover,
MQTT packet codec, TLS verifier host tests and 9 Node tests passed. Real
Arduino Core 2.0.17 compilation, physical persistent MQTT, end-to-end latency
and sensor accuracy remain pending on the user's hardware.
CI runs are not a substitute for physical testing.

Hardware acceptance: start a fresh exam; leave the sensors stationary first
until three surface samples and three distinct valid beat estimates arrive.
Collect at least 60 seconds of COM5 logs (MQTT accepted ageMs/ackMs, gap between
accepted timestamps, maxPulseGapMs, raw and filtered readings). Confirm history
advances without refresh, steady connection normally reuses MQTT TLS, no
session leakage on end/restart, and loss of signal returns null. Aim for most
healthy-LAN updates within 2–3 s after initial warm-up; measure, do not claim
until measured. Compare with a suitable reference instrument separately;
surface temperature is not core/body temperature and the prototype's pulse
and SpO2 cannot be used as a clinical device.
