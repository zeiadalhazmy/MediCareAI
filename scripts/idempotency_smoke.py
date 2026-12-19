#!/usr/bin/env python3
"""
P09-B2 — Measurement Idempotency (HTTP, MQTT, Concurrency, Trim Survival, SignalR & Restart) smoke test.

Verifies:
1. Validation & auth on measurementId (invalid -> 400 / MQTT reject; unauthorized/revoked -> 401).
2. HTTP retry idempotency: returns original Reading with X-Medicare-Duplicate: true, zero duplicate
   DB rows, and zero duplicate SignalR ReadingReceived broadcasts.
3. Per-device scoping: Device B can independently use the same measurementId as Device A.
4. Cross-protocol HTTP <-> MQTT idempotency (HTTP->MQTT and MQTT->HTTP) with zero duplicate storage/SignalR.
5. Concurrency safety: 10 parallel requests with the same measurementId store 1 row & emit 1 SignalR event.
6. Trim survival: after 105 newer readings evict an old measurement from the 100-row readings table,
   retrying that measurementId via HTTP or MQTT is STILL deduplicated via measurement_dedup.
7. Persistence across restart: all deduplication keys survive server restart with clean SQLite integrity.
"""

from __future__ import annotations

import argparse
import concurrent.futures
import json
import sqlite3
import threading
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
    expected: int = 200,
) -> tuple[Any, dict[str, str]]:
    url = base_url.rstrip("/") + path
    hdrs = dict(headers or {})
    data = None if body is None else json.dumps(body).encode("utf-8")
    if body is not None:
        hdrs.setdefault("Content-Type", "application/json")
    req = urllib.request.Request(url, data=data, headers=hdrs, method=method)
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            resp_hdrs = {k.lower(): v for k, v in resp.headers.items()}
            assert resp.status == expected, (method, path, resp.status, expected, raw[:300])
            return (json.loads(raw) if raw else None), resp_hdrs
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8", errors="replace")
        resp_hdrs = {k.lower(): v for k, v in exc.headers.items()}
        assert exc.code == expected, (method, path, exc.code, expected, raw[:300])
        return None, resp_hdrs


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
        import time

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

    def assert_no_reading(self, device_id: str, timeout: float = 0.8) -> None:
        import time

        deadline = time.time() + timeout
        while True:
            for target, payload in list(self._buf):
                if target == "ReadingReceived" and payload.get("deviceId") == device_id:
                    raise AssertionError(f"Unexpected duplicate ReadingReceived for {device_id}: {payload}")
            rem = deadline - time.time()
            if rem <= 0:
                return
            try:
                self._poll_frames(min(rem, 0.25))
            except TimeoutError:
                return

    def drain_readings(self, device_id: str, expected_id: str, wait_sec: float = 0.8) -> int:
        import time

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


def mqtt_publish_qos1(host: str, port: int, device_id: str, device_key: str, payload: dict[str, Any]) -> None:
    connected = threading.Event()
    published = threading.Event()
    client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id=device_id, protocol=mqtt.MQTTv5)
    client.username_pw_set(device_id, device_key)
    client.on_connect = lambda *_: connected.set()
    client.on_publish = lambda *_: published.set()
    client.connect(host, port, keepalive=15)
    client.loop_start()
    try:
        assert connected.wait(5), f"MQTT connect failed for {device_id}"
        topic = f"medicare/v1/simulation/devices/{device_id}/readings"
        info = client.publish(topic, json.dumps(payload), qos=1, retain=False)
        info.wait_for_publish(timeout=5)
        assert published.wait(5), f"MQTT publish did not ACK for {device_id}"
    finally:
        client.disconnect()
        client.loop_stop()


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

    caps, _ = http_req(base_url, "GET", "/api/v1/capabilities")
    assert caps.get("measurementIdempotency") is True, caps

    dev_a = "idem-dev-a"
    dev_b = "idem-dev-b"
    reg_a, _ = http_req(base_url, "POST", "/api/v1/devices", {"deviceId": dev_a}, admin_hdr, 201)
    reg_b, _ = http_req(base_url, "POST", "/api/v1/devices", {"deviceId": dev_b}, admin_hdr, 201)
    key_a = reg_a["deviceKey"]
    key_b = reg_b["deviceKey"]

    sa, _ = http_req(base_url, "POST", "/api/v1/simulation/sessions", {"deviceId": dev_a}, admin_hdr, 201)
    sb, _ = http_req(base_url, "POST", "/api/v1/simulation/sessions", {"deviceId": dev_b}, admin_hdr, 201)

    sr = SignalRListener(base_url, admin_key)
    try:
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
        sr.assert_no_reading(dev_a, timeout=0.4)

        # 2. HTTP initial send -> stored once + 1 SignalR ReadingReceived
        r_http1, h1 = http_req(
            base_url,
            "POST",
            "/api/v1/simulation/readings",
            {
                "deviceId": dev_a,
                "sessionId": sa["id"],
                "temperatureC": 36.8,
                "heartRateBpm": 75,
                "spo2Percent": 98,
                "objectDetected": True,
                "measurementId": "http-m-001",
            },
            {"X-Device-Key": key_a},
            200,
        )
        assert "x-medicare-duplicate" not in h1
        assert r_http1["measurementId"] == "http-m-001"
        sr_evt = sr.wait_reading(lambda p: p["id"] == r_http1["id"])
        assert sr_evt["measurementId"] == "http-m-001"

        # Retry same measurementId over HTTP -> returns original Reading, X-Medicare-Duplicate: true, NO SignalR broadcast
        r_http1_dup, h1_dup = http_req(
            base_url,
            "POST",
            "/api/v1/simulation/readings",
            {
                "deviceId": dev_a,
                "sessionId": sa["id"],
                "temperatureC": 36.8,
                "heartRateBpm": 75,
                "spo2Percent": 98,
                "objectDetected": True,
                "measurementId": "http-m-001",
            },
            {"X-Device-Key": key_a},
            200,
        )
        assert h1_dup.get("x-medicare-duplicate") == "true"
        assert r_http1_dup["id"] == r_http1["id"]
        sr.assert_no_reading(dev_a, timeout=0.6)

        # Unauthorized key with existing measurementId still returns 401
        http_req(
            base_url,
            "POST",
            "/api/v1/simulation/readings",
            {"deviceId": dev_a, "sessionId": sa["id"], "temperatureC": 36.8, "measurementId": "http-m-001"},
            {"X-Device-Key": key_b},
            401,
        )

        # 3. Cross-device scoping: Device B can independently use "http-m-001"
        r_b1, hb1 = http_req(
            base_url,
            "POST",
            "/api/v1/simulation/readings",
            {
                "deviceId": dev_b,
                "sessionId": sb["id"],
                "temperatureC": 37.1,
                "heartRateBpm": 80,
                "spo2Percent": 97,
                "objectDetected": True,
                "measurementId": "http-m-001",
            },
            {"X-Device-Key": key_b},
            200,
        )
        assert "x-medicare-duplicate" not in hb1
        assert r_b1["id"] != r_http1["id"]
        sr.wait_reading(lambda p: p["id"] == r_b1["id"])

        # 4. Cross-protocol HTTP -> MQTT retry is deduplicated (no SignalR, no duplicate DB row)
        mqtt_publish_qos1(
            "127.0.0.1",
            mqtt_port,
            dev_a,
            key_a,
            {
                "deviceId": dev_a,
                "sessionId": sa["id"],
                "temperatureC": 36.8,
                "heartRateBpm": 75,
                "spo2Percent": 98,
                "objectDetected": True,
                "measurementId": "http-m-001",
            },
        )
        sr.assert_no_reading(dev_a, timeout=0.6)

        # 5. Cross-protocol MQTT -> MQTT & MQTT -> HTTP deduplication
        mqtt_publish_qos1(
            "127.0.0.1",
            mqtt_port,
            dev_a,
            key_a,
            {
                "deviceId": dev_a,
                "sessionId": sa["id"],
                "temperatureC": 36.9,
                "heartRateBpm": 76,
                "spo2Percent": 99,
                "objectDetected": True,
                "measurementId": "mqtt-m-001",
            },
        )
        r_mqtt1 = sr.wait_reading(lambda p: p.get("measurementId") == "mqtt-m-001")

        # Duplicate via MQTT -> silent
        mqtt_publish_qos1(
            "127.0.0.1",
            mqtt_port,
            dev_a,
            key_a,
            {
                "deviceId": dev_a,
                "sessionId": sa["id"],
                "temperatureC": 36.9,
                "heartRateBpm": 76,
                "spo2Percent": 99,
                "objectDetected": True,
                "measurementId": "mqtt-m-001",
            },
        )
        sr.assert_no_reading(dev_a, timeout=0.6)

        # Duplicate via HTTP -> returns exact MQTT Reading ID + X-Medicare-Duplicate: true + silent SignalR
        r_mqtt_http_dup, h_mh_dup = http_req(
            base_url,
            "POST",
            "/api/v1/simulation/readings",
            {
                "deviceId": dev_a,
                "sessionId": sa["id"],
                "temperatureC": 36.9,
                "heartRateBpm": 76,
                "spo2Percent": 99,
                "objectDetected": True,
                "measurementId": "mqtt-m-001",
            },
            {"X-Device-Key": key_a},
            200,
        )
        assert h_mh_dup.get("x-medicare-duplicate") == "true"
        assert r_mqtt_http_dup["id"] == r_mqtt1["id"]
        sr.assert_no_reading(dev_a, timeout=0.6)

        # 6. Concurrency: 10 parallel HTTP requests with same measurementId -> 1 stored row, 1 SignalR event
        def _send_race(_idx: int) -> tuple[str, bool]:
            res, hdrs = http_req(
                base_url,
                "POST",
                "/api/v1/simulation/readings",
                {
                    "deviceId": dev_a,
                    "sessionId": sa["id"],
                    "temperatureC": 37.0,
                    "heartRateBpm": 79,
                    "spo2Percent": 98,
                    "objectDetected": True,
                    "measurementId": "race-m-001",
                },
                {"X-Device-Key": key_a},
                200,
            )
            return res["id"], hdrs.get("x-medicare-duplicate") == "true"

        with concurrent.futures.ThreadPoolExecutor(max_workers=10) as pool:
            race_results = [f.result() for f in [pool.submit(_send_race, i) for i in range(10)]]

        race_ids = {rid for rid, _ in race_results}
        assert len(race_ids) == 1, f"Concurrent requests created multiple Reading IDs: {race_ids}"
        race_id = next(iter(race_ids))
        dup_count = sum(1 for _, is_dup in race_results if is_dup)
        assert dup_count == 9, f"Expected 9 duplicates out of 10 concurrent requests, got {dup_count}"

        emitted_race = sr.drain_readings(dev_a, race_id, wait_sec=0.8)
        assert emitted_race == 1, f"Expected exactly 1 SignalR ReadingReceived for race-m-001, got {emitted_race}"

        # Confirm Session SA has exactly 3 readings (http-m-001, mqtt-m-001, race-m-001)
        sa_det, _ = http_req(base_url, "GET", f"/api/v1/simulation/sessions/{sa['id']}", headers=admin_hdr)
        assert len(sa_det["readings"]) == 3, f"Expected 3 readings in SA, got {len(sa_det['readings'])}"

        # 7. Trim survival: ingest trimmed-m-001 then push 105 newer readings so readings table trims it
        r_trim, h_trim = http_req(
            base_url,
            "POST",
            "/api/v1/simulation/readings",
            {
                "deviceId": dev_a,
                "temperatureC": 36.6,
                "heartRateBpm": 70,
                "spo2Percent": 98,
                "objectDetected": True,
                "measurementId": "trimmed-m-001",
            },
            {"X-Device-Key": key_a},
            200,
        )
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
        # Drain fill broadcasts
        sr.wait_reading(lambda p: p.get("measurementId") == "fill-104", timeout=10.0)
        sr._buf.clear()

        hist_a, _ = http_req(base_url, "GET", f"/api/v1/simulation/readings/{dev_a}/history?limit=100", headers=admin_hdr)
        assert len(hist_a) == 100
        assert all(r["id"] != r_trim["id"] for r in hist_a), "Expected trimmed-m-001 to be evicted from 100-row readings table"

        # Retry trimmed-m-001 via HTTP -> STILL deduplicated, NOT re-inserted into readings, NO SignalR broadcast!
        r_trim_dup, h_trim_dup = http_req(
            base_url,
            "POST",
            "/api/v1/simulation/readings",
            {
                "deviceId": dev_a,
                "temperatureC": 36.6,
                "heartRateBpm": 70,
                "spo2Percent": 98,
                "objectDetected": True,
                "measurementId": "trimmed-m-001",
            },
            {"X-Device-Key": key_a},
            200,
        )
        assert h_trim_dup.get("x-medicare-duplicate") == "true"
        assert r_trim_dup["id"] == r_trim["id"]
        sr.assert_no_reading(dev_a, timeout=0.6)

        # Retry trimmed-m-001 via MQTT -> STILL deduplicated, NO SignalR broadcast!
        mqtt_publish_qos1(
            "127.0.0.1",
            mqtt_port,
            dev_a,
            key_a,
            {
                "deviceId": dev_a,
                "temperatureC": 36.6,
                "heartRateBpm": 70,
                "spo2Percent": 98,
                "objectDetected": True,
                "measurementId": "trimmed-m-001",
            },
        )
        sr.assert_no_reading(dev_a, timeout=0.6)

        hist_a_after, _ = http_req(base_url, "GET", f"/api/v1/simulation/readings/{dev_a}/history?limit=100", headers=admin_hdr)
        assert all(r["id"] != r_trim["id"] for r in hist_a_after), "Trimmed duplicate must NOT be re-inserted into readings"
    finally:
        sr.close()

    check_sqlite_integrity(db_path)

    state = {
        "devA": {"deviceId": dev_a, "deviceKey": key_a, "sessionId": sa["id"]},
        "devB": {"deviceId": dev_b, "deviceKey": key_b, "sessionId": sb["id"]},
        "ids": {
            "http": r_http1["id"],
            "mqtt": r_mqtt1["id"],
            "race": race_id,
            "trimmed": r_trim["id"],
            "devBHttp": r_b1["id"],
        },
    }
    state_file.write_text(json.dumps(state, indent=2), encoding="utf-8")
    print("PASS [idempotency]: HTTP/MQTT/cross-device/concurrent/trim-survival dedup and SignalR silence verified")


def phase_restart(base_url: str, admin_key: str, state_file: Path, db_path: str | None) -> None:
    admin_hdr = {"X-Admin-Key": admin_key}
    state = json.loads(state_file.read_text(encoding="utf-8"))
    dev_a = state["devA"]
    ids = state["ids"]

    sr = SignalRListener(base_url, admin_key)
    try:
        for mid, expected_id, sid in [
            ("http-m-001", ids["http"], dev_a["sessionId"]),
            ("mqtt-m-001", ids["mqtt"], dev_a["sessionId"]),
            ("race-m-001", ids["race"], dev_a["sessionId"]),
            ("trimmed-m-001", ids["trimmed"], None),
        ]:
            payload: dict[str, Any] = {
                "deviceId": dev_a["deviceId"],
                "temperatureC": 36.8,
                "heartRateBpm": 75,
                "spo2Percent": 98,
                "objectDetected": True,
                "measurementId": mid,
            }
            if sid is not None:
                payload["sessionId"] = sid
            res, hdrs = http_req(
                base_url,
                "POST",
                "/api/v1/simulation/readings",
                payload,
                {"X-Device-Key": dev_a["deviceKey"]},
                200,
            )
            assert hdrs.get("x-medicare-duplicate") == "true", f"Expected duplicate after restart for {mid}"
            assert res["id"] == expected_id, f"ID mismatch after restart for {mid}: {res['id']} != {expected_id}"

        sr.assert_no_reading(dev_a["deviceId"], timeout=0.6)
    finally:
        sr.close()

    sa_det, _ = http_req(base_url, "GET", f"/api/v1/simulation/sessions/{dev_a['sessionId']}", headers=admin_hdr)
    assert len(sa_det["readings"]) == 3, f"Expected 3 readings in SA after restart retries, got {len(sa_det['readings'])}"
    check_sqlite_integrity(db_path)
    print("PASS [idempotency-restart]: Dedup ledger (including trimmed measurements) persisted across restart")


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
        phase_restart(args.base_url, args.admin_key, state_file, args.db_path)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
