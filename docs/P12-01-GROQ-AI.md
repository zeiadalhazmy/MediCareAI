# P12-01 — Real AI Integration (Groq)

Branch: `feature/groq-ai-integration` (based on `feature/esp32-firmware` at `61806ad531f3af6e8a0a35bbe4441088b0dfbdc1`).

## Architecture & Security Summary
- **Provider:** `GroqAiProvider` (`src/MediCareAI.Infrastructure/Ai/GroqAiProvider.cs`) implementing `IAiProvider` using built-in .NET `HttpClient` (no external SDKs or NuGet packages).
- **Endpoint:** `https://api.groq.com/openai/v1/chat/completions` (strict SSRF guard rejects non-Groq external hosts; loopback override permitted only for local mock testing).
- **API Key Isolation:** Read exclusively from server environment variable `GROQ_API_KEY`. Never exposed to browser clients, committed to Git, written to logs, or echoed in error payloads.
- **No Silent Fallback:** `FakeAiProvider` remains the deterministic default for offline/CI runs. When `MEDICARE_AI_PROVIDER=Groq` is selected without `GROQ_API_KEY`, or when Groq fails (`401`, `429`, `5xx`, timeout, network failure, invalid JSON), the server never substitutes fake replies and keeps local data + deterministic emergency guidance available.
- **Data Minimization & External Consent:**
  - Sends only anonymized session context (session status, reading count, UTC timestamps, available sensor readings with explicit `missing` markers, reliability/staleness flags, and bounded history).
  - Omits `deviceId`, `sessionId`, `readingId`, `measurementId`, usernames, and all credentials.
  - Requires explicit `externalAiConsent: true` before any external transmission (HTTP `428` when absent; deterministic emergency guidance works immediately without consent or external calls).
- **Bounded Execution:** Configurable output tokens (`MEDICARE_GROQ_MAX_TOKENS`, default `1024`, clamped `128..4096`), bounded history (`MEDICARE_GROQ_MAX_HISTORY_MESSAGES`, default `8`, clamped `0..12`), request timeout (`MEDICARE_AI_TIMEOUT_SECONDS`, default `20` for Groq, clamped `1..60`), cancellation propagation, and single-attempt HTTP (no uncontrolled retries).

## Local Configuration (PowerShell)

```powershell
# 1. Set secrets and model in the current server shell ONLY (never commit or save to files)
$env:MEDICARE_AI_PROVIDER = "Groq"
$env:GROQ_API_KEY = "<your-groq-api-key>"

# Choose model: "openai/gpt-oss-20b" (default) or "openai/gpt-oss-120b"
$env:MEDICARE_GROQ_MODEL = "openai/gpt-oss-20b"

# Optional tuning:
# $env:MEDICARE_GROQ_REASONING_EFFORT = "low"   # low | medium | high
# $env:MEDICARE_GROQ_MAX_TOKENS = "1024"        # 128..4096
# $env:MEDICARE_GROQ_MAX_HISTORY_MESSAGES = "8" # 0..12
# $env:MEDICARE_AI_TIMEOUT_SECONDS = "20"       # 1..60

# 2. Start LAN backend (reuses existing certificates, demo.db, and registered ESP32)
cd "D:\IoT Project\MediCareAI"
.\scripts\start_lan_demo.ps1 -ServerIp 192.168.8.111 -AllowedCidr 192.168.8.0/24
```

## Local Dual-Model Benchmark (`openai/gpt-oss-20b` vs `openai/gpt-oss-120b`)

```powershell
# Build Release binary once
dotnet build MediCareAI.slnx -c Release

# Offline mock validation (no API key required)
python scripts/groq_benchmark.py --mode mock

# Live authenticated benchmark (requires $env:GROQ_API_KEY set in current shell)
python scripts/groq_benchmark.py --mode live
```

## Verification Status
- **Verified (Automated / Mocked):** Clean Architecture boundaries, Release build, `wwwroot` tests, `assistant_smoke.py` (Fake + Unavailable), `groq_mock_smoke.py` (401/429/5xx/timeout/network/invalid JSON, consent `428`, SSRF guard, data minimization, both `20b` & `120b`, Arabic & English), `groq_benchmark.py --mode mock`, and full GitHub Actions CI.
- **Pending (Live Authenticated Verification):** Real authenticated calls to `https://api.groq.com/openai/v1/chat/completions` and live `groq_benchmark.py --mode live` comparison require a real `GROQ_API_KEY` in your local server environment.
