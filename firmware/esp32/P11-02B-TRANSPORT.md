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
