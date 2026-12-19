"""P09-A security smoke tests: HTTPS, WSS SignalR, MQTT TLS, Web Auth, RBAC, and fail-fast LAN config."""
import json
import os
import socket
import ssl
import subprocess
import threading
import urllib.error
import urllib.parse
import urllib.request
import uuid

import paho.mqtt.client as mqtt
from websockets.exceptions import InvalidStatus
from websockets.sync.client import connect as ws_connect

SECURE_URL = os.environ.get("MEDICARE_SECURE_URL", "https://127.0.0.1:5443")
SECURE_ORIGIN = SECURE_URL.rstrip("/")
SECURE_WS = SECURE_ORIGIN.replace("https://", "wss://", 1)
API = SECURE_ORIGIN + "/api/v1"
CA_PATH = os.environ["MEDICARE_TLS_CA_PATH"]
CERT_PATH = os.environ["MEDICARE_TLS_CERT_PATH"]
KEY_PATH = os.environ["MEDICARE_TLS_KEY_PATH"]
MQTT_TLS_PORT = int(os.environ.get("MEDICARE_MQTT_TLS_PORT", "8883"))
ADMIN_USER = os.environ["MEDICARE_ADMIN_USERNAME"]
ADMIN_PASS = os.environ["MEDICARE_ADMIN_PASSWORD"]
USER_NAME = os.environ["MEDICARE_USER_USERNAME"]
USER_PASS = os.environ["MEDICARE_USER_PASSWORD"]
API_DLL = os.environ["MEDICARE_API_DLL"]
ADMIN_KEY = os.environ["MEDICARE_ADMIN_KEY"]
RS = "\x1e"

TRUSTED_SSL = ssl.create_default_context(cafile=CA_PATH)
TRUSTED_SSL.check_hostname = True
TRUSTED_SSL.verify_mode = ssl.CERT_REQUIRED


def https_req(url, body=None, headers=None, method=None, expected=200, ssl_ctx=TRUSTED_SSL):
    hdrs = dict(headers or {})
    data = None
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        hdrs.setdefault("Content-Type", "application/json")
    elif method == "POST":
        data = b""
    req = urllib.request.Request(url, data=data, headers=hdrs, method=method)
    try:
        with urllib.request.urlopen(req, timeout=10, context=ssl_ctx) as res:
            raw = res.read().decode("utf-8", errors="ignore")
            assert res.status == expected, (url, res.status, expected, raw[:200])
            return res.status, (json.loads(raw) if raw else None), res.headers
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8", errors="ignore")
        assert exc.code == expected, (url, exc.code, expected, raw[:200])
        parsed = None
        if raw:
            try:
                parsed = json.loads(raw)
            except json.JSONDecodeError:
                parsed = None
        return exc.code, parsed, exc.headers


def extract_session_cookie(headers):
    set_cookies = headers.get_all("Set-Cookie") or []
    matching = [c for c in set_cookies if c.startswith("medicare_session=")]
    assert len(matching) == 1, f"Expected medicare_session Set-Cookie, got: {set_cookies}"
    raw_cookie = matching[0]
    lower = raw_cookie.lower()
    assert "httponly" in lower, raw_cookie
    assert "samesite=strict" in lower, raw_cookie
    assert "secure" in lower, raw_cookie
    cookie_pair = raw_cookie.split(";", 1)[0]
    token_value = cookie_pair.split("=", 1)[1]
    return cookie_pair, token_value


def login(username, password):
    _, body, headers = https_req(
        f"{API}/auth/login",
        body={"username": username, "password": password},
        headers={"Origin": SECURE_ORIGIN},
        expected=200,
    )
    cookie_pair, token_value = extract_session_cookie(headers)
    assert token_value not in json.dumps(body), "Session token leaked in JSON response!"
    return body, cookie_pair


def assert_ws_rejected(path, origin=None, headers=None, expected_status=401):
    kwargs = {"ssl": TRUSTED_SSL, "open_timeout": 5}
    if origin is not None:
        kwargs["origin"] = origin
    if headers:
        kwargs["additional_headers"] = headers
    try:
        with ws_connect(SECURE_WS + path, **kwargs):
            raise AssertionError(f"Expected WSS rejection for {path}")
    except InvalidStatus as exc:
        assert exc.response.status_code == expected_status, (
            path,
            exc.response.status_code,
            expected_status,
        )


def assert_startup_rejected(extra_env, expected_fragment):
    base_env = {
        **os.environ,
        "MEDICARE_ADMIN_KEY": ADMIN_KEY,
        "MEDICARE_DB_PATH": os.path.join(os.path.dirname(CA_PATH), f"reject-{uuid.uuid4().hex}.db"),
    }
    for key in [
        "MEDICARE_NETWORK_MODE",
        "MEDICARE_TLS_CERT_PATH",
        "MEDICARE_TLS_KEY_PATH",
        "MEDICARE_TLS_PFX_PATH",
        "MEDICARE_LAN_ALLOWED_CIDRS",
        "MEDICARE_MQTT_ENABLED",
        "MEDICARE_MQTT_TLS_ENABLED",
        "MEDICARE_ADMIN_PASSWORD",
        "MEDICARE_USER_PASSWORD",
    ]:
        base_env.pop(key, None)
    base_env.update(extra_env)
    proc = subprocess.run(
        ["dotnet", API_DLL, "--urls", "https://127.0.0.1:5499"],
        env=base_env,
        capture_output=True,
        text=True,
        timeout=15,
    )
    assert proc.returncode != 0, f"Expected startup failure for {extra_env}"
    combined = (proc.stdout or "") + (proc.stderr or "")
    assert expected_fragment in combined, f"Missing '{expected_fragment}' in: {combined[:500]}"


def mqtt_tls_connect(device_id, device_key, expected=True):
    done = threading.Event()
    outcomes = []
    client = mqtt.Client(
        mqtt.CallbackAPIVersion.VERSION2,
        client_id=device_id,
        protocol=mqtt.MQTTv5,
        reconnect_on_failure=False,
    )
    client.username_pw_set(device_id, device_key)
    client.tls_set(ca_certs=CA_PATH, cert_reqs=ssl.CERT_REQUIRED, tls_version=ssl.PROTOCOL_TLS_CLIENT)
    client.tls_insecure_set(False)

    def on_connect(_client, _userdata, _flags, reason, _props):
        outcomes.append(not reason.is_failure)
        done.set()

    client.on_connect = on_connect
    client.connect("127.0.0.1", MQTT_TLS_PORT, clean_start=True)
    client.loop_start()
    if not done.wait(8) or outcomes != [expected]:
        client.loop_stop()
        client.disconnect()
        raise AssertionError(f"Unexpected MQTT TLS connect outcome: {outcomes} (expected {[expected]})")
    return client


def mqtt_publish(client, device_id, payload, accepted=True):
    done = threading.Event()
    outcomes = []

    def on_publish(_client, _userdata, _mid, reason, _props):
        outcomes.append(not reason.is_failure)
        done.set()

    client.on_publish = on_publish
    topic = f"medicare/v1/simulation/devices/{device_id}/readings"
    info = client.publish(topic, json.dumps(payload), qos=1, retain=False)
    assert info.rc == mqtt.MQTT_ERR_SUCCESS
    assert done.wait(8), "No MQTT TLS publish ack"
    assert outcomes == [accepted], (outcomes, accepted)


def main():
    # 1. Fail-fast validation of insecure LAN / TLS / MQTT / password configurations.
    assert_startup_rejected(
        {"MEDICARE_NETWORK_MODE": "lan-demo", "MEDICARE_LAN_ALLOWED_CIDRS": "192.168.1.0/24", "MEDICARE_USER_PASSWORD": USER_PASS},
        "requires a TLS certificate",
    )
    assert_startup_rejected(
        {
            "MEDICARE_NETWORK_MODE": "lan-demo",
            "MEDICARE_TLS_CERT_PATH": CERT_PATH,
            "MEDICARE_TLS_KEY_PATH": KEY_PATH,
            "MEDICARE_LAN_ALLOWED_CIDRS": "0.0.0.0/0",
            "MEDICARE_USER_PASSWORD": USER_PASS,
        },
        "prefix must be between /8 and /32",
    )
    assert_startup_rejected(
        {
            "MEDICARE_NETWORK_MODE": "lan-demo",
            "MEDICARE_TLS_CERT_PATH": CERT_PATH,
            "MEDICARE_TLS_KEY_PATH": KEY_PATH,
            "MEDICARE_LAN_ALLOWED_CIDRS": "8.8.8.0/24",
            "MEDICARE_USER_PASSWORD": USER_PASS,
        },
        "Public internet CIDRs are forbidden",
    )
    assert_startup_rejected(
        {
            "MEDICARE_NETWORK_MODE": "lan-demo",
            "MEDICARE_TLS_CERT_PATH": CERT_PATH,
            "MEDICARE_TLS_KEY_PATH": KEY_PATH,
            "MEDICARE_LAN_ALLOWED_CIDRS": "192.168.1.0/24",
            "MEDICARE_MQTT_ENABLED": "true",
            "MEDICARE_MQTT_TLS_ENABLED": "false",
            "MEDICARE_USER_PASSWORD": USER_PASS,
        },
        "forbids plaintext MQTT",
    )
    assert_startup_rejected(
        {"MEDICARE_USER_PASSWORD": "short"},
        "at least 12 characters",
    )

    # 2. Verify certificate verification is real (default untrusted context must fail).
    untrusted_ctx = ssl.create_default_context()
    try:
        urllib.request.urlopen(f"{SECURE_ORIGIN}/health", timeout=5, context=untrusted_ctx)
        raise AssertionError("Expected TLS verification failure with untrusted CA")
    except urllib.error.URLError as exc:
        assert isinstance(exc.reason, ssl.SSLCertVerificationError), exc

    # 3. Verify trusted HTTPS health & capabilities in lan-demo mode.
    _, health, _ = https_req(f"{SECURE_ORIGIN}/health", expected=200)
    assert health["status"] == "ready" and health["version"] == "0.9.0" and health["networkMode"] == "lan-demo", health

    _, caps, _ = https_req(f"{API}/capabilities", expected=200)
    assert caps["networkMode"] == "lan-demo" and caps["httpsRequired"] is True and caps["mqttTls"] is True and caps["webAuth"] is True, caps

    # 4. Verify plaintext MQTT port 1883 is closed when TLS is enabled.
    try:
        with socket.create_connection(("127.0.0.1", 1883), timeout=2):
            raise AssertionError("Expected plaintext MQTT port 1883 to be closed when TLS is enabled")
    except OSError:
        pass

    # 5. Unauthenticated & invalid login checks.
    https_req(f"{API}/auth/me", expected=401)
    https_req(f"{API}/devices", expected=401)
    https_req(f"{SECURE_ORIGIN}/hubs/simulation/negotiate?negotiateVersion=1", method="POST", expected=401)
    assert_ws_rejected("/hubs/simulation", origin=SECURE_ORIGIN, expected_status=401)
    https_req(
        f"{API}/auth/login",
        body={"username": USER_NAME, "password": "wrong-password-value"},
        headers={"Origin": SECURE_ORIGIN},
        expected=401,
    )

    # 6. Admin login -> registers a device; User login -> RBAC separation verified.
    admin_info, admin_cookie = login(ADMIN_USER, ADMIN_PASS)
    assert admin_info["role"] == "admin" and admin_info["authMethod"] == "cookie"
    admin_headers = {"Cookie": admin_cookie, "Origin": SECURE_ORIGIN}

    dev_id = "sec-" + uuid.uuid4().hex
    _, reg, _ = https_req(f"{API}/devices", body={"deviceId": dev_id}, headers=admin_headers, expected=201)
    dev_key = reg["deviceKey"]
    dev_headers = {"X-Device-Key": dev_key}

    user_info, user_cookie = login(USER_NAME, USER_PASS)
    assert user_info["role"] == "user" and user_info["authMethod"] == "cookie"
    user_headers = {"Cookie": user_cookie, "Origin": SECURE_ORIGIN}

    _, me, _ = https_req(f"{API}/auth/me", headers={"Cookie": user_cookie}, expected=200)
    assert me["role"] == "user" and me["username"] == USER_NAME
    _, dev_list, _ = https_req(f"{API}/devices", headers={"Cookie": user_cookie}, expected=200)
    assert any(d["deviceId"] == dev_id for d in dev_list)

    # User is strictly forbidden (403) from Admin-only device registration & revocation.
    https_req(f"{API}/devices", body={"deviceId": "forbidden-dev"}, headers=user_headers, expected=403)
    https_req(f"{API}/devices/{dev_id}/revoke", headers=user_headers, method="POST", expected=403)

    # Cross-origin cookie CSRF / CSWSH blocked (403).
    https_req(
        f"{API}/simulation/sessions",
        body={"deviceId": dev_id},
        headers={"Cookie": user_cookie, "Origin": "https://evil.example"},
        expected=403,
    )
    assert_ws_rejected(
        "/hubs/simulation",
        origin="https://evil.example",
        headers={"Cookie": user_cookie},
        expected_status=403,
    )
    assert_ws_rejected(
        "/hubs/simulation",
        origin=None,
        headers={"Cookie": user_cookie},
        expected_status=403,
    )

    # Device key strictly denied from auth, devices, sessions, assistant, and SignalR.
    https_req(f"{API}/auth/me", headers=dev_headers, expected=401)
    https_req(f"{API}/devices", headers=dev_headers, expected=401)
    https_req(f"{API}/simulation/sessions", body={"deviceId": dev_id}, headers=dev_headers, expected=401)
    https_req(f"{SECURE_ORIGIN}/hubs/simulation/negotiate?negotiateVersion=1", headers=dev_headers, method="POST", expected=401)
    assert_ws_rejected("/hubs/simulation", origin=SECURE_ORIGIN, headers=dev_headers, expected_status=401)

    # 7. User starts session, chats with AI, and receives live MQTT TLS reading over WSS SignalR.
    _, session, _ = https_req(f"{API}/simulation/sessions", body={"deviceId": dev_id}, headers=user_headers, expected=201)
    sid = session["id"]

    # Device can submit over HTTPS.
    _, https_reading, _ = https_req(
        f"{API}/simulation/readings",
        body={"deviceId": dev_id, "sessionId": sid, "temperatureC": 36.8, "heartRateBpm": 76, "objectDetected": True},
        headers=dev_headers,
        expected=200,
    )
    assert https_reading["sessionId"] == sid

    # User can chat with AI assistant over HTTPS.
    _, chat_resp, _ = https_req(
        f"{API}/assistant/chat",
        body={"sessionId": sid, "deviceId": dev_id, "message": "اشرح القراءة الحالية"},
        headers=user_headers,
        expected=200,
    )
    assert chat_resp["language"] == "ar" and chat_resp["simulation"] is True

    # User connects to WSS SignalR using HttpOnly session cookie + verified CA + same-origin.
    _, neg, _ = https_req(
        f"{SECURE_ORIGIN}/hubs/simulation/negotiate?negotiateVersion=1",
        headers=user_headers,
        method="POST",
        expected=200,
    )
    token = urllib.parse.quote(neg.get("connectionToken") or neg["connectionId"], safe="")

    # Bad MQTT TLS credentials rejected.
    bad_mqtt = mqtt_tls_connect(dev_id, "wrong-device-key", expected=False)
    bad_mqtt.disconnect()
    bad_mqtt.loop_stop()

    mqtt_client = mqtt_tls_connect(dev_id, dev_key, expected=True)
    try:
        with ws_connect(
            f"{SECURE_WS}/hubs/simulation?id={token}",
            ssl=TRUSTED_SSL,
            origin=SECURE_ORIGIN,
            additional_headers={"Cookie": user_cookie},
            open_timeout=5,
        ) as ws:
            ws.send(json.dumps({"protocol": "json", "version": 1}) + RS)
            handshake = json.loads(ws.recv(timeout=5).split(RS)[0])
            assert handshake == {}, handshake

            mqtt_publish(
                mqtt_client,
                dev_id,
                {"deviceId": dev_id, "sessionId": sid, "temperatureC": 37.1, "heartRateBpm": 81, "spo2Percent": 98, "objectDetected": True},
                accepted=True,
            )

            received = None
            for _ in range(5):
                raw = ws.recv(timeout=5)
                for chunk in raw.split(RS):
                    if not chunk:
                        continue
                    frame = json.loads(chunk)
                    if frame.get("type") == 1 and frame.get("target") == "ReadingReceived":
                        received = frame["arguments"][0]
                        break
                if received:
                    break
            assert received is not None and received["deviceId"] == dev_id and received["heartRateBpm"] == 81, received

        # 8. Logout invalidates cookie session immediately (replay fails with 401).
        https_req(f"{API}/auth/logout", headers=user_headers, method="POST", expected=204)
        https_req(f"{API}/auth/me", headers={"Cookie": user_cookie}, expected=401)
        https_req(f"{API}/devices", headers={"Cookie": user_cookie}, expected=401)
        https_req(
            f"{SECURE_ORIGIN}/hubs/simulation/negotiate?negotiateVersion=1",
            headers=user_headers,
            method="POST",
            expected=401,
        )

        # 9. Admin revokes device -> active session cancelled & subsequent MQTT TLS publish denied.
        https_req(f"{API}/devices/{dev_id}/revoke", headers=admin_headers, method="POST", expected=204)
        _, details, _ = https_req(f"{API}/simulation/sessions/{sid}", headers={"Cookie": admin_cookie}, expected=200)
        assert details["session"]["status"] == "cancelled"
        mqtt_publish(mqtt_client, dev_id, {"deviceId": dev_id, "heartRateBpm": 75}, accepted=False)
    finally:
        mqtt_client.disconnect()
        mqtt_client.loop_stop()

    print("PASS: HTTPS/WSS TLS verification, MQTT TLS 8883, plaintext 1883 disabled, Web Cookie Auth, Admin/User/Device RBAC, CSRF/CSWSH denial, logout revocation, and fail-fast LAN config")


if __name__ == "__main__":
    main()
