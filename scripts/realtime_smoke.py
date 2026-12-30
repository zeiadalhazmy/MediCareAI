"""SignalR realtime simulation smoke test; no real patient data."""
from collections import deque
import json
import os
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

from websockets.exceptions import InvalidStatus
from websockets.sync.client import connect as ws_connect

import mqtt_smoke

ROOT = "http://127.0.0.1:5100"
WS_ROOT = "ws://127.0.0.1:5100"
API = ROOT + "/api/v1"
HUB_PATH = "/hubs/simulation"
ADMIN_KEY = os.environ["MEDICARE_ADMIN_KEY"]
ADMIN = {"X-Admin-Key": ADMIN_KEY}
RS = "\x1e"


def http_req(url, body=None, headers=None, method=None, expected=200):
    hdrs = dict(headers or {})
    data = None
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        hdrs.setdefault("Content-Type", "application/json")
    elif method == "POST":
        data = b""
    req = urllib.request.Request(url, data=data, headers=hdrs, method=method)
    try:
        with urllib.request.urlopen(req, timeout=10) as res:
            assert res.status == expected, (url, res.status, expected)
            raw = res.read()
            return json.loads(raw) if raw else None
    except urllib.error.HTTPError as e:
        assert e.code == expected, (url, e.code, expected)
        return None


def negotiate(headers=None, query="negotiateVersion=1", expected=200):
    url = f"{ROOT}{HUB_PATH}/negotiate?{query}"
    return http_req(url, body=None, headers=headers, method="POST", expected=expected)


def assert_ws_rejected(path, headers=None, expected_status=401):
    try:
        with ws_connect(WS_ROOT + path, additional_headers=headers or {}, open_timeout=5):
            raise AssertionError(f"Expected WebSocket rejection for {path}")
    except InvalidStatus as exc:
        assert exc.response.status_code == expected_status, (path, exc.response.status_code, expected_status)


class SignalRClient:
    def __init__(self, ws):
        self._ws = ws
        self._pending = deque()

    @classmethod
    def connect(cls, use_negotiate=True):
        path = HUB_PATH
        if use_negotiate:
            neg = negotiate(headers=ADMIN, expected=200)
            token = neg.get("connectionToken") or neg.get("connectionId")
            assert token, f"Missing connection token in negotiate response: {neg}"
            path = f"{HUB_PATH}?id={urllib.parse.quote(token, safe='')}"
        ws = ws_connect(WS_ROOT + path, additional_headers=ADMIN, open_timeout=5)
        client = cls(ws)
        ws.send(json.dumps({"protocol": "json", "version": 1}) + RS)
        handshake = client._next_frame(timeout=5)
        assert handshake == {}, f"Unexpected SignalR handshake response: {handshake}"
        return client

    def _next_frame(self, timeout):
        deadline = time.monotonic() + timeout
        while True:
            if self._pending:
                return self._pending.popleft()
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError("Timed out waiting for SignalR frame")
            raw = self._ws.recv(timeout=remaining)
            for chunk in raw.split(RS):
                if chunk:
                    self._pending.append(json.loads(chunk))

    def next_event(self, timeout=5.0):
        deadline = time.monotonic() + timeout
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError("Timed out waiting for SignalR invocation event")
            frame = self._next_frame(timeout=remaining)
            msg_type = frame.get("type")
            if msg_type == 6:  # SignalR keepalive ping
                continue
            if msg_type == 1:
                target = frame["target"]
                args = frame.get("arguments") or []
                assert len(args) == 1, f"Expected single payload argument: {frame}"
                payload = args[0]
                assert_no_secrets(payload)
                return target, payload
            raise AssertionError(f"Unexpected SignalR message type: {frame}")

    def assert_no_event(self, wait_seconds=0.35):
        deadline = time.monotonic() + wait_seconds
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return
            try:
                frame = self._next_frame(timeout=remaining)
            except TimeoutError:
                return
            if frame.get("type") == 6:
                continue
            raise AssertionError(f"Unexpected realtime event emitted: {frame}")

    def drain_until(self, predicate, timeout=8.0):
        deadline = time.monotonic() + timeout
        seen = 0
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError(f"Predicate not satisfied after {seen} events")
            evt = self.next_event(timeout=remaining)
            seen += 1
            if predicate(evt):
                return evt, seen

    def close(self):
        self._ws.close()

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        self.close()


def assert_no_secrets(payload):
    forbidden = {"deviceKey", "keyHash", "key_hash", "adminKey"}
    assert isinstance(payload, dict), payload
    assert not (forbidden & set(payload.keys())), f"Secret field leaked in event: {payload}"


def main():
    health = http_req(f"{ROOT}/health")
    assert health["status"] == "ready" and health["mode"] == "simulation" and health.get("version"), health
    caps = http_req(f"{API}/capabilities")
    assert caps["realtime"] is True and caps["examSessions"] is True and caps["mqtt"] is True, caps

    # 1. Verify hub authentication before any subscription succeeds (negotiate + direct WebSocket).
    pre_id = "rt-pre-" + uuid.uuid4().hex
    pre_reg = http_req(f"{API}/devices", {"deviceId": pre_id}, ADMIN, expected=201)
    pre_key = pre_reg["deviceKey"]

    negotiate(headers={}, expected=401)
    negotiate(headers={"X-Admin-Key": "wrong-key"}, expected=401)
    negotiate(headers={"X-Device-Key": pre_key}, expected=401)
    negotiate(headers={"X-Admin-Key": pre_key}, expected=401)
    negotiate(headers={}, query=f"negotiateVersion=1&access_token={urllib.parse.quote(ADMIN_KEY)}", expected=401)
    negotiate(headers={}, query=f"negotiateVersion=1&X-Admin-Key={urllib.parse.quote(ADMIN_KEY)}", expected=401)

    valid_neg = negotiate(headers=ADMIN, expected=200)
    token = urllib.parse.quote(valid_neg.get("connectionToken") or valid_neg["connectionId"], safe="")

    assert_ws_rejected(HUB_PATH, headers={})
    assert_ws_rejected(HUB_PATH, headers={"X-Admin-Key": "wrong-key"})
    assert_ws_rejected(HUB_PATH, headers={"X-Admin-Key": pre_key})
    assert_ws_rejected(f"{HUB_PATH}?access_token={urllib.parse.quote(ADMIN_KEY)}", headers={})
    assert_ws_rejected(f"{HUB_PATH}?id={token}", headers={})
    assert_ws_rejected(f"{HUB_PATH}?id={token}", headers={"X-Admin-Key": pre_key})

    # Verify direct WebSocket (skip negotiation) also works with valid admin header.
    with SignalRClient.connect(use_negotiate=False) as direct_client:
        direct_client.assert_no_event(0.15)

    # 2. Verify live events for devices, HTTP readings, MQTT readings, sessions, idempotency, rejections, and revocation.
    with SignalRClient.connect(use_negotiate=True) as client:
        dev_a = "rt-a-" + uuid.uuid4().hex
        reg_a = http_req(f"{API}/devices", {"deviceId": dev_a}, ADMIN, expected=201)
        key_a = {"X-Device-Key": reg_a["deviceKey"]}
        evt, payload = client.next_event()
        assert (
            evt == "DeviceChanged"
            and payload["deviceId"] == dev_a
            and payload["active"] is True
            and payload.get("connectionStatus") == "never_seen"
            and payload.get("lastSeenUtc") is None
        ), (evt, payload)

        # Duplicate registration must not emit an event.
        http_req(f"{API}/devices", {"deviceId": dev_a}, ADMIN, expected=409)
        client.assert_no_event()

        # Start session s1 on dev_a.
        s1 = http_req(f"{API}/simulation/sessions", {"deviceId": dev_a}, ADMIN, expected=201)
        evt, payload = client.next_event()
        assert evt == "SessionChanged" and payload == s1 and payload["status"] == "active" and payload["endedAtUtc"] is None, (evt, payload)

        # Competing active session start must be rejected with no event.
        http_req(f"{API}/simulation/sessions", {"deviceId": dev_a}, ADMIN, expected=409)
        client.assert_no_event()

        # Valid HTTP reading associated with s1.
        http_reading = http_req(
            f"{API}/simulation/readings",
            {"deviceId": dev_a, "temperatureC": 36.7, "heartRateBpm": 76, "spo2Percent": 98, "objectDetected": True, "sessionId": s1["id"]},
            key_a,
            expected=200,
        )
        evt, payload = client.next_event()
        assert evt == "ReadingReceived" and payload["id"] == http_reading["id"] and payload["sessionId"] == s1["id"], (evt, payload)
        latest = http_req(f"{API}/simulation/readings/{dev_a}/latest", headers=ADMIN)
        assert latest["id"] == payload["id"]

        # Rejected HTTP readings (invalid, unauthorized, cross-device session) must not emit events.
        http_req(f"{API}/simulation/readings", {"deviceId": dev_a, "spo2Percent": 101}, key_a, expected=400)
        http_req(f"{API}/simulation/readings", {"deviceId": dev_a, "heartRateBpm": 70}, {"X-Device-Key": pre_key}, expected=401)
        http_req(f"{API}/simulation/readings", {"deviceId": pre_id, "heartRateBpm": 70, "sessionId": s1["id"]}, {"X-Device-Key": pre_key}, expected=409)
        client.assert_no_event()

        # Valid MQTT reading associated with s1 + rejected MQTT readings.
        mqtt_client = mqtt_smoke.connect(dev_a, reg_a["deviceKey"])
        try:
            mqtt_body = {"deviceId": dev_a, "temperatureC": 36.9, "heartRateBpm": 82, "objectDetected": True, "sessionId": s1["id"]}
            mqtt_smoke.publish(mqtt_client, mqtt_smoke.topic(dev_a), mqtt_body, accepted=True)
            evt, payload = client.next_event()
            assert evt == "ReadingReceived" and payload["deviceId"] == dev_a and payload["sessionId"] == s1["id"] and payload["heartRateBpm"] == 82, (evt, payload)
            details = http_req(f"{API}/simulation/sessions/{s1['id']}", headers=ADMIN)
            assert [r["id"] for r in details["readings"]] == [http_reading["id"], payload["id"]]

            # Invalid / cross-topic / retained MQTT publishes must not emit events.
            mqtt_smoke.publish(mqtt_client, mqtt_smoke.topic(dev_a), {**mqtt_body, "spo2Percent": 105}, accepted=False)
            mqtt_smoke.publish(mqtt_client, mqtt_smoke.topic(pre_id), {**mqtt_body, "deviceId": pre_id}, accepted=False)
            mqtt_smoke.publish(mqtt_client, mqtt_smoke.topic(dev_a), mqtt_body, accepted=False, retain=True)
            client.assert_no_event()

            # Finish session s1 -> emits SessionChanged once; repeated finish & contradictory cancel emit nothing.
            finished = http_req(f"{API}/simulation/sessions/{s1['id']}/finish", {}, ADMIN, expected=200)
            evt, payload = client.next_event()
            assert evt == "SessionChanged" and payload == finished and payload["status"] == "completed" and payload["endedAtUtc"], (evt, payload)

            repeat_finished = http_req(f"{API}/simulation/sessions/{s1['id']}/finish", {}, ADMIN, expected=200)
            assert repeat_finished == finished
            http_req(f"{API}/simulation/sessions/{s1['id']}/cancel", {}, ADMIN, expected=409)
            http_req(f"{API}/simulation/readings", {"deviceId": dev_a, "heartRateBpm": 75, "sessionId": s1["id"]}, key_a, expected=409)
            mqtt_smoke.publish(mqtt_client, mqtt_smoke.topic(dev_a), mqtt_body, accepted=False)
            client.assert_no_event()
        finally:
            mqtt_client.disconnect()
            mqtt_client.loop_stop()

        # Start session s2 on dev_a, then revoke dev_a -> DeviceChanged(active=False) + SessionChanged(cancelled).
        s2 = http_req(f"{API}/simulation/sessions", {"deviceId": dev_a}, ADMIN, expected=201)
        evt, payload = client.next_event()
        assert evt == "SessionChanged" and payload["id"] == s2["id"] and payload["status"] == "active"

        http_req(f"{API}/devices/{dev_a}/revoke", {}, ADMIN, expected=204)
        e1 = client.next_event()
        e2 = client.next_event()
        by_name = dict([e1, e2])
        assert set(by_name.keys()) == {"DeviceChanged", "SessionChanged"}, (e1, e2)
        assert by_name["DeviceChanged"]["deviceId"] == dev_a
        assert by_name["DeviceChanged"]["active"] is False
        assert by_name["DeviceChanged"].get("connectionStatus") == "offline"
        assert by_name["DeviceChanged"].get("lastSeenUtc") is not None
        assert by_name["SessionChanged"]["id"] == s2["id"]
        assert by_name["SessionChanged"]["deviceId"] == dev_a
        assert by_name["SessionChanged"]["status"] == "cancelled"
        assert by_name["SessionChanged"]["endedAtUtc"] is not None
        assert by_name["SessionChanged"]["source"] == "simulation"

        # Repeated revoke preserves HTTP 204 without re-emitting change events.
        http_req(f"{API}/devices/{dev_a}/revoke", {}, ADMIN, expected=204)
        client.assert_no_event()

        # Explicit cancel and repeated cancel idempotency on pre_id.
        s3 = http_req(f"{API}/simulation/sessions", {"deviceId": pre_id}, ADMIN, expected=201)
        evt, payload = client.next_event()
        assert evt == "SessionChanged" and payload["id"] == s3["id"] and payload["status"] == "active"
        cancelled = http_req(f"{API}/simulation/sessions/{s3['id']}/cancel", {}, ADMIN, expected=200)
        evt, payload = client.next_event()
        assert evt == "SessionChanged" and payload == cancelled and payload["status"] == "cancelled"
        assert http_req(f"{API}/simulation/sessions/{s3['id']}/cancel", {}, ADMIN, expected=200) == cancelled
        client.assert_no_event()

    # 3. Persistence continues with zero SignalR clients connected, and REST resyncs after reconnect.
    offline_reading = http_req(
        f"{API}/simulation/readings",
        {"deviceId": pre_id, "temperatureC": 36.5, "heartRateBpm": 72},
        {"X-Device-Key": pre_key},
        expected=200,
    )
    assert http_req(f"{API}/simulation/readings/{pre_id}/latest", headers=ADMIN)["id"] == offline_reading["id"]

    with SignalRClient.connect(use_negotiate=True) as reconnected:
        resynced = http_req(f"{API}/simulation/readings/{pre_id}/history?limit=5", headers=ADMIN)
        assert resynced[0]["id"] == offline_reading["id"]

        resumed = http_req(
            f"{API}/simulation/readings",
            {"deviceId": pre_id, "heartRateBpm": 74},
            {"X-Device-Key": pre_key},
            expected=200,
        )
        evt, payload = reconnected.next_event()
        assert evt == "ReadingReceived" and payload["id"] == resumed["id"]

        # 4. Bounded channel overflow resilience (280 writes > 256 channel capacity).
        last_burst = None
        for idx in range(280):
            last_burst = http_req(
                f"{API}/simulation/readings",
                {"deviceId": pre_id, "heartRateBpm": 60 + (idx % 40)},
                {"X-Device-Key": pre_key},
                expected=200,
            )
        assert http_req(f"{API}/simulation/readings/{pre_id}/latest", headers=ADMIN)["id"] == last_burst["id"]

        marker = http_req(
            f"{API}/simulation/readings",
            {"deviceId": pre_id, "temperatureC": 37.0, "heartRateBpm": 88},
            {"X-Device-Key": pre_key},
            expected=200,
        )
        matched, _ = reconnected.drain_until(
            lambda item: item[0] == "ReadingReceived" and item[1]["id"] == marker["id"],
            timeout=10.0,
        )
        assert matched[1]["heartRateBpm"] == 88

    print("PASS: SignalR auth, HTTP/MQTT live broadcast, rejection silence, session/revocation events, idempotency, reconnect resync and burst resilience")


if __name__ == "__main__":
    main()
