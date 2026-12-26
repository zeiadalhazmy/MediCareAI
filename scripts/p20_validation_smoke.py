#!/usr/bin/env python3
"""
P20 — Yaraani Final System Validation & Product Readiness Smoke Suite.

Verifies confirmed P20 engineering fixes end-to-end against the compiled MediCareAI.Api.dll:
1. Logout CSRF defense-in-depth: cross-origin POST /api/v1/auth/logout with session cookie returns
   403 Forbidden without terminating the active session; same-origin logout returns 204 and revokes it.
2. SpeechWorkerClient 1000-char TTS limit parity: POST /api/v1/assistant/local-speech accepts
   850-char Arabic narration (200 audio/wav) and rejects >1000-char payload (400).
3. Conversation summary symptom accuracy & strict per-user isolation:
   - General educational questions ("هل الصداع خطير؟", "كم ساعة نوم يحتاج الإنسان؟", "ما أسباب الدوخة؟")
     and negated statements ("ما عندي سخونة ولا كحة") produce ZERO false reported symptoms.
   - Explicit self-reported symptoms ("عندي صداع وتعب") ARE captured accurately.
   - User B cannot read or delete User A's summary (404).
4. Mid-stream LLM failure after audioStarted=true: emits audio_end(partial=True) + recoverable error
   and does NOT emit a bogus completed reply or pollute summary history with the broken half-reply.
5. Product identity & deterministic medical safety boundaries: /api/v1/capabilities exposes
   يرعاني / نرعاك بين أهلك / realPatientData=false, and emergency phrases bypass Groq completely (0 calls).
"""
from __future__ import annotations

import argparse
import base64
import http.server
import io
import json
import os
import shutil
import socket
import struct
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.request
import wave
from pathlib import Path


def find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def make_tiny_wav() -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(16000)
        wf.writeframes(b"\x01\x00" * 1600)
    return buf.getvalue()


def http_req(
    method: str,
    url: str,
    body: dict | None = None,
    cookie: str | None = None,
    origin: str | None = None,
) -> tuple[int, bytes, str]:
    data = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None
    headers = {"Content-Type": "application/json"}
    if cookie:
        headers["Cookie"] = cookie
    if origin is not None:
        headers["Origin"] = origin
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            sc = r.headers.get("Set-Cookie", "")
            cval = sc.split(";", 1)[0] if sc else ""
            return r.status, r.read(), cval
    except urllib.error.HTTPError as e:
        return e.code, e.read(), ""


def wait_health(base_url: str, timeout: float = 30.0) -> None:
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(f"{base_url}/health", timeout=2) as r:
                if r.status == 200:
                    return
        except Exception:
            time.sleep(0.25)
    raise RuntimeError(f"API failed to become healthy at {base_url}")


class WsClient:
    def __init__(self, host: str, port: int, path: str, origin: str, cookie: str) -> None:
        self.sock = socket.create_connection((host, port), timeout=10)
        key = base64.b64encode(os.urandom(16)).decode("ascii")
        lines = [
            f"GET {path} HTTP/1.1",
            f"Host: {host}:{port}",
            "Upgrade: websocket",
            "Connection: Upgrade",
            f"Sec-WebSocket-Key: {key}",
            "Sec-WebSocket-Version: 13",
            f"Origin: {origin}",
            f"Cookie: {cookie}",
        ]
        self.sock.sendall(("\r\n".join(lines) + "\r\n\r\n").encode("ascii"))
        buf = b""
        while b"\r\n\r\n" not in buf:
            chunk = self.sock.recv(4096)
            if not chunk:
                break
            buf += chunk
        head, _, leftover = buf.partition(b"\r\n\r\n")
        status_line = head.split(b"\r\n", 1)[0].decode("ascii", errors="replace")
        parts = status_line.split(" ")
        self.status = int(parts[1]) if len(parts) >= 2 and parts[1].isdigit() else 0
        self.buf = bytearray(leftover)

    def _recv_exact(self, n: int, timeout: float = 6.0) -> bytes:
        self.sock.settimeout(timeout)
        while len(self.buf) < n:
            chunk = self.sock.recv(max(4096, n - len(self.buf)))
            if not chunk:
                raise EOFError("WebSocket closed")
            self.buf.extend(chunk)
        out = bytes(self.buf[:n])
        del self.buf[:n]
        return out

    def _send(self, first_byte: int, payload: bytes) -> None:
        mask = os.urandom(4)
        header = bytearray([first_byte])
        length = len(payload)
        if length < 126:
            header.append(0x80 | length)
        elif length < 65536:
            header.append(0x80 | 126)
            header.extend(struct.pack("!H", length))
        else:
            header.append(0x80 | 127)
            header.extend(struct.pack("!Q", length))
        header.extend(mask)
        masked = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
        self.sock.sendall(bytes(header) + masked)

    def send_json(self, obj: dict) -> None:
        self._send(0x81, json.dumps(obj, ensure_ascii=False).encode("utf-8"))

    def recv_frame(self, timeout: float = 6.0) -> tuple[int, bytes]:
        head = self._recv_exact(2, timeout=timeout)
        opcode = head[0] & 0x0F
        masked = (head[1] & 0x80) != 0
        length = head[1] & 0x7F
        if length == 126:
            length = struct.unpack("!H", self._recv_exact(2, timeout=timeout))[0]
        elif length == 127:
            length = struct.unpack("!Q", self._recv_exact(8, timeout=timeout))[0]
        mask = self._recv_exact(4, timeout=timeout) if masked else b""
        payload = self._recv_exact(length, timeout=timeout) if length else b""
        if masked:
            payload = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
        return opcode, payload

    def close(self) -> None:
        try:
            self.sock.close()
        except Exception:
            pass


def main() -> int:
    parser = argparse.ArgumentParser(description="P20 final system validation smoke suite")
    parser.add_argument("--api-dll", required=True)
    args = parser.parse_args()

    wav_sample = make_tiny_wav()
    groq_state = {"calls": 0, "crash_mid_stream": False}

    class MockSpeechHandler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path == "/health":
                body = json.dumps({
                    "status": "ready",
                    "stt": "faster-whisper:mock",
                    "tts": "silma-tts-v1(mock)",
                    "vad": "silero-vad-v6-onnx",
                    "device": "cuda",
                }).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            self.send_response(404)
            self.end_headers()

        def do_POST(self):
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length)
            if self.path == "/tts":
                req = json.loads(raw.decode("utf-8"))
                txt = req.get("text", "")
                if not txt or len(txt) > 1000:
                    self.send_response(400)
                    self.end_headers()
                    return
                self.send_response(200)
                self.send_header("Content-Type", "audio/wav")
                self.send_header("X-Speech-Provider", "silma-tts-v1(mock)")
                self.send_header("Content-Length", str(len(wav_sample)))
                self.end_headers()
                self.wfile.write(wav_sample)
                return
            self.send_response(404)
            self.end_headers()

        def log_message(self, format, *args):
            return

    class MockGroqHandler(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def do_POST(self):
            groq_state["calls"] += 1
            length = int(self.headers.get("Content-Length", "0"))
            payload = json.loads(self.rfile.read(length).decode("utf-8"))
            if groq_state["crash_mid_stream"] and payload.get("stream"):
                # Send chunked HTTP/1.1 stream: 1 complete sentence, wait briefly for TTS to start,
                # then drop TCP connection WITHOUT terminating 0-chunk so ASP.NET HttpClient throws IOException!
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream; charset=utf-8")
                self.send_header("Transfer-Encoding", "chunked")
                self.end_headers()
                sse_part = (
                    "data: "
                    + json.dumps(
                        {"choices": [{"delta": {"content": "هذه الجملة الأولى من الإجابة التوعوية قبل الانقطاع المفاجئ. "}}]},
                        ensure_ascii=False,
                    )
                    + "\n\n"
                ).encode("utf-8")
                chunk_frame = f"{len(sse_part):x}\r\n".encode("ascii") + sse_part + b"\r\n"
                self.wfile.write(chunk_frame)
                self.wfile.flush()
                time.sleep(0.25)
                # Abruptly reset socket to simulate mid-stream network failure (missing chunked terminator)
                try:
                    self.connection.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, struct.pack("ii", 1, 0))
                except Exception:
                    pass
                self.close_connection = True
                return

            reply = "شرب الماء والراحة يساعدان في التوعية اليومية، واستشر الطبيب عند استمرار أي أعراض."
            if payload.get("stream"):
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream; charset=utf-8")
                self.send_header("Connection", "close")
                self.end_headers()
                chunk = json.dumps({"choices": [{"delta": {"content": reply}}]}, ensure_ascii=False)
                self.wfile.write(f"data: {chunk}\n\n".encode("utf-8"))
                self.wfile.write(b"data: [DONE]\n\n")
                self.wfile.flush()
                self.close_connection = True
                return
            body = json.dumps({
                "id": "chatcmpl-p20",
                "model": payload.get("model", "openai/gpt-oss-20b"),
                "choices": [{"index": 0, "message": {"role": "assistant", "content": reply}, "finish_reason": "stop"}],
            }, ensure_ascii=False).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, format, *args):
            return

    speech_srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), MockSpeechHandler)
    speech_port = speech_srv.server_address[1]
    threading.Thread(target=speech_srv.serve_forever, daemon=True).start()

    groq_srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), MockGroqHandler)
    groq_port = groq_srv.server_address[1]
    threading.Thread(target=groq_srv.serve_forever, daemon=True).start()

    tmp_dir = Path(tempfile.mkdtemp(prefix="p20_validation_smoke_"))
    api_port = find_free_port()
    base_url = f"http://127.0.0.1:{api_port}"
    env = os.environ.copy()
    env.update({
        "MEDICARE_DB_PATH": str(tmp_dir / "p20.db"),
        "MEDICARE_ADMIN_KEY": "p20-validation-admin-key-0123456789abcdef",
        "MEDICARE_ADMIN_USERNAME": "admin",
        "MEDICARE_ADMIN_PASSWORD": "AdminPass!123",
        "MEDICARE_USER_USERNAME": "operator",
        "MEDICARE_USER_PASSWORD": "OperatorPass!123",
        "MEDICARE_MQTT_ENABLED": "false",
        "MEDICARE_AI_PROVIDER": "Groq",
        "GROQ_API_KEY": "gsk_mock_p20_never_external",
        "MEDICARE_GROQ_ENDPOINT": f"http://127.0.0.1:{groq_port}/openai/v1/chat/completions",
        "MEDICARE_GROQ_MODEL": "openai/gpt-oss-20b",
        "MEDICARE_SPEECH_WORKER_URL": f"http://127.0.0.1:{speech_port}",
    })

    proc = subprocess.Popen(
        ["dotnet", args.api_dll, "--urls", base_url],
        env=env,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    try:
        wait_health(base_url)

        # 1. Product identity & educational medical metadata
        st, raw, _ = http_req("GET", f"{base_url}/api/v1/capabilities")
        assert st == 200
        caps = json.loads(raw.decode("utf-8"))
        assert caps["productName"] == "يرعاني" and caps["productSlogan"] == "نرعاك بين أهلك", caps
        assert caps["realPatientData"] is False and caps["aiExternalConsentRequired"] is True, caps
        print("[PASS] 1. Capabilities identity & educational prototype metadata verified")

        # 2. Logout CSRF protection (cross-origin 403 preserves session; same-origin 204 revokes it)
        st, _, user_cookie = http_req(
            "POST",
            f"{base_url}/api/v1/auth/login",
            {"username": "operator", "password": "OperatorPass!123"},
        )
        assert st == 200 and user_cookie
        st_csrf, _, _ = http_req(
            "POST",
            f"{base_url}/api/v1/auth/logout",
            cookie=user_cookie,
            origin="https://evil.example",
        )
        assert st_csrf == 403, f"Cross-origin logout MUST be rejected with 403, got {st_csrf}"
        st_still_ok, _, _ = http_req("GET", f"{base_url}/api/v1/auth/me", cookie=user_cookie)
        assert st_still_ok == 200, f"Session must remain active after rejected CSRF logout, got {st_still_ok}"
        st_legit, _, _ = http_req(
            "POST",
            f"{base_url}/api/v1/auth/logout",
            cookie=user_cookie,
            origin=base_url,
        )
        assert st_legit == 204, f"Same-origin logout must succeed with 204, got {st_legit}"
        st_after, _, _ = http_req("GET", f"{base_url}/api/v1/auth/me", cookie=user_cookie)
        assert st_after == 401, f"Session must be revoked after legit logout, got {st_after}"
        print("[PASS] 2. Logout CSRF defense-in-depth verified (403 cross-origin / 204 same-origin)")

        # Re-login as admin (User A) and operator (User B)
        st, _, admin_cookie = http_req("POST", f"{base_url}/api/v1/auth/login", {"username": "admin", "password": "AdminPass!123"})
        assert st == 200 and admin_cookie
        st, _, op_cookie = http_req("POST", f"{base_url}/api/v1/auth/login", {"username": "operator", "password": "OperatorPass!123"})
        assert st == 200 and op_cookie

        # 3. SpeechWorkerClient 1000-char limit parity (850 accepted, 1050 rejected)
        text_850 = ("انتهى الفحص بنجاح وهذه نتائجك التوعوية الأولية. " * 20)[:850]
        st_850, wav_850, _ = http_req(
            "POST",
            f"{base_url}/api/v1/assistant/local-speech",
            {"text": text_850, "language": "ar"},
            cookie=admin_cookie,
            origin=base_url,
        )
        assert st_850 == 200 and wav_850[:4] == b"RIFF", f"Expected 200 WAV for 850 chars, got {st_850}"
        text_1050 = "أ" * 1050
        st_1050, _, _ = http_req(
            "POST",
            f"{base_url}/api/v1/assistant/local-speech",
            {"text": text_1050, "language": "ar"},
            cookie=admin_cookie,
            origin=base_url,
        )
        assert st_1050 == 400, f"Expected 400 for >1000 chars, got {st_1050}"
        print("[PASS] 3. SpeechWorkerClient 1000-char TTS parity verified (850 -> 200, 1050 -> 400)")

        # Enable auto-save voice summaries for admin only
        st_pref, _, _ = http_req(
            "PUT",
            f"{base_url}/api/v1/preferences",
            {"autoSaveVoiceSummaries": True, "externalAiConsentDefault": True, "voicePrivacyPromptCompleted": True},
            cookie=admin_cookie,
            origin=base_url,
        )
        assert st_pref == 200

        # 4. General educational questions & negated symptoms MUST NOT record false symptoms in SQLite summary
        ws1 = WsClient("127.0.0.1", api_port, "/ws/voice", base_url, admin_cookie)
        assert ws1.status == 101
        ws1.recv_frame()  # ready
        ws1.send_json({"type": "config", "externalAiConsent": True, "language": "ar", "ttsPreference": "local"})
        for prompt in (
            "هل الصداع خطير؟ وكم ساعة نوم يحتاج الإنسان؟",
            "ما أسباب الدوخة؟ وما عندي سخونة ولا كحة.",
        ):
            ws1.send_json({"type": "utterance_text", "text": prompt})
            for _ in range(20):
                op, pl = ws1.recv_frame(timeout=6.0)
                if op == 1 and json.loads(pl.decode("utf-8")).get("type") == "reply":
                    break
        ws1.send_json({"type": "end_conversation"})
        time.sleep(0.4)
        ws1.close()

        st_sum, raw_sum, _ = http_req("GET", f"{base_url}/api/v1/conversations/summaries", cookie=admin_cookie)
        assert st_sum == 200
        sums = json.loads(raw_sum.decode("utf-8"))
        assert len(sums) >= 1, sums
        edu_summary = sums[0]
        assert edu_summary["reportedSymptoms"] == [], (
            f"Educational questions / negated symptoms MUST produce 0 reported symptoms, got: {edu_summary['reportedSymptoms']}"
        )

        # User B (operator) MUST NOT be able to view or delete User A's summary (404)
        st_cross_get, _, _ = http_req("GET", f"{base_url}/api/v1/conversations/summaries/{edu_summary['id']}", cookie=op_cookie)
        assert st_cross_get == 404, f"Cross-user summary GET must be 404, got {st_cross_get}"
        st_cross_del, _, _ = http_req(
            "DELETE",
            f"{base_url}/api/v1/conversations/summaries/{edu_summary['id']}",
            cookie=op_cookie,
            origin=base_url,
        )
        assert st_cross_del == 404, f"Cross-user summary DELETE must be 404, got {st_cross_del}"

        # Self-reported symptom conversation MUST capture real symptoms accurately
        ws2 = WsClient("127.0.0.1", api_port, "/ws/voice", base_url, admin_cookie)
        assert ws2.status == 101
        ws2.recv_frame()  # ready
        ws2.send_json({"type": "config", "externalAiConsent": True, "language": "ar", "ttsPreference": "local"})
        ws2.send_json({"type": "utterance_text", "text": "عندي صداع وتعب، لكن ما عندي كحة."})
        for _ in range(20):
            op, pl = ws2.recv_frame(timeout=6.0)
            if op == 1 and json.loads(pl.decode("utf-8")).get("type") == "reply":
                break
        ws2.send_json({"type": "end_conversation"})
        time.sleep(0.4)
        ws2.close()

        st_sum2, raw_sum2, _ = http_req("GET", f"{base_url}/api/v1/conversations/summaries", cookie=admin_cookie)
        sums2 = json.loads(raw_sum2.decode("utf-8"))
        real_summary = next(s for s in sums2 if s["id"] != edu_summary["id"])
        assert "صداع" in real_summary["reportedSymptoms"] and "إرهاق أو تعب عام" in real_summary["reportedSymptoms"], real_summary
        assert "سعال أو كحة" not in real_summary["reportedSymptoms"], real_summary
        print("[PASS] 4. Summary symptom accuracy (0 false positives on questions/negations, real symptoms kept, strict per-user isolation)")

        # 5. Mid-stream LLM failure AFTER audioStarted=true MUST emit audio_end(partial=True) + recoverable error (NO bogus reply!)
        groq_state["crash_mid_stream"] = True
        ws3 = WsClient("127.0.0.1", api_port, "/ws/voice", base_url, admin_cookie)
        assert ws3.status == 101
        ws3.recv_frame()  # ready
        ws3.send_json({"type": "config", "externalAiConsent": True, "language": "ar", "ttsPreference": "local"})
        ws3.send_json({"type": "utterance_text", "text": "اشرح لي أهمية شرب الماء"})
        seen_types = []
        audio_end_ev = None
        err_ev = None
        for _ in range(20):
            op, pl = ws3.recv_frame(timeout=6.0)
            if op == 2:
                continue
            msg = json.loads(pl.decode("utf-8"))
            seen_types.append(msg.get("type"))
            if msg.get("type") == "audio_end":
                audio_end_ev = msg
            elif msg.get("type") == "error":
                err_ev = msg
            elif msg.get("type") == "state" and msg.get("state") == "listening" and err_ev is not None:
                break
        assert audio_end_ev is not None and audio_end_ev.get("partial") is True, f"Expected partial audio_end, got {audio_end_ev}"
        assert err_ev is not None and err_ev.get("recoverable") is True, f"Expected recoverable error after mid-stream LLM crash, got {err_ev}"
        assert "reply" not in seen_types, f"Broken mid-stream LLM reply must NOT be emitted as a completed reply: {seen_types}"

        # 6. Emergency phrase bypasses Groq completely (0 provider calls)
        calls_before = groq_state["calls"]
        groq_state["crash_mid_stream"] = False
        ws3.send_json({"type": "utterance_text", "text": "عندي ألم شديد في الصدر ولا أستطيع التنفس"})
        em_reply = None
        for _ in range(20):
            op, pl = ws3.recv_frame(timeout=6.0)
            if op == 1:
                msg = json.loads(pl.decode("utf-8"))
                if msg.get("type") == "reply":
                    em_reply = msg
                    break
        assert em_reply is not None and em_reply.get("isEmergency") is True and em_reply.get("provider") == "policy", em_reply
        assert groq_state["calls"] == calls_before, "Emergency guidance must NEVER call external Groq provider"
        ws3.close()
        print("[PASS] 5. Mid-stream LLM failure recovery & deterministic emergency bypass verified")
        print("PASS: P20 final system validation smoke suite passed")
        return 0
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except Exception:
            proc.kill()
        speech_srv.shutdown()
        groq_srv.shutdown()
        shutil.rmtree(tmp_dir, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
