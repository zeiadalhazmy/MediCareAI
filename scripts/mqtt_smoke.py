"""Loopback MQTT v5 simulation smoke test; no real patient data."""
import json
import os
import threading
import uuid
import urllib.request
import paho.mqtt.client as mqtt

BASE = "http://127.0.0.1:5100/api/v1"
ADMIN = os.environ["MEDICARE_ADMIN_KEY"]

def api(path, body=None):
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(BASE + path, data=data,
        headers={"X-Admin-Key": ADMIN, "Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=5) as response:
        raw = response.read()
        return json.loads(raw) if raw else None

def device():
    identity = "mqtt-" + uuid.uuid4().hex
    return identity, api("/devices", {"deviceId": identity})["deviceKey"]

def connect(identity, key, expected=True):
    event = threading.Event()
    results = []
    c = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id=identity,
                    protocol=mqtt.MQTTv5, reconnect_on_failure=False)
    c.username_pw_set(identity, key)
    def on_connect(client, userdata, flags, reason, props):
        results.append(not reason.is_failure)
        event.set()
    c.on_connect = on_connect
    c.connect("127.0.0.1", 1883, clean_start=True)
    c.loop_start()
    if not event.wait(8) or results != [expected]:
        c.loop_stop()
        c.disconnect()
        raise AssertionError("Unexpected MQTT connect result")
    return c

def publish(c, topic, body, accepted=True, retain=False):
    event = threading.Event()
    outcomes = []
    def on_publish(client, userdata, mid, reason, props):
        outcomes.append(not reason.is_failure)
        event.set()
    c.on_publish = on_publish
    info = c.publish(topic, json.dumps(body), qos=1, retain=retain)
    assert info.rc == mqtt.MQTT_ERR_SUCCESS
    assert event.wait(8), "No MQTT publish acknowledgment"
    assert outcomes == [accepted], f"Unexpected publish result: {outcomes}"

def topic(identity):
    return f"medicare/v1/simulation/devices/{identity}/readings"

def history(identity):
    return api(f"/simulation/readings/{identity}/history")

def main():
    a, ka = device()
    b, kb = device()
    bad = connect(a, "wrong", False)
    bad.disconnect()
    bad.loop_stop()
    client = connect(a, ka)
    try:
        data = {"deviceId": a, "temperatureC": 36.8, "heartRateBpm": 78, "spo2Percent": 98}
        publish(client, topic(a), data)
        assert len(history(a)) == 1 and history(a)[0]["heartRateBpm"] == 78
        publish(client, topic(b), {**data, "deviceId": b}, False)
        publish(client, topic(a), {**data, "deviceId": b}, False)
        publish(client, topic(a), {**data, "spo2Percent": 101}, False)
        publish(client, topic(a), data, False, retain=True)
        assert len(history(a)) == 1 and history(b) == []
        event = threading.Event()
        reasons = []
        def on_subscribe(client, userdata, mid, codes, properties):
            reasons.extend(codes)
            event.set()
        client.on_subscribe = on_subscribe
        assert client.subscribe("#", qos=1)[0] == mqtt.MQTT_ERR_SUCCESS
        assert event.wait(8) and reasons and all(r.is_failure for r in reasons)
        session = api("/simulation/sessions", {"deviceId": a})["id"]
        publish(client, topic(a), {**data, "sessionId": session})
        assert len(api(f"/simulation/sessions/{session}")["readings"]) == 1
        api(f"/simulation/sessions/{session}/finish", {})
        publish(client, topic(a), {**data, "sessionId": session}, False)
        api(f"/devices/{a}/revoke", {})
        publish(client, topic(a), data, False)
        assert len(history(a)) == 2
    finally:
        client.disconnect()
        client.loop_stop()
    other = connect(b, kb)
    try:
        publish(other, topic(b), {"deviceId": b, "objectDetected": True})
        assert len(history(b)) == 1
    finally:
        other.disconnect()
        other.loop_stop()
    print("PASS: MQTT authentication, telemetry, isolation, validation, retained rejection, subscription denial, revocation and second device")


if __name__ == "__main__":
    main()
