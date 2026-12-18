"""Loopback Web UI proxy & bundle secret-isolation smoke test."""
import json
import os
import urllib.parse
import urllib.request
import uuid
from pathlib import Path

from websockets.sync.client import connect as ws_connect

WEB_ROOT = "http://127.0.0.1:5173"
WEB_WS_ROOT = "ws://127.0.0.1:5173"
ADMIN_KEY = os.environ["MEDICARE_ADMIN_KEY"]
DIST_DIR = Path(__file__).resolve().parent.parent / "src" / "MediCareAI.Web" / "dist"
RS = "\x1e"


def fetch(url, body=None, method=None):
    data = None
    headers = {}
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        headers["Content-Type"] = "application/json"
    elif method == "POST":
        data = b""
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=10) as res:
        return res.status, res.read().decode("utf-8")


def main():
    # 1. Verify built browser bundle never contains the admin secret.
    assert DIST_DIR.is_dir(), f"Missing built dist directory: {DIST_DIR}"
    asset_files = list(DIST_DIR.rglob("*.js")) + list(DIST_DIR.rglob("*.html"))
    assert asset_files, "No built frontend assets found"
    for path in asset_files:
        text = path.read_text(encoding="utf-8", errors="ignore")
        assert ADMIN_KEY not in text, f"Admin secret leaked in built asset: {path}"
        assert "X-Admin-Key" not in text, f"X-Admin-Key header reference leaked in built asset: {path}"

    # 2. Verify Arabic RTL shell HTML is served on loopback preview.
    status, html = fetch(f"{WEB_ROOT}/")
    assert status == 200 and 'lang="ar"' in html and 'dir="rtl"' in html, html[:200]

    # 3. Verify health, capabilities, and admin REST calls work through server-side proxy without browser key.
    status, raw_health = fetch(f"{WEB_ROOT}/health")
    health = json.loads(raw_health)
    assert status == 200 and health["status"] == "ready" and health["version"] == "0.7.0", health

    status, raw_caps = fetch(f"{WEB_ROOT}/api/v1/capabilities")
    caps = json.loads(raw_caps)
    assert status == 200 and caps["realtime"] is True and caps["ai"] is True, caps

    status, raw_devices = fetch(f"{WEB_ROOT}/api/v1/devices")
    assert status == 200 and isinstance(json.loads(raw_devices), list)

    # 4. Verify SignalR negotiate + WebSocket upgrade succeed through proxy without client sending X-Admin-Key.
    status, raw_neg = fetch(f"{WEB_ROOT}/hubs/simulation/negotiate?negotiateVersion=1", method="POST")
    neg = json.loads(raw_neg)
    token = neg.get("connectionToken") or neg.get("connectionId")
    assert status == 200 and token, neg

    ws_url = f"{WEB_WS_ROOT}/hubs/simulation?id={urllib.parse.quote(token, safe='')}"
    with ws_connect(ws_url, open_timeout=5) as ws:
        ws.send(json.dumps({"protocol": "json", "version": 1}) + RS)
        handshake_raw = ws.recv(timeout=5)
        handshake = json.loads(handshake_raw.split(RS)[0])
        assert handshake == {}, handshake

        dev_id = "webui-" + uuid.uuid4().hex
        status, _ = fetch(f"{WEB_ROOT}/api/v1/devices", body={"deviceId": dev_id})
        assert status == 201

        deadline_frames = 5
        matched = False
        for _ in range(deadline_frames):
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

    print("PASS: Web UI RTL bundle secret-free, loopback proxy REST & SignalR WebSocket live delivery verified")


if __name__ == "__main__":
    main()
