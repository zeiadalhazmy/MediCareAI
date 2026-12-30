#!/usr/bin/env python3
"""
P23 — Yaraani Personal Health Records, Analytics, Profile, Reports & Ownership Isolation Smoke Suite.

Verifies against the compiled MediCareAI.Api.dll (isolated temporary SQLite DBs — never real demo.db):
1. Safe additive SQLite migration from pre-P23 schema: preserves legacy rows intact, keeps
   owner_username = NULL (never auto-attributed), excludes unattributed rows from personal records.
2. Strict multi-user isolation on a shared physical ESP32 device across REST, readings history,
   assistant chat/messages, /ws/voice, SignalR, health profile, analytics, and PDF reports —
   including zero unjustified implicit Admin cookie access to user personal records.
3. Authoritative latest-confirmed exam with >6 completed sessions (no 6-session blind spot).
4. Personal exam history search, filters (status/type/date), pagination, and null/missing honesty.
5. Health analytics separate metric series with explicit null gaps (never zero-filled).
6. Personal health profile CRUD + privacy guarantee (NEVER sent automatically to Groq until opted in,
   and never sends username/preferredName/birthDate).
7. Health report opt-in profile/summary sections + comparison + missing metrics + Arabic disclaimer.
"""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import http.server
import json
import os
import socket
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from pathlib import Path
from typing import Any

from websockets.sync.client import connect as ws_connect

RS = "\x1e"


def pick_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


class MockGroqHandler(http.server.BaseHTTPRequestHandler):
    requests_log: list[dict[str, Any]] = []

    def log_message(self, fmt: str, *args: Any) -> None:
        return

    def do_POST(self) -> None:
        length = int(self.headers.get("Content-Length", "0"))
        raw = self.rfile.read(length).decode("utf-8", errors="replace")
        try:
            body = json.loads(raw)
        except Exception:
            body = {"raw": raw}
        MockGroqHandler.requests_log.append(body)

        is_stream = bool(body.get("stream"))
        reply_text = "هذه متابعة تعليمية لقياساتك التجريبية المؤكدة. يرجى مراجعة الطبيب لأي تقييم سريري."
        if is_stream:
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.end_headers()
            chunk = json.dumps({"choices": [{"delta": {"content": reply_text}}]}, ensure_ascii=False)
            self.wfile.write(f"data: {chunk}\n\ndata: [DONE]\n\n".encode("utf-8"))
            self.wfile.flush()
            return

        payload = json.dumps({
            "id": "chatcmpl-p23",
            "model": "openai/gpt-oss-20b",
            "choices": [{"message": {"role": "assistant", "content": reply_text}}],
            "usage": {"prompt_tokens": 20, "completion_tokens": 12, "total_tokens": 32},
        }, ensure_ascii=False).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)


def http_json(
    method: str,
    url: str,
    body: dict[str, Any] | None = None,
    headers: dict[str, str] | None = None,
    cookie: str | None = None,
    origin: str | None = None,
) -> tuple[int, Any, dict[str, str]]:
    hdrs = dict(headers or {})
    if cookie:
        hdrs["Cookie"] = cookie
    if origin:
        hdrs["Origin"] = origin
    data = None if body is None else json.dumps(body, ensure_ascii=False).encode("utf-8")
    if body is not None:
        hdrs.setdefault("Content-Type", "application/json")
    req = urllib.request.Request(url, data=data, headers=hdrs, method=method)
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            resp_hdrs = {k.lower(): v for k, v in resp.headers.items()}
            parsed = json.loads(raw) if raw and "json" in resp_hdrs.get("content-type", "") else raw
            return resp.status, parsed, resp_hdrs
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8", errors="replace")
        resp_hdrs = {k.lower(): v for k, v in exc.headers.items()}
        parsed = None
        if raw:
            try:
                parsed = json.loads(raw)
            except Exception:
                parsed = raw
        return exc.code, parsed, resp_hdrs


def login_cookie(base_url: str, username: str, password: str) -> str:
    st, body, hdrs = http_json(
        "POST",
        f"{base_url}/api/v1/auth/login",
        {"username": username, "password": password},
        origin=base_url,
    )
    assert st == 200, f"Login failed for {username}: {st} {body}"
    sc = hdrs.get("set-cookie", "")
    assert "medicare_session=" in sc, f"Missing session cookie for {username}: {hdrs}"
    return sc.split(";", 1)[0]


def seed_pre_p23_legacy_db(db_path: Path) -> dict[str, str]:
    """Creates a pre-P23 SQLite database WITHOUT owner_username, exam_scope, or user_health_profiles."""
    legacy_dev = "esp32-legacy-pre-p23"
    legacy_key = "A" * 64
    key_hash = hashlib.sha256(legacy_key.encode("utf-8")).digest()
    legacy_sid = str(uuid.uuid4())
    r1_id = str(uuid.uuid4())
    r2_id = str(uuid.uuid4())

    conn = sqlite3.connect(str(db_path))
    try:
        conn.executescript(
            """
            PRAGMA foreign_keys = ON;
            CREATE TABLE devices (
                id TEXT PRIMARY KEY NOT NULL,
                key_hash BLOB NOT NULL CHECK(length(key_hash)=32),
                active INTEGER NOT NULL CHECK(active IN (0,1)),
                last_seen_utc TEXT
            );
            CREATE TABLE readings (
                seq INTEGER PRIMARY KEY AUTOINCREMENT,
                device_id TEXT NOT NULL REFERENCES devices(id),
                payload TEXT NOT NULL
            );
            CREATE TABLE exam_sessions (
                id TEXT PRIMARY KEY NOT NULL,
                device_id TEXT NOT NULL REFERENCES devices(id),
                status TEXT NOT NULL CHECK(status IN ('active','completed','cancelled')),
                started_utc TEXT NOT NULL,
                ended_utc TEXT,
                CHECK((status='active' AND ended_utc IS NULL) OR (status<>'active' AND ended_utc IS NOT NULL))
            );
            CREATE TABLE exam_readings (
                seq INTEGER PRIMARY KEY AUTOINCREMENT,
                session_id TEXT NOT NULL REFERENCES exam_sessions(id),
                payload TEXT NOT NULL
            );
            """
        )
        conn.execute(
            "INSERT INTO devices(id, key_hash, active, last_seen_utc) VALUES(?, ?, 1, ?)",
            (legacy_dev, key_hash, "2026-12-20T10:00:00+00:00"),
        )
        conn.execute(
            "INSERT INTO exam_sessions(id, device_id, status, started_utc, ended_utc) VALUES(?, ?, 'completed', ?, ?)",
            (legacy_sid, legacy_dev, "2026-12-20T10:00:00+00:00", "2026-12-20T10:02:00+00:00"),
        )
        for rid, ts in [(r1_id, "2026-12-20T10:00:30+00:00"), (r2_id, "2026-12-20T10:01:00+00:00")]:
            payload = json.dumps({
                "Id": rid,
                "DeviceId": legacy_dev,
                "ReceivedAtUtc": ts,
                "TemperatureC": 36.4,
                "HeartRateBpm": 70,
                "Spo2Percent": 99,
                "ObjectDetected": True,
                "Source": "simulation",
                "SessionId": legacy_sid,
                "MeasurementId": f"legacy-{rid}",
            })
            conn.execute("INSERT INTO exam_readings(session_id, payload) VALUES(?, ?)", (legacy_sid, payload))
            conn.execute("INSERT INTO readings(device_id, payload) VALUES(?, ?)", (legacy_dev, payload))
        conn.commit()
    finally:
        conn.close()
    return {"deviceId": legacy_dev, "deviceKey": legacy_key, "sessionId": legacy_sid}


def open_signalr_ws(base_url: str, cookie: str):
    st, neg, _ = http_json("POST", f"{base_url}/hubs/simulation/negotiate?negotiateVersion=1", {}, cookie=cookie, origin=base_url)
    assert st == 200, f"Negotiate failed: {st} {neg}"
    token = urllib.parse.quote(neg["connectionToken"], safe="")
    ws_base = base_url.replace("http://", "ws://", 1)
    ws = ws_connect(
        f"{ws_base}/hubs/simulation?id={token}",
        origin=base_url,
        additional_headers={"Cookie": cookie},
        open_timeout=10,
    )
    ws.send(json.dumps({"protocol": "json", "version": 1}) + RS)
    ws.recv(timeout=5)
    return ws


def drain_signalr_events(ws, seconds: float = 0.6) -> list[dict[str, Any]]:
    events: list[dict[str, Any]] = []
    deadline = time.time() + seconds
    while time.time() < deadline:
        rem = max(0.05, deadline - time.time())
        try:
            raw = ws.recv(timeout=rem)
        except TimeoutError:
            break
        for part in str(raw).split(RS):
            if not part:
                continue
            frame = json.loads(part)
            if frame.get("type") == 1:
                events.append(frame)
    return events


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--api-dll", required=True)
    args = parser.parse_args()

    groq_port = pick_free_port()
    groq_srv = http.server.ThreadingHTTPServer(("127.0.0.1", groq_port), MockGroqHandler)
    groq_thread = threading.Thread(target=groq_srv.serve_forever, daemon=True)
    groq_thread.start()

    api_port = pick_free_port()
    base_url = f"http://127.0.0.1:{api_port}"
    admin_key = "p23-local-admin-key-1234567890abcdef"

    with tempfile.TemporaryDirectory(prefix="medicare-p23-") as tmp:
        db_path = Path(tmp) / "p23-legacy-migrated.db"
        legacy = seed_pre_p23_legacy_db(db_path)

        env = {
            **os.environ,
            "ASPNETCORE_URLS": base_url,
            "MEDICARE_DB_PATH": str(db_path),
            "MEDICARE_ADMIN_KEY": admin_key,
            "MEDICARE_MQTT_ENABLED": "false",
            "MEDICARE_ADMIN_USERNAME": "admin_p23",
            "MEDICARE_ADMIN_PASSWORD": "AdminPassP23!1234",
            "MEDICARE_USER_USERNAME": "patient1",
            "MEDICARE_USER_PASSWORD": "Patient1Pass!1234",
            "MEDICARE_USER2_USERNAME": "patient2",
            "MEDICARE_USER2_PASSWORD": "Patient2Pass!1234",
            "MEDICARE_AI_PROVIDER": "groq",
            "GROQ_API_KEY": "gsk_local_mock_p23",
            "MEDICARE_GROQ_ENDPOINT": f"http://127.0.0.1:{groq_port}/openai/v1/chat/completions",
            "MEDICARE_AI_REQUIRE_EXTERNAL_CONSENT": "true",
        }
        proc = subprocess.Popen(
            ["dotnet", args.api_dll, "--urls", base_url],
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
        )
        try:
            ready = False
            for _ in range(40):
                if proc.poll() is not None:
                    break
                try:
                    st, _, _ = http_json("GET", f"{base_url}/health")
                    if st == 200:
                        ready = True
                        break
                except Exception:
                    pass
                time.sleep(0.25)
            if not ready:
                out = ""
                try:
                    proc.terminate()
                    out = proc.communicate(timeout=5)[0]
                except Exception:
                    pass
                raise AssertionError(f"MediCareAI.Api failed to start for P23 smoke test (rc={proc.poll()}):\n{out}")

            # 1. Verify additive SQLite migration & legacy unattributed record preservation/exclusion
            conn = sqlite3.connect(str(db_path))
            try:
                assert [r[0] for r in conn.execute("PRAGMA integrity_check").fetchall()] == ["ok"]
                cols = {r[1] for r in conn.execute("PRAGMA table_info(exam_sessions)").fetchall()}
                assert "owner_username" in cols and "exam_scope" in cols, f"Missing migrated columns: {cols}"
                row = conn.execute("SELECT owner_username, status FROM exam_sessions WHERE id = ?", (legacy["sessionId"],)).fetchone()
                assert row is not None and row[0] is None and row[1] == "completed", (
                    f"Legacy session must remain intact with NULL owner_username: {row}"
                )
            finally:
                conn.close()

            admin_cookie = login_cookie(base_url, "admin_p23", "AdminPassP23!1234")
            p1_cookie = login_cookie(base_url, "patient1", "Patient1Pass!1234")
            p2_cookie = login_cookie(base_url, "patient2", "Patient2Pass!1234")
            admin_key_hdr = {"X-Admin-Key": admin_key}

            # Legacy unattributed session is EXCLUDED from personal health records for ALL users (including web admin!)
            for ck, uname in [(p1_cookie, "patient1"), (p2_cookie, "patient2"), (admin_cookie, "admin_p23")]:
                st, latest, _ = http_json("GET", f"{base_url}/api/v1/health-records/latest-confirmed", cookie=ck)
                assert st == 200 and latest["status"] == "empty" and latest["record"] is None, (
                    f"Legacy unattributed session leaked into {uname} latest-confirmed: {latest}"
                )
                st, page, _ = http_json("GET", f"{base_url}/api/v1/health-records/exams", cookie=ck)
                assert st == 200 and page["totalCount"] == 0, f"Legacy session leaked into {uname} personal exams: {page}"
                st, _, _ = http_json("GET", f"{base_url}/api/v1/health-records/exams/{legacy['sessionId']}", cookie=ck)
                assert st == 404, f"Legacy session must return 404 in personal exam detail for {uname}, got {st}"
                st, _, _ = http_json("GET", f"{base_url}/api/v1/simulation/sessions/{legacy['sessionId']}", cookie=ck)
                assert st == 404, f"Web login {uname} must NOT implicitly access unowned legacy session: {st}"

            # Explicit local server maintenance (X-Admin-Key) can still audit pre-P23 legacy row on operational endpoint (R05 compat)
            st, leg_det, _ = http_json("GET", f"{base_url}/api/v1/simulation/sessions/{legacy['sessionId']}", headers=admin_key_hdr)
            assert st == 200 and leg_det["session"]["ownerUsername"] is None
            print("[PASS] 1. Additive SQLite migration preserved legacy rows unattributed & excluded them from personal records")

            # 2. Register a shared ESP32 device and test strict multi-user isolation across REST, SignalR, WS, AI & Reports
            st, dev, _ = http_json("POST", f"{base_url}/api/v1/devices", {"deviceId": "esp32-shared-p23"}, cookie=admin_cookie, origin=base_url)
            assert st == 201
            dev_key = dev["deviceKey"]
            dev_hdr = {"X-Device-Key": dev_key}

            # Open live SignalR connections for patient1, patient2, and admin_p23 simultaneously
            ws_p1 = open_signalr_ws(base_url, p1_cookie)
            ws_p2 = open_signalr_ws(base_url, p2_cookie)
            ws_admin = open_signalr_ws(base_url, admin_cookie)
            try:
                # patient1 starts a full confirmed exam on the shared ESP32
                st, p1_sess, _ = http_json(
                    "POST",
                    f"{base_url}/api/v1/simulation/sessions",
                    {"deviceId": "esp32-shared-p23", "scope": "full"},
                    cookie=p1_cookie,
                    origin=base_url,
                )
                assert st == 201 and p1_sess["ownerUsername"] == "patient1" and p1_sess["examScope"] == "full"
                p1_sid = p1_sess["id"]

                # While patient1 is examining on the shared ESP32, patient2 gets 409 conflict without leaking owner info
                st, conf_body, _ = http_json(
                    "POST",
                    f"{base_url}/api/v1/simulation/sessions",
                    {"deviceId": "esp32-shared-p23", "scope": "temperature"},
                    cookie=p2_cookie,
                    origin=base_url,
                )
                assert st == 409 and "patient1" not in json.dumps(conf_body), f"Unexpected conflict response: {st} {conf_body}"

                # ESP32 sends confirmed readings for patient1's session
                for idx, payload in enumerate([
                    {"deviceId": "esp32-shared-p23", "sessionId": p1_sid, "measurementId": "p1-r1", "temperatureC": 36.7, "heartRateBpm": 74, "spo2Percent": 98, "objectDetected": True},
                    {"deviceId": "esp32-shared-p23", "sessionId": p1_sid, "measurementId": "p1-r2", "temperatureC": 36.7, "heartRateBpm": 75, "spo2Percent": 98, "objectDetected": True},
                ]):
                    st, _, _ = http_json("POST", f"{base_url}/api/v1/simulation/readings", payload, headers=dev_hdr)
                    assert st == 200

                # Verify SignalR delivered patient1's session/reading events ONLY to ws_p1 (ZERO leak to ws_p2 or ws_admin!)
                p1_evts = drain_signalr_events(ws_p1, 0.8)
                p2_evts = drain_signalr_events(ws_p2, 0.6)
                adm_evts = drain_signalr_events(ws_admin, 0.6)
                assert any(e.get("target") == "ReadingReceived" for e in p1_evts), f"patient1 missed own ReadingReceived: {p1_evts}"
                assert not any(e.get("target") in ("SessionChanged", "ReadingReceived") for e in p2_evts), f"SignalR leaked patient1 exam to patient2: {p2_evts}"
                assert not any(e.get("target") in ("SessionChanged", "ReadingReceived") for e in adm_evts), f"SignalR leaked patient1 exam to admin: {adm_evts}"

                st, p1_done, _ = http_json("POST", f"{base_url}/api/v1/simulation/sessions/{p1_sid}/finish", {}, cookie=p1_cookie, origin=base_url)
                assert st == 200 and p1_done["status"] == "completed"

                # P23-R01 (Item 3): Unattached physiological reading (sessionId=None) on shared ESP32 MUST NOT
                # broadcast ReadingReceived to patient1, patient2, or web cookie admin, and MUST NOT appear in
                # REST /latest or /history for web accounts — while non-sensitive DeviceChanged connectivity and
                # explicit local X-Admin-Key maintenance remain preserved!
                _ = drain_signalr_events(ws_p1, 0.25)
                _ = drain_signalr_events(ws_p2, 0.25)
                _ = drain_signalr_events(ws_admin, 0.25)

                st_neg_ak, neg_ak, _ = http_json("POST", f"{base_url}/hubs/simulation/negotiate?negotiateVersion=1", {}, headers=admin_key_hdr)
                assert st_neg_ak == 200
                ws_ak = ws_connect(
                    f"{base_url.replace('http://', 'ws://', 1)}/hubs/simulation?id={urllib.parse.quote(neg_ak['connectionToken'], safe='')}",
                    additional_headers=admin_key_hdr,
                    open_timeout=10,
                )
                ws_ak.send(json.dumps({"protocol": "json", "version": 1}) + RS)
                ws_ak.recv(timeout=5)
                try:
                    st, unatt_r, _ = http_json(
                        "POST",
                        f"{base_url}/api/v1/simulation/readings",
                        {
                            "deviceId": "esp32-shared-p23",
                            "measurementId": "p23-r01-unattached-1",
                            "temperatureC": 37.3,
                            "heartRateBpm": 86,
                            "spo2Percent": 97,
                            "objectDetected": True,
                        },
                        headers=dev_hdr,
                    )
                    assert st == 200 and unatt_r["sessionId"] is None
                    unatt_id = unatt_r["id"]

                    p1_unatt = drain_signalr_events(ws_p1, 0.6)
                    p2_unatt = drain_signalr_events(ws_p2, 0.6)
                    adm_unatt = drain_signalr_events(ws_admin, 0.6)
                    ak_unatt = drain_signalr_events(ws_ak, 0.8)

                    for who, evts in [("patient1", p1_unatt), ("patient2", p2_unatt), ("admin_p23", adm_unatt)]:
                        assert not any(e.get("target") == "ReadingReceived" for e in evts), (
                            f"P23-R01 privacy violation: unattached physiological reading leaked over SignalR to {who}: {evts}"
                        )
                        assert any(e.get("target") == "DeviceChanged" for e in evts), (
                            f"Expected non-sensitive DeviceChanged connectivity event for {who}: {evts}"
                        )
                    assert any(
                        e.get("target") == "ReadingReceived" and e["arguments"][0]["id"] == unatt_id
                        for e in ak_unatt
                    ), f"Expected explicit local X-Admin-Key connection to receive unattached reading: {ak_unatt}"
                finally:
                    ws_ak.close()

                # Verify REST /latest and /history block unattached readings for ALL web accounts,
                # while explicit local X-Admin-Key still sees unattached reading (and NEVER patient1's owned reading!)
                for ck, uname in [(p1_cookie, "patient1"), (p2_cookie, "patient2"), (admin_cookie, "admin_p23")]:
                    st, hist_u, _ = http_json("GET", f"{base_url}/api/v1/simulation/readings/esp32-shared-p23/history?limit=20", cookie=ck)
                    assert st == 200 and not any(r.get("id") == unatt_id for r in hist_u), (
                        f"P23-R01 privacy violation: unattached reading leaked in /history to {uname}: {hist_u}"
                    )
                    st_lat, lat_u, _ = http_json("GET", f"{base_url}/api/v1/simulation/readings/esp32-shared-p23/latest", cookie=ck)
                    if uname == "patient1":
                        assert st_lat == 200 and lat_u["sessionId"] == p1_sid and lat_u["id"] != unatt_id
                    else:
                        assert st_lat == 404, f"P23-R01 privacy violation: {uname} got HTTP {st_lat} on /latest: {lat_u}"

                st_ak_lat, ak_lat, _ = http_json("GET", f"{base_url}/api/v1/simulation/readings/esp32-shared-p23/latest", headers=admin_key_hdr)
                assert st_ak_lat == 200 and ak_lat["id"] == unatt_id
                st_ak_hist, ak_hist, _ = http_json("GET", f"{base_url}/api/v1/simulation/readings/esp32-shared-p23/history?limit=20", headers=admin_key_hdr)
                assert st_ak_hist == 200 and any(r.get("id") == unatt_id for r in ak_hist)
                assert not any(r.get("sessionId") == p1_sid for r in ak_hist), (
                    f"X-Admin-Key must STILL never see patient1's owned session readings: {ak_hist}"
                )
            finally:
                ws_p1.close()
                ws_p2.close()
                ws_admin.close()

            # Cross-user & no-implicit-admin REST isolation checks on patient1's session & readings
            for other_ck, other_name in [(p2_cookie, "patient2"), (admin_cookie, "admin_p23")]:
                for path in [
                    f"/api/v1/simulation/sessions/{p1_sid}",
                    f"/api/v1/simulation/sessions/{p1_sid}/snapshot",
                    f"/api/v1/assistant/sessions/{p1_sid}/messages",
                    f"/api/v1/health-records/exams/{p1_sid}",
                    f"/api/v1/health-records/exams/{p1_sid}/report",
                ]:
                    st, _, _ = http_json("GET", f"{base_url}{path}", cookie=other_ck)
                    assert st == 404, f"Cross-user leak! {other_name} got HTTP {st} on {path}"
                st, _, _ = http_json(
                    "POST",
                    f"{base_url}/api/v1/assistant/chat",
                    {"sessionId": p1_sid, "message": "اعرض نتائج الجلسة", "externalAiConsent": True},
                    cookie=other_ck,
                    origin=base_url,
                )
                assert st == 404, f"{other_name} chatted on patient1's session: HTTP {st}"
                st, _, _ = http_json(
                    "POST",
                    f"{base_url}/api/v1/assistant/voice",
                    {"sessionId": p1_sid, "message": "اعرض نتائج الجلسة", "externalAiConsent": True},
                    cookie=other_ck,
                    origin=base_url,
                )
                assert st == 404, f"{other_name} used voice endpoint on patient1's session: HTTP {st}"
                st, dev_readings, _ = http_json("GET", f"{base_url}/api/v1/simulation/readings/esp32-shared-p23/history?limit=20", cookie=other_ck)
                assert st == 200 and not any(r.get("sessionId") == p1_sid for r in dev_readings), (
                    f"{other_name} saw patient1's session readings in device history: {dev_readings}"
                )

            # Verify /ws/voice rejects/ignores another user's sessionId & linkExamId
            ws_voice_p2 = ws_connect(
                f"{base_url.replace('http://', 'ws://', 1)}/ws/voice",
                origin=base_url,
                additional_headers={"Cookie": p2_cookie},
                open_timeout=10,
            )
            try:
                ready_msg = json.loads(ws_voice_p2.recv(timeout=5))
                assert ready_msg["type"] == "ready"
                calls_before_p2_ws = len(MockGroqHandler.requests_log)
                ws_voice_p2.send(json.dumps({"type": "config", "sessionId": p1_sid, "linkExamId": p1_sid, "externalAiConsent": True}))
                ws_voice_p2.send(json.dumps({"type": "utterance_text", "text": "كم كانت نتيجة فحصي؟"}))
                got_reply = False
                for _ in range(10):
                    m = json.loads(ws_voice_p2.recv(timeout=6))
                    if m.get("type") == "reply":
                        assert m.get("examSnapshot") is None, f"Voice WS leaked patient1 examSnapshot to patient2: {m}"
                        got_reply = True
                        break
                assert got_reply, "Expected voice WS reply for patient2"
                assert len(MockGroqHandler.requests_log) > calls_before_p2_ws
                p2_prompt = json.dumps(MockGroqHandler.requests_log[-1], ensure_ascii=False)
                assert "36.7" not in p2_prompt and p1_sid not in p2_prompt, f"Voice WS leaked patient1 measurements to Groq: {p2_prompt}"
            finally:
                ws_voice_p2.close()
            print("[PASS] 2. Strict multi-user & no-implicit-admin isolation verified across REST, Readings, SignalR & Voice WS")

            # 3. Track D: Personal Health Profile CRUD + NEVER sent automatically to Groq until explicit opt-in
            st, prof_init, _ = http_json("GET", f"{base_url}/api/v1/health-profile", cookie=p1_cookie)
            assert st == 200 and prof_init["exists"] is False
            st, prof_saved, _ = http_json(
                "PUT",
                f"{base_url}/api/v1/health-profile",
                {
                    "preferredName": "أبو أحمد",
                    "ageYears": 54,
                    "birthDate": "1972-04-15",
                    "chronicConditions": "ضغط دم خفيف",
                    "allergies": "حساسية البنسلين",
                    "currentMedications": "أملوديبين 5 ملغ",
                    # shareWithAiConsent omitted -> MUST default to False!
                },
                cookie=p1_cookie,
                origin=base_url,
            )
            assert st == 200 and prof_saved["profile"]["shareWithAiConsent"] is False
            # patient2 must NOT see patient1's profile
            st, prof_p2, _ = http_json("GET", f"{base_url}/api/v1/health-profile", cookie=p2_cookie)
            assert st == 200 and prof_p2["exists"] is False and prof_p2["profile"] is None

            # Chat with Groq while shareWithAiConsent == False -> ZERO profile content sent to Groq!
            st, chat_no_prof, _ = http_json(
                "POST",
                f"{base_url}/api/v1/assistant/chat",
                {"sessionId": p1_sid, "message": "اشرح قياساتي بشكل عام", "externalAiConsent": True},
                cookie=p1_cookie,
                origin=base_url,
            )
            assert st == 200
            prompt_no_prof = json.dumps(MockGroqHandler.requests_log[-1], ensure_ascii=False)
            for secret_val in ["أبو أحمد", "1972-04-15", "ضغط دم خفيف", "حساسية البنسلين", "أملوديبين"]:
                assert secret_val not in prompt_no_prof, f"Profile leaked to Groq despite shareWithAiConsent=false: {secret_val}"

            # Enable explicit opt-in shareWithAiConsent=True -> anonymized notes sent, NEVER preferredName or birthDate!
            st, prof_opt_in, _ = http_json(
                "PUT",
                f"{base_url}/api/v1/health-profile",
                {
                    "preferredName": "أبو أحمد",
                    "ageYears": 54,
                    "birthDate": "1972-04-15",
                    "chronicConditions": "ضغط دم خفيف",
                    "allergies": "حساسية البنسلين",
                    "currentMedications": "أملوديبين 5 ملغ",
                    "shareWithAiConsent": True,
                },
                cookie=p1_cookie,
                origin=base_url,
            )
            assert st == 200 and prof_opt_in["profile"]["shareWithAiConsent"] is True
            st, _, _ = http_json(
                "POST",
                f"{base_url}/api/v1/assistant/chat",
                {"sessionId": p1_sid, "message": "هل هناك ملاحظات عامة حول القراءات؟", "externalAiConsent": True},
                cookie=p1_cookie,
                origin=base_url,
            )
            assert st == 200
            prompt_opt_in = json.dumps(MockGroqHandler.requests_log[-1], ensure_ascii=False)
            assert "ضغط دم خفيف" in prompt_opt_in and "حساسية البنسلين" in prompt_opt_in
            assert "أبو أحمد" not in prompt_opt_in and "1972-04-15" not in prompt_opt_in and "patient1" not in prompt_opt_in
            assert "anonymized, no PII" not in prompt_opt_in, "Prompt must not claim full anonymization of user free text"
            print("[PASS] 3. Personal Health Profile CRUD, isolation, default-OFF Groq protection, and structured-ID exclusion verified")

            # 4. P23-R01 (Items 1 & 2) + Track B + C:
            #    - Add a pulse-only exam (complete with HR+SpO2; send out-of-scope temp 37.9 which MUST be rejected!)
            #    - Add a partial pulse-only exam (HR only -> partial, missing spo2Percent ONLY, unrequested temperatureC)
            #    - Add a temperature-only exam (complete with temp 37.1; send out-of-scope HR 92/SpO2 96 which MUST be rejected!)
            #      AND verify its previousComparison SKIPS the pulse-only exams (zero shared metrics) to compare against p1_sid (36.7 C)!
            #    - Add a cancelled exam + 8 empty completed exams (>6 cap!)
            st, pulse_sess, _ = http_json(
                "POST",
                f"{base_url}/api/v1/simulation/sessions",
                {"deviceId": "esp32-shared-p23", "scope": "pulse"},
                cookie=p1_cookie,
                origin=base_url,
            )
            assert st == 201 and pulse_sess["examScope"] == "pulse"
            pulse_sid = pulse_sess["id"]
            for idx in range(2):
                st, _, _ = http_json(
                    "POST",
                    f"{base_url}/api/v1/simulation/readings",
                    {
                        "deviceId": "esp32-shared-p23",
                        "sessionId": pulse_sid,
                        "measurementId": f"p1-pulse-{idx}",
                        "temperatureC": 37.9,  # OUT OF SCOPE for pulse exam -> MUST NEVER be accepted!
                        "heartRateBpm": 80,
                        "spo2Percent": 99,
                        "objectDetected": True,
                    },
                    headers=dev_hdr,
                )
                assert st == 200
            st, _, _ = http_json("POST", f"{base_url}/api/v1/simulation/sessions/{pulse_sid}/finish", {}, cookie=p1_cookie, origin=base_url)
            assert st == 200

            st, pulse_snap, _ = http_json("GET", f"{base_url}/api/v1/simulation/sessions/{pulse_sid}/snapshot", cookie=p1_cookie)
            assert st == 200
            assert pulse_snap["examScope"] == "pulse"
            assert pulse_snap["completionStatus"] == "complete" and pulse_snap["stabilityStatus"] == "confirmed_stable"
            assert pulse_snap["surfaceTemperatureC"] is None, f"Out-of-scope temperature accepted in pulse snapshot: {pulse_snap}"
            assert pulse_snap["heartRateBpm"]["value"] == 80 and pulse_snap["spo2Percent"]["value"] == 99
            assert pulse_snap["missingFields"] == [] and set(pulse_snap["unrequestedFields"]) == {"temperatureC", "weightKg"}

            # Partial pulse-only exam (HR only, missing SpO2)
            st, partial_pulse_sess, _ = http_json(
                "POST",
                f"{base_url}/api/v1/simulation/sessions",
                {"deviceId": "esp32-shared-p23", "scope": "pulse"},
                cookie=p1_cookie,
                origin=base_url,
            )
            assert st == 201
            partial_pulse_sid = partial_pulse_sess["id"]
            for idx in range(2):
                st, _, _ = http_json(
                    "POST",
                    f"{base_url}/api/v1/simulation/readings",
                    {"deviceId": "esp32-shared-p23", "sessionId": partial_pulse_sid, "measurementId": f"p1-ppulse-{idx}", "heartRateBpm": 76},
                    headers=dev_hdr,
                )
                assert st == 200
            st, _, _ = http_json("POST", f"{base_url}/api/v1/simulation/sessions/{partial_pulse_sid}/finish", {}, cookie=p1_cookie, origin=base_url)
            assert st == 200
            st, pp_det, _ = http_json("GET", f"{base_url}/api/v1/health-records/exams/{partial_pulse_sid}", cookie=p1_cookie)
            assert st == 200
            assert pp_det["record"]["completionStatus"] == "partial"
            assert pp_det["record"]["missingFields"] == ["spo2Percent"]
            assert set(pp_det["record"]["unrequestedFields"]) == {"temperatureC", "weightKg"}
            # Compares against pulse_sid on HR ONLY (spo2Percent delta MUST be null, never artificial!)
            assert pp_det["previousComparison"]["previousSessionId"] == pulse_sid
            assert pp_det["previousComparison"]["heartRateBpm"]["delta"] == -4
            assert pp_det["previousComparison"]["heartRateBpm"]["unit"] == "نبضة/د"
            assert pp_det["previousComparison"]["spo2Percent"] is None
            assert pp_det["previousComparison"]["surfaceTemperatureC"] is None

            # Temperature-only exam (with out-of-scope HR=92 & SpO2=96 sent by sensor -> MUST be rejected!)
            st, temp_sess, _ = http_json(
                "POST",
                f"{base_url}/api/v1/simulation/sessions",
                {"deviceId": "esp32-shared-p23", "scope": "temperature"},
                cookie=p1_cookie,
                origin=base_url,
            )
            assert st == 201 and temp_sess["examScope"] == "temperature"
            temp_sid = temp_sess["id"]
            for idx in range(2):
                st, _, _ = http_json(
                    "POST",
                    f"{base_url}/api/v1/simulation/readings",
                    {
                        "deviceId": "esp32-shared-p23",
                        "sessionId": temp_sid,
                        "measurementId": f"p1-temp-{idx}",
                        "temperatureC": 37.1,
                        "heartRateBpm": 92,  # OUT OF SCOPE -> MUST NEVER be accepted!
                        "spo2Percent": 96,   # OUT OF SCOPE -> MUST NEVER be accepted!
                        "objectDetected": True,
                    },
                    headers=dev_hdr,
                )
                assert st == 200
            st, _, _ = http_json("POST", f"{base_url}/api/v1/simulation/sessions/{temp_sid}/finish", {}, cookie=p1_cookie, origin=base_url)
            assert st == 200

            # Verify temperature-only exam snapshot & AI context mark temp complete and HR/SpO2 as unrequested (NOT missing / NOT accepted!)
            st, temp_snap, _ = http_json("GET", f"{base_url}/api/v1/simulation/sessions/{temp_sid}/snapshot", cookie=p1_cookie)
            assert st == 200
            assert temp_snap["examScope"] == "temperature"
            assert temp_snap["completionStatus"] == "complete" and temp_snap["stabilityStatus"] == "confirmed_stable"
            assert temp_snap["surfaceTemperatureC"]["value"] == 37.1
            assert temp_snap["heartRateBpm"] is None and temp_snap["spo2Percent"] is None
            assert temp_snap["missingFields"] == [] and set(temp_snap["unrequestedFields"]) == {"heartRateBpm", "spo2Percent", "weightKg"}

            st, _, _ = http_json(
                "POST",
                f"{base_url}/api/v1/assistant/chat",
                {"sessionId": temp_sid, "message": "كيف كانت قراءة الحرارة؟", "externalAiConsent": True},
                cookie=p1_cookie,
                origin=base_url,
            )
            assert st == 200
            temp_ai_prompt = json.dumps(MockGroqHandler.requests_log[-1], ensure_ascii=False)
            assert "examScope: temperature" in temp_ai_prompt
            assert "measurementCompleteness: complete" in temp_ai_prompt
            assert "heartRateBpm: not_requested" in temp_ai_prompt and "spo2Percent: not_requested" in temp_ai_prompt
            assert "acceptedHeartRateBpm" not in temp_ai_prompt and "acceptedSpo2Percent" not in temp_ai_prompt

            # Cancelled session
            st, cancel_sess, _ = http_json(
                "POST",
                f"{base_url}/api/v1/simulation/sessions",
                {"deviceId": "esp32-shared-p23", "scope": "pulse"},
                cookie=p1_cookie,
                origin=base_url,
            )
            assert st == 201
            st, _, _ = http_json("POST", f"{base_url}/api/v1/simulation/sessions/{cancel_sess['id']}/cancel", {}, cookie=p1_cookie, origin=base_url)
            assert st == 200

            # 8 newer completed sessions with NO confirmed measurements (exceeds the old 6-session cap!)
            for i in range(8):
                st, es, _ = http_json(
                    "POST",
                    f"{base_url}/api/v1/simulation/sessions",
                    {"deviceId": "esp32-shared-p23", "scope": "full"},
                    cookie=p1_cookie,
                    origin=base_url,
                )
                assert st == 201
                st, _, _ = http_json("POST", f"{base_url}/api/v1/simulation/sessions/{es['id']}/finish", {}, cookie=p1_cookie, origin=base_url)
                assert st == 200

            # Authoritative latest-confirmed MUST find temp_sid (37.1 C, complete!) across ALL 12 completed sessions!
            st, latest_p1, _ = http_json("GET", f"{base_url}/api/v1/health-records/latest-confirmed?deviceId=esp32-shared-p23", cookie=p1_cookie)
            assert st == 200
            assert latest_p1["status"] == "found" and latest_p1["verifiedComplete"] is True
            assert latest_p1["totalCompletedInspected"] == 9, f"Expected 9 inspected (8 empty + temp_sid): {latest_p1}"
            assert latest_p1["record"]["sessionId"] == temp_sid
            assert latest_p1["record"]["completionStatus"] == "complete"
            assert latest_p1["record"]["surfaceTemperatureC"]["value"] == 37.1
            assert latest_p1["record"]["heartRateBpm"] is None and latest_p1["record"]["spo2Percent"] is None
            assert latest_p1["record"]["missingFields"] == []
            assert set(latest_p1["record"]["unrequestedFields"]) == {"heartRateBpm", "spo2Percent", "weightKg"}

            # Verify Personal Exam History filtering & pagination & scope-accurate completionStatus!
            st, page1, _ = http_json("GET", f"{base_url}/api/v1/health-records/exams?page=1&pageSize=3", cookie=p1_cookie)
            assert st == 200 and page1["totalCount"] == 13 and len(page1["items"]) == 3 and page1["hasMore"] is True
            st, filtered_temp, _ = http_json("GET", f"{base_url}/api/v1/health-records/exams?examType=temperature&status=completed", cookie=p1_cookie)
            assert st == 200 and filtered_temp["totalCount"] == 1 and filtered_temp["items"][0]["sessionId"] == temp_sid
            assert filtered_temp["items"][0]["completionStatus"] == "complete"
            assert filtered_temp["items"][0]["heartRateBpm"] is None and filtered_temp["items"][0]["spo2Percent"] is None
            st, filtered_partial, _ = http_json("GET", f"{base_url}/api/v1/health-records/exams?examType=pulse&status=partial", cookie=p1_cookie)
            assert st == 200 and filtered_partial["totalCount"] == 1 and filtered_partial["items"][0]["sessionId"] == partial_pulse_sid
            st, filtered_cancelled, _ = http_json("GET", f"{base_url}/api/v1/health-records/exams?status=cancelled", cookie=p1_cookie)
            assert st == 200 and filtered_cancelled["totalCount"] == 1 and filtered_cancelled["items"][0]["sessionStatus"] == "cancelled"
            print("[PASS] 4. Scoped exam semantics, out-of-scope rejection, >6-session latest-confirmed, and filters verified")

            # 5. Track C: Health Analytics separate series & explicit NULL gaps (zero out-of-scope contamination!)
            st, analytics, _ = http_json("GET", f"{base_url}/api/v1/health-records/analytics?range=30d", cookie=p1_cookie)
            assert st == 200 and analytics["confirmedExamCount"] == 4
            assert [p["value"] for p in analytics["temperatureSeries"]] == [36.7, None, None, 37.1], (
                f"Pulse exams must produce explicit null gap in temperatureSeries (no out-of-scope 37.9): {analytics['temperatureSeries']}"
            )
            assert [p["value"] for p in analytics["heartRateSeries"]] == [75, 80, 76, None], (
                f"Temperature-only exam must produce explicit null gap in heartRateSeries (no out-of-scope 92): {analytics['heartRateSeries']}"
            )
            assert [p["value"] for p in analytics["spo2Series"]] == [98, 99, None, None], (
                f"Partial pulse & temp-only exams must produce explicit null gaps in spo2Series: {analytics['spo2Series']}"
            )
            assert analytics["temperatureStats"]["delta"] == 0.4
            print("[PASS] 5. Health Analytics separate series, delta stats, and explicit null gaps verified")

            # 6. P23-R01 (Item 2) + Track E: Historical comparison skips pulse-only exams (0 shared metrics) to compare temp_sid vs p1_sid!
            st, rep_min, _ = http_json("GET", f"{base_url}/api/v1/health-records/exams/{temp_sid}/report?includeProfile=false&includeSummary=false", cookie=p1_cookie)
            assert st == 200 and rep_min["userProfile"] is None and rep_min["linkedConversationSummary"] is None
            assert rep_min["previousComparison"]["previousSessionId"] == p1_sid, (
                f"Expected comparison to skip incomparable pulse-only exams and match p1_sid ({p1_sid}): {rep_min['previousComparison']}"
            )
            assert rep_min["previousComparison"]["surfaceTemperatureC"]["delta"] == 0.4
            assert rep_min["previousComparison"]["surfaceTemperatureC"]["unit"] == "°C"
            assert rep_min["previousComparison"]["surfaceTemperatureC"]["previousCapturedAtUtc"] is not None
            assert rep_min["previousComparison"]["heartRateBpm"] is None
            assert rep_min["previousComparison"]["spo2Percent"] is None
            assert rep_min["missingMetrics"] == []
            assert set(rep_min["unrequestedMetrics"]) == {"heartRateBpm", "spo2Percent", "weightKg"}
            assert "يرعاني" in rep_min["productNameAr"] and "لا يُعد هذا التقرير تشخيصًا طبيًا" in rep_min["educationalDisclaimerAr"]

            # Also verify a brand-new user (patient2) with a single temperature-only exam gets previousComparison=None (no artificial delta!)
            st, p2_s1, _ = http_json("POST", f"{base_url}/api/v1/simulation/sessions", {"deviceId": "esp32-shared-p23", "scope": "pulse"}, cookie=p2_cookie, origin=base_url)
            assert st == 201
            for idx in range(2):
                st, _, _ = http_json("POST", f"{base_url}/api/v1/simulation/readings", {"deviceId": "esp32-shared-p23", "sessionId": p2_s1["id"], "measurementId": f"p2-p-{idx}", "heartRateBpm": 72, "spo2Percent": 98}, headers=dev_hdr)
                assert st == 200
            st, _, _ = http_json("POST", f"{base_url}/api/v1/simulation/sessions/{p2_s1['id']}/finish", {}, cookie=p2_cookie, origin=base_url)
            assert st == 200
            st, p2_s2, _ = http_json("POST", f"{base_url}/api/v1/simulation/sessions", {"deviceId": "esp32-shared-p23", "scope": "temperature"}, cookie=p2_cookie, origin=base_url)
            assert st == 201
            for idx in range(2):
                st, _, _ = http_json("POST", f"{base_url}/api/v1/simulation/readings", {"deviceId": "esp32-shared-p23", "sessionId": p2_s2["id"], "measurementId": f"p2-t-{idx}", "temperatureC": 36.6, "objectDetected": True}, headers=dev_hdr)
                assert st == 200
            st, _, _ = http_json("POST", f"{base_url}/api/v1/simulation/sessions/{p2_s2['id']}/finish", {}, cookie=p2_cookie, origin=base_url)
            assert st == 200
            st, p2_det2, _ = http_json("GET", f"{base_url}/api/v1/health-records/exams/{p2_s2['id']}", cookie=p2_cookie)
            assert st == 200 and p2_det2["previousComparison"] is None, (
                f"Expected null comparison when earlier exam has zero shared confirmed metrics: {p2_det2['previousComparison']}"
            )

            st, rep_full, _ = http_json("GET", f"{base_url}/api/v1/health-records/exams/{temp_sid}/report?includeProfile=true&includeSummary=true", cookie=p1_cookie)
            assert st == 200 and rep_full["userProfile"]["displayName"] == "أبو أحمد"

            # Verify DELETE /api/v1/health-profile cleanly removes profile
            st, _, _ = http_json("DELETE", f"{base_url}/api/v1/health-profile", cookie=p1_cookie, origin=base_url)
            assert st == 204
            st, prof_after_del, _ = http_json("GET", f"{base_url}/api/v1/health-profile", cookie=p1_cookie)
            assert st == 200 and prof_after_del["exists"] is False
            print("[PASS] 6. Historical comparison skip-incomparable, opt-in report sections, unrequested vs missing metrics, and profile deletion verified")

            # 7. Track F: Text chat channel stays strictly separate from voice channel
            st, text_msgs, _ = http_json("GET", f"{base_url}/api/v1/assistant/sessions/{p1_sid}/messages?channel=text", cookie=p1_cookie)
            assert st == 200 and len(text_msgs["messages"]) == 4  # 2 chat turns (user+assistant)
            st, voice_msgs, _ = http_json("GET", f"{base_url}/api/v1/assistant/sessions/{p1_sid}/messages?channel=voice", cookie=p1_cookie)
            assert st == 200 and len(voice_msgs["messages"]) == 0  # Voice is never dumped into persisted text chat
            print("[PASS] 7. Historical discussion & voice/text channel isolation verified")

            print("PASS: P23 personal health records, analytics, profile, reports, migration & ownership isolation verified")
            return 0
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
            groq_srv.shutdown()


if __name__ == "__main__":
    raise SystemExit(main())
