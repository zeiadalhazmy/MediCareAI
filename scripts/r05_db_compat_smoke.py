#!/usr/bin/env python3
"""
R05 — Final Architecture & Backward Database Compatibility Verification.

Phases:
1. --phase seed-r01
   Seeds a live R01 server (SHA 0558fa9b37b42a39fcd837adc399f6220619f283) with devices,
   device keys, revoked device, completed/active/cancelled sessions, readings (including
   numeric 0, null partial, and unattached), and assistant messages (normal + emergency),
   then records exact IDs, keys, payloads, and SQLite row counts.

2. --phase verify-and-extend
   Opens the EXACT SAME R01 SQLite database using the published Clean-Architecture server,
   verifies SQLite integrity and zero data loss across all 5 tables, proves R01 device keys
   and revoked states still behave identically, verifies all readings/sessions/conversations
   are preserved verbatim, continues working by adding new data, and verifies standalone
   ASP.NET Core wwwroot hosting.

3. --phase verify-restart
   After restarting the published server on the same SQLite database, verifies both R01
   legacy data and newly added R05 data persisted intact with clean SQLite integrity.
"""

from __future__ import annotations

import argparse
import json
import sqlite3
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

TABLES = ["devices", "readings", "exam_sessions", "exam_readings", "assistant_messages"]


def http_req(
    base_url: str,
    method: str,
    path: str,
    body: dict[str, Any] | None = None,
    headers: dict[str, str] | None = None,
    expected: int | tuple[int, ...] = 200,
) -> tuple[int, dict[str, str], Any]:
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
            parsed = json.loads(raw) if raw and "json" in resp_hdrs.get("content-type", "") else raw
            return resp.status, resp_hdrs, parsed
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8", errors="replace")
        resp_hdrs = {k.lower(): v for k, v in exc.headers.items()}
        assert exc.code in expected_codes, (method, path, exc.code, expected_codes, raw[:300])
        parsed = None
        if raw and "json" in resp_hdrs.get("content-type", ""):
            try:
                parsed = json.loads(raw)
            except json.JSONDecodeError:
                parsed = raw
        return exc.code, resp_hdrs, parsed


def inspect_sqlite(db_path: str) -> dict[str, Any]:
    conn = sqlite3.connect(db_path)
    try:
        integrity = [row[0] for row in conn.execute("PRAGMA integrity_check").fetchall()]
        assert integrity == ["ok"], f"SQLite PRAGMA integrity_check failed: {integrity}"
        conn.execute("PRAGMA foreign_keys = ON")
        fk_violations = conn.execute("PRAGMA foreign_key_check").fetchall()
        assert fk_violations == [], f"SQLite foreign_key_check violations: {fk_violations}"
        existing_tables = {
            row[0] for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
        }
        counts: dict[str, int] = {}
        for tbl in TABLES:
            assert tbl in existing_tables, f"Expected SQLite table {tbl!r} missing; found {sorted(existing_tables)}"
            counts[tbl] = int(conn.execute(f"SELECT COUNT(*) FROM {tbl}").fetchone()[0])
        return {"integrity": integrity, "counts": counts}
    finally:
        conn.close()


def phase_seed_r01(base_url: str, admin_key: str, db_path: str, state_file: Path) -> None:
    admin_hdr = {"X-Admin-Key": admin_key}

    # 1. Register 3 devices on R01
    _, _, d_active = http_req(base_url, "POST", "/api/v1/devices", {"deviceId": "r05-dev-active"}, admin_hdr, 201)
    _, _, d_revoked = http_req(base_url, "POST", "/api/v1/devices", {"deviceId": "r05-dev-revoked"}, admin_hdr, 201)
    _, _, d_idle = http_req(base_url, "POST", "/api/v1/devices", {"deviceId": "r05-dev-idle"}, admin_hdr, 201)

    active_key = d_active["deviceKey"]
    revoked_key = d_revoked["deviceKey"]
    idle_key = d_idle["deviceKey"]

    # 2. Session 1 on r05-dev-active (completed): 2 readings (normal + partial null), 2 normal chats + 1 emergency
    _, _, s1 = http_req(base_url, "POST", "/api/v1/simulation/sessions", {"deviceId": "r05-dev-active"}, admin_hdr, 201)
    _, _, r1_normal = http_req(
        base_url,
        "POST",
        "/api/v1/simulation/readings",
        {
            "deviceId": "r05-dev-active",
            "sessionId": s1["id"],
            "temperatureC": 36.8,
            "heartRateBpm": 74,
            "spo2Percent": 98,
            "objectDetected": True,
        },
        {"X-Device-Key": active_key},
        201,
    )
    _, _, r1_partial = http_req(
        base_url,
        "POST",
        "/api/v1/simulation/readings",
        {
            "deviceId": "r05-dev-active",
            "sessionId": s1["id"],
            "temperatureC": 36.9,
            "heartRateBpm": None,
            "spo2Percent": 97,
            "objectDetected": True,
        },
        {"X-Device-Key": active_key},
        201,
    )
    _, _, s1_c1 = http_req(
        base_url,
        "POST",
        "/api/v1/assistant/chat",
        {"sessionId": s1["id"], "deviceId": "r05-dev-active", "message": "اشرح القراءات الأولى من R01"},
        admin_hdr,
        200,
    )
    _, _, s1_c2 = http_req(
        base_url,
        "POST",
        "/api/v1/assistant/chat",
        {"sessionId": s1["id"], "deviceId": "r05-dev-active", "message": "هل وجود قيمة ناقصة طبيعي؟"},
        admin_hdr,
        200,
    )
    _, _, s1_em = http_req(
        base_url,
        "POST",
        "/api/v1/assistant/chat",
        {"sessionId": s1["id"], "deviceId": "r05-dev-active", "message": "أشعر بألم شديد في الصدر وضيق تنفس"},
        admin_hdr,
        200,
    )
    _, _, s1_finished = http_req(
        base_url, "POST", f"/api/v1/simulation/sessions/{s1['id']}/finish", None, admin_hdr, 200
    )
    assert s1_finished["status"] == "completed"

    # 3. Session 2 on r05-dev-active (left ACTIVE): 1 reading with numeric 0 + 1 chat
    _, _, s2 = http_req(base_url, "POST", "/api/v1/simulation/sessions", {"deviceId": "r05-dev-active"}, admin_hdr, 201)
    _, _, r2_zero = http_req(
        base_url,
        "POST",
        "/api/v1/simulation/readings",
        {
            "deviceId": "r05-dev-active",
            "sessionId": s2["id"],
            "temperatureC": 36.5,
            "heartRateBpm": 0,
            "spo2Percent": 96,
            "objectDetected": True,
        },
        {"X-Device-Key": active_key},
        201,
    )
    _, _, s2_c1 = http_req(
        base_url,
        "POST",
        "/api/v1/assistant/chat",
        {"sessionId": s2["id"], "deviceId": "r05-dev-active", "message": "لماذا معدل النبض صفر في المحاكاة؟"},
        admin_hdr,
        200,
    )

    # 4. Session 3 on r05-dev-revoked (cancelled by device revoke)
    _, _, s3 = http_req(base_url, "POST", "/api/v1/simulation/sessions", {"deviceId": "r05-dev-revoked"}, admin_hdr, 201)
    _, _, r3 = http_req(
        base_url,
        "POST",
        "/api/v1/simulation/readings",
        {
            "deviceId": "r05-dev-revoked",
            "sessionId": s3["id"],
            "temperatureC": 37.0,
            "heartRateBpm": 80,
            "spo2Percent": 98,
            "objectDetected": True,
        },
        {"X-Device-Key": revoked_key},
        201,
    )
    http_req(base_url, "POST", "/api/v1/devices/r05-dev-revoked/revoke", None, admin_hdr, 204)

    # 5. Unattached reading on r05-dev-idle
    _, _, r_idle = http_req(
        base_url,
        "POST",
        "/api/v1/simulation/readings",
        {
            "deviceId": "r05-dev-idle",
            "temperatureC": 36.7,
            "heartRateBpm": 71,
            "spo2Percent": 99,
            "objectDetected": True,
        },
        {"X-Device-Key": idle_key},
        201,
    )

    _, _, s1_msgs = http_req(base_url, "GET", f"/api/v1/assistant/sessions/{s1['id']}/messages", None, admin_hdr, 200)
    _, _, s2_msgs = http_req(base_url, "GET", f"/api/v1/assistant/sessions/{s2['id']}/messages", None, admin_hdr, 200)
    assert len(s1_msgs["messages"]) == 6, f"Expected 6 messages on s1, got {len(s1_msgs['messages'])}"
    assert len(s2_msgs["messages"]) == 2, f"Expected 2 messages on s2, got {len(s2_msgs['messages'])}"

    db_info = inspect_sqlite(db_path)
    state = {
        "devices": {
            "active": {"deviceId": "r05-dev-active", "deviceKey": active_key},
            "revoked": {"deviceId": "r05-dev-revoked", "deviceKey": revoked_key},
            "idle": {"deviceId": "r05-dev-idle", "deviceKey": idle_key},
        },
        "s1": {
            "id": s1["id"],
            "readingIds": [r1_normal["id"], r1_partial["id"]],
            "messages": s1_msgs["messages"],
            "replyIds": [s1_c1["replyId"], s1_c2["replyId"], s1_em["replyId"]],
        },
        "s2": {
            "id": s2["id"],
            "readingIds": [r2_zero["id"]],
            "messages": s2_msgs["messages"],
            "replyIds": [s2_c1["replyId"]],
        },
        "s3": {"id": s3["id"], "readingIds": [r3["id"]]},
        "idleReadingId": r_idle["id"],
        "r01DbCounts": db_info["counts"],
    }
    state_file.write_text(json.dumps(state, indent=2), encoding="utf-8")
    print(f"PASS [seed-r01]: Seeded R01 SQLite DB with counts={db_info['counts']}")


def phase_verify_and_extend(base_url: str, admin_key: str, db_path: str, state_file: Path) -> None:
    admin_hdr = {"X-Admin-Key": admin_key}
    state = json.loads(state_file.read_text(encoding="utf-8"))

    # 1. SQLite integrity & zero data loss upon opening with current Clean Architecture build
    db_after_open = inspect_sqlite(db_path)
    for tbl, before_cnt in state["r01DbCounts"].items():
        after_cnt = db_after_open["counts"][tbl]
        assert after_cnt == before_cnt, f"Table {tbl} count changed unexpectedly on open: {before_cnt} -> {after_cnt}"

    # 2. Verify hosted Vanilla RTL wwwroot works on the same standalone published server
    _, hdrs, html = http_req(base_url, "GET", "/", None, None, 200)
    assert 'lang="ar"' in html and 'dir="rtl"' in html, "Hosted index.html missing Arabic RTL"
    assert "script-src 'self'" in hdrs.get("content-security-policy", ""), "Missing strict CSP on /"
    _, _, notice = http_req(base_url, "GET", "/vendor/SIGNALR-NOTICE.md", None, None, 200)
    assert "8.0.29" in notice and "MIT" in notice, "SIGNALR-NOTICE.md missing expected version/license"

    # 3. Verify all R01 devices & active/revoked statuses preserved
    _, _, devices = http_req(base_url, "GET", "/api/v1/devices", None, admin_hdr, 200)
    by_id = {d["deviceId"]: d for d in devices}
    assert by_id["r05-dev-active"]["active"] is True
    assert by_id["r05-dev-idle"]["active"] is True
    assert by_id["r05-dev-revoked"]["active"] is False

    # 4. Verify R01 sessions, statuses, readings (0 vs null), and conversations verbatim
    _, _, s1_det = http_req(base_url, "GET", f"/api/v1/simulation/sessions/{state['s1']['id']}", None, admin_hdr, 200)
    assert s1_det["session"]["status"] == "completed" and s1_det["session"]["endedAtUtc"] is not None
    assert [r["id"] for r in s1_det["readings"]] == state["s1"]["readingIds"]
    assert s1_det["readings"][0]["temperatureC"] == 36.8 and s1_det["readings"][0]["heartRateBpm"] == 74
    assert s1_det["readings"][1]["heartRateBpm"] is None, "NULL heartRateBpm must be preserved as null"

    _, _, s1_msgs = http_req(
        base_url, "GET", f"/api/v1/assistant/sessions/{state['s1']['id']}/messages", None, admin_hdr, 200
    )
    assert s1_msgs["messages"] == state["s1"]["messages"], "R01 s1 assistant conversation altered!"

    _, _, s2_det = http_req(base_url, "GET", f"/api/v1/simulation/sessions/{state['s2']['id']}", None, admin_hdr, 200)
    assert s2_det["session"]["status"] == "active" and s2_det["session"]["endedAtUtc"] is None
    assert [r["id"] for r in s2_det["readings"]] == state["s2"]["readingIds"]
    assert s2_det["readings"][0]["heartRateBpm"] == 0, "Numeric 0 heartRateBpm must be preserved as 0"

    _, _, s2_msgs = http_req(
        base_url, "GET", f"/api/v1/assistant/sessions/{state['s2']['id']}/messages", None, admin_hdr, 200
    )
    assert s2_msgs["messages"] == state["s2"]["messages"], "R01 s2 assistant conversation altered!"

    _, _, s3_det = http_req(base_url, "GET", f"/api/v1/simulation/sessions/{state['s3']['id']}", None, admin_hdr, 200)
    assert s3_det["session"]["status"] == "cancelled" and s3_det["session"]["endedAtUtc"] is not None
    assert [r["id"] for r in s3_det["readings"]] == state["s3"]["readingIds"]

    _, _, idle_hist = http_req(
        base_url, "GET", "/api/v1/simulation/readings/r05-dev-idle/history?limit=10", None, admin_hdr, 200
    )
    assert len(idle_hist) == 1 and idle_hist[0]["id"] == state["idleReadingId"] and idle_hist[0]["sessionId"] is None

    # 5. Prove R01 device keys still authenticate (active accepted, revoked rejected with 401)
    http_req(
        base_url,
        "POST",
        "/api/v1/simulation/readings",
        {"deviceId": "r05-dev-revoked", "temperatureC": 36.8, "heartRateBpm": 72, "spo2Percent": 98, "objectDetected": True},
        {"X-Device-Key": state["devices"]["revoked"]["deviceKey"]},
        401,
    )

    _, _, r2_new = http_req(
        base_url,
        "POST",
        "/api/v1/simulation/readings",
        {
            "deviceId": "r05-dev-active",
            "sessionId": state["s2"]["id"],
            "temperatureC": 36.9,
            "heartRateBpm": 78,
            "spo2Percent": 98,
            "objectDetected": True,
        },
        {"X-Device-Key": state["devices"]["active"]["deviceKey"]},
        201,
    )

    # 6. Continue working: append new chat on R01's active s2, finish s2, and create a brand-new R05 device + session
    _, _, s2_c2 = http_req(
        base_url,
        "POST",
        "/api/v1/assistant/chat",
        {"sessionId": state["s2"]["id"], "deviceId": "r05-dev-active", "message": "القراءة الجديدة أصبحت 78 نبضة/دقيقة"},
        admin_hdr,
        200,
    )
    _, _, s2_done = http_req(
        base_url, "POST", f"/api/v1/simulation/sessions/{state['s2']['id']}/finish", None, admin_hdr, 200
    )
    assert s2_done["status"] == "completed"

    _, _, d_new = http_req(base_url, "POST", "/api/v1/devices", {"deviceId": "r05-dev-new"}, admin_hdr, 201)
    _, _, s4 = http_req(base_url, "POST", "/api/v1/simulation/sessions", {"deviceId": "r05-dev-new"}, admin_hdr, 201)
    _, _, r4 = http_req(
        base_url,
        "POST",
        "/api/v1/simulation/readings",
        {
            "deviceId": "r05-dev-new",
            "sessionId": s4["id"],
            "temperatureC": 36.7,
            "heartRateBpm": 73,
            "spo2Percent": 99,
            "objectDetected": True,
        },
        {"X-Device-Key": d_new["deviceKey"]},
        201,
    )
    _, _, s4_c1 = http_req(
        base_url,
        "POST",
        "/api/v1/assistant/chat",
        {"sessionId": s4["id"], "deviceId": "r05-dev-new", "message": "ملخص الجلسة الجديدة بعد الترقية"},
        admin_hdr,
        200,
    )

    db_after_extend = inspect_sqlite(db_path)
    state["r05Extension"] = {
        "r2NewId": r2_new["id"],
        "s2NewReplyId": s2_c2["replyId"],
        "newDeviceId": "r05-dev-new",
        "newDeviceKey": d_new["deviceKey"],
        "s4Id": s4["id"],
        "r4Id": r4["id"],
        "s4ReplyId": s4_c1["replyId"],
        "countsAfterExtend": db_after_extend["counts"],
    }
    state_file.write_text(json.dumps(state, indent=2), encoding="utf-8")
    print(f"PASS [verify-and-extend]: R01 DB 100% compatible & extended; counts={db_after_extend['counts']}")


def phase_verify_restart(base_url: str, admin_key: str, db_path: str, state_file: Path) -> None:
    admin_hdr = {"X-Admin-Key": admin_key}
    state = json.loads(state_file.read_text(encoding="utf-8"))
    ext = state["r05Extension"]

    db_after_restart = inspect_sqlite(db_path)
    assert db_after_restart["counts"] == ext["countsAfterExtend"], (
        f"Counts drifted across restart: {ext['countsAfterExtend']} -> {db_after_restart['counts']}"
    )

    # All 4 devices present with exact states
    _, _, devices = http_req(base_url, "GET", "/api/v1/devices", None, admin_hdr, 200)
    by_id = {d["deviceId"]: d for d in devices}
    assert set(by_id.keys()) == {"r05-dev-active", "r05-dev-revoked", "r05-dev-idle", "r05-dev-new"}
    assert by_id["r05-dev-active"]["active"] is True
    assert by_id["r05-dev-idle"]["active"] is True
    assert by_id["r05-dev-new"]["active"] is True
    assert by_id["r05-dev-revoked"]["active"] is False

    # R01 s1 still untouched
    _, _, s1_det = http_req(base_url, "GET", f"/api/v1/simulation/sessions/{state['s1']['id']}", None, admin_hdr, 200)
    assert s1_det["session"]["status"] == "completed"
    assert [r["id"] for r in s1_det["readings"]] == state["s1"]["readingIds"]
    _, _, s1_msgs = http_req(
        base_url, "GET", f"/api/v1/assistant/sessions/{state['s1']['id']}/messages", None, admin_hdr, 200
    )
    assert s1_msgs["messages"] == state["s1"]["messages"]

    # R01 s2 now completed with both R01 zero-bpm reading + new R05 reading + 4 total messages
    _, _, s2_det = http_req(base_url, "GET", f"/api/v1/simulation/sessions/{state['s2']['id']}", None, admin_hdr, 200)
    assert s2_det["session"]["status"] == "completed"
    assert [r["id"] for r in s2_det["readings"]] == [*state["s2"]["readingIds"], ext["r2NewId"]]
    _, _, s2_msgs = http_req(
        base_url, "GET", f"/api/v1/assistant/sessions/{state['s2']['id']}/messages", None, admin_hdr, 200
    )
    assert len(s2_msgs["messages"]) == 4
    assert any(m["id"] == ext["s2NewReplyId"] for m in s2_msgs["messages"])

    # R01 s3 still cancelled with its reading
    _, _, s3_det = http_req(base_url, "GET", f"/api/v1/simulation/sessions/{state['s3']['id']}", None, admin_hdr, 200)
    assert s3_det["session"]["status"] == "cancelled"
    assert [r["id"] for r in s3_det["readings"]] == state["s3"]["readingIds"]

    # New R05 s4 persisted across restart
    _, _, s4_det = http_req(base_url, "GET", f"/api/v1/simulation/sessions/{ext['s4Id']}", None, admin_hdr, 200)
    assert s4_det["session"]["status"] == "active"
    assert [r["id"] for r in s4_det["readings"]] == [ext["r4Id"]]
    _, _, s4_msgs = http_req(
        base_url, "GET", f"/api/v1/assistant/sessions/{ext['s4Id']}/messages", None, admin_hdr, 200
    )
    assert len(s4_msgs["messages"]) == 2
    assert any(m["id"] == ext["s4ReplyId"] for m in s4_msgs["messages"])

    # New device key still works after restart, revoked key still rejected
    http_req(
        base_url,
        "POST",
        "/api/v1/simulation/readings",
        {"deviceId": "r05-dev-new", "sessionId": ext["s4Id"], "temperatureC": 36.8, "heartRateBpm": 75, "spo2Percent": 98, "objectDetected": True},
        {"X-Device-Key": ext["newDeviceKey"]},
        201,
    )
    http_req(
        base_url,
        "POST",
        "/api/v1/simulation/readings",
        {"deviceId": "r05-dev-revoked", "temperatureC": 36.8, "heartRateBpm": 75, "spo2Percent": 98, "objectDetected": True},
        {"X-Device-Key": state["devices"]["revoked"]["deviceKey"]},
        401,
    )

    final_db = inspect_sqlite(db_path)
    print(f"PASS [verify-restart]: R01+R05 persistence & SQLite integrity verified; final counts={final_db['counts']}")


def main() -> int:
    parser = argparse.ArgumentParser(description="R05 backward SQLite compatibility & architecture verification")
    parser.add_argument("--phase", required=True, choices=["seed-r01", "verify-and-extend", "verify-restart"])
    parser.add_argument("--base-url", required=True)
    parser.add_argument("--admin-key", required=True)
    parser.add_argument("--db-path", required=True)
    parser.add_argument("--state-file", required=True)
    args = parser.parse_args()

    state_file = Path(args.state_file)
    if args.phase == "seed-r01":
        phase_seed_r01(args.base_url, args.admin_key, args.db_path, state_file)
    elif args.phase == "verify-and-extend":
        phase_verify_and_extend(args.base_url, args.admin_key, args.db_path, state_file)
    else:
        phase_verify_restart(args.base_url, args.admin_key, args.db_path, state_file)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
