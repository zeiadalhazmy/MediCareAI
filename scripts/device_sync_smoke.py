#!/usr/bin/env python3
"""
P09-B1 — Device Session Sync & Heartbeat smoke & restart verification.

Verifies:
1. Device-authenticated GET /api/v1/simulation/devices/{deviceId}/session and
   POST /api/v1/simulation/devices/{deviceId}/heartbeat using X-Device-Key only.
2. Strict authentication & cross-device isolation (missing/invalid/admin/other-device keys -> 401).
3. Separation of registration validity (active) vs live connection status (never_seen / online / offline)
   and lastSeenUtc tracking, including timeout transition to offline while active stays true.
4. Full session lifecycle reflection: none -> started -> completed -> started -> cancelled -> revoked.
5. Persistence of lastSeenUtc, active session sync, and revoked denial across server restart.
"""

from __future__ import annotations

import argparse
import concurrent.futures
from datetime import datetime
import json
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any


def http_req(
    base_url: str,
    method: str,
    path: str,
    body: dict[str, Any] | None = None,
    headers: dict[str, str] | None = None,
    expected: int = 200,
) -> Any:
    url = base_url.rstrip("/") + path
    hdrs = dict(headers or {})
    data = None if body is None else json.dumps(body).encode("utf-8")
    if body is not None:
        hdrs.setdefault("Content-Type", "application/json")
    req = urllib.request.Request(url, data=data, headers=hdrs, method=method)
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            assert resp.status == expected, (method, path, resp.status, expected, raw[:300])
            return json.loads(raw) if raw else None
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8", errors="replace")
        assert exc.code == expected, (method, path, exc.code, expected, raw[:300])
        return None


def phase_run(base_url: str, admin_key: str, state_file: Path, check_offline_wait: float) -> None:
    admin_hdr = {"X-Admin-Key": admin_key}

    # 1. Capabilities advertise P09-B1 features
    caps = http_req(base_url, "GET", "/api/v1/capabilities", expected=200)
    assert caps.get("deviceSessionSync") is True, caps
    assert caps.get("deviceHeartbeat") is True, caps
    assert isinstance(caps.get("deviceOnlineWindowSeconds"), int) and caps["deviceOnlineWindowSeconds"] >= 5, caps

    # 2. Register two independent devices
    dev_a = "sync-dev-a"
    dev_b = "sync-dev-b"
    reg_a = http_req(base_url, "POST", "/api/v1/devices", {"deviceId": dev_a}, admin_hdr, 201)
    reg_b = http_req(base_url, "POST", "/api/v1/devices", {"deviceId": dev_b}, admin_hdr, 201)
    key_a = reg_a["deviceKey"]
    key_b = reg_b["deviceKey"]

    # Both start active=True, lastSeenUtc=None, connectionStatus="never_seen"
    devices = {d["deviceId"]: d for d in http_req(base_url, "GET", "/api/v1/devices", headers=admin_hdr, expected=200)}
    for dev_id in (dev_a, dev_b):
        assert devices[dev_id]["active"] is True
        assert devices[dev_id]["lastSeenUtc"] is None
        assert devices[dev_id]["connectionStatus"] == "never_seen"

    # 3. Auth & cross-device isolation (401 on missing, invalid, admin-key-only, and wrong device key)
    for bad_headers in ({}, {"X-Device-Key": "wrong-key"}, {"X-Admin-Key": admin_key}, {"X-Device-Key": key_a}):
        target = dev_b if bad_headers.get("X-Device-Key") == key_a else dev_a
        http_req(base_url, "GET", f"/api/v1/simulation/devices/{target}/session", headers=bad_headers, expected=401)
        http_req(base_url, "POST", f"/api/v1/simulation/devices/{target}/heartbeat", headers=bad_headers, expected=401)

    # Device key still rejected on operator/admin endpoints
    http_req(base_url, "GET", "/api/v1/devices", headers={"X-Device-Key": key_a}, expected=401)
    http_req(base_url, "GET", "/api/v1/simulation/sessions", headers={"X-Device-Key": key_a}, expected=401)

    # 4. Pre-heartbeat GET /session -> active=True, never_seen, activeSession=None, lastEndedSession=None
    sync_a0 = http_req(base_url, "GET", f"/api/v1/simulation/devices/{dev_a}/session", headers={"X-Device-Key": key_a}, expected=200)
    assert sync_a0["deviceId"] == dev_a and sync_a0["active"] is True
    assert sync_a0["lastSeenUtc"] is None and sync_a0["connectionStatus"] == "never_seen"
    assert sync_a0["activeSession"] is None
    assert sync_a0["lastEndedSession"] is None

    # 5. Heartbeat updates lastSeenUtc & switches Device A to online while Device B remains never_seen
    hb_a1 = http_req(base_url, "POST", f"/api/v1/simulation/devices/{dev_a}/heartbeat", headers={"X-Device-Key": key_a}, expected=200)
    assert hb_a1["deviceId"] == dev_a and hb_a1["active"] is True
    assert hb_a1["lastSeenUtc"] is not None and hb_a1["connectionStatus"] == "online"
    assert hb_a1["activeSession"] is None
    assert hb_a1["lastEndedSession"] is None

    devices = {d["deviceId"]: d for d in http_req(base_url, "GET", "/api/v1/devices", headers=admin_hdr, expected=200)}
    assert devices[dev_a]["connectionStatus"] == "online" and devices[dev_a]["lastSeenUtc"] is not None
    assert devices[dev_b]["connectionStatus"] == "never_seen" and devices[dev_b]["lastSeenUtc"] is None

    # 6. Start session S1 on Device A & SB on Device B -> each device sees ONLY its own active session
    s1 = http_req(base_url, "POST", "/api/v1/simulation/sessions", {"deviceId": dev_a}, admin_hdr, 201)
    sync_a1 = http_req(base_url, "GET", f"/api/v1/simulation/devices/{dev_a}/session", headers={"X-Device-Key": key_a}, expected=200)
    assert sync_a1["activeSession"] is not None and sync_a1["activeSession"]["id"] == s1["id"]
    assert sync_a1["activeSession"]["status"] == "active"

    sync_b_none = http_req(base_url, "GET", f"/api/v1/simulation/devices/{dev_b}/session", headers={"X-Device-Key": key_b}, expected=200)
    assert sync_b_none["activeSession"] is None, "Device B must never see Device A's active session"

    sb = http_req(base_url, "POST", "/api/v1/simulation/sessions", {"deviceId": dev_b}, admin_hdr, 201)
    hb_b1 = http_req(base_url, "POST", f"/api/v1/simulation/devices/{dev_b}/heartbeat", headers={"X-Device-Key": key_b}, expected=200)
    assert hb_b1["activeSession"]["id"] == sb["id"] and hb_b1["connectionStatus"] == "online"

    # Device A still sees S1 (never SB)
    hb_a2 = http_req(base_url, "POST", f"/api/v1/simulation/devices/{dev_a}/heartbeat", headers={"X-Device-Key": key_a}, expected=200)
    assert hb_a2["activeSession"]["id"] == s1["id"]

    # 7. Finish S1 -> Device A sees activeSession=None and lastEndedSession=S1 (completed), isolated from Device B
    http_req(base_url, "POST", f"/api/v1/simulation/sessions/{s1['id']}/finish", headers=admin_hdr, expected=200)
    sync_a_done = http_req(base_url, "GET", f"/api/v1/simulation/devices/{dev_a}/session", headers={"X-Device-Key": key_a}, expected=200)
    assert sync_a_done["activeSession"] is None
    assert sync_a_done["lastEndedSession"] is not None
    assert sync_a_done["lastEndedSession"]["id"] == s1["id"]
    assert sync_a_done["lastEndedSession"]["status"] == "completed"
    assert sync_a_done["lastEndedSession"]["deviceId"] == dev_a

    hb_a_done = http_req(base_url, "POST", f"/api/v1/simulation/devices/{dev_a}/heartbeat", headers={"X-Device-Key": key_a}, expected=200)
    assert hb_a_done["activeSession"] is None
    assert hb_a_done["lastEndedSession"] is not None
    assert hb_a_done["lastEndedSession"]["id"] == s1["id"]
    assert hb_a_done["lastEndedSession"]["status"] == "completed"

    sync_b_isolated = http_req(base_url, "GET", f"/api/v1/simulation/devices/{dev_b}/session", headers={"X-Device-Key": key_b}, expected=200)
    assert sync_b_isolated["lastEndedSession"] is None, "Device B must never see Device A's ended session"

    # 8. Start S2 & Cancel S2 -> Device A sees S2 (with S1 still lastEnded) then None (with S2 cancelled)
    s2 = http_req(base_url, "POST", "/api/v1/simulation/sessions", {"deviceId": dev_a}, admin_hdr, 201)
    sync_a2 = http_req(base_url, "GET", f"/api/v1/simulation/devices/{dev_a}/session", headers={"X-Device-Key": key_a}, expected=200)
    assert sync_a2["activeSession"]["id"] == s2["id"]
    assert sync_a2["lastEndedSession"]["id"] == s1["id"] and sync_a2["lastEndedSession"]["status"] == "completed"
    http_req(base_url, "POST", f"/api/v1/simulation/sessions/{s2['id']}/cancel", headers=admin_hdr, expected=200)
    sync_a_cancelled = http_req(base_url, "GET", f"/api/v1/simulation/devices/{dev_a}/session", headers={"X-Device-Key": key_a}, expected=200)
    assert sync_a_cancelled["activeSession"] is None
    assert sync_a_cancelled["lastEndedSession"] is not None
    assert sync_a_cancelled["lastEndedSession"]["id"] == s2["id"]
    assert sync_a_cancelled["lastEndedSession"]["status"] == "cancelled"

    hb_a_cancelled = http_req(base_url, "POST", f"/api/v1/simulation/devices/{dev_a}/heartbeat", headers={"X-Device-Key": key_a}, expected=200)
    assert hb_a_cancelled["activeSession"] is None
    assert hb_a_cancelled["lastEndedSession"]["id"] == s2["id"]
    assert hb_a_cancelled["lastEndedSession"]["status"] == "cancelled"

    # 9. Revoke Device B -> active session SB cancelled, Device B gets 401 on /session & /heartbeat,
    #    registration is active=False while historical lastSeenUtc is preserved and connectionStatus=offline.
    http_req(base_url, "POST", f"/api/v1/devices/{dev_b}/revoke", headers=admin_hdr, expected=204)
    http_req(base_url, "GET", f"/api/v1/simulation/devices/{dev_b}/session", headers={"X-Device-Key": key_b}, expected=401)
    http_req(base_url, "POST", f"/api/v1/simulation/devices/{dev_b}/heartbeat", headers={"X-Device-Key": key_b}, expected=401)
    devices = {d["deviceId"]: d for d in http_req(base_url, "GET", "/api/v1/devices", headers=admin_hdr, expected=200)}
    assert devices[dev_b]["active"] is False
    assert devices[dev_b]["lastSeenUtc"] is not None
    assert devices[dev_b]["connectionStatus"] == "offline"

    # 9b. Concurrent heartbeat + reading requests must keep lastSeenUtc strictly non-decreasing
    def _send_concurrent(idx: int) -> None:
        if idx % 2 == 0:
            http_req(base_url, "POST", f"/api/v1/simulation/devices/{dev_a}/heartbeat", headers={"X-Device-Key": key_a}, expected=200)
        else:
            http_req(
                base_url,
                "POST",
                "/api/v1/simulation/readings",
                {"deviceId": dev_a, "temperatureC": 36.7, "heartRateBpm": 72, "spo2Percent": 98, "objectDetected": True},
                headers={"X-Device-Key": key_a},
                expected=200,
            )

    prev_seen = datetime.fromisoformat(hb_a2["lastSeenUtc"])
    with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
        futs = [pool.submit(_send_concurrent, i) for i in range(10)]
        for f in futs:
            f.result()

    after_concurrent = http_req(base_url, "GET", f"/api/v1/simulation/devices/{dev_a}/session", headers={"X-Device-Key": key_a}, expected=200)
    curr_seen = datetime.fromisoformat(after_concurrent["lastSeenUtc"])
    assert curr_seen >= prev_seen, f"lastSeenUtc regressed under concurrency: {prev_seen} -> {curr_seen}"

    # 10. Optional live offline-window expiration test (proves active=True can become offline without revoke)
    if check_offline_wait > 0:
        time.sleep(check_offline_wait)
        devices_stale = {d["deviceId"]: d for d in http_req(base_url, "GET", "/api/v1/devices", headers=admin_hdr, expected=200)}
        assert devices_stale[dev_a]["active"] is True
        assert devices_stale[dev_a]["connectionStatus"] == "offline", f"Expected offline after wait: {devices_stale[dev_a]}"
        sync_stale = http_req(base_url, "GET", f"/api/v1/simulation/devices/{dev_a}/session", headers={"X-Device-Key": key_a}, expected=200)
        assert sync_stale["active"] is True and sync_stale["connectionStatus"] == "offline"

    # 11. Start S3 on Device A + fresh heartbeat to verify persistence across restart
    s3 = http_req(base_url, "POST", "/api/v1/simulation/sessions", {"deviceId": dev_a}, admin_hdr, 201)
    hb_a3 = http_req(base_url, "POST", f"/api/v1/simulation/devices/{dev_a}/heartbeat", headers={"X-Device-Key": key_a}, expected=200)
    assert hb_a3["activeSession"]["id"] == s3["id"] and hb_a3["connectionStatus"] == "online"
    assert hb_a3["lastEndedSession"] is not None
    assert hb_a3["lastEndedSession"]["id"] == s2["id"] and hb_a3["lastEndedSession"]["status"] == "cancelled"

    state = {
        "devA": {
            "deviceId": dev_a,
            "deviceKey": key_a,
            "lastSeenUtc": hb_a3["lastSeenUtc"],
            "activeSessionId": s3["id"],
            "lastEndedSessionId": s2["id"],
            "lastEndedSessionStatus": "cancelled",
        },
        "devB": {"deviceId": dev_b, "deviceKey": key_b, "lastSeenUtc": devices[dev_b]["lastSeenUtc"]},
    }
    state_file.write_text(json.dumps(state, indent=2), encoding="utf-8")
    print("PASS [device-sync]: Heartbeat, active session sync, cross-device isolation, lifecycle, offline transition, and revoke verified")


def phase_restart(base_url: str, admin_key: str, state_file: Path) -> None:
    admin_hdr = {"X-Admin-Key": admin_key}
    state = json.loads(state_file.read_text(encoding="utf-8"))
    dev_a = state["devA"]
    dev_b = state["devB"]

    devices = {d["deviceId"]: d for d in http_req(base_url, "GET", "/api/v1/devices", headers=admin_hdr, expected=200)}
    assert devices[dev_a["deviceId"]]["active"] is True
    assert devices[dev_a["deviceId"]]["lastSeenUtc"] == dev_a["lastSeenUtc"]
    assert devices[dev_b["deviceId"]]["active"] is False
    assert devices[dev_b["deviceId"]]["lastSeenUtc"] == dev_b["lastSeenUtc"]
    assert devices[dev_b["deviceId"]]["connectionStatus"] == "offline"

    sync_a = http_req(
        base_url,
        "GET",
        f"/api/v1/simulation/devices/{dev_a['deviceId']}/session",
        headers={"X-Device-Key": dev_a["deviceKey"]},
        expected=200,
    )
    assert sync_a["activeSession"] is not None and sync_a["activeSession"]["id"] == dev_a["activeSessionId"]
    assert sync_a["lastEndedSession"] is not None
    assert sync_a["lastEndedSession"]["id"] == dev_a["lastEndedSessionId"]
    assert sync_a["lastEndedSession"]["status"] == dev_a["lastEndedSessionStatus"]
    assert sync_a["lastSeenUtc"] == dev_a["lastSeenUtc"]

    # Revoked device B remains rejected after restart
    http_req(
        base_url,
        "GET",
        f"/api/v1/simulation/devices/{dev_b['deviceId']}/session",
        headers={"X-Device-Key": dev_b["deviceKey"]},
        expected=401,
    )
    http_req(
        base_url,
        "POST",
        f"/api/v1/simulation/devices/{dev_b['deviceId']}/heartbeat",
        headers={"X-Device-Key": dev_b["deviceKey"]},
        expected=401,
    )

    print("PASS [device-sync-restart]: lastSeenUtc, active session sync, and revoked device state persisted across restart")


def main() -> int:
    parser = argparse.ArgumentParser(description="P09-B1 device session sync & heartbeat smoke test")
    parser.add_argument("--phase", required=True, choices=["run", "restart"])
    parser.add_argument("--base-url", default="http://127.0.0.1:5100")
    parser.add_argument("--admin-key", required=True)
    parser.add_argument("--state-file", required=True)
    parser.add_argument("--offline-wait-seconds", type=float, default=0.0)
    args = parser.parse_args()

    state_file = Path(args.state_file)
    if args.phase == "run":
        phase_run(args.base_url, args.admin_key, state_file, args.offline_wait_seconds)
    else:
        phase_restart(args.base_url, args.admin_key, state_file)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
