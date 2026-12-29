#!/usr/bin/env python3
"""
P27-B02 Dual-ESP32 End-to-End Integration Smoke Test:
- Tests Sensor Node (yaraani-sensor-01) HC-SR04 distanceMm/positioningStatus + heartbeat diagnostics.
- Tests Audio Node (yaraani-audio-01) authenticated WSS/WS /ws/device-audio lifecycle:
  * Unauthorized rejection (401)
  * Unbound emergency override (streams 8 kHz resampled PCM16 immediately without login/Groq)
  * Unbound personal data protection (never leaks Alice's records)
  * Station binding, two-user isolation (Bob 409/403), audioOwner arbitration & browser fallback
  * Real binary PCM16 uplink (8 kHz -> 16 kHz STT resample) -> Assistant -> 24 kHz WAV -> 8 kHz PCM16 downlink
  * Voice exam command -> starts owned Sensor Node exam + sends suspend_mic (exam_measurement)
  * Exam finish -> sends resume_mic
  * Device revocation -> immediately drops active /ws/device-audio socket & rejects reconnect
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
        b"RIFF",
        36 + len(data),
        b"WAVE",
        b"fmt ",
        16,
        1,
        1,
        rate,
        rate * 2,
        2,
        16,
        b"data",
        len(data),
    )
    return header + bytes(data)


def build_pcm16_8k_mono(duration_ms: int = 200) -> bytes:
    rate = 8000
    samples = int(rate * duration_ms / 1000)
    data = bytearray(samples * 2)
    for i in range(samples):
        val = int(8000 * math.sin(2.0 * math.pi * 320.0 * i / rate))
        struct.pack_into("<h", data, i * 2, val)
    return bytes(data)


class MockSpeechState:
    def __init__(self):
        self.next_stt_text = "مرحبا يا يرعاني"
        self.stt_payload_sizes = []
        self.tts_texts = []


def start_mock_speech_worker(port: int, state: MockSpeechState):
    wav_bytes = build_wav_24k_mono(120)

    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, format, *args):
            pass

        def do_GET(self):
            if self.path == "/health":
                body = json.dumps({
                    "status": "ready",
                    "stt": "faster-whisper:mock",
                    "tts": "silma-tts:mock",
                    "vad": "silero:mock",
                    "device": "cpu",
                }).encode("utf-8")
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
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length)
            if self.path.startswith("/stt"):
                state.stt_payload_sizes.append(len(raw))
                body = json.dumps({
                    "text": state.next_stt_text,
                    "language": "ar",
                    "elapsedMs": 12.0,
                }).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Connection", "close")
                self.end_headers()
                self.wfile.write(body)
                return
            if self.path == "/tts":
                payload = json.loads(raw.decode("utf-8"))
                state.tts_texts.append(payload.get("text", ""))
                self.send_response(200)
                self.send_header("Content-Type", "audio/wav")
                self.send_header("X-Speech-Provider", "silma-tts-mock")
                self.send_header("Content-Length", str(len(wav_bytes)))
                self.send_header("Connection", "close")
                self.end_headers()
                self.wfile.write(wav_bytes)
                return
            self.send_response(404)
            self.end_headers()

    server = http.server.ThreadingHTTPServer(("127.0.0.1", port), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server


class HttpClient:
    def __init__(self, base_url: str):
        self.base_url = base_url.rstrip("/")
        self.jar = http.cookiejar.CookieJar()
        self.opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(self.jar))

    def request(self, method: str, path: str, body=None, headers=None):
        hdrs = {"Origin": self.base_url}
        if headers:
            hdrs.update(headers)
        data = None
        if body is not None:
            data = json.dumps(body).encode("utf-8")
            hdrs["Content-Type"] = "application/json"
        req = urllib.request.Request(self.base_url + path, data=data, headers=hdrs, method=method)
        try:
            with self.opener.open(req, timeout=10) as resp:
                raw = resp.read().decode("utf-8")
                return resp.status, (json.loads(raw) if raw else None)
        except urllib.error.HTTPError as exc:
            raw = exc.read().decode("utf-8", errors="ignore")
            try:
                parsed = json.loads(raw) if raw else None
            except Exception:
                parsed = raw
            return exc.code, parsed


async def recv_until(ws, target_types, timeout=6.0):
    events = []
    binary_bytes = 0
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        rem = max(0.1, deadline - time.monotonic())
        try:
            msg = await asyncio.wait_for(ws.recv(), timeout=rem)
        except TimeoutError:
            break
        if isinstance(msg, bytes):
            assert len(msg) <= 2048, f"ESP32 rxBuf guard violated: binary WS frame {len(msg)}B > 2048B"
            binary_bytes += len(msg)
        else:
            ev = json.loads(msg)
            events.append(ev)
            if ev.get("type") in target_types:
                return events, binary_bytes
    raise AssertionError(f"Timed out waiting for {target_types}; received {events}")


async def run_ws_checks(base_url: str, ws_url: str, admin_key: str, speech_state: MockSpeechState):
    admin = HttpClient(base_url)
    alice = HttpClient(base_url)
    bob = HttpClient(base_url)

    # Login Alice (admin) and Bob (user)
    st, _ = alice.request("POST", "/api/v1/auth/login", {"username": "alice", "password": "AliceStrongPassword123!"})
    assert st == 200, f"Alice login failed: {st}"
    st, _ = bob.request("POST", "/api/v1/auth/login", {"username": "bob", "password": "BobStrongPassword123!"})
    assert st == 200, f"Bob login failed: {st}"

    # Register real Sensor Node (esp32-medical-demo) and Audio Node (yaraani-audio-01) independently
    st, sensor_reg = admin.request("POST", "/api/v1/devices", {"deviceId": "esp32-medical-demo"}, {"X-Admin-Key": admin_key})
    assert st == 201, f"Sensor register failed: {st}"
    st, audio_reg = admin.request("POST", "/api/v1/devices", {"deviceId": "yaraani-audio-01"}, {"X-Admin-Key": admin_key})
    assert st == 201, f"Audio register failed: {st}"

    sensor_key = sensor_reg["deviceKey"]
    audio_key = audio_reg["deviceKey"]

    # 1. Unauthorized /ws/device-audio must fail
    unauth_rejected = False
    try:
        async with websockets.connect(
            ws_url,
            additional_headers={"X-Device-Id": "yaraani-audio-01", "X-Device-Key": "wrong-key"},
        ):
            pass
    except Exception:
        unauth_rejected = True
    assert unauth_rejected, "Unauthorized /ws/device-audio connection MUST be rejected"

    # 2. Sensor Node heartbeat with HC-SR04 + BLE scale diagnostics
    st, _ = admin.request(
        "POST",
        "/api/v1/simulation/devices/esp32-medical-demo/heartbeat",
        {
            "nodeRole": "sensor",
            "stationId": "station-01",
            "firmwareVersion": "0.14.2-p27b02-sensor",
            "scaleConnected": True,
            "scaleProtocol": "ble_scale_if_fff0",
            "scaleSupportsWeight": True,
            "mlxReady": True,
            "maxReady": True,
            "distanceReady": True,
            "freeHeapBytes": 122000,
            "maxPulseGapMs": 38,
        },
        {"X-Device-Key": sensor_key},
    )
    assert st == 200, f"Sensor heartbeat failed: {st}"

    # 3. Audio Node connects over /ws/device-audio
    headers = {
        "X-Device-Id": "yaraani-audio-01",
        "X-Device-Key": audio_key,
        "X-Station-Id": "station-01",
    }
    async with websockets.connect(ws_url, additional_headers=headers) as ws:
        ev0, _ = await recv_until(ws, {"ready"})
        assert ev0[-1]["bound"] is False

        await ws.send(json.dumps({
            "type": "hello",
            "deviceId": "yaraani-audio-01",
            "stationId": "station-01",
            "sampleRateHz": 8000,
            "playbackSampleRateHz": 8000,
            "audioOutputSafetyMode": "bench_limited",
        }))
        ev_hello, _ = await recv_until(ws, {"ready"})
        assert ev_hello[-1]["playbackRateHz"] == 8000

        # 3a. Unbound emergency override MUST stream audio immediately
        await ws.send(json.dumps({"type": "text_turn", "text": "عندي ألم شديد في الصدر"}))
        evs, pcm_bytes = await recv_until(ws, {"audio_end"})
        captions = [e["text"] for e in evs if e.get("type") == "reply_caption"]
        assert any("الطوارئ" in c for c in captions), f"Expected Arabic emergency caption, got {captions}"
        # P27-B10: Multi-sentence emergency reply streams progressively in clean linguistic segments
        # (120 ms @ 8 kHz = 1920 B per mock segment + 140 ms @ 8 kHz = 2240 B inter-segment pause)
        audio_starts = [e for e in evs if e.get("type") == "audio_start"]
        assert len(audio_starts) == 1, f"Expected single audio_start frame, got {audio_starts}"
        seg_count = int(audio_starts[0].get("segmentCount") or 1)
        expected_pcm = seg_count * 1920 + max(0, seg_count - 1) * 2240
        assert seg_count >= 2 and audio_starts[0].get("progressive") is True, f"Expected progressive multi-segment emergency stream, got {audio_starts[0]}"
        assert pcm_bytes == expected_pcm, f"Expected {expected_pcm} resampled 8kHz progressive PCM bytes ({seg_count} segs), got {pcm_bytes}"

        # 3b. Unbound personal query must NOT reveal any user data
        await ws.send(json.dumps({"type": "text_turn", "text": "كيف كانت نتيجة الفحص؟"}))
        evs, _ = await recv_until(ws, {"audio_end"})
        captions = [e["text"] for e in evs if e.get("type") == "reply_caption"]
        assert any("ربط حسابك" in c for c in captions), f"Unbound query must prompt binding: {captions}"

        # 4. Alice binds station-01 WITHOUT specifying sensorDeviceId -> MUST auto-resolve esp32-medical-demo (online)!
        st, bound_snap = alice.request("POST", "/api/v1/stations/station-01/bind", {
            "audioDeviceId": "yaraani-audio-01",
            "leaseMode": "timed_session",
            "audioOwnerPreference": "auto",
        })
        assert st == 200 and bound_snap["activeAudioOwner"] == "physical_device" and bound_snap["audioNodeSocketConnected"] is True
        assert bound_snap["sensorDeviceId"] == "esp32-medical-demo" and bound_snap["sensorNode"]["connectionStatus"] == "online", \
            f"Expected auto-resolved online esp32-medical-demo, got {bound_snap}"
        # Drain ready update sent by server (instant without reboot!)
        ev_bind_ready, _ = await recv_until(ws, {"ready"})
        assert ev_bind_ready[-1]["bound"] is True and ev_bind_ready[-1]["activeAudioOwner"] == "physical_device"

        st_bob_bind, _ = bob.request("POST", "/api/v1/stations/station-01/bind", {})
        assert st_bob_bind == 409, f"Bob must get 409 on Alice's bound station, got {st_bob_bind}"
        st_bob_owner, _ = bob.request("PATCH", "/api/v1/stations/station-01/audio-owner", {"audioOwnerPreference": "web_client"})
        assert st_bob_owner == 403, f"Bob must get 403 changing Alice's audioOwner, got {st_bob_owner}"
        st_bob_speak, _ = bob.request("POST", "/api/v1/stations/station-01/speak", {"text": "اختبار غير مصرح"})
        assert st_bob_speak == 403, f"Bob must get 403 calling /stations/speak, got {st_bob_speak}"

        # 4b. POST /api/v1/stations/station-01/speak routes guidance directly to ESP32 #2 (never browser!)
        speak_task = asyncio.create_task(asyncio.to_thread(
            alice.request, "POST", "/api/v1/stations/station-01/speak", {"text": "ضع إصبعك على حساس النبض", "language": "ar"}
        ))
        evs_sp, pcm_sp = await recv_until(ws, {"audio_end"})
        st_sp, sp_body = await speak_task
        assert st_sp == 200 and sp_body["delivered"] is True and sp_body["activeAudioOwner"] == "physical_device" and pcm_sp == 1920, \
            f"Expected physical delivery via /stations/speak: status={st_sp}, body={sp_body}, pcm={pcm_sp}"

        # 5. Real binary 8 kHz PCM16 uplink -> server resamples to 16 kHz for STT -> Assistant -> 8 kHz PCM16 downlink
        speech_state.next_stt_text = "مرحبا يا يرعاني"
        await ws.send(json.dumps({"type": "speech_start"}))
        await ws.send(build_pcm16_8k_mono(200))  # 3200 bytes @ 8 kHz -> 6400 bytes @ 16 kHz!
        await ws.send(json.dumps({"type": "speech_end"}))
        evs, pcm_bytes = await recv_until(ws, {"audio_end"})
        assert speech_state.stt_payload_sizes[-1] == 6400, f"Expected 16 kHz resampled 6400B STT input, got {speech_state.stt_payload_sizes[-1]}"
        audio_starts_5 = [e for e in evs if e.get("type") == "audio_start"]
        assert len(audio_starts_5) == 1
        seg_count_5 = int(audio_starts_5[0].get("segmentCount") or 1)
        expected_pcm_5 = seg_count_5 * 1920 + max(0, seg_count_5 - 1) * 2240
        assert pcm_bytes == expected_pcm_5, f"Expected {expected_pcm_5}B resampled 8 kHz downlink PCM ({seg_count_5} segs), got {pcm_bytes}"

        # 6. Voice exam command starts owned temperature exam on yaraani-sensor-01 + sends suspend_mic!
        await ws.send(json.dumps({"type": "text_turn", "text": "اشتي أقيس حرارتي"}))
        evs, _ = await recv_until(ws, {"audio_end"})
        assert any(e.get("type") == "suspend_mic" and e.get("reason") == "exam_measurement" for e in evs), \
            f"Expected suspend_mic(exam_measurement), got {evs}"

        # Verify Alice owns active session on real Sensor Node (esp32-medical-demo) and Bob cannot see it
        st, alice_sessions = alice.request("GET", "/api/v1/simulation/sessions?deviceId=esp32-medical-demo")
        assert st == 200 and len(alice_sessions) == 1 and alice_sessions[0]["status"] == "active"
        session_id = alice_sessions[0]["id"]
        st, bob_sessions = bob.request("GET", "/api/v1/simulation/sessions?deviceId=esp32-medical-demo")
        assert st == 200 and len(bob_sessions) == 0, "Bob must NOT see Alice's voice-started exam"

        # 7. Sensor Node posts reading with HC-SR04 positioning + surface temp
        st, reading = admin.request(
            "POST",
            "/api/v1/simulation/readings",
            {
                "deviceId": "esp32-medical-demo",
                "sessionId": session_id,
                "measurementId": "b02-dist-temp-1",
                "objectDetected": True,
                "temperatureC": 34.4,
                "distanceMm": 280,
                "positioningStatus": "in_range",
            },
            {"X-Device-Key": sensor_key},
        )
        assert st == 200 and reading["distanceMm"] == 280 and reading["positioningStatus"] == "in_range"

        # 8. Finish exam -> server pushes resume_mic to ESP32 #2!
        st, _ = alice.request("POST", f"/api/v1/simulation/sessions/{session_id}/finish")
        assert st == 200
        evs_res, _ = await recv_until(ws, {"resume_mic"})
        assert evs_res[-1]["reason"] == "exam_completed"

        # 9. Switch audioOwner to web_client -> ESP32 #2 receives audio_skipped (no duplicate audio!)
        st, web_snap = alice.request("PATCH", "/api/v1/stations/station-01/audio-owner", {"audioOwnerPreference": "web_client"})
        assert st == 200 and web_snap["activeAudioOwner"] == "web_client"
        await recv_until(ws, {"ready"})
        await ws.send(json.dumps({"type": "text_turn", "text": "مرحبا يا يرعاني"}))
        evs_skip, skip_pcm = await recv_until(ws, {"audio_skipped"})
        assert skip_pcm == 0 and evs_skip[-1]["reason"] == "audio_owner_web_client"

        # Hybrid: browser owns microphone, ESP32 owns speaker and must acknowledge playback.
        st_h, hybrid_snap = alice.request("PATCH", "/api/v1/stations/station-01/audio-owner", {"audioOwnerPreference": "hybrid"})
        assert st_h == 200 and hybrid_snap["activeAudioOwner"] == "hybrid"
        ready_events, _ = await recv_until(ws, {"ready"})
        assert ready_events[-1]["micSuspended"] is True
        await ws.send(json.dumps({"type": "speech_start"}))
        suspend_events, _ = await recv_until(ws, {"suspend_mic"})
        assert suspend_events[-1]["reason"] == "hybrid_browser_mic"
        await ws.send(json.dumps({"type": "speech_end"}))
        hybrid_task = asyncio.create_task(asyncio.to_thread(
            alice.request, "POST", "/api/v1/stations/station-01/speak", {"text": "اختبار الصوت الهجين", "language": "ar"}
        ))
        hybrid_events, hybrid_pcm = await recv_until(ws, {"audio_end"})
        turn = next(e["turnId"] for e in hybrid_events if e.get("type") == "audio_start")
        await asyncio.sleep(0.15)
        assert not hybrid_task.done(), "Hybrid must wait for device playback completion"
        await ws.send(json.dumps({"type": "playback_ended", "turnId": turn, "completed": True, "playedSamples": hybrid_pcm // 2}))
        st_h, hybrid_result = await hybrid_task
        assert st_h == 200 and hybrid_result["delivered"] is True and hybrid_result["activeAudioOwner"] == "hybrid"

        # P27-B04: Hybrid conversation summary opt-out vs opt-in, exam linking, finalization, emergency non-persistence, and isolation!
        opt_out_conv_id = "22222222-2222-4222-8222-222222222222"
        st_vo, _ = alice.request("POST", "/api/v1/assistant/voice", {
            "message": "عندي صداع خفيف",
            "conversationId": opt_out_conv_id,
        })
        assert st_vo == 200
        st_sl, summaries_optout = alice.request("GET", "/api/v1/conversations/summaries")
        assert st_sl == 200 and len(summaries_optout) == 0, f"Opt-out must save 0 summaries, got {summaries_optout}"

        st_pref, _ = alice.request("PUT", "/api/v1/preferences", {"autoSaveVoiceSummaries": True})
        assert st_pref == 200
        hybrid_conv_id = "33333333-3333-4333-8333-333333333333"
        # Emergency turn MUST NOT be persisted into conversation summaries
        st_em, _ = alice.request("POST", "/api/v1/assistant/voice", {
            "message": "عندي ألم شديد في الصدر وضيق تنفس",
            "conversationId": "44444444-4444-4444-8444-444444444444",
        })
        assert st_em == 200
        st_sl_em, summaries_em = alice.request("GET", "/api/v1/conversations/summaries")
        assert st_sl_em == 200 and len(summaries_em) == 0, f"Emergency turn must NOT persist summary: {summaries_em}"

        # Ordinary hybrid turn with opt-in persists structured summary + links owned exam + finalizes cleanly
        st_vh, _ = alice.request("POST", "/api/v1/assistant/voice", {
            "message": "أشعر بصداع وإرهاق اليوم",
            "sessionId": session_id,
            "conversationId": hybrid_conv_id,
        })
        assert st_vh == 200
        st_lk, _ = alice.request("POST", f"/api/v1/conversations/summaries/{hybrid_conv_id}/link-exam", {"sessionId": session_id})
        assert st_lk in (200, 204)
        st_bob_lk, _ = bob.request("POST", f"/api/v1/conversations/summaries/{hybrid_conv_id}/link-exam", {"sessionId": session_id})
        assert st_bob_lk == 404, f"Bob must NOT link Alice's exam to any summary, got {st_bob_lk}"
        st_fin, fin_sum = alice.request("POST", f"/api/v1/conversations/summaries/{hybrid_conv_id}/finalize")
        assert st_fin == 200 and fin_sum["status"] == "completed" and session_id in fin_sum["linkedExamIds"], \
            f"Expected completed summary with linked exam, got {st_fin} {fin_sum}"
        st_bob_sum, bob_sums = bob.request("GET", "/api/v1/conversations/summaries")
        assert st_bob_sum == 200 and len(bob_sums) == 0, "Bob must NOT see Alice's hybrid summaries"
        # Continue summary works cleanly on follow-up hybrid turn
        st_cont, _ = alice.request("POST", "/api/v1/assistant/voice", {
            "message": "هل تحسن وضعي؟",
            "continueSummaryId": hybrid_conv_id,
            "conversationId": "55555555-5555-4555-8555-555555555555",
        })
        assert st_cont == 200

        # Switch back to auto for disconnect fallback test
        st, _ = alice.request("PATCH", "/api/v1/stations/station-01/audio-owner", {"audioOwnerPreference": "auto"})
        assert st == 200

    # 10. After ESP32 #2 disconnects -> station seamlessly falls back to browser (web_client)!
    await asyncio.sleep(0.15)
    st, stations_after = alice.request("GET", "/api/v1/stations")
    assert st == 200 and stations_after[0]["audioNodeSocketConnected"] is False
    assert stations_after[0]["activeAudioOwner"] == "web_client"
    assert stations_after[0]["audioFallbackToBrowser"] is True
    st_fb, fb_body = alice.request("POST", "/api/v1/stations/station-01/speak", {"text": "اختبار البديل", "language": "ar"})
    assert st_fb == 200 and fb_body["delivered"] is False and fb_body["fallbackToBrowser"] is True

    # 11. Reconnect then revoke Audio Node -> active socket immediately closes & reconnect rejected!
    async with websockets.connect(ws_url, additional_headers=headers) as ws2:
        await recv_until(ws2, {"ready"})
        st, _ = admin.request("POST", "/api/v1/devices/yaraani-audio-01/revoke", headers={"X-Admin-Key": admin_key})
        assert st == 204
        closed_on_revoke = False
        try:
            await asyncio.wait_for(ws2.recv(), timeout=3.0)
        except Exception:
            closed_on_revoke = True
        assert closed_on_revoke, "Revoking Audio Node MUST terminate active /ws/device-audio socket"


def verify_launcher_contracts():
    """P28 regression guard for Launch-Yaraani.bat & yaraani_dual_esp32_orchestrator.ps1."""
    repo_root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    bat_path = os.path.join(repo_root, "Launch-Yaraani.bat")
    ps1_path = os.path.join(repo_root, "scripts", "yaraani_dual_esp32_orchestrator.ps1")
    with open(bat_path, "r", encoding="utf-8") as f:
        bat_txt = f.read()
    with open(ps1_path, "r", encoding="utf-8") as f:
        ps1_txt = f.read()
    assert "--skip-flash" in bat_txt and "YARAANI_NONINTERACTIVE" in bat_txt, \
        "Launch-Yaraani.bat must support --skip-flash and YARAANI_NONINTERACTIVE"
    assert "-EncodedCommand" in ps1_txt and "encodedBackendCmd" in ps1_txt, \
        "P28 P0 regression: Backend launcher must use -EncodedCommand so paths with spaces never break Start-Process quoting"
    assert "GPIO18" in ps1_txt and "audioNodeSocketConnected" in ps1_txt, \
        "P28 regression: Orchestrator must document GPIO18 dual LEDs and require WSS audioNodeSocketConnected in Step 11"


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--api-dll", required=True)
    args = parser.parse_args()
    verify_launcher_contracts()

    api_port = free_port()
    speech_port = free_port()
    admin_key = secrets.token_hex(32)
    speech_state = MockSpeechState()
    speech_server = start_mock_speech_worker(speech_port, speech_state)

    with tempfile.TemporaryDirectory(prefix="medicare-p27b02-") as tmp:
        env = os.environ.copy()
        env.update({
            "MEDICARE_ADMIN_KEY": admin_key,
            "MEDICARE_ADMIN_USERNAME": "alice",
            "MEDICARE_ADMIN_PASSWORD": "AliceStrongPassword123!",
            "MEDICARE_USER_USERNAME": "bob",
            "MEDICARE_USER_PASSWORD": "BobStrongPassword123!",
            "MEDICARE_DB_PATH": os.path.join(tmp, "p27b02.db"),
            "MEDICARE_AI_PROVIDER": "Fake",
            "MEDICARE_MQTT_ENABLED": "false",
            "MEDICARE_SPEECH_WORKER_URL": f"http://127.0.0.1:{speech_port}",
        })
        base_url = f"http://127.0.0.1:{api_port}"
        ws_url = f"ws://127.0.0.1:{api_port}/ws/device-audio"
        log_path = os.path.join(tmp, "server.log")
        with open(log_path, "wb") as logf:
            proc = subprocess.Popen(
                ["dotnet", args.api_dll, "--urls", base_url],
                env=env,
                stdout=logf,
                stderr=subprocess.STDOUT,
            )
        try:
            for _ in range(40):
                try:
                    with urllib.request.urlopen(base_url + "/health", timeout=1) as resp:
                        if resp.status == 200:
                            break
                except Exception:
                    time.sleep(0.25)
            else:
                raise RuntimeError("API did not become healthy in time")

            asyncio.run(run_ws_checks(base_url, ws_url, admin_key, speech_state))
            print("PASS: P27-B02 Dual-ESP32 station, /ws/device-audio PCM resampling, audioOwner fallback, exam mic suspension, HC-SR04, and revocation verified")
        except Exception:
            try:
                with open(log_path, "r", encoding="utf-8", errors="replace") as lf:
                    print("--- API SERVER LOG (tail) ---\n" + lf.read()[-4000:], flush=True)
            except Exception:
                pass
            raise
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
            speech_server.shutdown()


if __name__ == "__main__":
    main()
