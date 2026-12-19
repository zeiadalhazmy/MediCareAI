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

## Web UI (Arabic RTL — React + TypeScript + Vite)

Located in `src/MediCareAI.Web/` (`0.9.0`). Provides an Arabic RTL responsive dashboard for desktop and mobile covering:
- Clear simulation/educational disclaimer banner and live service/SignalR/AI status indicators.
- Devices panel (register simulated devices with a one-time dismissible key display never persisted in the browser, select device, revoke access; `active` explicitly noted as registration validity only).
- Exam session controls (start/finish/cancel with in-flight locks preventing duplicate creation) and live vital metric cards (strictly distinguishing `0` from absent `null` = `غير متاح`, flagging missing/stale/unreliable measurements, and isolating devices).
- Exam session archive and general device readings history.
- Arabic text and browser voice chat interface bound to the selected session, handling `429`/`503`/`504` gracefully and explicitly distinguishing non-persisted emergency replies delivered after reaching the 20-turn session limit (`persisted: false` / `not_persisted_storage_limit`).

### Arabic voice interaction (browser Push-to-talk STT & TTS)

Implemented via the testable `VoiceAdapter` (`src/MediCareAI.Web/src/voice/voiceAdapter.ts`) using browser Web Speech APIs (`SpeechRecognition` / `webkitSpeechRecognition` and `speechSynthesis`) on the user's phone or computer microphone and speaker:
- **Explicit Push-to-talk (`تحدث بالعربية`):** starts listening only when clicked (`continuous=false`, `lang=ar-SA`), displays a live recording indicator with finish/cancel controls, and places the recognized Arabic transcript into the message input so the user can review and edit before sending.
- **TTS playback (`تشغيل الصوت` / `إيقاف الصوت`):** plays or stops any assistant reply aloud (with an optional off-by-default auto-read toggle).
- **Half-duplex anti-overlap & session isolation:** starting STT immediately cancels active TTS playback, and starting TTS immediately cancels active STT listening. STT, TTS, drafts, and in-flight chat responses are strictly isolated per session with generation/operation guards that drop late callbacks from cancelled or prior operations, and active recording automatically stops when switching sessions, leaving the chat view, or hiding the browser tab.
- **Privacy & browser-support boundaries:** MediCareAI never records automatically, never persists audio, and never uploads audio to the MediCareAI backend or any paid provider (`capabilities.voice=false`, `capabilities.voiceMode="browser-client-optional"`). Note that browser-native Web Speech `SpeechRecognition` may be processed by the browser vendor's speech service over the network, Arabic STT/TTS availability and voice quality depend on the browser and OS, and mobile microphone access requires HTTPS (deferred to Phase P09). Denied microphone permissions or unsupported browsers fall back cleanly to full text chat. Hardware audio via ESP32 remains deferred.

### Security boundary (no secrets in browser, hardened loopback proxy)

The browser bundle contains **no** secret keys (`MEDICARE_ADMIN_KEY` and `X-Admin-Key` are never embedded in `VITE_*` variables, JS bundles, URLs, or `localStorage`). During local simulation development/preview, `vite.config.ts` + `proxySecurity.ts` enforce:
- Strict loopback binding (`127.0.0.1:5173`, `strictPort: true`, `allowedHosts: ['127.0.0.1']`).
- Strict upstream target validation: `MEDICARE_API_URL` is restricted exclusively to a literal local loopback endpoint (`127.0.0.1` or `[::1]`, default `http://127.0.0.1:5100`) without embedded credentials or path/query suffixes; untrusted targets fail fast on startup.
- Strict `Host`, `Origin`, and `Sec-Fetch-Site` enforcement on HTTP proxy routes (`/health`, `/api`, `/hubs`) and WebSocket `upgrade` handshakes **before** `http-proxy` runs, rejecting DNS-rebinding hosts, cross-site/missing-origin state changes, and unauthorized WebSocket origins with HTTP `403 Forbidden` without ever forwarding `X-Admin-Key`.
- `X-Admin-Key` is read only from the local Node.js shell environment and attached only after request validation succeeds.

### Running and testing Web UI locally

In the same PowerShell session where `MEDICARE_ADMIN_KEY` matches the running backend:

```powershell
cd src/MediCareAI.Web
npm ci
npm run typecheck
npm run test
npm run build
npm run dev
```

Open `http://127.0.0.1:5173`. End-to-end proxy and secret-isolation smoke check: `python3 scripts/web_proxy_smoke.py` against `npm run preview` and the running backend. GitHub Actions runs frontend typecheck, unit/component tests, production build, bundle secret checks, and live proxy integration alongside all backend tests.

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
- **`User` / Operator** (`user` web cookie session): view devices, start/finish/cancel/inspect exam sessions, view readings, chat with the AI assistant, and receive live SignalR updates (`/hubs/simulation`); strictly denied (`403`) from device registration and revocation.
- **`Device`** (`X-Device-Key` or MQTT TLS device credentials): telemetry ingestion only (`POST /api/v1/simulation/readings` and MQTT topic `medicare/v1/simulation/devices/{deviceId}/readings`); strictly denied (`401`) from all web/admin/session/assistant/SignalR endpoints.

Web login endpoints (`POST /api/v1/auth/login`, `POST /api/v1/auth/logout`, `GET /api/v1/auth/me`) issue server-hashed random tokens in `HttpOnly; SameSite=Strict` (+ `Secure` on HTTPS) cookies with failed-login rate limiting and same-origin CSRF/CSWSH enforcement — never returning secrets to browser JavaScript or storing keys in `localStorage`. Active SignalR connections are bound to their auth session hash (`SignalRSessionRegistry`) and are immediately aborted and excluded from broadcasts upon logout, session expiration, or capacity eviction while other valid users remain connected.

### Verified TLS local proxy & testing

When proxying to an HTTPS backend with Vite, set `MEDICARE_API_URL=https://127.0.0.1:5443` and `MEDICARE_TLS_CA_PATH=<path-to-ca.pem>` (certificate verification stays strictly enabled: `secure: true`, `rejectUnauthorized: true`). Whenever web application auth mode is active (`MEDICARE_WEB_AUTH_MODE=cookie`, `MEDICARE_NETWORK_MODE=lan-demo`, configured web passwords, or any request carrying `medicare_session`), the Vite proxy never injects `X-Admin-Key` (and the backend likewise never lets `X-Admin-Key` escalate a cookie session), preventing `User`-role privilege escalation. Never commit `.pem`, `.key`, or `.pfx` files to Git.

Security regression test (HTTPS, WSS SignalR, MQTT TLS 8883, RBAC, CSRF/CSWSH denial, logout revocation, fail-fast config): `python3 scripts/security_smoke.py` (automatically executed in GitHub Actions with an ephemeral OpenSSL CA).

## Hosted Vanilla RTL Web UI (`wwwroot` — Architecture Refactoring R03)

Starting in Batch R03, `MediCareAI.Api` hosts a standalone Arabic RTL web interface directly from `src/MediCareAI.Api/wwwroot` using **HTML5 + CSS3 + Vanilla JavaScript ES Modules** with zero frontend build step, zero external CDN dependencies, and a local SignalR browser bundle (`/vendor/signalr.min.js`):

- **Same-Origin Cookie Authentication & RBAC:** Because the UI is served directly by ASP.NET Core (on `http://127.0.0.1:5100` in `loopback` or `https://<lan-ip>:5443` in `lan-demo`), REST and SignalR (`ws:` / `wss:`) operate strictly Same-Origin using `HttpOnly` session cookies (`credentials: 'same-origin'`) with zero secret keys or `X-Admin-Key` header injection in browser code.
- **Strict Content Security Policy:** `MediCareAI.Api` enforces `Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'` alongside `X-Content-Type-Options: nosniff` and `X-Frame-Options: DENY`.
- **Full Feature Parity:** Responsive Desktop + Mobile RTL layout, simulation disclaimers, device registration/revocation (`Admin` only), live exam sessions and reliability assessment (`0` vs `غير متاح`), real-time SignalR streaming with REST resync, Arabic assistant chat with 20-turn quota and non-persisted emergency escalation badges, and browser Web Speech Push-to-Talk STT + TTS with half-duplex anti-overlap, session isolation, stale-callback cancellation, and automatic mic stop on session/tab change.
- **Automated Parity Tests:**
  - Unit & static security tests (Node.js built-in runner, zero npm deps): `node --test tests/wwwroot/wwwroot.test.mjs`
  - Live Same-Origin HTTP/HTTPS/WSS smoke test: `python3 scripts/wwwroot_smoke.py --base-url <url>`
  - Real-browser Playwright E2E parity test: `python3 tests/wwwroot/e2e_playwright.py --base-url <url>`

> Note: The legacy React/TypeScript/Vite frontend in `src/MediCareAI.Web` and all its tests remain intact during R03 until visual and functional parity is reviewed and approved for removal in R04.
