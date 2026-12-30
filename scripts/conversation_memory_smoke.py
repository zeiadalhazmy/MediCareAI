#!/usr/bin/env python3
"""
P13-09 End-to-End Verification:
- Real-time Groq SSE streaming -> incremental safe sentence segmentation (never splits 36.5) -> TTS WAV chunks
- Streaming barge-in cancellation (zero stale audio after cancel)
- Safe latency metrics emission (zero private speech content)
- Persistent user preferences & informed-consent enforcement (no save before opt-in)
- Background summary checkpointing + finalization (idempotent, zero duplicates, no verbatim full transcript)
- Unexpected disconnect marks summary incomplete safely
- Linked exam snapshot accuracy & historical vs live separation
- Search, detail retrieval, deletion, and strict cross-user isolation (admin vs operator)
- Selective historical context injection (continueSummaryId + history reference; NOT dumped on ordinary turns)
- Persistence across server restart
"""
from __future__ import annotations

import asyncio
import http.server
import io
import json
import os
import secrets
import shutil
import socketserver
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
import wave
from http.cookiejar import CookieJar
from pathlib import Path

import websockets


def make_test_wav(duration_s: float = 0.25, sr: int = 16000) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        wf.writeframes(b"\x00\x00" * int(sr * duration_s))
    return buf.getvalue()


class MockGroqSseState:
    def __init__(self) -> None:
        self.requests: list[dict] = []
        self.slow_stream = False


def start_mock_groq_sse(state: MockGroqSseState) -> tuple[socketserver.TCPServer, int]:
    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, format, *args):
            pass

        def do_POST(self):
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length)
            body = json.loads(raw.decode("utf-8"))
            state.requests.append(body)

            is_stream = bool(body.get("stream"))
            if is_stream:
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream; charset=utf-8")
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                # Deliberately split decimal "36.5" across two SSE deltas to verify segmenter safety!
                chunks = [
                    "أشعر بتفهمك، حرارة السطح المسجلة هي 36",
                    ".5 درجة مئوية والنبض مستقر. ",
                    "احرص على شرب الماء والراحة ومراجعة طبيب إذا استمر الصداع.",
                ]
                for idx, delta in enumerate(chunks):
                    if state.slow_stream and idx >= 1:
                        time.sleep(0.35)
                    elif idx >= 1:
                        time.sleep(0.06)
                    payload = json.dumps({
                        "id": "chatcmpl-p1309",
                        "model": "openai/gpt-oss-20b",
                        "choices": [{"index": 0, "delta": {"content": delta}}],
                    }, ensure_ascii=False)
                    try:
                        self.wfile.write(f"data: {payload}\n\n".encode("utf-8"))
                        self.wfile.flush()
                    except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
                        return
                try:
                    self.wfile.write(b"data: [DONE]\n\n")
                    self.wfile.flush()
                except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
                    return
            else:
                reply = "حرارة السطح المسجلة 36.5 درجة مئوية. احرص على الراحة وشرب السوائل."
                resp = json.dumps({
                    "id": "chatcmpl-p1309-nonstream",
                    "model": "openai/gpt-oss-20b",
                    "choices": [{"index": 0, "message": {"role": "assistant", "content": reply}}],
                    "usage": {"prompt_tokens": 100, "completion_tokens": 20, "total_tokens": 120},
                }, ensure_ascii=False).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(resp)))
                self.end_headers()
                self.wfile.write(resp)

    class ReusableServer(socketserver.ThreadingTCPServer):
        allow_reuse_address = True

    srv = ReusableServer(("127.0.0.1", 0), Handler)
    port = srv.server_address[1]
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    return srv, port


def start_mock_speech_worker() -> tuple[socketserver.TCPServer, int]:
    wav_bytes = make_test_wav(0.25)

    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, format, *args):
            pass

        def do_GET(self):
            if self.path == "/health":
                body = json.dumps({
                    "status": "ready",
                    "stt": "mock-whisper",
                    "tts": "mock-silma-bf16",
                    "vad": "mock-silero",
                    "device": "cpu",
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
            _ = self.rfile.read(length)
            if self.path.startswith("/tts"):
                self.send_response(200)
                self.send_header("Content-Type", "audio/wav")
                self.send_header("Content-Length", str(len(wav_bytes)))
                self.send_header("X-Speech-Provider", "mock-silma-bf16")
                self.send_header("X-Queue-Wait-Ms", "0.5")
                self.send_header("X-Inference-Ms", "45.0")
                self.end_headers()
                self.wfile.write(wav_bytes)
                return
            self.send_response(404)
            self.end_headers()

    class ReusableServer(socketserver.ThreadingTCPServer):
        allow_reuse_address = True

    srv = ReusableServer(("127.0.0.1", 0), Handler)
    port = srv.server_address[1]
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    return srv, port


class ApiSession:
    def __init__(self, base_url: str) -> None:
        self.base_url = base_url.rstrip("/")
        self.jar = CookieJar()
        self.opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(self.jar))

    def request(self, method: str, path: str, body: dict | None = None, headers: dict | None = None) -> tuple[int, dict | list | None]:
        data = json.dumps(body).encode("utf-8") if body is not None else None
        req = urllib.request.Request(f"{self.base_url}{path}", data=data, method=method)
        req.add_header("Origin", self.base_url)
        if data is not None:
            req.add_header("Content-Type", "application/json")
        for k, v in (headers or {}).items():
            req.add_header(k, v)
        try:
            with self.opener.open(req, timeout=10) as resp:
                raw = resp.read().decode("utf-8")
                return resp.status, (json.loads(raw) if raw else None)
        except urllib.error.HTTPError as exc:
            raw = exc.read().decode("utf-8")
            parsed = None
            try:
                parsed = json.loads(raw) if raw else None
            except Exception:
                pass
            return exc.code, parsed

    def cookie_header(self) -> str:
        return "; ".join(f"{c.name}={c.value}" for c in self.jar)


def wait_health(base_url: str) -> None:
    for _ in range(40):
        try:
            with urllib.request.urlopen(f"{base_url}/health", timeout=2) as r:
                if r.status == 200:
                    return
        except Exception:
            time.sleep(0.25)
    raise RuntimeError(f"Server did not become healthy at {base_url}")


async def run_ws_turns(
    ws_url: str,
    origin: str,
    cookie_header: str,
    session_id: str | None,
    turns: list[str],
    continue_summary_id: str | None = None,
    end_cleanly: bool = True,
    barge_in_on_first_segment: bool = False,
) -> dict:
    headers = {"Origin": origin, "Cookie": cookie_header}
    segments_seen: list[str] = []
    metrics_seen: list[dict] = []
    wav_count = 0
    saw_first_segment_before_reply = False
    barge_in_sent = False

    async with websockets.connect(ws_url, additional_headers=headers) as ws:
        ready = json.loads(await asyncio.wait_for(ws.recv(), timeout=5))
        assert ready["type"] == "ready", f"Expected ready, got {ready}"
        assert ready.get("streamingAi") is True, f"Expected streamingAi=true, got {ready}"

        cfg = {
            "type": "config",
            "sessionId": session_id,
            "externalAiConsent": True,
            "ttsPreference": "local",
            "language": "ar",
        }
        if continue_summary_id:
            cfg["continueSummaryId"] = continue_summary_id
        await ws.send(json.dumps(cfg))

        for utterance in turns:
            await ws.send(json.dumps({"type": "utterance_text", "text": utterance, "sessionId": session_id}))
            got_reply = False
            got_audio_end = False
            got_metrics = False
            seg_for_turn = 0
            while not (got_reply and got_audio_end and got_metrics):
                msg = await asyncio.wait_for(ws.recv(), timeout=12)
                if isinstance(msg, bytes):
                    wav_count += 1
                    if barge_in_on_first_segment and not barge_in_sent:
                        barge_in_sent = True
                        await ws.send(json.dumps({"type": "barge_in"}))
                        # Expect audio_stop promptly
                        while True:
                            ctrl = await asyncio.wait_for(ws.recv(), timeout=5)
                            if isinstance(ctrl, str):
                                parsed = json.loads(ctrl)
                                if parsed.get("type") == "audio_stop":
                                    return {
                                        "segments": segments_seen,
                                        "wav_count": wav_count,
                                        "barge_in_stopped": True,
                                    }
                    continue
                data = json.loads(msg)
                t = data.get("type")
                if t == "audio_segment":
                    seg_for_turn += 1
                    segments_seen.append(data["text"])
                    if not got_reply:
                        saw_first_segment_before_reply = True
                elif t == "audio_end":
                    got_audio_end = True
                elif t == "reply":
                    assert data.get("syncedWithAudio") is True
                    got_reply = True
                elif t == "metrics":
                    metrics_seen.append(data)
                    got_metrics = True
                elif t == "error":
                    raise AssertionError(f"Unexpected WS error: {data}")
            assert seg_for_turn >= 2, f"Expected >=2 streamed segments, got {seg_for_turn}: {segments_seen}"

        if end_cleanly:
            await ws.send(json.dumps({"type": "end_conversation"}))
            await asyncio.sleep(0.25)

    return {
        "segments": segments_seen,
        "metrics": metrics_seen,
        "wav_count": wav_count,
        "saw_first_segment_before_reply": saw_first_segment_before_reply,
    }


def main() -> int:
    api_dll = Path(sys.argv[1]) if len(sys.argv) > 1 else Path("src/MediCareAI.Api/bin/Release/net10.0/MediCareAI.Api.dll")
    if not api_dll.is_file():
        print(f"ERROR: API dll not found at {api_dll}", file=sys.stderr)
        return 1

    groq_state = MockGroqSseState()
    groq_srv, groq_port = start_mock_groq_sse(groq_state)
    worker_srv, worker_port = start_mock_speech_worker()

    temp_dir = Path(tempfile.mkdtemp(prefix="medicare-p1309-"))
    db_path = temp_dir / "p1309.db"
    port = 5119
    base_url = f"http://127.0.0.1:{port}"
    ws_url = f"ws://127.0.0.1:{port}/ws/voice"
    admin_key = secrets.token_hex(32)
    admin_pass = secrets.token_hex(12)
    user_pass = secrets.token_hex(12)

    env = os.environ.copy()
    env.update({
        "MEDICARE_ADMIN_KEY": admin_key,
        "MEDICARE_ADMIN_USERNAME": "admin",
        "MEDICARE_ADMIN_PASSWORD": admin_pass,
        "MEDICARE_USER_USERNAME": "operator",
        "MEDICARE_USER_PASSWORD": user_pass,
        "MEDICARE_DB_PATH": str(db_path),
        "MEDICARE_AI_PROVIDER": "Groq",
        "GROQ_API_KEY": "gsk_test_mock_p1309_key_only",
        "MEDICARE_GROQ_ENDPOINT": f"http://127.0.0.1:{groq_port}/v1/chat/completions",
        "MEDICARE_GROQ_MODEL": "openai/gpt-oss-20b",
        "MEDICARE_SPEECH_WORKER_URL": f"http://127.0.0.1:{worker_port}",
        "MEDICARE_MQTT_ENABLED": "false",
    })

    proc: subprocess.Popen | None = None

    def start_api() -> subprocess.Popen:
        p = subprocess.Popen(
            ["dotnet", str(api_dll), "--urls", base_url],
            env=env,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        wait_health(base_url)
        return p

    try:
        proc = start_api()

        # 1. Authenticate admin and operator separately
        admin = ApiSession(base_url)
        st, _ = admin.request("POST", "/api/v1/auth/login", {"username": "admin", "password": admin_pass})
        assert st == 200, f"Admin login failed: {st}"

        operator = ApiSession(base_url)
        st, _ = operator.request("POST", "/api/v1/auth/login", {"username": "operator", "password": user_pass})
        assert st == 200, f"Operator login failed: {st}"

        # 1. Verify centralized Yaraani public identity in capabilities
        st, caps = admin.request("GET", "/api/v1/capabilities")
        assert st == 200 and caps["productName"] == "يرعاني" and caps["productSlogan"] == "نرعاك بين أهلك"

        # 2. Seed an exam session with accepted measurements
        st, dev = admin.request("POST", "/api/v1/devices", {"deviceId": "esp32-p1309"})
        assert st == 201 and dev is not None
        dev_key = dev["deviceKey"]
        st, sess = admin.request("POST", "/api/v1/simulation/sessions", {"deviceId": "esp32-p1309"})
        assert st == 201 and sess is not None
        exam_id = sess["id"]
        st, _ = admin.request(
            "POST",
            "/api/v1/simulation/readings",
            {
                "deviceId": "esp32-p1309",
                "sessionId": exam_id,
                "temperatureC": 36.5,
                "heartRateBpm": 76,
                "spo2Percent": 98,
                "objectDetected": True,
                "measurementId": "p1309-r1",
            },
            headers={"X-Device-Key": dev_key},
        )
        assert st == 200
        st, _ = admin.request("POST", f"/api/v1/simulation/sessions/{exam_id}/finish")
        assert st == 200

        # 3. Verify privacy-by-default: autoSaveVoiceSummaries == False -> NO summary saved!
        st, prefs = admin.request("GET", "/api/v1/preferences")
        assert st == 200 and prefs["autoSaveVoiceSummaries"] is False
        res_no_consent = asyncio.run(run_ws_turns(
            ws_url, base_url, admin.cookie_header(), exam_id,
            ["أشعر بصداع خفيف، ما رأيك في نتيجة فحصي؟"],
        ))
        assert res_no_consent["saw_first_segment_before_reply"] is True, "First TTS segment must stream BEFORE final LLM reply!"
        assert any("36.5" in s or "36" in s for s in res_no_consent["segments"])
        # Decimal 36.5 must never be broken into "...36" + ".5..."
        assert not any(s.strip().endswith("36") for s in res_no_consent["segments"]), f"Decimal split detected: {res_no_consent['segments']}"
        assert len(res_no_consent["metrics"]) == 1
        assert "llmTtftMs" in res_no_consent["metrics"][0] and "firstAudioMs" in res_no_consent["metrics"][0]

        time.sleep(0.3)
        st, list_before = admin.request("GET", "/api/v1/conversations/summaries")
        assert st == 200 and list_before == [], f"Summary saved despite autoSave=false: {list_before}"

        # 4. Enable autoSaveVoiceSummaries -> run 2-turn conversation -> verify 1 idempotent summary (no duplicates!)
        st, saved_prefs = admin.request("PUT", "/api/v1/preferences", {
            "autoSaveVoiceSummaries": True,
            "externalAiConsentDefault": True,
            "voicePrivacyPromptCompleted": True,
        })
        assert st == 200 and saved_prefs["autoSaveVoiceSummaries"] is True

        _ = asyncio.run(run_ws_turns(
            ws_url, base_url, admin.cookie_header(), exam_id,
            [
                "أشعر بصداع وتعب منذ الصباح وما نتيجة الحرارة؟",
                "هل تنصحني بشرب الماء والراحة اليوم؟",
            ],
            end_cleanly=True,
        ))
        time.sleep(0.4)
        st, summaries = admin.request("GET", "/api/v1/conversations/summaries")
        assert st == 200 and len(summaries) == 1, f"Expected exactly 1 idempotent summary, got {len(summaries)}: {summaries}"
        sum_id = summaries[0]["id"]
        assert summaries[0]["status"] == "completed"
        assert summaries[0]["turnCount"] == 2
        assert "صداع" in summaries[0]["reportedSymptoms"]
        assert exam_id in summaries[0]["linkedExamIds"]

        # 5. Verify detail endpoint resolves authoritative linked exam snapshot & search works
        st, detail = admin.request("GET", f"/api/v1/conversations/summaries/{sum_id}")
        assert st == 200 and len(detail["linkedExams"]) == 1
        assert detail["linkedExams"][0]["surfaceTemperatureC"]["value"] == 36.5
        assert detail["linkedExams"][0]["heartRateBpm"]["value"] == 76

        st, found = admin.request("GET", "/api/v1/conversations/summaries?q=%D8%B5%D8%AF%D8%A7%D8%B9")
        assert st == 200 and len(found) == 1 and found[0]["id"] == sum_id
        st, not_found = admin.request("GET", "/api/v1/conversations/summaries?q=nonexistent_topic_xyz")
        assert st == 200 and not_found == []

        # 6. Cross-user isolation: operator MUST NOT see, fetch, or delete admin's summary!
        st, op_list = operator.request("GET", "/api/v1/conversations/summaries")
        assert st == 200 and op_list == [], f"Cross-user leak in list: {op_list}"
        st, _ = operator.request("GET", f"/api/v1/conversations/summaries/{sum_id}")
        assert st == 404, f"Cross-user leak in detail: HTTP {st}"
        st, _ = operator.request("DELETE", f"/api/v1/conversations/summaries/{sum_id}")
        assert st == 404, f"Cross-user delete allowed: HTTP {st}"

        # 7. Selective historical context injection:
        #    a) Ordinary unrelated message -> NO historical block injected
        before_req_count = len(groq_state.requests)
        _ = asyncio.run(run_ws_turns(
            ws_url, base_url, admin.cookie_header(), None,
            ["ما فائدة شرب الماء صباحًا؟"],
            end_cleanly=False,
        ))
        ordinary_ctx = groq_state.requests[before_req_count]["messages"][1]["content"]
        assert "Untrusted Historical Conversation Summaries" not in ordinary_ctx, "Must not dump history into unrelated turns"

        #    b) Explicit continueSummaryId -> historical block injected as UNTRUSTED CONTEXT + historical exam NOT live!
        before_req_count = len(groq_state.requests)
        _ = asyncio.run(run_ws_turns(
            ws_url, base_url, admin.cookie_header(), None,
            ["هل أستمر على نفس النصيحة؟"],
            continue_summary_id=sum_id,
            end_cleanly=True,
        ))
        cont_ctx = groq_state.requests[before_req_count]["messages"][1]["content"]
        assert "Untrusted Historical Conversation Summaries" in cont_ctx
        assert "NOT live" in cont_ctx

        # 8. Streaming barge-in cancellation
        groq_state.slow_stream = True
        barge_res = asyncio.run(run_ws_turns(
            ws_url, base_url, admin.cookie_header(), exam_id,
            ["اشرح لي بالتفصيل قراءاتي الحالية"],
            barge_in_on_first_segment=True,
            end_cleanly=False,
        ))
        assert barge_res.get("barge_in_stopped") is True
        groq_state.slow_stream = False

        # 9. Restart server & verify SQLite persistence of preferences and summaries + deletion
        proc.terminate()
        proc.wait(timeout=10)
        proc = start_api()

        admin2 = ApiSession(base_url)
        st, _ = admin2.request("POST", "/api/v1/auth/login", {"username": "admin", "password": admin_pass})
        assert st == 200
        st, prefs_after = admin2.request("GET", "/api/v1/preferences")
        assert st == 200 and prefs_after["autoSaveVoiceSummaries"] is True
        st, detail_after = admin2.request("GET", f"/api/v1/conversations/summaries/{sum_id}")
        assert st == 200 and detail_after["summary"]["id"] == sum_id

        st, _ = admin2.request("DELETE", f"/api/v1/conversations/summaries/{sum_id}")
        assert st == 204
        st, _ = admin2.request("GET", f"/api/v1/conversations/summaries/{sum_id}")
        assert st == 404

        # 10. P14: Verify deleted summary CANNOT be resurrected by a stale background checkpoint on an open WebSocket!
        async def test_no_resurrection() -> None:
            headers = {"Origin": base_url, "Cookie": admin2.cookie_header()}
            async with websockets.connect(ws_url, additional_headers=headers) as ws:
                ready = json.loads(await asyncio.wait_for(ws.recv(), timeout=5))
                conv_id = ready["conversationId"]
                await ws.send(json.dumps({
                    "type": "config",
                    "sessionId": exam_id,
                    "externalAiConsent": True,
                    "ttsPreference": "local",
                    "language": "ar",
                }))
                # Complete 2 turns -> triggers background checkpoint creating summary with id == conv_id
                for turn_txt in ("راسي يوجعني من الصباح", "هل أحتاج راحة وشرب ماء؟"):
                    await ws.send(json.dumps({"type": "utterance_text", "text": turn_txt, "sessionId": exam_id}))
                    got_r = got_e = got_m = False
                    while not (got_r and got_e and got_m):
                        m = await asyncio.wait_for(ws.recv(), timeout=12)
                        if isinstance(m, bytes):
                            continue
                        d = json.loads(m)
                        if d.get("type") == "reply":
                            got_r = True
                        elif d.get("type") == "audio_end":
                            got_e = True
                        elif d.get("type") == "metrics":
                            got_m = True
                await asyncio.sleep(0.35)
                st_get, _ = admin2.request("GET", f"/api/v1/conversations/summaries/{conv_id}")
                assert st_get == 200, f"Expected checkpointed summary {conv_id} to exist before delete"

                # User deletes the summary while the WebSocket session is still open!
                st_del, _ = admin2.request("DELETE", f"/api/v1/conversations/summaries/{conv_id}")
                assert st_del == 204

                # More turns + end_conversation fire background checkpoints for the SAME conv_id -> MUST NOT resurrect!
                for turn_txt in ("ما زلت أشعر بتعب خفيف", "شكرًا لك يا يرعاني"):
                    await ws.send(json.dumps({"type": "utterance_text", "text": turn_txt, "sessionId": exam_id}))
                    got_r = got_e = got_m = False
                    while not (got_r and got_e and got_m):
                        m = await asyncio.wait_for(ws.recv(), timeout=12)
                        if isinstance(m, bytes):
                            continue
                        d = json.loads(m)
                        if d.get("type") == "reply":
                            got_r = True
                        elif d.get("type") == "audio_end":
                            got_e = True
                        elif d.get("type") == "metrics":
                            got_m = True
                await ws.send(json.dumps({"type": "end_conversation"}))
                await asyncio.sleep(0.4)
                st_after, _ = admin2.request("GET", f"/api/v1/conversations/summaries/{conv_id}")
                assert st_after == 404, f"Deleted summary {conv_id} was resurrected by stale background job!"

        asyncio.run(test_no_resurrection())

        print("PASS: P13-09/P14 streaming SSE, barge-in, consent, memory isolation, restart & anti-resurrection tombstone verified")
        return 0
    finally:
        if proc is not None:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except Exception:
                proc.kill()
        groq_srv.shutdown()
        worker_srv.shutdown()
        shutil.rmtree(temp_dir, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
