#!/usr/bin/env python3
"""
P16 Intelligent Examination & Sensor Integration — Live Backend Verification Smoke Test.

Verifies against a running MediCareAI.Api instance (and across restart):
1. Cross-device session ownership isolation (Device B rejected from submitting into Device A's session).
2. Independent HR acceptance while SpO2 is null/acquiring + HW-511 independence from MAX30100.
3. Finger removal (all-null trailing reading) preserves accepted ExamResultSnapshot measurements
   with completionStatus='partial' and accurate missingFields=['spo2Percent'].
4. Duplicate measurementId idempotency (200/201 identical retry) vs payload conflict (409).
5. Historical snapshot immutability after exam completion (subsequent reading returns 409).
6. Authoritative AI examination context (Groq mock inspects prompt payload to confirm accepted
   values, units, per-metric capturedUtc timestamps, partial completeness, and hardwareScope).
"""
from __future__ import annotations

import argparse
import http.server
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path


def req_json(method: str, url: str, body: dict | None = None, headers: dict | None = None) -> tuple[int, dict]:
    data = json.dumps(body).encode("utf-8") if body is not None else None
    hdrs = {"Content-Type": "application/json", **(headers or {})}
    req = urllib.request.Request(url, data=data, headers=hdrs, method=method)
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            raw = r.read().decode("utf-8")
            return r.status, json.loads(raw) if raw else {}
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8", errors="replace")
        try:
            return exc.code, json.loads(raw) if raw else {}
        except Exception:
            return exc.code, {"raw": raw}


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


class CaptureGroqHandler(http.server.BaseHTTPRequestHandler):
    captured_prompts: list[str] = []

    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        raw = self.rfile.read(length).decode("utf-8")
        payload = json.loads(raw)
        msgs = payload.get("messages") or []
        combined = "\n".join(str(m.get("content") or "") for m in msgs)
        self.__class__.captured_prompts.append(combined)
        reply = {
            "id": "chatcmpl-p16-mock",
            "model": payload.get("model", "openai/gpt-oss-20b"),
            "choices": [
                {
                    "index": 0,
                    "message": {
                        "role": "assistant",
                        "content": "حرارة السطح المسجلة هي 36.7 درجة ومعدل النبض 74 نبضة في الدقيقة، بينما تشبع الأكسجين غير متاح في هذا الفحص الجزئي.",
                    },
                    "finish_reason": "stop",
                }
            ],
            "usage": {"prompt_tokens": 120, "completion_tokens": 30, "total_tokens": 150},
        }
        out = json.dumps(reply).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(out)))
        self.end_headers()
        self.wfile.write(out)

    def log_message(self, format, *args):
        return


def main() -> int:
    parser = argparse.ArgumentParser(description="P16 Examination & Sensor Integration smoke test")
    parser.add_argument("--api-dll", required=True)
    parser.add_argument("--port", type=int, default=5198)
    args = parser.parse_args()

    tmp_dir = Path(tempfile.mkdtemp(prefix="p16_exam_smoke_"))
    db_path = tmp_dir / "p16.db"
    admin_key = "p16-exam-smoke-admin-key-0123456789abcdef"
    base_url = f"http://127.0.0.1:{args.port}"

    CaptureGroqHandler.captured_prompts.clear()
    mock_groq = http.server.ThreadingHTTPServer(("127.0.0.1", 0), CaptureGroqHandler)
    mock_port = mock_groq.server_address[1]
    mock_thread = threading.Thread(target=mock_groq.serve_forever, daemon=True)
    mock_thread.start()

    env = os.environ.copy()
    env.update({
        "MEDICARE_DB_PATH": str(db_path),
        "MEDICARE_ADMIN_KEY": admin_key,
        "MEDICARE_MQTT_ENABLED": "false",
        "MEDICARE_AI_PROVIDER": "Groq",
        "GROQ_API_KEY": "gsk_mock_p16_test_key_never_external",
        "MEDICARE_GROQ_ENDPOINT": f"http://127.0.0.1:{mock_port}/openai/v1/chat/completions",
        "MEDICARE_GROQ_MODEL": "openai/gpt-oss-20b",
    })

    def start_api():
        proc = subprocess.Popen(
            ["dotnet", args.api_dll, "--urls", base_url],
            env=env,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        wait_health(base_url)
        return proc

    proc = start_api()
    try:
        admin_hdr = {"X-Admin-Key": admin_key}

        # 1. Register two devices to prove strict cross-device session ownership isolation
        st, dev_a = req_json("POST", f"{base_url}/api/v1/devices", {"deviceId": "esp32-p16-a"}, admin_hdr)
        assert st == 201, f"Register A failed: {st} {dev_a}"
        key_a = dev_a["deviceKey"]

        st, dev_b = req_json("POST", f"{base_url}/api/v1/devices", {"deviceId": "esp32-p16-b"}, admin_hdr)
        assert st == 201, f"Register B failed: {st} {dev_b}"
        key_b = dev_b["deviceKey"]

        # Start session on Device A
        st, sess = req_json("POST", f"{base_url}/api/v1/simulation/sessions", {"deviceId": "esp32-p16-a"}, admin_hdr)
        assert st == 201, f"Start session failed: {st} {sess}"
        sess_id = sess["id"]

        # Device B must be rejected from submitting into Device A's session
        st, _ = req_json(
            "POST",
            f"{base_url}/api/v1/simulation/readings",
            {"deviceId": "esp32-p16-b", "sessionId": sess_id, "measurementId": "b-cross-1", "temperatureC": 36.5, "objectDetected": True},
            {"X-Device-Key": key_b},
        )
        assert st == 409, f"Expected 409 cross-device session conflict, got {st}"

        # 2. Submit two consistent surface temp readings (objectDetected=true), then two consistent HR readings
        #    with objectDetected=false and spo2Percent=null (proving HW-511 independence & independent HR/SpO2!)
        readings_to_send = [
            {"deviceId": "esp32-p16-a", "sessionId": sess_id, "measurementId": "p16-m1", "temperatureC": 36.6, "objectDetected": True},
            {"deviceId": "esp32-p16-a", "sessionId": sess_id, "measurementId": "p16-m2", "temperatureC": 36.7, "objectDetected": True},
            {"deviceId": "esp32-p16-a", "sessionId": sess_id, "measurementId": "p16-m3", "heartRateBpm": 74, "spo2Percent": None, "objectDetected": False},
            {"deviceId": "esp32-p16-a", "sessionId": sess_id, "measurementId": "p16-m4", "heartRateBpm": 74, "spo2Percent": None, "objectDetected": False},
            # Finger removed / stepped away trailing frame (all null!)
            {"deviceId": "esp32-p16-a", "sessionId": sess_id, "measurementId": "p16-m5", "temperatureC": None, "heartRateBpm": None, "spo2Percent": None, "objectDetected": False},
        ]
        for payload in readings_to_send:
            st, _ = req_json("POST", f"{base_url}/api/v1/simulation/readings", payload, {"X-Device-Key": key_a})
            assert st in (200, 201), f"Reading ingest failed: {st} for {payload['measurementId']}"

        # 3. Duplicate identical measurementId -> idempotent accept; conflicting payload -> 409
        st, _ = req_json("POST", f"{base_url}/api/v1/simulation/readings", readings_to_send[1], {"X-Device-Key": key_a})
        assert st in (200, 201), f"Expected idempotent duplicate accept, got {st}"
        conflict_payload = {**readings_to_send[1], "temperatureC": 39.9}
        st, _ = req_json("POST", f"{base_url}/api/v1/simulation/readings", conflict_payload, {"X-Device-Key": key_a})
        assert st == 409, f"Expected 409 DuplicateConflict on modified payload, got {st}"

        # 4. Finish exam with partial results (Temp + HR accepted, SpO2 missing)
        st, ended = req_json("POST", f"{base_url}/api/v1/simulation/sessions/{sess_id}/finish", {}, admin_hdr)
        assert st == 200 and ended["status"] == "completed", f"Finish session failed: {st} {ended}"

        # 5. Historical snapshot immutability: post-completion reading MUST return 409
        st, _ = req_json(
            "POST",
            f"{base_url}/api/v1/simulation/readings",
            {"deviceId": "esp32-p16-a", "sessionId": sess_id, "measurementId": "p16-late", "spo2Percent": 99, "objectDetected": True},
            {"X-Device-Key": key_a},
        )
        assert st == 409, f"Expected 409 on completed session write, got {st}"

        # 6. Restart server to verify SQLite durability of partial accepted snapshot
        proc.terminate()
        proc.wait(timeout=10)
        proc = start_api()

        st, details = req_json("GET", f"{base_url}/api/v1/simulation/sessions/{sess_id}", None, admin_hdr)
        assert st == 200, f"Get session details after restart failed: {st}"
        snap = details["snapshot"]
        assert snap["completionStatus"] == "partial", f"Expected partial completionStatus, got: {snap}"
        assert snap["surfaceTemperatureC"]["value"] == 36.7
        assert snap["surfaceTemperatureC"]["provenance"] == "confirmed_stable"
        assert snap["heartRateBpm"]["value"] == 74
        assert snap["heartRateBpm"]["provenance"] == "confirmed_stable"
        assert snap["spo2Percent"] is None
        assert snap["missingFields"] == ["spo2Percent", "weightKg"]

        # 7. AI Examination Awareness: verify Groq prompt receives accepted snapshot, units, timestamps,
        #    partial completeness, and hardwareScope (never substituting trailing all-null raw frame!)
        st, chat = req_json(
            "POST",
            f"{base_url}/api/v1/assistant/chat",
            {
                "sessionId": sess_id,
                "message": "ما نتائج فحصي الأخير؟",
                "externalAiConsent": True,
            },
            admin_hdr,
        )
        assert st == 200, f"Assistant chat failed: {st} {chat}"
        assert len(CaptureGroqHandler.captured_prompts) == 1
        prompt_text = CaptureGroqHandler.captured_prompts[0]
        assert "measurementCompleteness: partial" in prompt_text, f"Missing partial completeness in prompt: {prompt_text}"
        assert "acceptedSurfaceTemperatureC: 36.7 °C" in prompt_text, f"Missing accepted surface temp in prompt: {prompt_text}"
        assert "acceptedHeartRateBpm: 74 bpm" in prompt_text, f"Missing accepted HR in prompt: {prompt_text}"
        assert "capturedUtc=" in prompt_text, f"Missing per-metric capturedUtc timestamp in prompt: {prompt_text}"
        assert "missingExamFields: spo2Percent" in prompt_text, f"Missing missingExamFields in prompt: {prompt_text}"
        assert "no blood pressure, ECG, or glucose" in prompt_text, f"Missing hardwareScope limitation in prompt: {prompt_text}"

        print("PASS: P16 examination snapshot, partial results, immutability, ownership isolation, restart durability, and AI context verified")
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
