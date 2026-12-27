"""P26 Acceptance Smoke Test Suite (G0, G1, G3, G4):
Verifies:
1. G0 HTTP APIs: atomic reminder capacity with idempotency key, metadata-only state preservation,
   optimistic concurrency 409 conflict, and recoverable reserve -> release -> reserve -> ack lifecycle.
2. G1 HTTP APIs: configurable per-owner & global examination capacity (429 without silent deletion),
   legacy unattributed session accounting, and cross-user shared-ESP32 conflict prevention (409).
3. G4 Backup & Restoration: online WAL-safe SQLite backup, SHA-256 manifest verification,
   safe overwrite refusal, pre-restore snapshot, rollback/restore on isolated copy, and restart continuity.
"""
import argparse
import http.cookiejar
import json
import os
import secrets
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
BACKUP_SCRIPT = ROOT / "scripts" / "backup_restore_sqlite.py"


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


class ApiClient:
    def __init__(self, base_url: str):
        self.base_url = base_url.rstrip("/")
        self.jar = http.cookiejar.CookieJar()
        self.opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(self.jar))

    def req(self, method: str, path: str, body=None, headers=None):
        data = None
        hdrs = dict(headers or {})
        if method.upper() in ("POST", "PUT", "DELETE", "PATCH") and "X-Admin-Key" not in hdrs and "X-Device-Key" not in hdrs:
            hdrs.setdefault("Origin", self.base_url)
        if body is not None:
            data = json.dumps(body, ensure_ascii=False).encode("utf-8")
            hdrs.setdefault("Content-Type", "application/json")
        request = urllib.request.Request(f"{self.base_url}{path}", data=data, headers=hdrs, method=method)
        try:
            with self.opener.open(request, timeout=15) as resp:
                raw = resp.read().decode("utf-8")
                return resp.status, (json.loads(raw) if raw else None)
        except urllib.error.HTTPError as e:
            raw = e.read().decode("utf-8", errors="replace")
            try:
                parsed = json.loads(raw) if raw else None
            except Exception:
                parsed = raw
            return e.code, parsed

    def login(self, username: str, password: str):
        st, body = self.req("POST", "/api/v1/auth/login", {"username": username, "password": password})
        assert st == 200, f"Login failed for {username}: {st} {body}"
        return body


def start_server(api_dll: Path, db_path: Path, port: int, admin_key: str, extra_env=None):
    env = os.environ.copy()
    env.update({
        "MEDICARE_ADMIN_KEY": admin_key,
        "MEDICARE_DB_PATH": str(db_path),
        "MEDICARE_MQTT_ENABLED": "false",
        "MEDICARE_AI_PROVIDER": "Fake",
        "MEDICARE_APP_AUTH_ENABLED": "true",
        "MEDICARE_ADMIN_USERNAME": "admin",
        "MEDICARE_ADMIN_PASSWORD": "AdminPass123!LongEnough",
        "MEDICARE_USER_USERNAME": "patient1",
        "MEDICARE_USER_PASSWORD": "User1Pass123!LongEnough",
        "MEDICARE_USER2_USERNAME": "patient2",
        "MEDICARE_USER2_PASSWORD": "User2Pass123!LongEnough",
        "MEDICARE_MAX_SESSIONS_PER_OWNER": "3",
        "MEDICARE_MAX_SESSIONS_GLOBAL": "5",
        "ASPNETCORE_URLS": f"http://127.0.0.1:{port}",
    })
    if extra_env:
        env.update(extra_env)
    proc = subprocess.Popen(
        ["dotnet", str(api_dll)],
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    deadline = time.time() + 30
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=2) as r:
                if r.status == 200:
                    return proc
        except Exception:
            if proc.poll() is not None:
                out = proc.stdout.read() if proc.stdout else ""
                raise RuntimeError(f"Server exited early ({proc.returncode}):\n{out}")
            time.sleep(0.25)
    proc.terminate()
    raise RuntimeError("Server failed to start within 30s")


def stop_server(proc):
    if proc and proc.poll() is None:
        proc.terminate()
        try:
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=5)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--api-dll", required=True)
    args = parser.parse_args()
    api_dll = Path(args.api_dll).resolve()
    assert api_dll.is_file(), f"Missing API DLL: {api_dll}"

    temp_dir = Path(tempfile.mkdtemp(prefix="medicare-p26-smoke-"))
    db_path = temp_dir / "medicare-p26.db"
    backup_path = temp_dir / "backups" / "medicare-p26-backup.db"
    restored_path = temp_dir / "restored" / "medicare-p26-restored.db"
    admin_key = secrets.token_hex(24)
    port = free_port()
    base_url = f"http://127.0.0.1:{port}"
    proc = None
    try:
        proc = start_server(api_dll, db_path, port, admin_key)
        admin_cli = ApiClient(base_url)
        p1 = ApiClient(base_url)
        p2 = ApiClient(base_url)
        admin_cli.login("admin", "AdminPass123!LongEnough")
        p1.login("patient1", "User1Pass123!LongEnough")
        p2.login("patient2", "User2Pass123!LongEnough")

        # Register shared ESP32 device
        st, dev = admin_cli.req("POST", "/api/v1/devices", {"deviceId": "esp-p26-shared"})
        assert st == 201, f"Device register failed: {st} {dev}"
        dev_key = dev["deviceKey"]

        # 1. G0 HTTP: recoverable reserve -> release -> reserve -> ack + metadata edit preservation + 409 version conflict
        past_iso = (datetime.now(timezone.utc) - timedelta(seconds=20)).isoformat()
        st, r1 = p1.req("POST", "/api/v1/reminders", {
            "title": "تذكير P26 للاسترداد",
            "category": "examination",
            "scheduleType": "once",
            "timeZoneId": "Asia/Aden",
            "scheduledAtUtc": past_iso,
            "idempotencyKey": "p26-http-rem-1",
        })
        assert st == 201 and r1["version"] == 1

        st, resv1 = p1.req("POST", "/api/v1/reminders/due/reserve", {"reservationSeconds": 30})
        assert st == 200 and len(resv1["reserved"]) == 1 and resv1["reservationToken"]
        # Second concurrent reserve returns empty
        st, resv_dup = p1.req("POST", "/api/v1/reminders/due/reserve", {"reservationSeconds": 30})
        assert st == 200 and len(resv_dup["reserved"]) == 0
        # Release -> immediately reservable again
        st, rel = p1.req("POST", "/api/v1/reminders/due/release", {"reservationToken": resv1["reservationToken"]})
        assert st == 200 and r1["id"] in rel["acknowledgedIds"]
        st, resv2 = p1.req("POST", "/api/v1/reminders/due/reserve", {"reservationSeconds": 30})
        assert st == 200 and len(resv2["reserved"]) == 1
        # Ack -> permanently delivered for this occurrence
        st, ack = p1.req("POST", "/api/v1/reminders/due/ack", {"reservationToken": resv2["reservationToken"]})
        assert st == 200 and r1["id"] in ack["acknowledgedIds"]
        st, resv3 = p1.req("POST", "/api/v1/reminders/due/reserve", {"reservationSeconds": 30})
        assert st == 200 and len(resv3["reserved"]) == 0

        # Snooze then metadata-only edit preserves snoozed; stale expectedVersion returns 409!
        st, snz = p1.req("POST", f"/api/v1/reminders/{r1['id']}/snooze", {"minutes": 25})
        assert st == 200 and snz["status"] == "snoozed"
        st, stale = p1.req("PUT", f"/api/v1/reminders/{r1['id']}", {"title": "كتابة متعارضة", "expectedVersion": 1})
        assert st == 409 and stale.get("code") == "reminder_version_conflict"
        st, meta = p1.req("PUT", f"/api/v1/reminders/{r1['id']}", {"title": "تذكير P26 معدّل", "expectedVersion": snz["version"]})
        assert st == 200 and meta["status"] == "snoozed" and meta["title"] == "تذكير P26 معدّل"
        print("[PASS] 1. P26-G0 HTTP reserve/release/ack, metadata state preservation, and 409 version conflict verified")

        # 2. G1 & G3: Shared ESP32 cross-user conflict (409) + configurable per-owner (3) & global (5) capacity (429)
        # First create 1 legacy unattributed session via cookie-less X-Admin-Key (counts toward global 5)
        legacy_cli = ApiClient(base_url)
        st, leg = legacy_cli.req("POST", "/api/v1/simulation/sessions", {"deviceId": "esp-p26-shared"}, headers={"X-Admin-Key": admin_key})
        assert st == 201, f"Legacy session start failed: {st} {leg}"
        assert legacy_cli.req("POST", f"/api/v1/simulation/sessions/{leg['id']}/finish", headers={"X-Admin-Key": admin_key})[0] == 200

        # patient1 starts active session -> patient2 attempting to start on same ESP32 gets 409 Conflict!
        st, s1 = p1.req("POST", "/api/v1/simulation/sessions", {"deviceId": "esp-p26-shared", "scope": "temperature"})
        assert st == 201
        st_conflict, _ = p2.req("POST", "/api/v1/simulation/sessions", {"deviceId": "esp-p26-shared", "scope": "pulse"})
        assert st_conflict == 409, f"Expected 409 cross-user device conflict, got {st_conflict}"

        # Ingest valid readings into s1 via cookie-less device client so it has confirmed data for backup/restore verification
        dev_cli = ApiClient(base_url)
        for idx in range(2):
            st_r, body_r = dev_cli.req(
                "POST",
                "/api/v1/simulation/readings",
                {
                    "deviceId": "esp-p26-shared",
                    "sessionId": s1["id"],
                    "temperatureC": 36.4,
                    "objectDetected": True,
                    "measurementId": f"p26-m-{idx}",
                },
                headers={"X-Device-Key": dev_key},
            )
            assert st_r in (200, 201), f"Device ingest failed: {st_r} {body_r}"
        assert p1.req("POST", f"/api/v1/simulation/sessions/{s1['id']}/finish")[0] == 200

        # Fill patient1 to per-owner limit (3)
        for _ in range(2):
            st, sx = p1.req("POST", "/api/v1/simulation/sessions", {"deviceId": "esp-p26-shared", "scope": "temperature"})
            assert st == 201
            assert p1.req("POST", f"/api/v1/simulation/sessions/{sx['id']}/finish")[0] == 200

        st_cap, cap_info = p1.req("GET", "/api/v1/health-records/capacity")
        assert st_cap == 200 and cap_info["ownerSessionCount"] == 3 and cap_info["remainingForOwner"] == 0

        # 4th session for patient1 MUST return 429 owner_session_capacity_exceeded (preserving all 3 records)
        st_over, over_body = p1.req("POST", "/api/v1/simulation/sessions", {"deviceId": "esp-p26-shared", "scope": "full"})
        assert st_over == 429 and over_body.get("code") == "owner_session_capacity_exceeded", f"Got {st_over} {over_body}"

        # patient2 fills 5th global slot (1 legacy + 3 patient1 + 1 patient2 = 5)
        st, p2s = p2.req("POST", "/api/v1/simulation/sessions", {"deviceId": "esp-p26-shared", "scope": "pulse"})
        assert st == 201
        assert p2.req("POST", f"/api/v1/simulation/sessions/{p2s['id']}/finish")[0] == 200

        # Next session for patient2 hits 429 global_session_capacity_exceeded
        st_gover, gover_body = p2.req("POST", "/api/v1/simulation/sessions", {"deviceId": "esp-p26-shared", "scope": "pulse"})
        assert st_gover == 429 and gover_body.get("code") == "global_session_capacity_exceeded", f"Got {st_gover} {gover_body}"
        print("[PASS] 2. P26-G1/G3 configurable per-owner & global capacity (429), legacy accounting, and shared ESP32 409 isolation verified")

        # 3. G4 + P26-R01 (FIX-01): Online SQLite Backup, Overwrite Protection, Offline Restore Enforcement & Restart Continuity
        bak_run = subprocess.run(
            [sys.executable, str(BACKUP_SCRIPT), "backup", "--source", str(db_path), "--dest", str(backup_path)],
            capture_output=True, text=True, check=True,
        )
        bak_manifest = json.loads(bak_run.stdout)
        assert bak_manifest["integrity"] == "ok" and bak_manifest["tableCounts"]["exam_sessions"] == 5
        assert bak_manifest["tableCounts"]["personal_reminders"] == 1

        # Accidental backup overwrite MUST be refused without --overwrite!
        bak_over_refused = subprocess.run(
            [sys.executable, str(BACKUP_SCRIPT), "backup", "--source", str(db_path), "--dest", str(backup_path)],
            capture_output=True, text=True,
        )
        assert bak_over_refused.returncode != 0, "Backup MUST refuse accidental overwrite without --overwrite"

        subprocess.run(
            [sys.executable, str(BACKUP_SCRIPT), "verify", "--db", str(backup_path)],
            capture_output=True, text=True, check=True,
        )

        # FIX-01: Attempting restore onto live target while server/WAL connection is active MUST be refused!
        live_refused = subprocess.run(
            [sys.executable, str(BACKUP_SCRIPT), "restore", "--backup", str(backup_path), "--target", str(db_path), "--force-overwrite"],
            capture_output=True, text=True,
        )
        assert live_refused.returncode != 0, (
            f"FIX-01 VIOLATION: Restore succeeded while server held active DB connection! out={live_refused.stdout}"
        )

        # Also test direct active SQLite WAL connection (idle read + active write transaction) on isolated copy!
        import sqlite3
        wal_test_db = temp_dir / "wal-active-test.db"
        wal_bak_db = temp_dir / "wal-active-bak.db"
        wc = sqlite3.connect(wal_test_db)
        wc.execute("PRAGMA journal_mode=WAL;")
        wc.execute("CREATE TABLE items(id INTEGER PRIMARY KEY, val TEXT);")
        wc.execute("INSERT INTO items VALUES (1, 'v1');")
        wc.commit()
        subprocess.run(
            [sys.executable, str(BACKUP_SCRIPT), "backup", "--source", str(wal_test_db), "--dest", str(wal_bak_db)],
            capture_output=True, text=True, check=True,
        )
        wc.execute("INSERT INTO items VALUES (2, 'v2_after_backup');")
        wc.commit()
        assert wc.execute("SELECT COUNT(*) FROM items;").fetchone()[0] == 2
        # Active idle WAL connection -> restore MUST refuse without unlinking WAL/SHM!
        idle_refused = subprocess.run(
            [sys.executable, str(BACKUP_SCRIPT), "restore", "--backup", str(wal_bak_db), "--target", str(wal_test_db), "--force-overwrite"],
            capture_output=True, text=True,
        )
        assert idle_refused.returncode != 0, f"FIX-01 VIOLATION: Restore succeeded over open WAL connection! {idle_refused.stdout}"
        # Active write transaction -> restore MUST refuse and transaction write MUST still commit cleanly!
        wc.execute("BEGIN IMMEDIATE;")
        wc.execute("INSERT INTO items VALUES (3, 'v3_in_tx');")
        tx_refused = subprocess.run(
            [sys.executable, str(BACKUP_SCRIPT), "restore", "--backup", str(wal_bak_db), "--target", str(wal_test_db), "--force-overwrite"],
            capture_output=True, text=True,
        )
        assert tx_refused.returncode != 0, "FIX-01 VIOLATION: Restore succeeded during active WAL write transaction!"
        wc.commit()
        wc.close()
        # Verify v3 persisted cleanly because refused restore did NOT unlink WAL/SHM
        chk = sqlite3.connect(wal_test_db)
        assert chk.execute("SELECT COUNT(*) FROM items;").fetchone()[0] == 3
        chk.close()
        # Now that ALL connections are closed (offline boundary), restore succeeds cleanly!
        off_ok = subprocess.run(
            [sys.executable, str(BACKUP_SCRIPT), "restore", "--backup", str(wal_bak_db), "--target", str(wal_test_db), "--force-overwrite"],
            capture_output=True, text=True, check=True,
        )
        off_info = json.loads(off_ok.stdout)
        assert off_info["verified"] is True and off_info["tableCounts"]["items"] == 1

        # Restore main backup into fresh isolated target
        subprocess.run(
            [sys.executable, str(BACKUP_SCRIPT), "restore", "--backup", str(backup_path), "--target", str(restored_path)],
            capture_output=True, text=True, check=True,
        )
        # Second restore without --force-overwrite MUST refuse to overwrite!
        refused = subprocess.run(
            [sys.executable, str(BACKUP_SCRIPT), "restore", "--backup", str(backup_path), "--target", str(restored_path)],
            capture_output=True, text=True,
        )
        assert refused.returncode != 0, "Restore MUST refuse overwriting existing DB without --force-overwrite"

        # Two rapid back-to-back --force-overwrite restores MUST produce unique non-colliding safety snapshots!
        forced1 = json.loads(subprocess.run(
            [sys.executable, str(BACKUP_SCRIPT), "restore", "--backup", str(backup_path), "--target", str(restored_path), "--force-overwrite"],
            capture_output=True, text=True, check=True,
        ).stdout)
        forced2 = json.loads(subprocess.run(
            [sys.executable, str(BACKUP_SCRIPT), "restore", "--backup", str(backup_path), "--target", str(restored_path), "--force-overwrite"],
            capture_output=True, text=True, check=True,
        ).stdout)
        assert forced1["verified"] is True and forced2["verified"] is True
        assert forced1["preRestoreSnapshot"] != forced2["preRestoreSnapshot"], "Safety snapshot filenames must never collide!"
        assert Path(forced1["preRestoreSnapshot"]).is_file() and Path(forced2["preRestoreSnapshot"]).is_file()

        # Start fresh server against the RESTORED database and confirm 100% of sessions, readings & reminders survived!
        stop_server(proc)
        port2 = free_port()
        base_url2 = f"http://127.0.0.1:{port2}"
        proc = start_server(api_dll, restored_path, port2, admin_key)
        p1_restored = ApiClient(base_url2)
        p1_restored.login("patient1", "User1Pass123!LongEnough")
        st, latest = p1_restored.req("GET", "/api/v1/health-records/latest-confirmed")
        assert st == 200 and latest["status"] == "found" and latest["record"]["surfaceTemperatureC"]["value"] == 36.4
        st, rems = p1_restored.req("GET", "/api/v1/reminders")
        assert st == 200 and len(rems["items"]) == 1 and rems["items"][0]["title"] == "تذكير P26 معدّل"
        assert rems["items"][0]["status"] == "snoozed"
        print("[PASS] 3. P26-G4/R01 online WAL-safe backup, overwrite guard, offline exclusive restore enforcement, unique snapshots & restart continuity verified")
        print("PASS: P26 System Reliability, Capacity & Recovery smoke suite verified")
    finally:
        stop_server(proc)
        shutil.rmtree(temp_dir, ignore_errors=True)


if __name__ == "__main__":
    main()
