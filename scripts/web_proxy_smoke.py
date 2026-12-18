"""Loopback Web UI proxy security, Host/Origin enforcement, and bundle secret-isolation smoke test."""
import http.client
import json
import os
import socket
import subprocess
import urllib.error
import urllib.parse
import urllib.request
import uuid
from pathlib import Path

from websockets.exceptions import InvalidStatus
from websockets.sync.client import connect as ws_connect

WEB_HOST = "127.0.0.1:5173"
WEB_ORIGIN = f"http://{WEB_HOST}"
WEB_ROOT = f"http://{WEB_HOST}"
WEB_WS_ROOT = f"ws://{WEB_HOST}"
ADMIN_KEY = os.environ["MEDICARE_ADMIN_KEY"]
WEB_DIR = Path(__file__).resolve().parent.parent / "src" / "MediCareAI.Web"
DIST_DIR = WEB_DIR / "dist"
RS = "\x1e"


def fetch(url, body=None, headers=None, method=None, expected=200):
    data = None
    hdrs = dict(headers or {})
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        hdrs.setdefault("Content-Type", "application/json")
    elif method == "POST":
        data = b""
    req = urllib.request.Request(url, data=data, headers=hdrs, method=method)
    try:
        with urllib.request.urlopen(req, timeout=10) as res:
            raw = res.read().decode("utf-8", errors="ignore")
            assert res.status == expected, (url, res.status, expected, raw[:200])
            assert ADMIN_KEY not in raw, "Admin secret leaked in HTTP response!"
            return res.status, raw
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8", errors="ignore")
        assert exc.code == expected, (url, exc.code, expected, raw[:200])
        assert ADMIN_KEY not in raw, "Admin secret leaked in HTTP error response!"
        return exc.code, raw


def raw_http(method, path, headers, body=b""):
    conn = http.client.HTTPConnection("127.0.0.1", 5173, timeout=10)
    try:
        conn.putrequest(method, path, skip_host=True)
        for k, v in headers.items():
            conn.putheader(k, v)
        if body:
            conn.putheader("Content-Length", str(len(body)))
        conn.endheaders(body)
        resp = conn.getresponse()
        raw = resp.read().decode("utf-8", errors="ignore")
        assert ADMIN_KEY not in raw, "Admin secret leaked in raw HTTP response!"
        return resp.status, raw
    finally:
        conn.close()


def assert_ws_rejected(path, origin=None, extra_headers=None, expected_status=403):
    kwargs = {"open_timeout": 5}
    if origin is not None:
        kwargs["origin"] = origin
    if extra_headers:
        kwargs["additional_headers"] = extra_headers
    try:
        with ws_connect(WEB_WS_ROOT + path, **kwargs):
            raise AssertionError(f"Expected WebSocket rejection for {path} (origin={origin}, headers={extra_headers})")
    except InvalidStatus as exc:
        assert exc.response.status_code == expected_status, (
            path,
            exc.response.status_code,
            expected_status,
        )


def assert_ws_spoofed_host_rejected(path, spoofed_host, origin):
    req = (
        f"GET {path} HTTP/1.1\r\n"
        f"Host: {spoofed_host}\r\n"
        f"Origin: {origin}\r\n"
        "Upgrade: websocket\r\n"
        "Connection: Upgrade\r\n"
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n"
        "Sec-WebSocket-Version: 13\r\n\r\n"
    ).encode("ascii")
    with socket.create_connection(("127.0.0.1", 5173), timeout=5) as sock:
        sock.sendall(req)
        resp = sock.recv(1024).decode("utf-8", errors="ignore")
    assert resp.startswith("HTTP/1.1 403"), f"Expected HTTP/1.1 403 for spoofed WS Host, got: {resp[:120]}"
    assert ADMIN_KEY not in resp, "Admin secret leaked in WS rejection response!"


def verify_untrusted_target_rejected():
    env = {**os.environ, "MEDICARE_API_URL": "https://evil.example"}
    proc = subprocess.run(
        ["node", "node_modules/vite/bin/vite.js", "preview", "--host", "127.0.0.1", "--port", "5179"],
        cwd=str(WEB_DIR),
        env=env,
        capture_output=True,
        text=True,
        timeout=20,
    )
    assert proc.returncode != 0, "Expected Vite proxy to refuse untrusted MEDICARE_API_URL!"
    combined = (proc.stdout or "") + (proc.stderr or "")
    assert "Untrusted MEDICARE_API_URL" in combined, combined[:400]


def main():
    # 1. Verify built browser bundle never contains the admin secret or X-Admin-Key header reference.
    assert DIST_DIR.is_dir(), f"Missing built dist directory: {DIST_DIR}"
    asset_files = list(DIST_DIR.rglob("*.js")) + list(DIST_DIR.rglob("*.html"))
    assert asset_files, "No built frontend assets found"
    for path in asset_files:
        text = path.read_text(encoding="utf-8", errors="ignore")
        assert ADMIN_KEY not in text, f"Admin secret leaked in built asset: {path}"
        assert "X-Admin-Key" not in text, f"X-Admin-Key header reference leaked in built asset: {path}"

    # 2. Verify Vite config refuses any non-loopback MEDICARE_API_URL target.
    verify_untrusted_target_rejected()

    # 3. Verify HTTP Host, Origin, and Sec-Fetch-Site rejections before X-Admin-Key is ever sent.
    status, _ = raw_http("GET", "/api/v1/devices", {"Host": "evil.example:5173"})
    assert status == 403, status
    status, _ = raw_http("GET", "/api/v1/devices", {"Host": "localhost:5173"})
    assert status == 403, status
    fetch(f"{WEB_ROOT}/api/v1/devices", headers={"Origin": "https://evil.example"}, expected=403)
    fetch(f"{WEB_ROOT}/api/v1/devices", headers={"Sec-Fetch-Site": "cross-site"}, expected=403)

    blocked_dev = "blocked-" + uuid.uuid4().hex
    fetch(f"{WEB_ROOT}/api/v1/devices", body={"deviceId": blocked_dev}, headers={}, expected=403)
    fetch(
        f"{WEB_ROOT}/api/v1/devices",
        body={"deviceId": blocked_dev},
        headers={"Origin": "https://evil.example"},
        expected=403,
    )
    fetch(
        f"{WEB_ROOT}/hubs/simulation/negotiate?negotiateVersion=1",
        headers={"Origin": "https://evil.example"},
        method="POST",
        expected=403,
    )

    # Confirm neither blocked POST actually reached the backend.
    _, raw_devices_check = fetch(f"{WEB_ROOT}/api/v1/devices", expected=200)
    assert blocked_dev not in raw_devices_check, "Blocked cross-origin POST reached backend!"

    # 4. Verify WebSocket upgrades are rejected on missing/bad Origin or spoofed Host.
    assert_ws_rejected("/hubs/simulation", origin=None, expected_status=403)
    assert_ws_rejected("/hubs/simulation", origin="https://evil.example", expected_status=403)
    assert_ws_rejected("/hubs/simulation", origin="null", expected_status=403)
    assert_ws_spoofed_host_rejected("/hubs/simulation", "evil.example:5173", WEB_ORIGIN)

    # 5. Verify Arabic RTL shell HTML is served on loopback preview.
    _, html = fetch(f"{WEB_ROOT}/", expected=200)
    assert 'lang="ar"' in html and 'dir="rtl"' in html, html[:200]

    # 6. Verify authorized same-origin REST & SignalR WebSocket flow works without client holding X-Admin-Key.
    _, raw_health = fetch(f"{WEB_ROOT}/health", expected=200)
    health = json.loads(raw_health)
    assert health["status"] == "ready" and health["version"] == "0.8.0", health

    _, raw_caps = fetch(f"{WEB_ROOT}/api/v1/capabilities", expected=200)
    caps = json.loads(raw_caps)
    assert caps["realtime"] is True and caps["ai"] is True and caps["voice"] is False and caps["voiceMode"] == "browser-client-optional", caps

    _, raw_neg = fetch(
        f"{WEB_ROOT}/hubs/simulation/negotiate?negotiateVersion=1",
        headers={"Origin": WEB_ORIGIN},
        method="POST",
        expected=200,
    )
    neg = json.loads(raw_neg)
    token = neg.get("connectionToken") or neg.get("connectionId")
    assert token, neg

    ws_url = f"{WEB_WS_ROOT}/hubs/simulation?id={urllib.parse.quote(token, safe='')}"
    with ws_connect(ws_url, origin=WEB_ORIGIN, open_timeout=5) as ws:
        ws.send(json.dumps({"protocol": "json", "version": 1}) + RS)
        handshake_raw = ws.recv(timeout=5)
        handshake = json.loads(handshake_raw.split(RS)[0])
        assert handshake == {}, handshake

        dev_id = "webui-" + uuid.uuid4().hex
        fetch(
            f"{WEB_ROOT}/api/v1/devices",
            body={"deviceId": dev_id},
            headers={"Origin": WEB_ORIGIN},
            expected=201,
        )

        matched = False
        for _ in range(5):
            raw = ws.recv(timeout=5)
            for chunk in raw.split(RS):
                if not chunk:
                    continue
                frame = json.loads(chunk)
                if frame.get("type") == 1 and frame.get("target") == "DeviceChanged":
                    arg = frame["arguments"][0]
                    if arg.get("deviceId") == dev_id and arg.get("active") is True:
                        matched = True
                        break
            if matched:
                break
        assert matched, "Did not receive DeviceChanged event through Web UI SignalR proxy"

    print("PASS: Web UI proxy Host/Origin/WebSocket/target guards, secret isolation, and authorized SignalR delivery verified")


if __name__ == "__main__":
    main()
