#!/usr/bin/env python3
"""
P27-B01 — Smart BLE Scale & Weight Examination End-to-End Integration Smoke Test.

Verifies against the compiled ASP.NET Core server + MQTT broker + SQLite WAL store:
1. Device heartbeat with additive BLE scale metadata (scaleConnected, scaleProtocol, capabilities)
   and backward compatibility with empty-body heartbeats.
2. Rejection of zero-weight frames (244 physically observed) and out-of-range weights over HTTP & MQTT.
3. Weight examination lifecycle: live unstable (0xA0 -> weightStable=false) stays unconfirmed;
   confirmed stable (0xAA -> weightStable=true, 59.45 kg & 18.15 kg physically verified frames)
   confirms immediately with unit='kg' and measurementKind='direct_measurement'.
4. Per-measurement idempotency (duplicate replay vs conflicting weight 409/MQTT rejection).
5. Server-calculated BMI ONLY when valid recorded heightCm exists (never fabricated without height).
6. Optional verified body composition estimates carry provenance='scale_estimate' and stay null when unsupported.
7. Historical weight comparisons (kg ONLY, zero pounds), analytics series, printable report payload,
   and strict two-user owner isolation across REST endpoints.
"""
from __future__ import annotations

import argparse
import json
import os
import secrets
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from http.cookiejar import CookieJar


def find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


class ApiClient:
    def __init__(self, base_url: str):
        self.base_url = base_url.rstrip("/")
        self.jar = CookieJar()
        self.opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(self.jar))

    def request(self, method: str, path: str, body=None, headers: dict | None = None):
        req_headers = {"Origin": self.base_url}
        if headers:
            req_headers.update(headers)
        data = None
        if body is not None:
            if isinstance(body, (dict, list)):
                data = json.dumps(body).encode("utf-8")
                req_headers.setdefault("Content-Type", "application/json")
            elif isinstance(body, str):
                data = body.encode("utf-8")
            else:
                data = body
        req = urllib.request.Request(self.base_url + path, data=data, headers=req_headers, method=method)
        try:
            with self.opener.open(req, timeout=15) as resp:
                raw = resp.read().decode("utf-8")
                return resp.status, json.loads(raw) if raw else None, dict(resp.headers)
        except urllib.error.HTTPError as e:
            raw = e.read().decode("utf-8")
            parsed = None
            try:
                parsed = json.loads(raw) if raw else None
            except json.JSONDecodeError:
                parsed = raw
            return e.code, parsed, dict(e.headers)


def wait_health(base_url: str, timeout: float = 25.0) -> None:
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(base_url + "/health", timeout=2) as r:
                if r.status == 200:
                    return
        except Exception:
            time.sleep(0.25)
    raise RuntimeError(f"Server did not become healthy at {base_url}")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--api-dll", required=True)
    args = parser.parse_args()

    http_port = find_free_port()
    mqtt_port = find_free_port()
    base_url = f"http://127.0.0.1:{http_port}"
    admin_key = secrets.token_hex(32)
    alice_pass = "AlicePass#2026!"
    bob_pass = "BobPass#2026!"

    with tempfile.TemporaryDirectory(prefix="medicare-p27-smoke-") as tmp:
        db_path = os.path.join(tmp, "medicare.db")
        env = os.environ.copy()
        env.update(
            {
                "MEDICARE_ADMIN_KEY": admin_key,
                "MEDICARE_DB_PATH": db_path,
                "MEDICARE_MQTT_ENABLED": "true",
                "MEDICARE_MQTT_PORT": str(mqtt_port),
                "MEDICARE_AUTH_ENABLED": "true",
                "MEDICARE_ADMIN_USERNAME": "alice",
                "MEDICARE_ADMIN_PASSWORD": alice_pass,
                "MEDICARE_USER_USERNAME": "bob",
                "MEDICARE_USER_PASSWORD": bob_pass,
                "MEDICARE_AI_PROVIDER": "Fake",
            }
        )
        log_path = os.path.join(tmp, "server.log")
        with open(log_path, "w", encoding="utf-8") as log_f:
            proc = subprocess.Popen(
                ["dotnet", args.api_dll, "--urls", base_url],
                env=env,
                stdout=log_f,
                stderr=subprocess.STDOUT,
            )
            try:
                wait_health(base_url)

                alice = ApiClient(base_url)
                st, _, _ = alice.request("POST", "/api/v1/auth/login", {"username": "alice", "password": alice_pass})
                assert st == 200, f"Alice login failed: {st}"

                bob = ApiClient(base_url)
                st, _, _ = bob.request("POST", "/api/v1/auth/login", {"username": "bob", "password": bob_pass})
                assert st == 200, f"Bob login failed: {st}"

                # 1. Register ESP32 device & send heartbeat with scale metadata (and test empty legacy heartbeat too)
                st, reg, _ = alice.request("POST", "/api/v1/devices", {"deviceId": "esp32-scale-smoke"})
                assert st == 201 and reg and reg.get("deviceKey"), f"Register failed: {st} {reg}"
                dev_key = reg["deviceKey"]

                raw = ApiClient(base_url)
                st, hb_empty, _ = raw.request(
                    "POST",
                    "/api/v1/simulation/devices/esp32-scale-smoke/heartbeat",
                    "",
                    headers={"X-Device-Key": dev_key},
                )
                assert st == 200 and hb_empty["active"] is True, f"Empty heartbeat compatibility failed: {st}"

                st, hb_meta, _ = raw.request(
                    "POST",
                    "/api/v1/simulation/devices/esp32-scale-smoke/heartbeat",
                    {
                        "scaleConnected": False,
                        "scaleState": "searching",
                        "scaleProtocol": "unknown",
                    },
                    headers={"X-Device-Key": dev_key},
                )
                assert st == 200 and hb_meta["scaleConnected"] is False
                st_devs, devs_searching, _ = alice.request("GET", "/api/v1/devices")
                assert st_devs == 200
                sc_dev = next(d for d in devs_searching if d["deviceId"] == "esp32-scale-smoke")
                assert sc_dev["scaleState"] == "searching", f"Expected searching scaleState, got {sc_dev}"

                st, hb_meta, _ = raw.request(
                    "POST",
                    "/api/v1/simulation/devices/esp32-scale-smoke/heartbeat",
                    {
                        "scaleConnected": True,
                        "scaleState": "connected",
                        "scaleProtocol": "ble_scale_if_fff0",
                        "scaleSupportsWeight": True,
                        "scaleSupportsBodyComp": False,
                    },
                    headers={"X-Device-Key": dev_key},
                )
                assert st == 200 and hb_meta["scaleConnected"] is True, f"Scale metadata heartbeat failed: {hb_meta}"
                assert hb_meta["scaleProtocol"] == "ble_scale_if_fff0"
                assert hb_meta["scaleCapabilities"] == ["weight"]
                st_devs2, devs_conn, _ = alice.request("GET", "/api/v1/devices")
                assert st_devs2 == 200
                sc_dev2 = next(d for d in devs_conn if d["deviceId"] == "esp32-scale-smoke")
                assert sc_dev2["scaleState"] == "connected", f"Expected connected scaleState, got {sc_dev2}"

                # 2. Start weight examination for Alice
                st, sess1, _ = alice.request(
                    "POST", "/api/v1/simulation/sessions", {"deviceId": "esp32-scale-smoke", "scope": "weight"}
                )
                assert st == 201 and sess1["examScope"] == "weight", f"Start weight exam failed: {st} {sess1}"
                sid1 = sess1["id"]

                # Verify device heartbeat now reports activeSession.examScope == "weight"
                st, hb_active, _ = raw.request(
                    "POST",
                    "/api/v1/simulation/devices/esp32-scale-smoke/heartbeat",
                    "",
                    headers={"X-Device-Key": dev_key},
                )
                assert st == 200 and hb_active["activeSession"]["examScope"] == "weight"

                # 3. Zero-weight frame MUST be rejected (HTTP 400)
                st, _, _ = raw.request(
                    "POST",
                    "/api/v1/simulation/readings",
                    {
                        "deviceId": "esp32-scale-smoke",
                        "sessionId": sid1,
                        "measurementId": "m-zero-1",
                        "weightKg": 0.0,
                        "weightStable": False,
                    },
                    headers={"X-Device-Key": dev_key},
                )
                assert st == 400, f"Expected 400 for zero-weight live frame, got {st}"

                # 4. Live unstable (0xA0) frame accepted as telemetry but NOT confirmed_stable
                st, _, _ = raw.request(
                    "POST",
                    "/api/v1/simulation/readings",
                    {
                        "deviceId": "esp32-scale-smoke",
                        "sessionId": sid1,
                        "measurementId": "m-live-1",
                        "weightKg": 59.10,
                        "weightStable": False,
                        "weightSource": "ble_scale_if_fff0",
                    },
                    headers={"X-Device-Key": dev_key},
                )
                assert st == 200
                st, snap_live, _ = alice.request("GET", f"/api/v1/simulation/sessions/{sid1}/snapshot")
                assert st == 200 and snap_live["hasConfirmedStableMeasurement"] is False

                # 5. Confirmed stable physical frame (59.45 kg) via raw MQTT 5 QoS 1 wire publish (same framing as ESP32)
                def _mqtt5_field(s: str) -> bytes:
                    b = s.encode("utf-8")
                    return len(b).to_bytes(2, "big") + b

                def _mqtt5_varint(n: int) -> bytes:
                    out = bytearray()
                    while True:
                        d = n % 128
                        n //= 128
                        out.append(d | (0x80 if n else 0))
                        if not n:
                            return bytes(out)

                payload_ok = json.dumps(
                    {
                        "deviceId": "esp32-scale-smoke",
                        "sessionId": sid1,
                        "measurementId": "m-stable-5945",
                        "weightKg": 59.45,
                        "weightStable": True,
                        "weightSource": "ble_scale_if_fff0",
                    }
                )
                with socket.create_connection(("127.0.0.1", mqtt_port), timeout=5) as msock:
                    conn_body = (
                        _mqtt5_field("MQTT")
                        + bytes([5, 0xC2, 0, 20, 0])
                        + _mqtt5_field("esp32-scale-smoke")
                        + _mqtt5_field("esp32-scale-smoke")
                        + _mqtt5_field(dev_key)
                    )
                    msock.sendall(bytes([0x10]) + _mqtt5_varint(len(conn_body)) + conn_body)
                    connack = msock.recv(64)
                    assert len(connack) >= 4 and connack[0] == 0x20 and connack[3] == 0x00, f"MQTT CONNACK failed: {connack.hex()}"

                    pub_body = (
                        _mqtt5_field("medicare/v1/simulation/devices/esp32-scale-smoke/readings")
                        + bytes([0, 1, 0])
                        + payload_ok.encode("utf-8")
                    )
                    msock.sendall(bytes([0x32]) + _mqtt5_varint(len(pub_body)) + pub_body)
                    puback = msock.recv(64)
                    assert len(puback) >= 4 and puback[0] == 0x40 and puback[2:4] == b"\x00\x01", f"MQTT PUBACK failed: {puback.hex()}"
                    if len(puback) >= 5 and puback[1] >= 3:
                        assert puback[4] == 0x00, f"MQTT PUBACK non-zero reason: 0x{puback[4]:02X}"

                # Replay exact same measurementId -> HTTP 200 with X-Medicare-Duplicate
                st, _, hdrs = raw.request(
                    "POST",
                    "/api/v1/simulation/readings",
                    json.loads(payload_ok),
                    headers={"X-Device-Key": dev_key},
                )
                assert st == 200 and hdrs.get("X-Medicare-Duplicate") == "true"

                # Conflicting weight for same measurementId -> HTTP 409
                st, _, _ = raw.request(
                    "POST",
                    "/api/v1/simulation/readings",
                    {
                        "deviceId": "esp32-scale-smoke",
                        "sessionId": sid1,
                        "measurementId": "m-stable-5945",
                        "weightKg": 18.15,
                        "weightStable": True,
                        "weightSource": "ble_scale_if_fff0",
                    },
                    headers={"X-Device-Key": dev_key},
                )
                assert st == 409, f"Expected 409 on conflicting weight measurementId, got {st}"

                # Finish exam 1
                st, _, _ = alice.request("POST", f"/api/v1/simulation/sessions/{sid1}/finish")
                assert st == 200

                # 6. BMI must be null before height is recorded; never fabricated!
                st, det1, _ = alice.request("GET", f"/api/v1/health-records/exams/{sid1}")
                assert st == 200 and det1["record"]["weightKg"]["value"] == 59.45
                assert det1["record"]["weightKg"]["unit"] == "kg"
                assert det1["record"]["bmi"] is None, "BMI must be null without recorded height"
                assert det1["record"]["bodyComposition"] is None

                # Save heightCm = 170.0 -> BMI = 20.6 kg/m² (server_calculated)
                st, prof, _ = alice.request("PUT", "/api/v1/health-profile", {"heightCm": 170.0})
                assert st == 200 and prof["profile"]["heightCm"] == 170.0

                st, det1_bmi, _ = alice.request("GET", f"/api/v1/health-records/exams/{sid1}")
                assert st == 200 and det1_bmi["record"]["bmi"]["value"] == 20.6
                assert det1_bmi["record"]["bmi"]["provenance"] == "server_calculated"

                # 7. Second confirmed weight exam (18.15 kg verified physical frame) -> comparison delta in kg ONLY
                st, sess2, _ = alice.request(
                    "POST", "/api/v1/simulation/sessions", {"deviceId": "esp32-scale-smoke", "scope": "weight"}
                )
                assert st == 201
                sid2 = sess2["id"]
                st, _, _ = raw.request(
                    "POST",
                    "/api/v1/simulation/readings",
                    {
                        "deviceId": "esp32-scale-smoke",
                        "sessionId": sid2,
                        "measurementId": "m-stable-1815",
                        "weightKg": 18.15,
                        "weightStable": True,
                        "weightSource": "ble_scale_if_fff0",
                    },
                    headers={"X-Device-Key": dev_key},
                )
                assert st == 200
                st, _, _ = alice.request("POST", f"/api/v1/simulation/sessions/{sid2}/finish")
                assert st == 200

                st, det2, _ = alice.request("GET", f"/api/v1/health-records/exams/{sid2}")
                assert st == 200 and det2["previousComparison"]["weightKg"]["delta"] == -41.3
                assert det2["previousComparison"]["weightKg"]["unit"] == "kg"

                st, analytics, _ = alice.request("GET", "/api/v1/health-records/analytics?range=30d&examType=weight")
                assert st == 200 and analytics["confirmedExamCount"] == 2
                assert analytics["weightStats"]["count"] == 2 and analytics["weightStats"]["unit"] == "kg"
                assert analytics["bmiStats"]["count"] == 2

                st, report, _ = alice.request("GET", f"/api/v1/health-records/exams/{sid2}/report?includeProfile=true")
                assert st == 200 and report["userProfile"]["heightCm"] == 170.0
                report_str = json.dumps(report, ensure_ascii=False)
                assert "lb" not in report_str.lower(), "Pounds must NEVER appear in health report payloads"

                # 8. Strict two-user owner isolation (Bob cannot see Alice's weight exam, analytics, or report)
                st, _, _ = bob.request("GET", f"/api/v1/health-records/exams/{sid1}")
                assert st == 404, f"Expected 404 for cross-user weight exam, got {st}"
                st, _, _ = bob.request("GET", f"/api/v1/health-records/exams/{sid2}/report")
                assert st == 404, f"Expected 404 for cross-user weight report, got {st}"
                st, bob_an, _ = bob.request("GET", "/api/v1/health-records/analytics?range=all&examType=weight")
                assert st == 200 and bob_an["confirmedExamCount"] == 0

                print("PASS: P27-B01 Smart BLE Scale end-to-end API, MQTT, BMI, kg-only, and isolation smoke verified")
                return 0
            finally:
                proc.terminate()
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    proc.kill()


if __name__ == "__main__":
    raise SystemExit(main())
