# MediCareAI — Backend & Web UI 0.9.0

مساعد صحي تفاعلي جامعي باستخدام ESP32 وإنترنت الأشياء. المرحلة الحالية محاكاة محلية فقط؛ يمنع إدخال بيانات مرضى حقيقية، ولا توجد تشخيصات طبية أو استضافة عامة.

## المعمارية الخلفية (Clean Architecture — R02)

الحل الخلفي (`MediCareAI.slnx`) مقسم إلى أربع طبقات واضحة دون MediatR أو CQRS أو تبعيات غير ضرورية:
- `src/MediCareAI.Domain`: الكيانات (`DeviceInfo`, `Reading`, `ExamSession`, `AssistantMessageRecord`) وقواعد التحقق وتقييم جودة القراءات (`DeviceIdRule`, `ReadingValidation`, `SessionContextEvaluator`) دون أي اعتماديات خارجية.
- `src/MediCareAI.Application`: العقود (`ISimulationStore`, `IRealtimeEventBus`, `IAiProvider`) وسياسات المساعد الذكي (`AssistantPolicy`) وحالات الاستخدام (`TelemetryUseCases`, `AssistantUseCases`) بالاعتماد على `Domain` فقط.
- `src/MediCareAI.Infrastructure`: التنفيذ التقني لـ SQLite (`SqliteSimulationStore`) ووسيط MQTT TLS (`MqttSimulationBroker`) ومزود الذكاء الاصطناعي المحلي (`FakeAiProvider`, `UnavailableAiProvider`) وإعدادات أمان الشبكة وTLS (`NetworkSecurityConfig`).
- `src/MediCareAI.Api`: نقطة التركيب والاستضافة (`Program.cs`) وMinimal APIs ومصادقة الكوكي والصلاحيات (`AppAuthService`) وSignalR (`SimulationHub`, `SignalRSessionRegistry`, `RealtimeBroadcaster`).

التحقق الآلي من حدود الطبقات: `python3 scripts/check_architecture.py` (يُشغّل تلقائيًا في CI قبل `dotnet build MediCareAI.slnx -c Release`).

## التشغيل المحلي

يتطلب .NET 10 SDK. من جذر المشروع في PowerShell:

```powershell
$env:MEDICARE_ADMIN_KEY = [guid]::NewGuid().ToString('N') + [guid]::NewGuid().ToString('N')
dotnet run --project src/MediCareAI.Api -- --urls http://127.0.0.1:5100
```

احتفظ بالمفتاح خارج Git، واستخدم نفس القيمة في نافذة الاختبار. الخادم يرفض البدء دون مفتاح لا يقل عن 32 حرفًا. يفضل مفتاح عشوائي 64 حرفًا؛ لا تطبعه أو تشاركه.

```powershell
pwsh -NoProfile -File scripts/smoke.ps1
```

استخدم قاعدة بيانات اختبار منفصلة بإعداد MEDICARE_DB_PATH. افتراضيًا تُحفظ البيانات في data/medicare.db تحت جذر تطبيق الخادم. الاختبار يضيف جهازين تجريبيين ويُلغي مفتاح أحدهما.

## API

| Method | Path | Authorization |
|---|---|---|
| GET | /health | Loopback |
| GET | /api/v1/capabilities | Loopback |
| POST | /api/v1/devices | X-Admin-Key |
| GET | /api/v1/devices | X-Admin-Key |
| POST | /api/v1/devices/{deviceId}/revoke | X-Admin-Key |
| POST | /api/v1/simulation/readings | X-Device-Key |
| GET | /api/v1/simulation/readings/{deviceId}/latest | X-Admin-Key |
| GET | /api/v1/simulation/readings/{deviceId}/history?limit=20 | X-Admin-Key |
| POST | /api/v1/assistant/chat | X-Admin-Key |
| GET | /api/v1/assistant/sessions/{sessionId}/messages | X-Admin-Key |

التسجيل: أرسل {"deviceId":"esp32-medical-demo"} بمفتاح المسؤول. يعود مفتاح جهاز عشوائي مرة واحدة ويُخزن ملخص SHA-256 فقط. لكل جهاز مفتاح مستقل، ولا يمكن له إرسال قراءات باسم جهاز آخر أو قراءة السجل. الإلغاء نهائي في هذه النسخة. تدوير المفاتيح وإعادة تفعيل الأجهزة مرحلة لاحقة.

```json
{"deviceId":"esp32-medical-demo","temperatureC":36.8,"heartRateBpm":78,"spo2Percent":98,"objectDetected":true}
```

القياسات الغائبة null، ووسم المصدر simulation. تخزين SQLite محدود إلى 32 جهازًا مسجلًا (بما فيها المعطلة) وآخر 100 قراءة لكل جهاز. القيم التجريبية الأقدم تُحذف تلقائيًا. حدود الإدخال ليست حدودًا طبية.

الخادم مخصص لجهاز تطوير واحد وعملية خادم واحدة، وليس خلف reverse proxy. لا تفتح منافذ LAN أو الإنترنت. المصادقة الأولية ليست بديلًا عن TLS وإدارة الصلاحيات والخصوصية قبل أي نشر. لا تضع مفاتيح API أو قياسات حقيقية في GitHub.

## المراحل القادمة

- أوامر الجلسة ونبضات الاتصال للجهاز (P09-B)، وتوصيل وبرمجة ESP32 (P10–P11).
- اختبار MLX90614 وMAX301xx وHW-511 والتحقق من جودة القياس.
- الصوت عبر ESP32 الثانية والميكروفون والسماعتين بعد تحديد دائرة التشغيل.
- الذكاء الاصطناعي والمحادثة العربية دون تشخيص نهائي أو وصف أدوية.

GitHub لحفظ الشفرة والاختبارات، وليس لتشغيل خادم ASP.NET دائمًا.

## MQTT simulation ingress (opt-in)

Set `MEDICARE_MQTT_ENABLED=true` before starting the backend. Broker listens only on IPv4/IPv6 loopback, TCP port 1883. No TLS yet: do not expose via port forwarding, proxy or LAN. HTTP and MQTT share the same device registry, validation and SQLite store. Register each simulated device via HTTP first. MQTT client ID and username must both equal the registered deviceId, password is its device key. Use a clean session.

Topic: `medicare/v1/simulation/devices/{deviceId}/readings`. Payload: same JSON as HTTP (deviceId must match). Retain=false, QoS 0 or 1. Subscriptions and other topics are denied; server-to-device commands are deferred. A revoked key is checked on every ingestion even for an already-connected client. No raw patient data or actual sensors in this stage. Retransmissions may create duplicates; an MQTT acknowledgment alone is not a durable application receipt, especially on MQTT 3.1.1. Verify persistence through the HTTP history API. No device audio is transported through this telemetry topic.

MQTT regression test: install paho-mqtt==2.1.0 in a Python virtual environment, set MEDICARE_ADMIN_KEY to the same value as the running server, then execute `python scripts/mqtt_smoke.py` with a fresh test database. GitHub Actions runs these tests automatically.

Reference: https://github.com/dotnet/MQTTnet/tree/master/Samples/Server and https://www.nuget.org/packages/MQTTnet.Server/5.2.0.1603.

## Examination sessions (simulation only)

Admin endpoints (X-Admin-Key):
- POST /api/v1/simulation/sessions {"deviceId":"registered-device"} starts an exam.
- GET /api/v1/simulation/sessions?deviceId=registered-device lists sessions (filter optional).
- GET /api/v1/simulation/sessions/{id} returns session metadata and its readings in arrival order.
- POST /api/v1/simulation/sessions/{id}/finish completes an exam.
- POST /api/v1/simulation/sessions/{id}/cancel cancels an exam.

One active session per active device; a device revocation cancels its active session atomically. Session ID is a server-generated GUID. Add "sessionId":"<guid>" to a reading over either HTTP or MQTT; it must reference an active session owned by the authenticated device. Unscoped telemetry remains supported and never attaches automatically. Late, cross-device and closed-session readings are rejected. Repeating the same end action is idempotent; contradictory outcomes return 409. Session readings are archived independently of the rolling 100-reading device history. A session is limited to 1000 readings and the database to 100 sessions; new writes are rejected when full, never silently trimmed. These are development-only limits; there is no purge UI or session expiry yet. A session can survive restart and be explicitly finished/cancelled. The results are raw simulation measurements, not a diagnosis. This additive schema preserves prior simulation records.

Session API regression tests: python3 scripts/session_smoke.py <state-file> then --restart after restarting with the same database.

## Realtime SignalR simulation hub

Endpoint: `/hubs/simulation` (loopback only, SignalR JSON Hub Protocol v1). Both `/hubs/simulation/negotiate` and WebSocket connections require the `X-Admin-Key` HTTP header; device keys, missing/invalid headers, and query-string secrets are rejected with HTTP 401. Never embed long-lived admin keys in browser JavaScript or URLs.

Events broadcast strictly after SQLite commit (no secrets, hashes, or AI context):
- `ReadingReceived`: full `Reading` payload for accepted HTTP and MQTT readings.
- `SessionChanged`: full `ExamSession` payload (`id`, `deviceId`, `status`, `startedAtUtc`, `endedAtUtc`, `source`) on start, finish, cancel, and revocation-triggered cancellation. Repeated identical end actions remain idempotent without re-emitting.
- `DeviceChanged`: `DeviceInfo` (`deviceId`, `active`) on registration and actual revocation (`active: true -> false`). Repeated revoke keeps HTTP 204 without re-emitting. Note: `active` reflects registration status only, not online/offline presence; heartbeat/lastSeen is deferred.

Delivery is best-effort and non-durable via a bounded in-memory channel (capacity 256, `DropOldest` when full) processed by a background broadcaster so SQLite writes never block on slow or disconnected SignalR clients. After any disconnect or reconnect, resynchronize devices, active sessions, and readings via the REST API.

Realtime regression test: install `paho-mqtt==2.1.0` and `websockets==15.0.1` in a Python virtual environment, set `MEDICARE_ADMIN_KEY` to the running server's key (with `MEDICARE_MQTT_ENABLED=true`), and run `python scripts/realtime_smoke.py` against a fresh test database. GitHub Actions runs all HTTP, MQTT, session, realtime, and restart persistence tests automatically.

## AI assistant core (simulation only)

Admin endpoints (`X-Admin-Key`, loopback only):
- `POST /api/v1/assistant/chat` accepts `{"sessionId":"<guid>","message":"<arabic-text>","deviceId":"<optional>"}` and returns an educational Arabic reply grounded in the session's persisted readings.
- `GET /api/v1/assistant/sessions/{sessionId}/messages` returns stored conversation turns for that session in chronological order.

Provider architecture and environment variables:
- `IAiProvider` decouples the assistant from external LLM vendors.
- Default `MEDICARE_AI_PROVIDER=Fake` runs `FakeAiProvider` locally with zero external or paid API calls (`capabilities.ai=true`, `capabilities.aiMode="fake-simulation"`). Any unconfigured/unsupported provider falls back cleanly to `UnavailableAiProvider` (`capabilities.ai=false`, HTTP `503` on normal chat with `localDataAvailable: true`) while local measurements and sessions remain fully operational.
- Optional `MEDICARE_AI_TIMEOUT_SECONDS` (default `10`, range `1–60`) and `MEDICARE_READING_STALE_SECONDS` (default `300`, range `1–86400`).

Safety, validation, and limits:
- Input validation enforces a valid session GUID, trimmed message length `1–1000`, disallowed control-character rejection, and optional `deviceId` ownership matching (`409` on mismatch, `404` on unknown session).
- `SessionContextBuilder` passes only session metadata and latest reading summary (never keys, hashes, or unrelated records) and flags missing (`null`), stale, or unreliable readings (`objectDetected=false` or implausible sensor artifacts) so they are never presented as normal.
- `AssistantPolicy` enforces educational non-diagnostic framing, refuses medical diagnosis or medication prescriptions, blocks prompt-injection and hardware-control requests, and deterministically escalates emergency symptoms to local emergency services without waiting on any AI provider.
- Usage is capped at 20 user turns per session (`429 Too Many Requests` when exceeded for normal chat), with the latest 12 messages supplied as conversation context. Deterministic emergency guidance remains available even after the 20-turn limit is reached (still requiring authentication and valid session checks), without invoking `IAiProvider` or exceeding the 20-turn storage limit. Assistant conversations are persisted in SQLite (`assistant_messages`) and are never broadcast over SignalR.

Assistant regression tests: `python3 scripts/assistant_smoke.py <state-file>`, then `--restart` after restarting with the same database, and `--provider-unavailable` with `MEDICARE_AI_PROVIDER=Unavailable`.

## Hosted Web UI (Arabic RTL — HTML5 + CSS3 + Vanilla ES Modules)

`MediCareAI.Api` hosts the responsive Arabic RTL web interface directly from `src/MediCareAI.Api/wwwroot` using **HTML5 + CSS3 + Vanilla JavaScript ES Modules** — with zero frontend build step, zero external CDN dependencies, and zero separate frontend proxy server:

- **Direct ASP.NET Core Hosting & Offline SignalR:** Static assets (`index.html`, `css/app.css`, `js/*.js`, `favicon.svg`) and the vendored `@microsoft/signalr` **`8.0.29`** browser bundle (`vendor/signalr.min.js`, MIT License — see `src/MediCareAI.Api/wwwroot/vendor/SIGNALR-NOTICE.md`) are copied to output and publish directories (`CopyToOutputDirectory=PreserveNewest`) and served directly by `MediCareAI.Api`.
- **Same-Origin Cookie Authentication & Strict CSP:** REST and SignalR (`ws:` / `wss:`) operate strictly Same-Origin (`credentials: 'same-origin'`) with `HttpOnly; SameSite=Strict` session cookies and zero secret keys (`MEDICARE_ADMIN_KEY` / `X-Admin-Key`) in browser code. Every response enforces `Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'` alongside `X-Content-Type-Options: nosniff` and `X-Frame-Options: DENY`.
- **Full Dashboard & Resilient Real-Time UX:**
  - Clear simulation/educational disclaimer banner and live Server / SignalR / AI / MQTT / Network / Role status indicators.
  - Devices panel (`Admin` can register simulated devices with one-time dismissible key display never persisted in the browser and revoke access; `User` can view and select devices only).
  - Exam session controls (start/finish/cancel with in-flight locks) and live vital metric cards strictly distinguishing numeric `0` from absent `null` (`غير متاح`), flagging missing/stale/unreliable readings, and isolating devices.
  - Persistent form shell with targeted partial DOM updates (`setHtmlIfChanged`) so incoming SignalR updates never steal focus, caret position, or unsaved text from chat or device registration inputs, and auto-scroll keeps the latest assistant and emergency replies visible without blurring input.
  - Monotonic `authEpoch` isolation across logout, user switching, and `401` expiry: blocks login while logout is in-flight, shows a clear Arabic warning if logout fails over the network, and drops late device keys, chat responses, and TTS callbacks from prior sessions.
- **Arabic Voice Interaction (`VoiceAdapter` in `wwwroot/js/voice.js`):**
  - Explicit Push-to-talk (`تحدث بالعربية`, `continuous=false`, `lang=ar-SA`) with clear distinction between **Finish** (`recognition.stop()`, accepting delayed final transcripts before `onend`) and **Cancel** (`recognition.abort()`, restoring the base draft and dropping late callbacks).
  - TTS playback (`تشغيل الصوت` / `إيقاف الصوت`) with optional off-by-default auto-read, half-duplex anti-overlap (STT cancels TTS and TTS cancels STT), per-session isolation, and automatic mic stop when switching sessions, leaving the chat tab on mobile, or hiding the browser tab.
  - **Privacy & browser-support boundaries:** MediCareAI never records automatically, never persists audio, and never uploads audio to its backend or any paid provider. Browser-native Web Speech recognition may be processed by the browser vendor's speech service; Arabic availability/quality depends on browser and OS, and mobile mic access requires HTTPS (`lan-demo` mode). Denied permissions or unsupported browsers fall back cleanly to full text chat.

### Build, publish, run, and test directly from ASP.NET Core

```powershell
# Verify Clean Architecture dependency boundaries
python scripts/check_architecture.py

# Build & publish standalone ASP.NET Core app (includes wwwroot and vendored SignalR 8.0.29)
dotnet build MediCareAI.slnx -c Release
dotnet publish src/MediCareAI.Api/MediCareAI.Api.csproj -c Release -o ./publish

# Run directly (Loopback default with Web Cookie Auth enabled)
$env:MEDICARE_ADMIN_KEY = "<64-hex-admin-key>"
$env:MEDICARE_ADMIN_USERNAME = "admin"
$env:MEDICARE_ADMIN_PASSWORD = "<min-12-char-admin-password>"
$env:MEDICARE_USER_USERNAME = "operator"
$env:MEDICARE_USER_PASSWORD = "<min-12-char-user-password>"
dotnet ./publish/MediCareAI.Api.dll --urls http://127.0.0.1:5100
```

Open `http://127.0.0.1:5100` (or `https://<private-lan-ip>:5443` in `lan-demo` mode).

Automated Web UI & parity test commands:
- Unit & static security tests (Node.js built-in runner, zero npm dependencies): `node --test tests/wwwroot/wwwroot.test.mjs`
- Live Same-Origin HTTP/HTTPS/WSS smoke test: `python3 scripts/wwwroot_smoke.py --base-url <url>`
- Real-browser Playwright E2E parity & security test: `python3 tests/wwwroot/e2e_playwright.py --base-url <url>`
- R01 (`0558fa9b`) -> Current SQLite backward-compatibility, publish, and restart verification: `python3 scripts/r05_db_compat_smoke.py` (executed automatically in GitHub Actions against an ephemeral R01 worktree DB opened by the published Clean Architecture binary)

## Secure network connectivity, TLS & Web Auth (P09-A — 0.9.0)

### Network modes (Loopback default vs Safe LAN demo)

- **Default (`MEDICARE_NETWORK_MODE=loopback`):** accepts loopback (`127.0.0.1` / `::1`) only. All prior HTTP/MQTT/SignalR local simulation workflows remain intact.
- **Opt-in Safe LAN Demo (`MEDICARE_NETWORK_MODE=lan-demo`):** designed for an isolated demo Wi-Fi network (never exposed to the public internet) and fails fast on startup unless ALL of the following are configured:
  - TLS certificate (`MEDICARE_TLS_CERT_PATH` + `MEDICARE_TLS_KEY_PATH`, or `MEDICARE_TLS_PFX_PATH` + optional `MEDICARE_TLS_PFX_PASSWORD`) enforcing TLS 1.2/1.3 for HTTPS/WSS (`--urls https://<private-lan-ip>:5443`). Plaintext HTTP is rejected with `403`.
  - Explicit private CIDR allowlist (`MEDICARE_LAN_ALLOWED_CIDRS`, e.g. `127.0.0.1/32,192.168.50.0/24`). Only RFC1918 private networks (`10/8`, `172.16/12`, `192.168/16`), ULA IPv6 (`fc00::/7`), and loopback are accepted; `0.0.0.0/0` and public internet CIDRs are forbidden. Optional `MEDICARE_LAN_BIND_IP` must also be a literal private/loopback IPv4 address.
  - Encrypted MQTT TLS (`MEDICARE_MQTT_TLS_ENABLED=true`, port `MEDICARE_MQTT_TLS_PORT=8883`) whenever `MEDICARE_MQTT_ENABLED=true`; plaintext port `1883` is disabled when TLS is active.
  - At least one web account (`MEDICARE_ADMIN_PASSWORD` and/or `MEDICARE_USER_PASSWORD`, minimum 12 characters; optional `MEDICARE_ADMIN_USERNAME=admin`, `MEDICARE_USER_USERNAME=operator`).

### Role separation (`Admin` / `User` / `Device`)

- **`Admin`** (`X-Admin-Key` header or `admin` web cookie session): full access, including registering (`POST /api/v1/devices`) and revoking (`POST /api/v1/devices/{deviceId}/revoke`) devices.
- **`User` / Operator** (`user` web cookie session): view devices, start/finish/cancel/inspect exam sessions, view readings, chat with the AI assistant, and receive live SignalR updates (`/hubs/simulation`); strictly denied (`403`) from device registration and revocation, and never escalated even if `X-Admin-Key` is also sent alongside a `User` cookie.
- **`Device`** (`X-Device-Key` or MQTT TLS device credentials): telemetry ingestion only (`POST /api/v1/simulation/readings` and MQTT topic `medicare/v1/simulation/devices/{deviceId}/readings`); strictly denied (`401`) from all web/admin/session/assistant/SignalR endpoints.

Web login endpoints (`POST /api/v1/auth/login`, `POST /api/v1/auth/logout`, `GET /api/v1/auth/me`) issue server-hashed random tokens in `HttpOnly; SameSite=Strict` (+ `Secure` on HTTPS) cookies with failed-login rate limiting and same-origin CSRF/CSWSH enforcement — never returning secrets to browser JavaScript or storing keys in `localStorage`. Active SignalR connections are bound to their auth session hash (`SignalRSessionRegistry`) and are immediately aborted and excluded from broadcasts upon logout, session expiration, or capacity eviction while other valid users remain connected. Never commit `.pem`, `.key`, or `.pfx` files to Git.

Security regression test (HTTPS, WSS SignalR, MQTT TLS 8883, RBAC, cookie non-escalation, CSRF/CSWSH denial, logout revocation, fail-fast config): `python3 scripts/security_smoke.py` (automatically executed in GitHub Actions with an ephemeral OpenSSL CA).

## Device Session Sync & Heartbeat (P09-B1)

Allows an authenticated simulation device (using its existing `X-Device-Key` header only — never exposing other devices' sessions or accepting admin/user credentials) to report liveness and query its own active exam session:

- `GET /api/v1/simulation/devices/{deviceId}/session` — returns `{ deviceId, active, lastSeenUtc, connectionStatus, serverTimeUtc, activeSession }` strictly for `{deviceId}` (`401` on missing/invalid/wrong-device/revoked `X-Device-Key`).
- `POST /api/v1/simulation/devices/{deviceId}/heartbeat` — records `lastSeenUtc` in SQLite, broadcasts `DeviceChanged` over SignalR, and returns the same device-scoped sync payload (`401` if unauthorized or revoked).
- **Registration vs Connectivity Separation:**
  - `active` (`true`/`false`) strictly represents server-side registration validity.
  - `connectionStatus` (`never_seen` / `online` / `offline`) and `lastSeenUtc` represent actual device contact (updated by heartbeat or accepted telemetry readings), evaluated against `MEDICARE_DEVICE_ONLINE_SECONDS` (default `60`, range `5–3600`).
  - Existing SQLite databases (including R01) automatically receive the nullable `last_seen_utc` column via idempotent `ALTER TABLE` without data loss.
- Regression & restart test: `python3 scripts/device_sync_smoke.py --phase run --admin-key <key> --state-file <path> --offline-wait-seconds 6`, then `--phase restart` after restart.

## Measurement Idempotency (P09-B2)

Prevents duplicate telemetry storage and duplicate SignalR `ReadingReceived` broadcasts when devices retry transmissions across HTTP or MQTT, concurrently, after restarts, or after older rows are trimmed from the 100-row `readings` table:

- Optional `measurementId` field (`1–128` ASCII `[A-Za-z0-9_.:-]`) on `POST /api/v1/simulation/readings` and MQTT `medicare/v1/simulation/devices/{deviceId}/readings` (omitting `measurementId` remains supported for backward compatibility).
- Scoped per device (`PRIMARY KEY (device_id, measurement_id)`) in a dedicated permanent SQLite ledger (`measurement_dedup`) that is **never** trimmed when `readings` trims to the latest 100 rows.
- Duplicate retries are accepted **only** when the payload (`temperatureC`, `heartRateBpm`, `spo2Percent`, `objectDetected`) and `sessionId` match the original stored reading (`200 OK` with `X-Medicare-Duplicate: true` over HTTP; QoS 1 `PUBACK Success` over MQTT). Mismatched payloads or `sessionId` for an existing `measurementId` return `409 Conflict` over HTTP and `ImplementationSpecificError` (`0x83`) PUBACK rejection over MQTT. Neither duplicates nor conflicts mutate `lastSeenUtc`, storage, or SignalR broadcasts (`Heartbeat` updates connectivity independently).
- Advertised via `/api/v1/capabilities` (`measurementIdempotency: true`).
- Regression & restart test: `python3 scripts/idempotency_smoke.py --phase run --admin-key <key> --state-file <path> --db-path <db>`, then `--phase restart` after restart.
