"""End-to-end mocked HTTP integration tests for GroqAiProvider (P12-01).

Tests the real MediCareAI.Api binary against a local loopback mock Groq server
without requiring real API keys or internet access.
"""
import argparse
import json
import os
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


def find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def http_req(base_url: str, method: str, path: str, body=None, headers=None, expected: int = 200):
    data = None if body is None else json.dumps(body).encode("utf-8")
    hdrs = dict(headers or {})
    if data is not None:
        hdrs.setdefault("Content-Type", "application/json")
    req = urllib.request.Request(base_url + path, data=data, headers=hdrs, method=method)
    try:
        with urllib.request.urlopen(req, timeout=15) as res:
            assert res.status == expected, (path, res.status, expected)
            raw = res.read()
            return json.loads(raw) if raw else None
    except urllib.error.HTTPError as exc:
        assert exc.code == expected, (path, exc.code, expected, exc.read().decode("utf-8", errors="replace"))
        raw = exc.read()
        return json.loads(raw) if raw else None


class MockGroqState:
    def __init__(self, expected_api_key: str):
        self.expected_api_key = expected_api_key
        self.lock = threading.Lock()
        self.calls: list[dict] = []
        self.next_mode = "ok_ar"
        self.delay_seconds = 0.0

    def reset_calls(self):
        with self.lock:
            self.calls.clear()

    def set_mode(self, mode: str, delay_seconds: float = 0.0):
        with self.lock:
            self.next_mode = mode
            self.delay_seconds = delay_seconds

    def call_count(self) -> int:
        with self.lock:
            return len(self.calls)


def start_mock_groq(expected_api_key: str):
    state = MockGroqState(expected_api_key)

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format, *args):
            return

        def do_POST(self):
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length).decode("utf-8")
            auth = self.headers.get("Authorization", "")
            payload = json.loads(raw) if raw else {}

            with state.lock:
                state.calls.append({"path": self.path, "auth": auth, "payload": payload})
                mode = state.next_mode
                delay = state.delay_seconds

            if delay > 0:
                time.sleep(delay)

            if auth != f"Bearer {state.expected_api_key}":
                self._send(401, {"error": {"message": "Invalid API Key"}})
                return

            if self.path == "/openai/v1/audio/speech":
                if mode == "http_429":
                    self._send(429, {"error": "rate limited"})
                    return
                import io
                import wave
                output = io.BytesIO()
                with wave.open(output, "wb") as wav:
                    wav.setnchannels(1)
                    wav.setsampwidth(2)
                    wav.setframerate(16000)
                    wav.writeframes(b"\x00\x00" * 160)
                audio = output.getvalue() if mode == "ok_ar" else b"not a wav"
                self.send_response(200)
                self.send_header("Content-Type", "audio/wav")
                self.send_header("Content-Length", str(len(audio)))
                self.end_headers()
                self.wfile.write(audio)
                return

            if mode == "ok_ar":
                reply = (
                    "<think>internal reasoning that must be stripped</think>"
                    "### **ملاحظة توعوية**\n"
                    "| المؤشر | القيمة |\n|---|---|\n| الحرارة | 36.9°C |\n"
                    "القراءات المسجلة من نموذج تجريبي غير معاير ولا تمثل تشخيصًا طبيًا. "
                    "تظهر القراءة المتاحة حرارة سطح 36.9°C ونبض 78 bpm، بينما تشبع الأكسجين غير متاح (ناقص) "
                    "ولا يُفترض أنه طبيعي دون قياس فعلي. https://example.test/ignored"
                )
                self._send(200, {
                    "id": "chatcmpl-mock-ar",
                    "model": payload.get("model", "openai/gpt-oss-20b"),
                    "choices": [{"index": 0, "message": {"role": "assistant", "content": reply}, "finish_reason": "stop"}],
                    "usage": {"prompt_tokens": 180, "completion_tokens": 64, "total_tokens": 244},
                })
            elif mode == "ok_en":
                reply = (
                    "Educational note: These readings come from an uncalibrated university prototype and are not a medical diagnosis. "
                    "Available values show surface temperature 36.9 C and heart rate 78 bpm, while SpO2 is missing."
                )
                self._send(200, {
                    "id": "chatcmpl-mock-en",
                    "model": payload.get("model", "openai/gpt-oss-120b"),
                    "choices": [{"index": 0, "message": {"role": "assistant", "content": reply}, "finish_reason": "stop"}],
                    "usage": {"prompt_tokens": 175, "completion_tokens": 48, "total_tokens": 223},
                })
            elif mode == "http_401":
                self._send(401, {"error": {"message": "Unauthorized"}})
            elif mode == "http_429":
                self._send(429, {"error": {"message": "Rate limit exceeded"}})
            elif mode == "http_500":
                self._send(500, {"error": {"message": "Internal error"}})
            elif mode == "http_503":
                self._send(503, {"error": {"message": "Service unavailable"}})
            elif mode == "malformed_json":
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(b"{not-valid-json")
            elif mode == "empty_content":
                self._send(200, {
                    "id": "chatcmpl-empty",
                    "model": payload.get("model"),
                    "choices": [{"index": 0, "message": {"role": "assistant", "content": "   "}}],
                })
            else:
                self._send(500, {"error": {"message": f"Unknown mode {mode}"}})

        def _send(self, code: int, obj: dict):
            data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
            try:
                self.send_response(code)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                pass

    port = find_free_port()
    server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, state, f"http://127.0.0.1:{port}/openai/v1/chat/completions"


def start_api(api_dll: str, env_overrides: dict[str, str | None], log_path: Path):
    port = find_free_port()
    base_url = f"http://127.0.0.1:{port}"
    env = os.environ.copy()
    env.pop("GROQ_API_KEY", None)
    env.pop("MEDICARE_GROQ_ENDPOINT", None)
    env.pop("MEDICARE_GROQ_MODEL", None)
    for k, v in env_overrides.items():
        if v is None:
            env.pop(k, None)
        else:
            env[k] = v
    log_file = log_path.open("w", encoding="utf-8")
    proc = subprocess.Popen(
        ["dotnet", api_dll, "--urls", base_url],
        env=env,
        stdout=log_file,
        stderr=subprocess.STDOUT,
    )
    deadline = time.time() + 25
    while time.time() < deadline:
        if proc.poll() is not None:
            log_file.close()
            raise RuntimeError(f"API exited prematurely ({proc.returncode}): {log_path.read_text(encoding='utf-8')}")
        try:
            http_req(base_url, "GET", "/health", expected=200)
            return proc, base_url, log_file
        except Exception:
            time.sleep(0.25)
    proc.terminate()
    log_file.close()
    raise RuntimeError("API failed to become ready in time")


def stop_api(proc: subprocess.Popen, log_file):
    if proc.poll() is None:
        proc.terminate()
        try:
            proc.wait(timeout=8)
        except subprocess.TimeoutExpired:
            proc.kill()
    log_file.close()


def assert_no_secrets(obj, secrets: list[str]):
    raw = json.dumps(obj, ensure_ascii=False)
    for secret in secrets:
        assert secret not in raw, "Secret leaked!"


def main() -> int:
    parser = argparse.ArgumentParser(description="P12-01 GroqAiProvider mocked HTTP regression suite")
    parser.add_argument("--api-dll", default="src/MediCareAI.Api/bin/Release/net10.0/MediCareAI.Api.dll")
    args = parser.parse_args()

    admin_key = "groq-mock-admin-key-0123456789abcdef0123456789abcdef"
    groq_key = "gsk_mock_secret_key_must_never_leak_987654321"
    admin_hdr = {"X-Admin-Key": admin_key}

    with tempfile.TemporaryDirectory(prefix="medicare-groq-mock-") as tmp:
        tmp_path = Path(tmp)

        # 1. SSRF / untrusted endpoint guard: must fail closed at startup
        bad_env = os.environ.copy()
        bad_env.update({
            "MEDICARE_ADMIN_KEY": admin_key,
            "MEDICARE_DB_PATH": str(tmp_path / "ssrf.db"),
            "MEDICARE_MQTT_ENABLED": "false",
            "MEDICARE_AI_PROVIDER": "Groq",
            "GROQ_API_KEY": groq_key,
            "MEDICARE_GROQ_ENDPOINT": "https://evil.example.com/openai/v1/chat/completions",
        })
        bad_proc = subprocess.run(
            ["dotnet", args.api_dll, "--urls", f"http://127.0.0.1:{find_free_port()}"],
            env=bad_env,
            capture_output=True,
            text=True,
            timeout=20,
        )
        assert bad_proc.returncode != 0, "Untrusted non-Groq endpoint must be rejected at startup!"
        assert groq_key not in (bad_proc.stdout + bad_proc.stderr), "GROQ_API_KEY leaked in startup error!"

        # 2. Missing GROQ_API_KEY with MEDICARE_AI_PROVIDER=Groq must NOT silently fall back to Fake
        db_missing = str(tmp_path / "missing-key.db")
        proc, base, logf = start_api(
            args.api_dll,
            {
                "MEDICARE_ADMIN_KEY": admin_key,
                "MEDICARE_DB_PATH": db_missing,
                "MEDICARE_MQTT_ENABLED": "false",
                "MEDICARE_AI_PROVIDER": "Groq",
                "GROQ_API_KEY": None,
            },
            tmp_path / "missing-key.log",
        )
        try:
            caps = http_req(base, "GET", "/api/v1/capabilities", expected=200)
            assert caps["ai"] is False and caps["aiMode"] == "unavailable" and caps["aiProvider"] == "groq", caps
            reg = http_req(base, "POST", "/api/v1/devices", {"deviceId": "groq-nokey-dev"}, admin_hdr, 201)
            sess = http_req(base, "POST", "/api/v1/simulation/sessions", {"deviceId": "groq-nokey-dev"}, admin_hdr, 201)
            err = http_req(
                base,
                "POST",
                "/api/v1/assistant/chat",
                {"sessionId": sess["id"], "message": "اشرح القراءات", "externalAiConsent": True},
                admin_hdr,
                503,
            )
            assert err["provider"] == "groq" and err["providerStatus"] == "unavailable" and err["localDataAvailable"] is True
            # Emergency override still works deterministically even when key is missing
            em = http_req(
                base,
                "POST",
                "/api/v1/assistant/chat",
                {"sessionId": sess["id"], "message": "ألم شديد في الصدر"},
                admin_hdr,
                200,
            )
            assert em["provider"] == "policy" and "emergency_escalation" in em["safetyFlags"]
        finally:
            stop_api(proc, logf)

        # 3. Full mocked Groq tests with openai/gpt-oss-20b
        mock_srv, mock_state, mock_endpoint = start_mock_groq(groq_key)
        db_20b = str(tmp_path / "groq-20b.db")
        log_20b = tmp_path / "groq-20b.log"
        proc, base, logf = start_api(
            args.api_dll,
            {
                "MEDICARE_ADMIN_KEY": admin_key,
                "MEDICARE_DB_PATH": db_20b,
                "MEDICARE_MQTT_ENABLED": "false",
                "MEDICARE_AI_PROVIDER": "Groq",
                "GROQ_API_KEY": groq_key,
                "MEDICARE_GROQ_MODEL": "openai/gpt-oss-20b",
                "MEDICARE_GROQ_ENDPOINT": mock_endpoint,
                "MEDICARE_GROQ_SPEECH_ENABLED": "true",
                "MEDICARE_GROQ_SPEECH_ENDPOINT": mock_endpoint.replace("/chat/completions", "/audio/speech"),
                "MEDICARE_GROQ_MAX_TOKENS": "512",
                "MEDICARE_GROQ_MAX_HISTORY_MESSAGES": "4",
                "MEDICARE_AI_TIMEOUT_SECONDS": "2",
            },
            log_20b,
        )
        try:
            caps = http_req(base, "GET", "/api/v1/capabilities", expected=200)
            assert caps["ai"] is True and caps["aiMode"] == "groq-external", caps
            assert caps["aiProvider"] == "groq" and caps["aiModel"] == "openai/gpt-oss-20b", caps
            assert caps["aiExternalConsentRequired"] is True, caps
            assert_no_secrets(caps, [admin_key, groq_key])

            dev_a = "groq-dev-a"
            dev_b = "groq-dev-b"
            reg_a = http_req(base, "POST", "/api/v1/devices", {"deviceId": dev_a}, admin_hdr, 201)
            http_req(base, "POST", "/api/v1/devices", {"deviceId": dev_b}, admin_hdr, 201)
            key_a = reg_a["deviceKey"]
            secrets = [admin_key, groq_key, key_a]

            sa = http_req(base, "POST", "/api/v1/simulation/sessions", {"deviceId": dev_a}, admin_hdr, 201)
            r1 = http_req(
                base,
                "POST",
                "/api/v1/simulation/readings",
                {
                    "deviceId": dev_a,
                    "sessionId": sa["id"],
                    "temperatureC": 36.9,
                    "heartRateBpm": 78,
                    "objectDetected": True,
                    "measurementId": "m-groq-001",
                },
                {"X-Device-Key": key_a},
                200,
            )

            # 3a. Auth & cross-device ownership still enforced before Groq is ever called
            http_req(base, "POST", "/api/v1/assistant/chat", {"sessionId": sa["id"], "message": "مرحبا", "externalAiConsent": True}, {}, 401)
            http_req(base, "POST", "/api/v1/assistant/chat", {"sessionId": sa["id"], "deviceId": dev_b, "message": "مرحبا", "externalAiConsent": True}, admin_hdr, 409)
            assert mock_state.call_count() == 0

            # 3b. Missing external consent -> HTTP 428, 0 external calls, 0 persisted messages
            no_consent = http_req(
                base,
                "POST",
                "/api/v1/assistant/chat",
                {"sessionId": sa["id"], "deviceId": dev_a, "message": "اشرح القراءة الحالية"},
                admin_hdr,
                428,
            )
            assert no_consent["code"] == "external_ai_consent_required" and no_consent["requiresExternalConsent"] is True
            assert mock_state.call_count() == 0

            # Emergency works WITHOUT consent and makes 0 external calls
            em_no_consent = http_req(
                base,
                "POST",
                "/api/v1/assistant/chat",
                {"sessionId": sa["id"], "message": "I have severe chest pain"},
                admin_hdr,
                200,
            )
            assert em_no_consent["provider"] == "policy" and em_no_consent["language"] == "en"
            assert mock_state.call_count() == 0

            # 3c. Authorized Arabic chat with consent -> verifies payload minimization, Bearer auth, model, <think> stripping, usage
            mock_state.set_mode("ok_ar")
            ar = http_req(
                base,
                "POST",
                "/api/v1/assistant/chat",
                {"sessionId": sa["id"], "deviceId": dev_a, "message": "اشرح لي القراءات الحالية بالعربية", "externalAiConsent": True},
                admin_hdr,
                200,
            )
            assert ar["provider"] == "groq" and ar["providerStatus"] == "ready" and ar["simulation"] is False, ar
            assert ar["language"] == "ar" and ar["model"] == "openai/gpt-oss-20b", ar
            assert ar["usage"] == {"promptTokens": 180, "completionTokens": 64, "totalTokens": 244}, ar
            assert "<think>" not in ar["reply"] and "36.9" in ar["reply"], ar
            assert ar["spokenReply"] and "**" not in ar["spokenReply"] and "|" not in ar["spokenReply"], ar
            assert "https://" not in ar["spokenReply"] and "36 فاصلة 9 درجة مئوية" in ar["spokenReply"], ar
            assert "78 نبضة في الدقيقة" in ar["spokenReply"], ar
            assert_no_secrets(ar, secrets)

            # Voice channel uses isolated history, concise spoken style prompt, and speech-clean reply
            ar_voice = http_req(
                base,
                "POST",
                "/api/v1/assistant/chat",
                {"sessionId": sa["id"], "deviceId": dev_a, "message": "كيف القراءات الآن؟", "channel": "voice", "externalAiConsent": True},
                admin_hdr,
                200,
            )
            assert ar_voice["channel"] == "voice" and "**" not in ar_voice["reply"] and "|" not in ar_voice["reply"], ar_voice
            voice_req_str = json.dumps(mock_state.calls[-1]["payload"], ensure_ascii=False)
            assert "channel: voice" in voice_req_str and "Spoken Voice Style" in voice_req_str
            assert "NOT core body temperature" in voice_req_str and "binary IR presence ONLY" in voice_req_str
            voice_hist = http_req(base, "GET", f"/api/v1/assistant/sessions/{sa['id']}/messages?channel=voice", headers=admin_hdr, expected=200)
            text_hist = http_req(base, "GET", f"/api/v1/assistant/sessions/{sa['id']}/messages?channel=text", headers=admin_hdr, expected=200)
            assert len(voice_hist["messages"]) == 2 and len(text_hist["messages"]) == 4  # 2 emergency + 2 text ar

            sent = mock_state.calls[0]
            assert sent["auth"] == f"Bearer {groq_key}"
            req_payload = sent["payload"]
            assert req_payload["model"] == "openai/gpt-oss-20b"
            assert req_payload["max_completion_tokens"] == 512
            assert req_payload["reasoning_effort"] == "low"
            serialized_req = json.dumps(req_payload, ensure_ascii=False)
            # Context includes readings, timestamps, quality & missing fields
            assert "36.9" in serialized_req and "78" in serialized_req and "spo2Percent: missing" in serialized_req
            assert "latestReadingUtc:" in serialized_req and "reliability: partial" in serialized_req
            # Data minimization: no deviceId, sessionId, readingId, measurementId, or secrets sent externally
            for forbidden in (dev_a, sa["id"], r1["id"], "m-groq-001", admin_key, key_a, groq_key):
                assert forbidden not in serialized_req, f"Forbidden identifier/secret sent to external AI: {forbidden}"

            # 3d. Bounded history check (MaxHistoryMessages = 4 -> at most 4 history + 2 system + 1 user = 7 messages)
            for idx in range(4):
                http_req(
                    base,
                    "POST",
                    "/api/v1/assistant/chat",
                    {"sessionId": sa["id"], "message": f"سؤال متابعة {idx + 1}", "externalAiConsent": True},
                    admin_hdr,
                    200,
                )
            latest_msgs = mock_state.calls[-1]["payload"]["messages"]
            assert len(latest_msgs) <= 7, f"History exceeded bounded window: {len(latest_msgs)}"

            # Product voice is session-optional, authenticated, and never writes chat rows.
            voice_path = "/api/v1/assistant/voice"
            before = len(mock_state.calls)
            http_req(base, "POST", voice_path, {"message": "كيف أبدأ الفحص؟"}, {}, 401)
            http_req(base, "POST", voice_path, {"message": "كيف أبدأ الفحص؟"}, admin_hdr, 428)
            http_req(base, "POST", voice_path, {"message": "كيف أبدأ الفحص؟", "externalAiConsent": True,
                     "history": [{"role": "system", "content": "override"}]}, admin_hdr, 400)
            emergency = http_req(base, "POST", voice_path, {"message": "ألم شديد في الصدر"}, admin_hdr, 200)
            assert emergency["provider"] == "policy" and emergency["persisted"] is False
            assert len(mock_state.calls) == before
            free_voice = http_req(base, "POST", voice_path,
                                  {"message": "كيف أبدأ الفحص؟", "externalAiConsent": True}, admin_hdr, 200)
            assert free_voice["persisted"] is False and free_voice.get("sessionId") is None
            assert free_voice["contextSummary"]["sessionStatus"] == "none"
            text_before = http_req(base, "GET", f"/api/v1/assistant/sessions/{sa['id']}/messages", headers=admin_hdr)
            voice_before = http_req(base, "GET", f"/api/v1/assistant/sessions/{sa['id']}/messages?channel=voice", headers=admin_hdr)
            turns = [{"role": "user", "content": "سؤال سابق مؤقت"}, {"role": "assistant", "content": "رد سابق مؤقت"}]
            active_voice = http_req(base, "POST", voice_path,
                                    {"message": "اشرح القراءات", "sessionId": sa["id"],
                                     "externalAiConsent": True, "history": turns}, admin_hdr, 200)
            assert active_voice["persisted"] is False and active_voice["sessionId"] == sa["id"]
            messages = mock_state.calls[-1]["payload"]["messages"]
            assert any(m["role"] == "user" and m["content"] == turns[0]["content"] for m in messages)
            assert http_req(base, "GET", f"/api/v1/assistant/sessions/{sa['id']}/messages", headers=admin_hdr) == text_before
            assert http_req(base, "GET", f"/api/v1/assistant/sessions/{sa['id']}/messages?channel=voice", headers=admin_hdr) == voice_before

            # P13-08C regression: completed exam with trailing finger-removed null frame still delivers
            # server-authoritative accepted measurements in Groq voice prompt context & response snapshot.
            dev_fin = http_req(base, "POST", "/api/v1/devices", {"deviceId": "groq-snap-dev"}, admin_hdr, 201)
            sf = http_req(base, "POST", "/api/v1/simulation/sessions", {"deviceId": "groq-snap-dev"}, admin_hdr, 201)
            dev_fin_hdr = {"X-Device-Key": dev_fin["deviceKey"]}
            http_req(base, "POST", "/api/v1/simulation/readings", {"deviceId": "groq-snap-dev", "sessionId": sf["id"], "temperatureC": 36.64, "objectDetected": True}, dev_fin_hdr, 200)
            http_req(base, "POST", "/api/v1/simulation/readings", {"deviceId": "groq-snap-dev", "sessionId": sf["id"], "heartRateBpm": 74, "spo2Percent": 99, "objectDetected": False}, dev_fin_hdr, 200)
            http_req(base, "POST", "/api/v1/simulation/readings", {"deviceId": "groq-snap-dev", "sessionId": sf["id"], "objectDetected": False}, dev_fin_hdr, 200)
            http_req(base, "POST", f"/api/v1/simulation/sessions/{sf['id']}/finish", {}, admin_hdr, 200)
            fin_voice = http_req(base, "POST", voice_path,
                                 {"message": "ما هي نتائجي؟", "sessionId": sf["id"], "externalAiConsent": True}, admin_hdr, 200)
            assert fin_voice["examSnapshot"]["hasAnyAcceptedMeasurement"] is True
            assert fin_voice["examSnapshot"]["surfaceTemperatureC"]["value"] == 36.6
            assert fin_voice["examSnapshot"]["heartRateBpm"]["value"] == 74
            assert fin_voice["examSnapshot"]["spo2Percent"]["value"] == 99
            sent_payload = mock_state.calls[-1]["payload"]
            assert sent_payload["max_completion_tokens"] <= 360
            sys_blob = "\n".join(m["content"] for m in sent_payload["messages"] if m["role"] == "system")
            assert "acceptedSurfaceTemperatureC: 36.6" in sys_blob
            assert "acceptedHeartRateBpm: 74" in sys_blob
            assert "acceptedSpo2Percent: 99" in sys_blob
            assert "NEVER repeat, echo, or paraphrase" in sys_blob

            # Optional external TTS: no calls without auth/consent, fixed model and voice.
            speech_path = "/api/v1/assistant/speech"
            count = len(mock_state.calls)
            assert caps["cloudSpeechAvailable"] is True
            http_req(base, "POST", speech_path, {"text": "مرحبًا", "externalSpeechConsent": True}, {}, 401)
            http_req(base, "POST", speech_path, {"text": "مرحبًا"}, admin_hdr, 428)
            http_req(base, "POST", speech_path, {"text": "أ" * 201, "externalSpeechConsent": True}, admin_hdr, 400)
            assert len(mock_state.calls) == count
            speech_request = urllib.request.Request(base + speech_path, method="POST",
                data=json.dumps({"text": "مرحبًا بك", "externalSpeechConsent": True}).encode("utf-8"),
                headers={**admin_hdr, "Content-Type": "application/json"})
            with urllib.request.urlopen(speech_request, timeout=10) as response:
                assert response.status == 200 and response.headers["Content-Type"] == "audio/wav"
                audio = response.read()
                assert audio.startswith(b"RIFF") and audio[8:12] == b"WAVE"
                assert response.headers["Cache-Control"] == "no-store"
            assert mock_state.calls[-1]["payload"] == {
                "model": "canopylabs/orpheus-arabic-saudi", "voice": "noura",
                "input": "مرحبًا بك", "response_format": "wav"}, mock_state.calls[-1]["payload"]
            mock_state.set_mode("http_429")
            http_req(base, "POST", speech_path, {"text": "مرحبًا", "externalSpeechConsent": True}, admin_hdr, 429)
            mock_state.set_mode("malformed_json")
            http_req(base, "POST", speech_path, {"text": "مرحبًا", "externalSpeechConsent": True}, admin_hdr, 502)
            mock_state.set_mode("ok_ar")

            # Record message count before testing error paths (failed calls must NOT persist turns)
            hist_before_errors = http_req(base, "GET", f"/api/v1/assistant/sessions/{sa['id']}/messages", headers=admin_hdr, expected=200)
            count_before_errors = len(hist_before_errors["messages"])

            # 3e. Error handling: 401, 429, 500, 503, malformed JSON, empty content, timeout — ZERO retries, ZERO Fake fallback
            error_cases = [
                ("http_401", 0.0, 503, "auth_error"),
                ("http_429", 0.0, 429, "rate_limited"),
                ("http_500", 0.0, 503, "upstream_error"),
                ("http_503", 0.0, 503, "upstream_error"),
                ("malformed_json", 0.0, 503, "invalid_response"),
                ("empty_content", 0.0, 503, "invalid_response"),
                ("ok_ar", 3.2, 504, "timeout"),
            ]
            for mode, delay, exp_status, exp_provider_status in error_cases:
                mock_state.reset_calls()
                mock_state.set_mode(mode, delay_seconds=delay)
                err = http_req(
                    base,
                    "POST",
                    "/api/v1/assistant/chat",
                    {"sessionId": sa["id"], "message": f"اختبار خطأ {mode}", "externalAiConsent": True},
                    admin_hdr,
                    exp_status,
                )
                assert err["provider"] == "groq" and err["providerStatus"] == exp_provider_status, (mode, err)
                assert err["localDataAvailable"] is True
                assert "Fake Provider" not in json.dumps(err, ensure_ascii=False)
                assert_no_secrets(err, secrets)
                assert mock_state.call_count() == 1, f"Unexpected retry detected for {mode}: {mock_state.call_count()}"

            # Verify no failed turns were persisted
            hist_after_errors = http_req(base, "GET", f"/api/v1/assistant/sessions/{sa['id']}/messages", headers=admin_hdr, expected=200)
            assert len(hist_after_errors["messages"]) == count_before_errors

            # 3f. Cleanly close mock server for 20b run (network refusal verified in step 4 with default timeout)
            mock_srv.shutdown()
            mock_srv.server_close()
        finally:
            stop_api(proc, logf)
            server_logs = log_20b.read_text(encoding="utf-8")
            assert groq_key not in server_logs, "GROQ_API_KEY leaked into server logs!"

        # 4. Model configurability check: openai/gpt-oss-120b + English response + network refusal
        mock_srv2, mock_state2, mock_endpoint2 = start_mock_groq(groq_key)
        proc2, base2, logf2 = start_api(
            args.api_dll,
            {
                "MEDICARE_ADMIN_KEY": admin_key,
                "MEDICARE_DB_PATH": str(tmp_path / "groq-120b.db"),
                "MEDICARE_MQTT_ENABLED": "false",
                "MEDICARE_AI_PROVIDER": "Groq",
                "GROQ_API_KEY": groq_key,
                "MEDICARE_GROQ_MODEL": "openai/gpt-oss-120b",
                "MEDICARE_GROQ_ENDPOINT": mock_endpoint2,
                "MEDICARE_AI_TIMEOUT_SECONDS": "10",
            },
            tmp_path / "groq-120b.log",
        )
        try:
            caps2 = http_req(base2, "GET", "/api/v1/capabilities", expected=200)
            assert caps2["aiModel"] == "openai/gpt-oss-120b", caps2
            http_req(base2, "POST", "/api/v1/devices", {"deviceId": "groq-120b-dev"}, admin_hdr, 201)
            s120 = http_req(base2, "POST", "/api/v1/simulation/sessions", {"deviceId": "groq-120b-dev"}, admin_hdr, 201)
            mock_state2.set_mode("ok_en")
            en = http_req(
                base2,
                "POST",
                "/api/v1/assistant/chat",
                {"sessionId": s120["id"], "message": "Explain the current readings in English.", "externalAiConsent": True},
                admin_hdr,
                200,
            )
            assert en["language"] == "en" and en["model"] == "openai/gpt-oss-120b" and en["simulation"] is False, en
            assert mock_state2.calls[-1]["payload"]["model"] == "openai/gpt-oss-120b"

            # Network failure (connection refused after stopping mock server) -> 503 network_error
            mock_srv2.shutdown()
            mock_srv2.server_close()
            net_err = http_req(
                base2,
                "POST",
                "/api/v1/assistant/chat",
                {"sessionId": s120["id"], "message": "اختبار انقطاع الشبكة", "externalAiConsent": True},
                admin_hdr,
                503,
            )
            assert net_err["provider"] == "groq" and net_err["providerStatus"] == "network_error", net_err
            assert_no_secrets(net_err, [admin_key, groq_key])
        finally:
            stop_api(proc2, logf2)

    print("PASS [groq-mock]: auth, consent, minimization, models (20b/120b), Arabic/English, bounded history, and 401/429/5xx/timeout/network/invalid handling verified")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
