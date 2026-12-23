#!/usr/bin/env python3
"""
P09-B2 / P09-B2-FIX-01 — Measurement Idempotency (HTTP, MQTT, Conflict, Concurrency,
Closed Session, Revocation, Trim Survival, SignalR, lastSeenUtc & Restart) smoke test.
"""

from __future__ import annotations

import argparse
import concurrent.futures
import json
import sqlite3
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

import paho.mqtt.client as mqtt
from websockets.sync.client import connect as ws_connect

RECORD_SEP = "\x1e"


def http_req(
    base_url: str,
    method: str,
    path: str,
    body: dict[str, Any] | None = None,
    headers: dict[str, str] | None = None,
    expected: int | tuple[int, ...] = 200,
) -> tuple[int, Any, dict[str, str]]:
    url = base_url.rstrip("/") + path
    hdrs = dict(headers or {})
    data = None if body is None else json.dumps(body).encode("utf-8")
    if body is not None:
        hdrs.setdefault("Content-Type", "application/json")
    req = urllib.request.Request(url, data=data, headers=hdrs, method=method)
    expected_codes = (expected,) if isinstance(expected, int) else expected
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            resp_hdrs = {k.lower(): v for k, v in resp.headers.items()}
            assert resp.status in expected_codes, (method, path, resp.status, expected_codes, raw[:300])
            return resp.status, (json.loads(raw) if raw else None), resp_hdrs
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8", errors="replace")
        resp_hdrs = {k.lower(): v for k, v in exc.headers.items()}
        assert exc.code in expected_codes, (method, path, exc.code, expected_codes, raw[:300])
        parsed = None
        if raw:
            try:
                parsed = json.loads(raw)
            except json.JSONDecodeError:
                parsed = raw
        return exc.code, parsed, resp_hdrs


def get_device_last_seen(base_url: str, admin_hdr: dict[str, str], device_id: str) -> str | None:
    _, devices, _ = http_req(base_url, "GET", "/api/v1/devices", headers=admin_hdr, expected=200)
    for d in devices:
        if d["deviceId"] == device_id:
            return d["lastSeenUtc"]
    raise AssertionError(f"Device {device_id} not found")


class SignalRListener:
    def __init__(self, base_url: str, admin_key: str) -> None:
        ws_url = base_url.rstrip("/").replace("http://", "ws://", 1) + "/hubs/simulation"
        self._ws = ws_connect(ws_url, additional_headers={"X-Admin-Key": admin_key}, open_timeout=10)
        self._ws.send(json.dumps({"protocol": "json", "version": 1}) + RECORD_SEP)
        hs = self._ws.recv(timeout=5)
        assert hs == "{}" + RECORD_SEP, f"Unexpected SignalR handshake: {hs!r}"
        self._buf: list[tuple[str, Any]] = []

    def _poll_frames(self, timeout: float) -> None:
        raw = self._ws.recv(timeout=timeout)
        for frame in raw.split(RECORD_SEP):
            if not frame:
                continue
            msg = json.loads(frame)
            if msg.get("type") == 1:
                self._buf.append((msg["target"], msg["arguments"][0]))

    def wait_reading(self, predicate, timeout: float = 5.0) -> dict[str, Any]:
        deadline = time.time() + timeout
        while True:
            for idx, (target, payload) in enumerate(self._buf):
                if target == "ReadingReceived" and predicate(payload):
                    self._buf.pop(idx)
                    return payload
            rem = deadline - time.time()
            if rem <= 0:
                raise AssertionError(f"Timed out waiting for ReadingReceived; buffered={self._buf[:5]}")
            self._poll_frames(min(rem, 0.5))

    def assert_no_reading(self, device_id: str, timeout: float = 0.6) -> None:
        deadline = time.time() + timeout
        while True:
            for target, payload in list(self._buf):
                if target == "ReadingReceived" and payload.get("deviceId") == device_id:
                    raise AssertionError(f"Unexpected duplicate/conflict ReadingReceived for {device_id}: {payload}")
            rem = deadline - time.time()
            if rem <= 0:
                return
            try:
                self._poll_frames(min(rem, 0.2))
            except TimeoutError:
                return

    def drain_readings(self, device_id: str, expected_id: str, wait_sec: float = 0.8) -> int:
        count = 0
        deadline = time.time() + wait_sec
        while True:
            remaining: list[tuple[str, Any]] = []
            for target, payload in self._buf:
                if target == "ReadingReceived" and payload.get("deviceId") == device_id and payload.get("id") == expected_id:
                    count += 1
                else:
                    remaining.append((target, payload))
            self._buf = remaining
            rem = deadline - time.time()
            if rem <= 0:
                return count
            try:
                self._poll_frames(min(rem, 0.2))
            except TimeoutError:
                return count

    def close(self) -> None:
        self._ws.close()


class MqttDeviceClient:
    """Persistent MQTT v5 client for a single device (clean_start=True), matching mqtt_smoke.py
    and avoiding rapid-fire same-client_id session-takeover races on 2-core CI runners."""

    def __init__(self, host: str, port: int, device_id: str, device_key: str) -> None:
        self._device_id = device_id
        self._topic = f"medicare/v1/simulation/devices/{device_id}/readings"
        self._connected = threading.Event()
        self._pub_lock = threading.Lock()
        self._pub_event: threading.Event | None = None
        self._pub_code: int | None = None
        self._client = mqtt.Client(
            mqtt.CallbackAPIVersion.VERSION2,
            client_id=device_id,
            protocol=mqtt.MQTTv5,
            reconnect_on_failure=False,
        )
        self._client.username_pw_set(device_id, device_key)
        self._client.on_connect = self._on_connect
        self._client.on_publish = self._on_publish
        self._client.connect(host, port, keepalive=30, clean_start=True)
        self._client.loop_start()
        if not self._connected.wait(8):
            self.close()
            raise AssertionError(f"MQTT connect failed for {device_id}")

    def _on_connect(self, _c, _u, _f, reason_code, _props) -> None:
        if int(reason_code.value) == 0:
            self._connected.set()

    def _on_publish(self, _c, _u, _mid, reason_code, _props) -> None:
        with self._pub_lock:
            self._pub_code = int(reason_code.value)
            if self._pub_event is not None:
                self._pub_event.set()

    def publish_qos1(self, payload: dict[str, Any], expect_success: bool = True) -> int:
        ev = threading.Event()
        with self._pub_lock:
            self._pub_event = ev
            self._pub_code = None
        info = self._client.publish(self._topic, json.dumps(payload), qos=1, retain=False)
        assert info.rc == mqtt.MQTT_ERR_SUCCESS, f"MQTT publish enqueue failed for {self._device_id}: rc={info.rc}"
        assert ev.wait(8), f"MQTT PUBACK not received for {self._device_id}"
        with self._pub_lock:
            code = self._pub_code
        assert code is not None, f"Missing MQTT PUBACK reason code for {self._device_id}"
        if expect_success:
            assert code == 0, f"Expected MQTT PUBACK Success (0), got {code}"
        else:
            assert code != 0, f"Expected MQTT PUBACK rejection (!= 0), got Success (0)"
        return code

    def close(self) -> None:
        try:
            self._client.disconnect()
        finally:
            self._client.loop_stop()

    def __enter__(self) -> "MqttDeviceClient":
        return self

    def __exit__(self, *_exc) -> None:
        self.close()


def check_sqlite_integrity(db_path: str | None) -> None:
    if not db_path:
        return
    conn = sqlite3.connect(db_path)
    try:
        integrity = [r[0] for r in conn.execute("PRAGMA integrity_check").fetchall()]
        assert integrity == ["ok"], f"SQLite integrity check failed: {integrity}"
        conn.execute("PRAGMA foreign_keys = ON")
        fk = conn.execute("PRAGMA foreign_key_check").fetchall()
        assert fk == [], f"SQLite FK violations: {fk}"
    finally:
        conn.close()


def phase_run(base_url: str, admin_key: str, mqtt_port: int, state_file: Path, db_path: str | None) -> None:
    admin_hdr = {"X-Admin-Key": admin_key}

    _, caps, _ = http_req(base_url, "GET", "/api/v1/capabilities")
    assert caps.get("measurementIdempotency") is True, caps

    dev_a = "idem-dev-a"
    dev_b = "idem-dev-b"
    _, reg_a, _ = http_req(base_url, "POST", "/api/v1/devices", {"deviceId": dev_a}, admin_hdr, 201)
    _, reg_b, _ = http_req(base_url, "POST", "/api/v1/devices", {"deviceId": dev_b}, admin_hdr, 201)
    key_a = reg_a["deviceKey"]
    key_b = reg_b["deviceKey"]

    _, sa, _ = http_req(base_url, "POST", "/api/v1/simulation/sessions", {"deviceId": dev_a}, admin_hdr, 201)
    _, sb, _ = http_req(base_url, "POST", "/api/v1/simulation/sessions", {"deviceId": dev_b}, admin_hdr, 201)

    p_http = {
        "deviceId": dev_a,
        "sessionId": sa["id"],
        "temperatureC": 36.8,
        "heartRateBpm": 75,
        "spo2Percent": 98,
        "objectDetected": True,
        "measurementId": "http-m-001",
    }
    p_dev_b = {
        "deviceId": dev_b,
        "sessionId": sb["id"],
        "temperatureC": 37.1,
        "heartRateBpm": 80,
        "spo2Percent": 97,
        "objectDetected": True,
        "measurementId": "http-m-001",
    }
    p_mqtt = {
        "deviceId": dev_a,
        "sessionId": sa["id"],
        "temperatureC": 36.9,
        "heartRateBpm": 76,
        "spo2Percent": 99,
        "objectDetected": True,
        "measurementId": "mqtt-m-001",
    }
    p_race = {
        "deviceId": dev_a,
        "sessionId": sa["id"],
        "temperatureC": 37.0,
        "heartRateBpm": 79,
        "spo2Percent": 98,
        "objectDetected": True,
        "measurementId": "race-m-001",
    }
    p_trim = {
        "deviceId": dev_a,
        "temperatureC": 36.6,
        "heartRateBpm": 70,
        "spo2Percent": 98,
        "objectDetected": True,
        "measurementId": "trimmed-m-001",
    }

    sr = SignalRListener(base_url, admin_key)
    try:
        with MqttDeviceClient("127.0.0.1", mqtt_port, dev_a, key_a) as mqtt_a:
            # 1. Invalid measurementId rejected (400), no SignalR event
            for bad_mid in ("", "has space", "a" * 129, "<script>"):
                http_req(
                    base_url,
                    "POST",
                    "/api/v1/simulation/readings",
                    {"deviceId": dev_a, "sessionId": sa["id"], "temperatureC": 36.8, "measurementId": bad_mid},
                    {"X-Device-Key": key_a},
                    400,
                )
            sr.assert_no_reading(dev_a, timeout=0.3)

            # 2. HTTP initial send -> stored once + 1 SignalR ReadingReceived
            _, r_http1, h1 = http_req(base_url, "POST", "/api/v1/simulation/readings", p_http, {"X-Device-Key": key_a}, 200)
            assert "x-medicare-duplicate" not in h1
            assert r_http1["measurementId"] == "http-m-001"
            sr_evt = sr.wait_reading(lambda p: p["id"] == r_http1["id"])
            assert sr_evt["measurementId"] == "http-m-001"

            seen_before_dup = get_device_last_seen(base_url, admin_hdr, dev_a)
            assert seen_before_dup is not None
            time.sleep(0.05)

            # Exact matching HTTP retry -> 200 + X-Medicare-Duplicate: true + same ID + NO SignalR + NO lastSeenUtc change
            _, r_http1_dup, h1_dup = http_req(base_url, "POST", "/api/v1/simulation/readings", p_http, {"X-Device-Key": key_a}, 200)
            assert h1_dup.get("x-medicare-duplicate") == "true"
            assert r_http1_dup["id"] == r_http1["id"]
            sr.assert_no_reading(dev_a, timeout=0.4)
            assert get_device_last_seen(base_url, admin_hdr, dev_a) == seen_before_dup, "Duplicate HTTP retry must NOT update lastSeenUtc"

            # Conflicting HTTP payloads for same measurementId -> 409 Conflict, NO SignalR, NO lastSeenUtc change
            for variant in (
                {**p_http, "heartRateBpm": 99},
                {**p_http, "temperatureC": 38.5},
                {**p_http, "spo2Percent": 91},
                {**p_http, "objectDetected": False},
                {**p_http, "sessionId": None},
            ):
                _, _, h_conf = http_req(base_url, "POST", "/api/v1/simulation/readings", variant, {"X-Device-Key": key_a}, 409)
                assert "x-medicare-duplicate" not in h_conf
            sr.assert_no_reading(dev_a, timeout=0.4)
            assert get_device_last_seen(base_url, admin_hdr, dev_a) == seen_before_dup, "Conflict HTTP must NOT update lastSeenUtc"

            # Unauthorized key with existing measurementId still returns 401
            http_req(base_url, "POST", "/api/v1/simulation/readings", p_http, {"X-Device-Key": key_b}, 401)

            # 3. Cross-device scoping: Device B can independently use "http-m-001"
            _, r_b1, hb1 = http_req(base_url, "POST", "/api/v1/simulation/readings", p_dev_b, {"X-Device-Key": key_b}, 200)
            assert "x-medicare-duplicate" not in hb1
            assert r_b1["id"] != r_http1["id"]
            sr.wait_reading(lambda p: p["id"] == r_b1["id"])

            # 4. Cross-protocol HTTP -> MQTT: exact match succeeds silently; conflict rejected via MQTT PUBACK
            mqtt_a.publish_qos1(p_http, expect_success=True)
            mqtt_a.publish_qos1({**p_http, "heartRateBpm": 111}, expect_success=False)
            sr.assert_no_reading(dev_a, timeout=0.5)
            assert get_device_last_seen(base_url, admin_hdr, dev_a) == seen_before_dup, "Duplicate/conflict MQTT must NOT update lastSeenUtc"

            # Verify Heartbeat DOES update lastSeenUtc
            _, hb_res, _ = http_req(base_url, "POST", f"/api/v1/simulation/devices/{dev_a}/heartbeat", headers={"X-Device-Key": key_a}, expected=200)
            assert hb_res["lastSeenUtc"] != seen_before_dup, "Heartbeat must advance lastSeenUtc"

            # 5. Cross-protocol MQTT -> MQTT & MQTT -> HTTP (exact match + conflict)
            mqtt_a.publish_qos1(p_mqtt, expect_success=True)
            r_mqtt1 = sr.wait_reading(lambda p: p.get("measurementId") == "mqtt-m-001")
            seen_after_mqtt = get_device_last_seen(base_url, admin_hdr, dev_a)
            time.sleep(0.05)

            mqtt_a.publish_qos1(p_mqtt, expect_success=True)
            mqtt_a.publish_qos1({**p_mqtt, "spo2Percent": 88}, expect_success=False)
            _, r_mqtt_http_dup, h_mh_dup = http_req(base_url, "POST", "/api/v1/simulation/readings", p_mqtt, {"X-Device-Key": key_a}, 200)
            assert h_mh_dup.get("x-medicare-duplicate") == "true" and r_mqtt_http_dup["id"] == r_mqtt1["id"]
            http_req(base_url, "POST", "/api/v1/simulation/readings", {**p_mqtt, "temperatureC": 39.2}, {"X-Device-Key": key_a}, 409)
            sr.assert_no_reading(dev_a, timeout=0.4)
            assert get_device_last_seen(base_url, admin_hdr, dev_a) == seen_after_mqtt

            # 6a. Concurrency (identical payloads): 10 parallel requests -> 1 accepted, 9 duplicates, 1 SignalR event
            def _send_same(_idx: int) -> tuple[int, str, bool]:
                st, res, hdrs = http_req(base_url, "POST", "/api/v1/simulation/readings", p_race, {"X-Device-Key": key_a}, 200)
                return st, res["id"], hdrs.get("x-medicare-duplicate") == "true"

            with concurrent.futures.ThreadPoolExecutor(max_workers=10) as pool:
                race_results = [f.result() for f in [pool.submit(_send_same, i) for i in range(10)]]

            race_ids = {rid for _, rid, _ in race_results}
            assert len(race_ids) == 1, f"Concurrent requests created multiple Reading IDs: {race_ids}"
            race_id = next(iter(race_ids))
            assert sum(1 for _, _, d in race_results if d) == 9
            assert sr.drain_readings(dev_a, race_id, wait_sec=0.7) == 1

            # 6b. Concurrency (mixed payloads): 5 payload-A + 5 payload-B -> 1 accepted, 4 exact duplicates, 5 conflicts (409), 1 SignalR event
            p_mix_a = {**p_race, "measurementId": "race-mix-001", "heartRateBpm": 81}
            p_mix_b = {**p_race, "measurementId": "race-mix-001", "heartRateBpm": 92}

            def _send_mix(idx: int) -> tuple[int, str | None, bool]:
                payload = p_mix_a if idx % 2 == 0 else p_mix_b
                st, res, hdrs = http_req(base_url, "POST", "/api/v1/simulation/readings", payload, {"X-Device-Key": key_a}, (200, 409))
                return st, (res["id"] if st == 200 else None), hdrs.get("x-medicare-duplicate") == "true"

            with concurrent.futures.ThreadPoolExecutor(max_workers=10) as pool:
                mix_results = [f.result() for f in [pool.submit(_send_mix, i) for i in range(10)]]

            accepted_mix = [r for r in mix_results if r[0] == 200 and not r[2]]
            dup_mix = [r for r in mix_results if r[0] == 200 and r[2]]
            conflict_mix = [r for r in mix_results if r[0] == 409]
            assert len(accepted_mix) == 1 and len(dup_mix) == 4 and len(conflict_mix) == 5, (
                len(accepted_mix), len(dup_mix), len(conflict_mix)
            )
            mix_id = accepted_mix[0][1]
            assert all(r[1] == mix_id for r in dup_mix)
            assert sr.drain_readings(dev_a, mix_id, wait_sec=0.7) == 1

            # Confirm Session SA has exactly 4 readings (http-m-001, mqtt-m-001, race-m-001, race-mix-001)
            _, sa_det, _ = http_req(base_url, "GET", f"/api/v1/simulation/sessions/{sa['id']}", headers=admin_hdr)
            assert len(sa_det["readings"]) == 4, f"Expected 4 readings in SA, got {len(sa_det['readings'])}"

            # 7. Closed session: finish SA -> exact retry still 200 Duplicate, conflict still 409, NO SignalR, NO lastSeenUtc change
            http_req(base_url, "POST", f"/api/v1/simulation/sessions/{sa['id']}/finish", headers=admin_hdr, expected=200)
            seen_closed = get_device_last_seen(base_url, admin_hdr, dev_a)
            time.sleep(0.05)

            _, r_closed_dup, h_closed_dup = http_req(base_url, "POST", "/api/v1/simulation/readings", p_http, {"X-Device-Key": key_a}, 200)
            assert h_closed_dup.get("x-medicare-duplicate") == "true" and r_closed_dup["id"] == r_http1["id"]
            http_req(base_url, "POST", "/api/v1/simulation/readings", {**p_http, "heartRateBpm": 105}, {"X-Device-Key": key_a}, 409)
            http_req(base_url, "POST", "/api/v1/simulation/readings", {**p_http, "sessionId": None}, {"X-Device-Key": key_a}, 409)
            sr.assert_no_reading(dev_a, timeout=0.4)
            assert get_device_last_seen(base_url, admin_hdr, dev_a) == seen_closed

            # 8. Revocation: revoke dev_b -> both exact duplicate and conflict MUST return 401 (no SignalR, no lastSeenUtc change)
            http_req(base_url, "POST", f"/api/v1/devices/{dev_b}/revoke", headers=admin_hdr, expected=204)
            seen_revoked = get_device_last_seen(base_url, admin_hdr, dev_b)
            http_req(base_url, "POST", "/api/v1/simulation/readings", p_dev_b, {"X-Device-Key": key_b}, 401)
            http_req(base_url, "POST", "/api/v1/simulation/readings", {**p_dev_b, "heartRateBpm": 55}, {"X-Device-Key": key_b}, 401)
            sr.assert_no_reading(dev_b, timeout=0.4)
            assert get_device_last_seen(base_url, admin_hdr, dev_b) == seen_revoked

            # 9. Trim survival: ingest trimmed-m-001 then push 105 newer readings so readings table trims it
            _, r_trim, h_trim = http_req(base_url, "POST", "/api/v1/simulation/readings", p_trim, {"X-Device-Key": key_a}, 200)
            assert "x-medicare-duplicate" not in h_trim
            sr.wait_reading(lambda p: p["id"] == r_trim["id"])

            for i in range(105):
                http_req(
                    base_url,
                    "POST",
                    "/api/v1/simulation/readings",
                    {
                        "deviceId": dev_a,
                        "temperatureC": 36.7,
                        "heartRateBpm": 72,
                        "spo2Percent": 98,
                        "objectDetected": True,
                        "measurementId": f"fill-{i:03d}",
                    },
                    {"X-Device-Key": key_a},
                    200,
                )
            sr.wait_reading(lambda p: p.get("measurementId") == "fill-104", timeout=10.0)
            sr._buf.clear()

            _, hist_a, _ = http_req(base_url, "GET", f"/api/v1/simulation/readings/{dev_a}/history?limit=100", headers=admin_hdr)
            assert len(hist_a) == 100 and all(r["id"] != r_trim["id"] for r in hist_a)

            seen_trimmed = get_device_last_seen(base_url, admin_hdr, dev_a)
            time.sleep(0.05)

            # Exact match after trim -> 200 Duplicate; conflict after trim -> 409 / MQTT reject; lastSeenUtc unchanged; SignalR silent
            _, r_trim_dup, h_trim_dup = http_req(base_url, "POST", "/api/v1/simulation/readings", p_trim, {"X-Device-Key": key_a}, 200)
            assert h_trim_dup.get("x-medicare-duplicate") == "true" and r_trim_dup["id"] == r_trim["id"]
            http_req(base_url, "POST", "/api/v1/simulation/readings", {**p_trim, "heartRateBpm": 115}, {"X-Device-Key": key_a}, 409)
            mqtt_a.publish_qos1(p_trim, expect_success=True)
            mqtt_a.publish_qos1({**p_trim, "temperatureC": 39.9}, expect_success=False)
            sr.assert_no_reading(dev_a, timeout=0.5)
            assert get_device_last_seen(base_url, admin_hdr, dev_a) == seen_trimmed

            _, hist_a_after, _ = http_req(base_url, "GET", f"/api/v1/simulation/readings/{dev_a}/history?limit=100", headers=admin_hdr)
            assert all(r["id"] != r_trim["id"] for r in hist_a_after)
    finally:
        sr.close()

    check_sqlite_integrity(db_path)

    state = {
        "devA": {"deviceId": dev_a, "deviceKey": key_a, "sessionId": sa["id"], "lastSeenUtc": seen_trimmed},
        "devB": {"deviceId": dev_b, "deviceKey": key_b, "payload": p_dev_b, "lastSeenUtc": seen_revoked},
        "originals": [
            {"name": "http-closed", "id": r_http1["id"], "payload": p_http},
            {"name": "mqtt-closed", "id": r_mqtt1["id"], "payload": p_mqtt},
            {"name": "race-closed", "id": race_id, "payload": p_race},
            {"name": "trimmed", "id": r_trim["id"], "payload": p_trim},
        ],
    }
    state_file.write_text(json.dumps(state, indent=2), encoding="utf-8")
    print("PASS [idempotency]: Exact match, HTTP 409/MQTT conflict, lastSeenUtc immutability, mixed race, closed session, revoke, and trim survival verified")


def phase_restart(base_url: str, admin_key: str, mqtt_port: int, state_file: Path, db_path: str | None) -> None:
    admin_hdr = {"X-Admin-Key": admin_key}
    state = json.loads(state_file.read_text(encoding="utf-8"))
    dev_a = state["devA"]
    dev_b = state["devB"]

    assert get_device_last_seen(base_url, admin_hdr, dev_a["deviceId"]) == dev_a["lastSeenUtc"]
    assert get_device_last_seen(base_url, admin_hdr, dev_b["deviceId"]) == dev_b["lastSeenUtc"]

    sr = SignalRListener(base_url, admin_key)
    try:
        with MqttDeviceClient("127.0.0.1", mqtt_port, dev_a["deviceId"], dev_a["deviceKey"]) as mqtt_a:
            # 1. Exact original matching payloads survive restart (200 + X-Medicare-Duplicate: true, NO lastSeenUtc update, NO SignalR)
            for item in state["originals"]:
                payload = item["payload"]
                _, res, hdrs = http_req(
                    base_url,
                    "POST",
                    "/api/v1/simulation/readings",
                    payload,
                    {"X-Device-Key": dev_a["deviceKey"]},
                    200,
                )
                assert hdrs.get("x-medicare-duplicate") == "true", f"Expected duplicate after restart for {item['name']}"
                assert res["id"] == item["id"], f"ID mismatch after restart for {item['name']}: {res['id']} != {item['id']}"

                # Conflicting payload & sessionId after restart -> HTTP 409 & MQTT reject
                conflict_payload = {**payload, "heartRateBpm": (payload["heartRateBpm"] or 70) + 13}
                http_req(base_url, "POST", "/api/v1/simulation/readings", conflict_payload, {"X-Device-Key": dev_a["deviceKey"]}, 409)
                mqtt_a.publish_qos1(conflict_payload, expect_success=False)

            # Revoked dev_b still returns 401 on both exact and conflicting retries after restart
            http_req(base_url, "POST", "/api/v1/simulation/readings", dev_b["payload"], {"X-Device-Key": dev_b["deviceKey"]}, 401)
            http_req(
                base_url,
                "POST",
                "/api/v1/simulation/readings",
                {**dev_b["payload"], "heartRateBpm": 61},
                {"X-Device-Key": dev_b["deviceKey"]},
                401,
            )

            sr.assert_no_reading(dev_a["deviceId"], timeout=0.6)
            sr.assert_no_reading(dev_b["deviceId"], timeout=0.3)
    finally:
        sr.close()

    assert get_device_last_seen(base_url, admin_hdr, dev_a["deviceId"]) == dev_a["lastSeenUtc"], (
        "Duplicate/conflict retries after restart must NOT update lastSeenUtc"
    )
    assert get_device_last_seen(base_url, admin_hdr, dev_b["deviceId"]) == dev_b["lastSeenUtc"]

    _, sa_det, _ = http_req(base_url, "GET", f"/api/v1/simulation/sessions/{dev_a['sessionId']}", headers=admin_hdr)
    assert sa_det["session"]["status"] == "completed"
    assert len(sa_det["readings"]) == 4, f"Expected 4 readings in SA after restart retries, got {len(sa_det['readings'])}"
    check_sqlite_integrity(db_path)
    print("PASS [idempotency-restart]: Exact-match dedup, HTTP 409/MQTT conflict, revoke 401, and lastSeenUtc immutability persisted across restart")


def main() -> int:
    parser = argparse.ArgumentParser(description="P09-B2 measurementId idempotency smoke test")
    parser.add_argument("--phase", required=True, choices=["run", "restart"])
    parser.add_argument("--base-url", default="http://127.0.0.1:5100")
    parser.add_argument("--admin-key", required=True)
    parser.add_argument("--mqtt-port", type=int, default=1883)
    parser.add_argument("--state-file", required=True)
    parser.add_argument("--db-path", default=None)
    args = parser.parse_args()

    state_file = Path(args.state_file)
    if args.phase == "run":
        phase_run(args.base_url, args.admin_key, args.mqtt_port, state_file, args.db_path)
    else:
        phase_restart(args.base_url, args.admin_key, args.mqtt_port, state_file, args.db_path)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
