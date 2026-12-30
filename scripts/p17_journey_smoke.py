#!/usr/bin/env python3
"""
P17 Yaraani Intelligent Health Journey — Live End-to-End Integration Smoke Test.

Tests the REAL compiled MediCareAI.Api binary over HTTP + Authenticated /ws/voice +
Mock Groq SSE Server + SQLite (isolated temp DB; never touches demo.db):
1. Fresh health conversation starts WITHOUT unrelated historical exam leakage even when an older
   completed exam exists on the selected device.
2. Unstable single-reading exam snapshot reports hasConfirmedStableMeasurement=False and
   stabilityStatus='unconfirmed' (never falsely promoted to confirmed_stable).
3. Symptom conversation ("عندي صداع وأحس بسخونة") -> assistant suggests exam -> exam starts ->
   full-cycle suspend_mic drops PCM, speech_end, AND utterance_text while speak_local TTS works ->
   confirmed stable readings arrive -> exam finishes -> authoritative snapshot reports
   confirmed_stable + exact values -> resume_mic -> post-exam discussion preserves pre-exam
   symptom history AND binds the actual completed exam snapshot!
4. Structured conversation summary persists ONLY when opt-in preference is enabled, links the
   exact finished exam ID + reported symptoms (صداع / سخونة), survives retrieval, and is
   strictly isolated from other users (HTTP 404 for another user).
5. Groq failure (503) & missing measurements degrade gracefully without losing local exam data.
"""
from __future__ import annotations

import argparse
import base64
import http.server
import json
import os
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path


def find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def http_json(
    method: str,
    url: str,
    body: dict | None = None,
    headers: dict | None = None,
    cookie: str | None = None,
) -> tuple[int, dict | list, str]:
    data = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None
    hdrs = {"Content-Type": "application/json", **(headers or {})}
    if cookie:
        hdrs["Cookie"] = cookie
        parts = url.split("/", 3)
        if len(parts) >= 3:
            hdrs.setdefault("Origin", f"{parts[0]}//{parts[2]}")
    req = urllib.request.Request(url, data=data, headers=hdrs, method=method)
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            sc = r.headers.get("Set-Cookie", "")
            cval = sc.split(";", 1)[0] if sc else ""
            raw = r.read().decode("utf-8")
            return r.status, (json.loads(raw) if raw else {}), cval
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8", errors="replace")
        try:
            return exc.code, (json.loads(raw) if raw else {}), ""
        except Exception:
            return exc.code, {"raw": raw}, ""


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

    def _recv_exact(self, n: int, timeout: float = 5.0) -> bytes:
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

    def send_binary(self, payload: bytes) -> None:
        self._send(0x82, payload)

    def recv_json(self, timeout: float = 5.0) -> dict:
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
        if opcode != 1:
            return {"_opcode": opcode, "_len": len(payload)}
        return json.loads(payload.decode("utf-8"))

    def close(self) -> None:
        try:
            self.sock.close()
        except Exception:
            pass


class JourneyMockGroqHandler(http.server.BaseHTTPRequestHandler):
    requests_log: list[dict] = []
    fail_mode: bool = False

    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        payload = json.loads(self.rfile.read(length).decode("utf-8"))
        self.__class__.requests_log.append(payload)

        if self.__class__.fail_mode:
            body = json.dumps({"error": {"message": "upstream overloaded"}}).encode("utf-8")
            self.send_response(503)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return

        msgs = payload.get("messages") or []
        user_msg = msgs[-1].get("content", "") if msgs else ""
        if "صداع" in user_msg:
            reply_text = "أتمنى لك العافية. منذ متى بدأت تشعر بالصداع والسخونة؟ يمكننا أخذ بعض القياسات الأولية. هل ترغب في بدء جلسة فحص؟"
        else:
            reply_text = "بالنظر إلى الصداع والسخونة التي ذكرتها، تظهر قياسات الفحص المثبتة حرارة سطح 36.6 درجة مئوية ونبض 76 نبضة في الدقيقة وأكسجين 98 بالمئة. هل ما زال الصداع مستمرًا الآن؟"

        if payload.get("stream"):
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.end_headers()
            chunk = json.dumps({"choices": [{"delta": {"content": reply_text}}]}, ensure_ascii=False)
            self.wfile.write(f"data: {chunk}\n\n".encode("utf-8"))
            self.wfile.write(b"data: [DONE]\n\n")
            self.wfile.flush()
            return

        body = json.dumps({
            "id": "chatcmpl-p17-mock",
            "model": payload.get("model", "openai/gpt-oss-20b"),
            "choices": [{"index": 0, "message": {"role": "assistant", "content": reply_text}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 140, "completion_tokens": 45, "total_tokens": 185},
        }, ensure_ascii=False).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format, *args):
        return


def main() -> int:
    parser = argparse.ArgumentParser(description="P17 Intelligent Health Journey live integration test")
    parser.add_argument("--api-dll", required=True)
    args = parser.parse_args()

    tmp_dir = Path(tempfile.mkdtemp(prefix="p17_journey_smoke_"))
    db_path = tmp_dir / "p17.db"
    port = find_free_port()
    base_url = f"http://127.0.0.1:{port}"
    admin_key = "p17-journey-admin-key-0123456789abcdef"

    JourneyMockGroqHandler.requests_log.clear()
    JourneyMockGroqHandler.fail_mode = False
    mock_groq = http.server.ThreadingHTTPServer(("127.0.0.1", 0), JourneyMockGroqHandler)
    mock_port = mock_groq.server_address[1]
    threading.Thread(target=mock_groq.serve_forever, daemon=True).start()

    env = os.environ.copy()
    env.update({
        "MEDICARE_DB_PATH": str(db_path),
        "MEDICARE_ADMIN_KEY": admin_key,
        "MEDICARE_ADMIN_USERNAME": "admin",
        "MEDICARE_ADMIN_PASSWORD": "AdminPass!123",
        "MEDICARE_USER_USERNAME": "patient1",
        "MEDICARE_USER_PASSWORD": "PatientPass!123",
        "MEDICARE_MQTT_ENABLED": "false",
        "MEDICARE_AI_PROVIDER": "Groq",
        "GROQ_API_KEY": "gsk_mock_p17_never_external",
        "MEDICARE_GROQ_ENDPOINT": f"http://127.0.0.1:{mock_port}/openai/v1/chat/completions",
        "MEDICARE_GROQ_MODEL": "openai/gpt-oss-20b",
    })

    proc = subprocess.Popen(
        ["dotnet", args.api_dll, "--urls", base_url],
        env=env,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    try:
        wait_health(base_url)
        admin_hdr = {"X-Admin-Key": admin_key}

        # Login as patient1 and admin (for multi-user summary isolation verification)
        st, _, cookie_p1 = http_json("POST", f"{base_url}/api/v1/auth/login", {"username": "patient1", "password": "PatientPass!123"})
        assert st == 200 and cookie_p1
        st, _, cookie_adm = http_json("POST", f"{base_url}/api/v1/auth/login", {"username": "admin", "password": "AdminPass!123"})
        assert st == 200 and cookie_adm

        # Enable opt-in voice conversation summary saving for patient1
        st, prefs, _ = http_json(
            "PUT",
            f"{base_url}/api/v1/preferences",
            {"autoSaveVoiceSummaries": True, "externalAiConsentDefault": True, "voicePrivacyPromptCompleted": True},
            cookie=cookie_p1,
        )
        assert st == 200 and prefs["autoSaveVoiceSummaries"] is True

        # Register device & seed an OLD unconfirmed single-reading historical exam
        st, dev, _ = http_json("POST", f"{base_url}/api/v1/devices", {"deviceId": "esp32-p17-live"}, admin_hdr)
        assert st == 201
        dev_key = dev["deviceKey"]
        st, old_sess, _ = http_json("POST", f"{base_url}/api/v1/simulation/sessions", {"deviceId": "esp32-p17-live"}, cookie=cookie_p1)
        assert st == 201
        # Single unstable temperature reading -> MUST report stabilityStatus='unconfirmed', hasConfirmedStableMeasurement=False
        st, _, _ = http_json(
            "POST",
            f"{base_url}/api/v1/simulation/readings",
            {"deviceId": "esp32-p17-live", "sessionId": old_sess["id"], "measurementId": "old-unstable-1", "temperatureC": 38.9, "objectDetected": True},
            {"X-Device-Key": dev_key},
        )
        assert st in (200, 201)
        st, _, _ = http_json("POST", f"{base_url}/api/v1/simulation/sessions/{old_sess['id']}/finish", {}, cookie=cookie_p1)
        assert st == 200
        st, old_snap, _ = http_json("GET", f"{base_url}/api/v1/simulation/sessions/{old_sess['id']}/snapshot", cookie=cookie_p1)
        assert st == 200
        assert old_snap["hasConfirmedStableMeasurement"] is False, f"Single reading must NOT be confirmed stable: {old_snap}"
        assert old_snap["stabilityStatus"] == "unconfirmed", f"Expected unconfirmed stabilityStatus: {old_snap}"
        assert old_snap["surfaceTemperatureC"]["provenance"] == "single_reading"
        print("[PASS] 1. Single unconfirmed reading explicitly distinguished (stabilityStatus=unconfirmed)")

        # Open authenticated /ws/voice for patient1 -> fresh symptom chat WITHOUT historical sessionId!
        ws = WsClient("127.0.0.1", port, "/ws/voice", base_url, cookie_p1)
        assert ws.status == 101
        ready = ws.recv_json()
        assert ready["type"] == "ready"
        ws.send_json({"type": "config", "sessionId": None, "externalAiConsent": True, "language": "ar"})
        # P17-R01: Negated symptoms ("ما عندي دوخة ولا كحة") alongside real symptoms ("عندي صداع وأحس بسخونة")
        ws.send_json({"type": "utterance_text", "text": "عندي صداع وأحس بسخونة من الصباح، لكن ما عندي دوخة ولا كحة", "sessionId": None})

        # Read frames until reply arrives
        seen_reply_1 = None
        for _ in range(10):
            msg = ws.recv_json(timeout=6.0)
            if msg.get("type") == "reply":
                seen_reply_1 = msg
                break
        assert seen_reply_1 is not None, "Expected reply to symptom conversation"
        assert seen_reply_1.get("examSnapshot") is None, "Fresh health chat MUST NOT leak unrelated historical exam!"
        assert "هل ترغب في بدء جلسة فحص" in seen_reply_1["reply"]
        first_prompt = json.dumps(JourneyMockGroqHandler.requests_log[0], ensure_ascii=False)
        assert "No examination session is attached" in first_prompt, "Groq prompt must show no exam attached for fresh chat"
        assert "38.9" not in first_prompt, "Unrelated historical reading (38.9) leaked into fresh symptom chat!"
        print("[PASS] 2. Fresh symptom conversation stayed isolated from unrelated historical exam")

        # User accepts exam -> client suspends mic BEFORE exam start -> starts real session -> readings arrive -> finishes
        ws.send_json({"type": "suspend_mic", "reason": "exam_measurement"})
        # Noise PCM + speech_end + late utterance_text MUST all be ignored while mic is suspended!
        ws.send_binary(b"\x10\x20" * 3000)
        ws.send_json({"type": "speech_end"})
        ws.send_json({"type": "utterance_text", "text": "كلام متأخر أثناء الفحص لا يجوز معالجته"})
        calls_before_exam = len(JourneyMockGroqHandler.requests_log)
        # speak_local guidance MUST still succeed during suspend_mic (draining any trailing metrics/audio_stop from turn 1)
        ws.send_json({"type": "speak_local", "text": "بالتأكيد، لنبدأ الفحص. سأرشدك خطوة بخطوة.", "allowGroq": False})
        got_speaking = False
        got_fallback = False
        for _ in range(8):
            m = ws.recv_json(timeout=4.0)
            assert m.get("type") not in ("transcribing", "reply"), f"Suspended input leaked into conversation: {m}"
            if m.get("type") == "state":
                assert m.get("state") != "thinking", f"Suspended utterance_text entered thinking: {m}"
                if m.get("state") == "speaking":
                    got_speaking = True
            elif m.get("type") == "tts_fallback":
                got_fallback = True
                break
        assert got_speaking and got_fallback, "Expected speak_local speaking + tts_fallback during suspend_mic"
        assert len(JourneyMockGroqHandler.requests_log) == calls_before_exam, "Suspended utterance_text triggered Groq!"
        print("[PASS] 3. Full-cycle suspend_mic blocked PCM/speech_end/utterance_text while keeping speak_local alive")

        # Run actual confirmed-stable exam session
        st, exam_sess, _ = http_json("POST", f"{base_url}/api/v1/simulation/sessions", {"deviceId": "esp32-p17-live"}, cookie=cookie_p1)
        assert st == 201
        exam_id = exam_sess["id"]
        confirmed_readings = [
            {"deviceId": "esp32-p17-live", "sessionId": exam_id, "measurementId": "p17-r1", "temperatureC": 36.6, "objectDetected": True},
            {"deviceId": "esp32-p17-live", "sessionId": exam_id, "measurementId": "p17-r2", "temperatureC": 36.6, "objectDetected": True},
            {"deviceId": "esp32-p17-live", "sessionId": exam_id, "measurementId": "p17-r3", "heartRateBpm": 76, "spo2Percent": 98, "objectDetected": False},
            {"deviceId": "esp32-p17-live", "sessionId": exam_id, "measurementId": "p17-r4", "heartRateBpm": 76, "spo2Percent": 98, "objectDetected": False},
            {"deviceId": "esp32-p17-live", "sessionId": exam_id, "measurementId": "p17-r5", "weightKg": 60.2, "weightStable": True, "weightSource": "ble_scale_if_fff0"},
        ]
        for r in confirmed_readings:
            st, _, _ = http_json("POST", f"{base_url}/api/v1/simulation/readings", r, {"X-Device-Key": dev_key})
            assert st in (200, 201)
        st, ended, _ = http_json("POST", f"{base_url}/api/v1/simulation/sessions/{exam_id}/finish", {}, cookie=cookie_p1)
        assert st == 200 and ended["status"] == "completed"
        st, final_snap, _ = http_json("GET", f"{base_url}/api/v1/simulation/sessions/{exam_id}/snapshot", cookie=cookie_p1)
        assert st == 200
        assert final_snap["hasConfirmedStableMeasurement"] is True
        assert final_snap["stabilityStatus"] == "confirmed_stable"
        assert set(final_snap["confirmedFields"]) == {"temperatureC", "heartRateBpm", "spo2Percent", "weightKg"}
        assert final_snap["surfaceTemperatureC"]["value"] == 36.6
        assert final_snap["heartRateBpm"]["value"] == 76
        assert final_snap["spo2Percent"]["value"] == 98
        assert final_snap["weightKg"]["value"] == 60.2
        print("[PASS] 4. Confirmed-stable full exam snapshot verified on server (36.6°C, 76 bpm, 98%, 60.2 kg)")

        # Resume mic after result narration -> post-exam follow-up preserves pre-exam symptoms + links actual exam!
        ws.send_json({"type": "config", "sessionId": exam_id, "linkExamId": exam_id, "externalAiConsent": True})
        ws.send_json({"type": "resume_mic"})
        ws.send_json({"type": "utterance_text", "text": "هل النتائج مطمئنة مع الصداع الذي عندي؟", "sessionId": exam_id})
        seen_reply_2 = None
        for _ in range(10):
            msg = ws.recv_json(timeout=6.0)
            if msg.get("type") == "reply":
                seen_reply_2 = msg
                break
        assert seen_reply_2 is not None
        assert seen_reply_2["examSnapshot"]["sessionId"] == exam_id
        second_prompt = json.dumps(JourneyMockGroqHandler.requests_log[-1], ensure_ascii=False)
        assert "عندي صداع وأحس بسخونة" in second_prompt, "Pre-exam symptom history was lost after exam!"
        assert "acceptedSurfaceTemperatureC: 36.6 °C" in second_prompt
        assert "stabilityStatus: confirmed_stable" in second_prompt
        print("[PASS] 5. Post-exam discussion preserved pre-exam symptoms and bound authoritative exam snapshot")

        # Verify Groq 503 outage returns recoverable error without crashing WS or losing local exam data
        JourneyMockGroqHandler.fail_mode = True
        ws.send_json({"type": "utterance_text", "text": "سؤال أثناء تعطل المزود", "sessionId": exam_id})
        got_err = None
        for _ in range(6):
            msg = ws.recv_json(timeout=5.0)
            if msg.get("type") == "error":
                got_err = msg
                break
        assert got_err is not None and got_err.get("recoverable") is True, f"Expected recoverable error on Groq 503: {got_err}"
        JourneyMockGroqHandler.fail_mode = False
        print("[PASS] 6. Groq outage degraded cleanly with recoverable error while keeping socket and exam intact")

        # End conversation cleanly -> verify structured summary persisted, linked to exam_id + symptoms, and user-isolated!
        ws.send_json({"type": "end_conversation"})
        time.sleep(0.4)
        ws.close()

        st, summaries, _ = http_json("GET", f"{base_url}/api/v1/conversations/summaries?limit=10", cookie=cookie_p1)
        assert st == 200 and isinstance(summaries, list) and len(summaries) >= 1, f"Expected saved summary: {summaries}"
        summary_id = summaries[0]["id"]
        st, detail, _ = http_json("GET", f"{base_url}/api/v1/conversations/summaries/{summary_id}", cookie=cookie_p1)
        assert st == 200
        assert exam_id in detail["summary"]["linkedExamIds"], f"Summary missing linked exam ID: {detail}"
        assert any("صداع" in s for s in detail["summary"]["reportedSymptoms"]), f"Summary missing symptom: {detail}"
        assert not any("دوخة" in s or "سعال" in s for s in detail["summary"]["reportedSymptoms"]), (
            f"Negated symptoms (دوخة/كحة) leaked into persisted summary: {detail['summary']['reportedSymptoms']}"
        )
        assert any(ex["sessionId"] == exam_id for ex in detail["linkedExams"]), f"Resolved linked exam missing: {detail}"
        # Another user (admin) MUST get 404 when trying to access patient1's summary!
        st_other, _, _ = http_json("GET", f"{base_url}/api/v1/conversations/summaries/{summary_id}", cookie=cookie_adm)
        assert st_other == 404, f"Cross-user summary leak! Expected 404, got {st_other}"
        print("[PASS] 7. Structured summary persisted with linked exam + non-negated symptoms and strict per-user isolation")

        # P17-R01: Mixed urgent symptoms + exam start phrase hits deterministic emergency_override with 0 Groq calls
        calls_before_em = len(JourneyMockGroqHandler.requests_log)
        st_em, em_body, _ = http_json(
            "POST",
            f"{base_url}/api/v1/assistant/voice",
            {"message": "عندي ألم شديد في الصدر ابدأ الفحص", "externalAiConsent": True},
            cookie=cookie_p1,
        )
        assert st_em == 200 and em_body.get("providerStatus") == "emergency_override", f"Expected emergency_override: {em_body}"
        assert len(JourneyMockGroqHandler.requests_log) == calls_before_em, "Emergency override must make 0 Groq calls"
        print("[PASS] 8. Mixed urgent symptoms + exam command hit deterministic emergency_override with 0 Groq calls")

        print("PASS: P17 Yaraani Intelligent Health Journey live integration verified")
        return 0
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except Exception:
            proc.kill()
        mock_groq.shutdown()
        shutil.rmtree(tmp_dir, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
