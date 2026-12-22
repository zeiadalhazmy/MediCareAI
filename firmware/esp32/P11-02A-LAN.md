# P11-02A — LAN TLS startup preparation
Date: 2026-12-21.
P11-01 physical upload confirmed by Serial Monitor (both ready flags, one-second JSON, null pulse without measurement); user subsequently confirmed completing the interactive test. No independent clinical calibration. P11-01 source remains unchanged.

## Start from Windows PowerShell
From the repository root, with the current branch checked out and a clean working tree:
```powershell
git pull --ff-only origin feature/esp32-firmware
.\scripts\start_lan_demo.ps1 -ServerIp 192.168.8.111 -AllowedCidr 192.168.8.0/24
```
This is the observed local IP and private subnet; update them if ipconfig changed. Use the isolated demonstration network, not a public network or internet forwarding. The script requires dotnet, OpenSSL (PATH or standard Git for Windows location), Windows PowerShell, NuGet packages available. It prompts for a private admin web password. It generates and verifies the certificate chain with the server IP SAN, uses a separate database in LOCALAPPDATA, and binds HTTPS 5443 / MQTT TLS 8883. It makes no firewall or trust-store changes. Leave server running.

In a second PowerShell:
```powershell
curl.exe --cacert "$env:LOCALAPPDATA\MediCareAI\lan-192.168.8.111\ca.pem" https://192.168.8.111:5443/health
```
Expect HTTP 200 and ready. Never use -k or insecure certificate bypass. Keep CA private key, server key, passwords and device key private. Only ca.pem (public CA) is intended for the ESP32. If remote clients cannot connect, inspect private network/firewall scope; do not disable the firewall. Use test-only data and credentials. Browser trust installation and device registration are subsequent explicit steps.

## Evidence and remaining work
- Exact OpenSSL workflow executed on a disposable local certificate set: correct IP verified; incorrect IP rejected; leaf not expired. This verifies certificate generation commands, not Windows script execution.
- Windows PowerShell / actual .NET server startup / HTTPS and MQTT listeners on user's laptop not exercised by the agent. Pending user test.
- P11-02B: register the ESP32, add local credentials and CA (excluded from Git), secure heartbeat/session and telemetry with non-blocking sensor servicing, verify MQTT v5 publish reason and persisted history; no actual firmware transport added in P11-02A.
- Fake assistant remains configured. No real provider or device actuator controls.
