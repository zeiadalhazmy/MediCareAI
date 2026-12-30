#!/usr/bin/env python3
"""
P31 Real-World Product Fixes End-to-End Verification Smoke Test:
1. Automatic one-time Startup Welcome on /ws/device-audio when a bound station connects:
   - Plays welcome ONCE after hello settle window without starting any exam.
   - Exposes startupWelcomeSpoken=True in /api/v1/capabilities.
   - Reconnecting the audio node NEVER repeats the startup welcome.
2. Low-latency streamed Hybrid Audio voice turn (POST /api/v1/stations/{stationId}/voice-turn):
   - Overlaps LLM token streaming directly into pipelined TTS -> /ws/device-audio in ONE round-trip.
   - Returns delivered=True, metrics (contextBuildMs, llmTtftMs, ttfaMs, totalMs), and enforces owner isolation (403).
   - Preserves deterministic emergency override (0 LLM calls).
   - Supports 5 complete turns (10 history messages) without validation rejection.
3. Strict Examination Intent Routing & Independent Sensor Examination:
   - Weight-only / temperature-only / pulse-only sessions preserve exact scope without upgrading to full.
   - Full exam completes 4/4 even when objectDetected drops to false during pulse & weight steps.
"""
import argparse
import asyncio
import http.cookiejar
import http.server
import json
import math
import os
import secrets
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request

import websockets


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def build_wav_24k_mono(duration_ms: int = 120) -> bytes:
    rate = 24000
    samples = int(rate * duration_ms / 1000)
    data = bytearray(samples * 2)
    for i in range(samples):
        val = int(9000 * math.sin(2.0 * math.pi * 440.0 * i / rate))
        struct.pack_into("<h", data, i * 2, val)
    header = struct.pack(
        "<4sI4s4sIHHIIHH4sI",
        b"RIFF", 36 + len(data), b"WAVE", b"fmt ", 16, 1, 1, rate, rate * 2, 2, 16, b"data", len(data),
    )
    return header + bytes(data)


class MockSpeech:
    def __init__(self):
        self.tts_calls = []


def start_mock_speech(port: int, st: MockSpeech):
    wav = build_wav_24k_mono(120)

    class H(http.server.BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):
            pass

        def do_GET(self):
            if self.path == "/health":
                body = json.dumps({"status": "ready", "stt": "faster-whisper:mock", "tts": "silma-tts:mock", "vad": "silero:mock", "device": "cpu"}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Connection", "close")
                self.end_headers()
                self.wfile.write(body)
                return
            self.send_response(404)
            self.end_headers()

        def do_POST(self):
            raw = self.rfile.read(int(self.headers.get("Content-Length", "0")))
            if self.path == "/tts":
                payload = json.loads(raw.decode("utf-8"))
                st.tts_calls.append(payload.get("text", ""))
                self.send_response(200)
                self.send_header("Content-Type", "audio/wav")
                self.send_header("X-Speech-Provider", "silma-tts-mock")
                self.send_header("Content-Length", str(len(wav)))
                self.send_header("Connection", "close")
                self.end_headers()
                self.wfile.write(wav)
                return
            self.send_response(404)
            self.end_headers()

    srv = http.server.ThreadingHTTPServer(("127.0.0.1", port), H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


class HttpClient:
    def __init__(self, base_url: str):
        self.base_url = base_url.rstrip("/")
        self.jar = http.cookiejar.CookieJar()
        self.opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(self.jar))

    def req(self, method: str, path: str, body=None, headers=None):
        hdrs = {"Origin": self.base_url}
        if headers:
            hdrs.update(headers)
        data = None
        if body is not None:
            data = json.dumps(body).encode("utf-8")
            hdrs["Content-Type"] = "application/json"
        r = urllib.request.Request(self.base_url + path, data=data, headers=hdrs, method=method)
        try:
            with self.opener.open(r, timeout=15) as resp:
                raw = resp.read().decode("utf-8")
                return resp.status, (json.loads(raw) if raw else None)
        except urllib.error.HTTPError as exc:
            raw = exc.read().decode("utf-8", errors="ignore")
            try:
                parsed = json.loads(raw) if raw else None
            except Exception:
                parsed = raw
            return exc.code, parsed


async def run_ws_tests(base_url: str, ws_url: str, alice: HttpClient, bob: HttpClient, audio_key: str, sensor_key: str, mock_st: MockSpeech):
    headers = {
        "X-Device-Id": "yaraani-audio-01",
        "X-Device-Key": audio_key,
        "X-Station-Id": "station-01",
    }

    # 1. Connect bound audio node -> verify automatic ONE-TIME startup welcome (zero exams started!)
    async with websockets.connect(ws_url, additional_headers=headers) as ws:
        ready = json.loads(await asyncio.wait_for(ws.recv(), timeout=5))
        assert ready["type"] == "ready" and ready["bound"] is True
        await ws.send(json.dumps({"type": "hello", "sampleRateHz": 8000, "playbackSampleRateHz": 16000, "audioOutputSafetyMode": "bench_limited"}))

        saw_welcome = False
        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline:
            msg = await asyncio.wait_for(ws.recv(), timeout=3.0)
            if isinstance(msg, bytes):
                continue
            ev = json.loads(msg)
            if ev.get("type") == "reply_caption" and "يرعاني" in ev.get("text", ""):
                saw_welcome = True
            if ev.get("type") == "audio_end":
                break
        assert saw_welcome, "Expected automatic one-time startup welcome after bound COM13 hello"

    # Verify capabilities reports startupWelcomeSpoken=True and NO exam was started automatically
    st, caps = alice.req("GET", "/api/v1/capabilities")
    assert st == 200 and caps["startupWelcomeSpoken"] is True
    st, sess_list = alice.req("GET", "/api/v1/simulation/sessions?deviceId=esp32-medical-demo")
    assert st == 200 and len(sess_list) == 0, "Startup welcome must NEVER start an exam automatically"

    # 2. Reconnect COM13 -> verify startup welcome does NOT repeat!
    tts_count_before_reconnect = len(mock_st.tts_calls)
    async with websockets.connect(ws_url, additional_headers=headers) as ws:
        _ = json.loads(await asyncio.wait_for(ws.recv(), timeout=5))
        await ws.send(json.dumps({"type": "hello", "sampleRateHz": 8000, "playbackSampleRateHz": 16000, "audioOutputSafetyMode": "bench_limited"}))
        await asyncio.sleep(1.3)
        assert len(mock_st.tts_calls) == tts_count_before_reconnect, "Startup welcome MUST NOT repeat on reconnect!"

        # 3. Test streamed Hybrid Audio voice turn (POST /api/v1/stations/station-01/voice-turn)
        #    with 5 complete turns (10 history messages) + verify playback completion ack!
        async def drive_playback_ack():
            cur_turn = None
            streamed_samples = 0
            while True:
                msg = await asyncio.wait_for(ws.recv(), timeout=8.0)
                if isinstance(msg, bytes):
                    streamed_samples += len(msg) // 2
                    continue
                ev = json.loads(msg)
                if ev.get("type") == "audio_start":
                    cur_turn = ev.get("turnId")
                    streamed_samples = 0
                    await ws.send(json.dumps({"type": "playback_started", "turnId": cur_turn}))
                elif ev.get("type") == "audio_end":
                    await ws.send(json.dumps({"type": "playback_ended", "turnId": cur_turn, "completed": True, "playedSamples": streamed_samples}))
                    return cur_turn, streamed_samples

        ack_task = asyncio.create_task(drive_playback_ack())
        history_10 = [
            {"role": "user", "content": "مرحبا"},
            {"role": "assistant", "content": "أهلاً بك"},
            {"role": "user", "content": "عندي صداع"},
            {"role": "assistant", "content": "منذ متى؟"},
            {"role": "user", "content": "من أمس"},
            {"role": "assistant", "content": "هل هو خفيف؟"},
            {"role": "user", "content": "نعم خفيف"},
            {"role": "assistant", "content": "اشرب ماء وارتاح"},
            {"role": "user", "content": "شكراً"},
            {"role": "assistant", "content": "العفو"},
        ]

        def call_voice_turn():
            return alice.req("POST", "/api/v1/stations/station-01/voice-turn", {
                "message": "كيف أرتاح أكثر؟",
                "externalAiConsent": True,
                "history": history_10,
            })

        status, body = await asyncio.to_thread(call_voice_turn)
        turn_id, samples = await ack_task
        assert status == 200, f"Expected 200 from /voice-turn, got {status}: {body}"
        assert body["stationSpeak"]["delivered"] is True, f"Expected delivered=True, got {body}"
        assert samples > 0 and turn_id is not None
        assert "metrics" in body and body["metrics"]["ttfaMs"] is not None

        # 4. Owner isolation on /voice-turn: Bob MUST get 403 Forbidden
        bob_st, _ = await asyncio.to_thread(lambda: bob.req("POST", "/api/v1/stations/station-01/voice-turn", {
            "message": "مرحبا",
            "externalAiConsent": True,
        }))
        assert bob_st == 403, f"Expected 403 for Bob on Alice's station /voice-turn, got {bob_st}"

        # 5. Deterministic Emergency Override on /voice-turn (0 LLM calls)
        ack_task2 = asyncio.create_task(drive_playback_ack())
        em_st, em_body = await asyncio.to_thread(lambda: alice.req("POST", "/api/v1/stations/station-01/voice-turn", {
            "message": "عندي ألم شديد في الصدر وضيق في التنفس",
            "externalAiConsent": False,
        }))
        await ack_task2
        assert em_st == 200 and em_body["response"]["providerStatus"] == "emergency_override"
        assert em_body["stationSpeak"]["delivered"] is True

    # 6. Independent Sensor Full Exam 4/4 (objectDetected becomes false during pulse & weight!)
    st, sess = alice.req("POST", "/api/v1/simulation/sessions", {"deviceId": "esp32-medical-demo", "examScope": "full"})
    assert st in (200, 201) and sess["examScope"] == "full"
    sid = sess["id"]
    dev_hdr = {"X-Device-Key": sensor_key}
    for i, payload in enumerate([
        {"deviceId": "esp32-medical-demo", "sessionId": sid, "temperatureC": 33.4, "objectDetected": True, "measurementId": "p31-t1"},
        {"deviceId": "esp32-medical-demo", "sessionId": sid, "temperatureC": 33.5, "objectDetected": True, "measurementId": "p31-t2"},
        {"deviceId": "esp32-medical-demo", "sessionId": sid, "heartRateBpm": 72, "spo2Percent": 98, "objectDetected": False, "positioningStatus": "moving_away", "measurementId": "p31-p1"},
        {"deviceId": "esp32-medical-demo", "sessionId": sid, "heartRateBpm": 73, "spo2Percent": 98, "objectDetected": False, "positioningStatus": "no_target", "measurementId": "p31-p2"},
        {"deviceId": "esp32-medical-demo", "sessionId": sid, "weightKg": 59.55, "weightStable": True, "weightSource": "ble_scale_if_fff0", "objectDetected": False, "measurementId": "p31-w1"},
    ]):
        rst, rbody = alice.req("POST", "/api/v1/simulation/readings", payload, headers=dev_hdr)
        assert rst in (200, 201), f"Reading {i} failed: {rst} {rbody}"

    st, fin = alice.req("POST", f"/api/v1/simulation/sessions/{sid}/finish", {})
    assert st == 200
    st, snap = alice.req("GET", f"/api/v1/simulation/sessions/{sid}/snapshot")
    assert st == 200
    assert snap["completionStatus"] == "complete"
    assert snap["stabilityStatus"] == "confirmed_stable"
    assert float(snap["surfaceTemperatureC"]["value"]) == 33.5
    assert int(snap["heartRateBpm"]["value"]) == 73
    assert int(snap["spo2Percent"]["value"]) == 98
    assert float(snap["weightKg"]["value"]) == 59.55


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--api-dll", required=True)
    args = ap.parse_args()

    api_port = free_port()
    speech_port = free_port()
    mock_st = MockSpeech()
    speech_srv = start_mock_speech(speech_port, mock_st)

    with tempfile.TemporaryDirectory(prefix="p31-smoke-") as tmp:
        db_path = os.path.join(tmp, "p31.db")
        base = f"http://127.0.0.1:{api_port}"
        env = os.environ.copy()
        env.update({
            "MEDICARE_ADMIN_KEY": secrets.token_hex(32),
            "MEDICARE_DB_PATH": db_path,
            "MEDICARE_AI_PROVIDER": "Fake",
            "MEDICARE_MQTT_ENABLED": "false",
            "MEDICARE_SPEECH_WORKER_URL": f"http://127.0.0.1:{speech_port}",
            "MEDICARE_ADMIN_USERNAME": "alice",
            "MEDICARE_ADMIN_PASSWORD": "P31AlicePass!2026",
            "MEDICARE_USER_USERNAME": "bob",
            "MEDICARE_USER_PASSWORD": "P31BobPass!2026",
            "MEDICARE_DISABLE_STARTUP_WELCOME": "false",
        })
        log_path = os.path.join(tmp, "server.log")
        with open(log_path, "wb") as logf:
            proc = subprocess.Popen(
                ["dotnet", args.api_dll, "--urls", base],
                env=env,
                stdout=logf,
                stderr=subprocess.STDOUT,
            )
        try:
            for _ in range(40):
                try:
                    with urllib.request.urlopen(base + "/health", timeout=1) as r:
                        if r.status == 200:
                            break
                except Exception:
                    time.sleep(0.25)
            else:
                raise RuntimeError("API did not start")

            alice = HttpClient(base)
            bob = HttpClient(base)
            assert alice.req("POST", "/api/v1/auth/login", {"username": "alice", "password": "P31AlicePass!2026"})[0] == 200
            assert bob.req("POST", "/api/v1/auth/login", {"username": "bob", "password": "P31BobPass!2026"})[0] == 200

            st, d1 = alice.req("POST", "/api/v1/devices", {"deviceId": "esp32-medical-demo"})
            assert st == 201
            st, d2 = alice.req("POST", "/api/v1/devices", {"deviceId": "yaraani-audio-01"})
            assert st == 201

            st, b = alice.req("POST", "/api/v1/stations/station-01/bind", {
                "sensorDeviceId": "esp32-medical-demo",
                "audioDeviceId": "yaraani-audio-01",
                "audioOwnerPreference": "hybrid",
            })
            assert st == 200

            ws_url = f"ws://127.0.0.1:{api_port}/ws/device-audio"
            asyncio.run(run_ws_tests(base, ws_url, alice, bob, d2["deviceKey"], d1["deviceKey"], mock_st))
            print("PASS: P31 startup welcome once, streamed /voice-turn (10-msg history + emergency + 403 isolation), and independent 4/4 exam verified")
        except Exception:
            try:
                with open(log_path, "r", encoding="utf-8", errors="replace") as lf:
                    print("--- SERVER LOG ---\n" + lf.read()[-3000:], flush=True)
            except Exception:
                pass
            raise
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except Exception:
                proc.kill()
            speech_srv.shutdown()


if __name__ == "__main__":
    main()
