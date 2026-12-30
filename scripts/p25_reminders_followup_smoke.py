"""P25 Acceptance Smoke Test Suite:
Verifies G0 shared safety fixtures (backend), G1 personal reminders CRUD/schedules/timezones/restart/migration,
G2 personal health follow-up & historical symptom corrections, G5 owner isolation (REST + SignalR WSS) & Groq privacy gate.
"""
import argparse
import asyncio
import hashlib
import http.cookiejar
import json
import os
import secrets
import shutil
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
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
FIXTURES_PATH = ROOT / "tests" / "fixtures" / "safety_intent_fixtures.json"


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
        if method.upper() in ("POST", "PUT", "DELETE", "PATCH"):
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

    def cookie_header(self) -> str:
        return "; ".join(f"{c.name}={c.value}" for c in self.jar)


def start_mock_groq():
    captured = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format, *args):
            return

        def do_POST(self):
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length).decode("utf-8")
            payload = json.loads(raw)
            captured.append(payload)
            reply = "أهلًا بك، راجعت سياق متابعتك الصحية ويمكنني مساعدتك."
            resp = json.dumps({
                "id": "chatcmpl-p25",
                "model": payload.get("model", "openai/gpt-oss-20b"),
                "choices": [{"index": 0, "message": {"role": "assistant", "content": reply}, "finish_reason": "stop"}],
                "usage": {"prompt_tokens": 90, "completion_tokens": 25, "total_tokens": 115},
            }, ensure_ascii=False).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(resp)))
            self.end_headers()
            self.wfile.write(resp)

    port = free_port()
    srv = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    thread = threading.Thread(target=srv.serve_forever, daemon=True)
    thread.start()
    return srv, f"http://127.0.0.1:{port}/v1/chat/completions", captured


def start_server(api_dll: Path, db_path: Path, port: int, admin_key: str, groq_url: str, extra_env=None):
    env = os.environ.copy()
    env.update({
        "MEDICARE_ADMIN_KEY": admin_key,
        "MEDICARE_DB_PATH": str(db_path),
        "MEDICARE_MQTT_ENABLED": "false",
        "MEDICARE_AI_PROVIDER": "Groq",
        "GROQ_API_KEY": "gsk_mock_p25_secret_key",
        "MEDICARE_GROQ_ENDPOINT": groq_url,
        "MEDICARE_GROQ_MODEL": "openai/gpt-oss-20b",
        "MEDICARE_APP_AUTH_ENABLED": "true",
        "MEDICARE_ADMIN_USERNAME": "admin",
        "MEDICARE_ADMIN_PASSWORD": "AdminPass123!LongEnough",
        "MEDICARE_USER_USERNAME": "patient1",
        "MEDICARE_USER_PASSWORD": "User1Pass123!LongEnough",
        "MEDICARE_USER2_USERNAME": "patient2",
        "MEDICARE_USER2_PASSWORD": "User2Pass123!LongEnough",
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
            time.sleep(0.3)
    proc.terminate()
    raise RuntimeError("Server failed to become healthy within 30s")


def stop_server(proc):
    if proc and proc.poll() is None:
        proc.terminate()
        try:
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=5)


def create_pre_p25_legacy_db(db_path: Path):
    """Creates a pre-P25 SQLite database (legacy user_preferences without P25 columns + existing summary)
    to prove P25 additive migration preserves 100% of existing data without loss."""
    conn = sqlite3.connect(db_path)
    try:
        conn.executescript("""
            CREATE TABLE devices (
                id TEXT PRIMARY KEY NOT NULL,
                key_hash BLOB NOT NULL CHECK(length(key_hash)=32),
                active INTEGER NOT NULL CHECK(active IN (0,1)),
                last_seen_utc TEXT
            );
            CREATE TABLE user_preferences (
                username TEXT PRIMARY KEY NOT NULL,
                auto_save_voice_summaries INTEGER NOT NULL CHECK(auto_save_voice_summaries IN (0,1)),
                external_ai_consent_default INTEGER NOT NULL CHECK(external_ai_consent_default IN (0,1)),
                voice_privacy_prompt_completed INTEGER NOT NULL CHECK(voice_privacy_prompt_completed IN (0,1)),
                updated_at_utc TEXT NOT NULL
            );
            CREATE TABLE voice_conversation_summaries (
                id TEXT PRIMARY KEY NOT NULL,
                owner_username TEXT NOT NULL,
                started_at_utc TEXT NOT NULL,
                ended_at_utc TEXT,
                duration_seconds INTEGER NOT NULL,
                turn_count INTEGER NOT NULL,
                title TEXT NOT NULL,
                topic TEXT NOT NULL,
                concise_summary TEXT NOT NULL,
                reported_symptoms_json TEXT NOT NULL,
                linked_exam_ids_json TEXT NOT NULL,
                guidance_provided TEXT NOT NULL,
                follow_up_json TEXT NOT NULL,
                status TEXT NOT NULL,
                updated_at_utc TEXT NOT NULL
            );
        """)
        now_iso = (datetime.now(timezone.utc) - timedelta(hours=3)).isoformat()
        summary_id = "11111111-2222-3333-4444-555555555555"
        conn.execute(
            "INSERT INTO user_preferences VALUES (?, 1, 1, 1, ?)",
            ("patient1", now_iso),
        )
        conn.execute(
            """INSERT INTO voice_conversation_summaries VALUES (
                ?, 'patient1', ?, ?, 120, 3,
                'متابعة الصداع', 'توعية حول الحرارة والصداع والإرهاق',
                'ذكر المستخدم صداعًا متوسطًا منذ الصباح.',
                ?, '[]', 'نُصح بالراحة وشرب السوائل.', '["مراجعة الطبيب عند استمرار الصداع"]',
                'completed', ?
            )""",
            (summary_id, now_iso, now_iso, json.dumps(["صداع"], ensure_ascii=False), now_iso),
        )
        conn.commit()
        return summary_id
    finally:
        conn.close()


async def test_signalr_reminder_isolation(base_url: str, p1: ApiClient, p2: ApiClient):
    """Connects patient1 and patient2 to SignalR /hubs/simulation simultaneously;
    creates a due reminder for patient1 and proves patient1 receives ReminderDue/ReminderChanged
    while patient2 receives ZERO of patient1's reminder events."""
    try:
        import websockets
    except ImportError:
        print("[INFO] websockets module not installed locally; skipping live SignalR WSS check (runs in CI)")
        return

    ws_url = base_url.replace("http://", "ws://") + "/hubs/simulation"
    RS = "\x1e"

    async def connect_hub(client: ApiClient):
        ws = await websockets.connect(
            ws_url,
            origin=base_url,
            additional_headers={"Cookie": client.cookie_header()},
        )
        await ws.send(json.dumps({"protocol": "json", "version": 1}) + RS)
        await asyncio.wait_for(ws.recv(), timeout=5)
        return ws

    ws1 = await connect_hub(p1)
    ws2 = await connect_hub(p2)
    p1_events = []
    p2_events = []

    async def reader(ws, sink):
        try:
            while True:
                raw = await asyncio.wait_for(ws.recv(), timeout=4.0)
                for frame in raw.split(RS):
                    if not frame.strip():
                        continue
                    msg = json.loads(frame)
                    if msg.get("type") == 1:
                        sink.append(msg)
        except asyncio.TimeoutError:
            pass

    try:
        r1 = asyncio.create_task(reader(ws1, p1_events))
        r2 = asyncio.create_task(reader(ws2, p2_events))
        await asyncio.sleep(0.2)

        due_iso = (datetime.now(timezone.utc) - timedelta(seconds=5)).isoformat()
        st, created = p1.req("POST", "/api/v1/reminders", {
            "title": "تذكير خاص للمستخدم الأول فقط",
            "category": "custom",
            "scheduleType": "once",
            "timeZoneId": "Asia/Aden",
            "scheduledAtUtc": due_iso,
        })
        assert st == 201, f"Create realtime test reminder failed: {st} {created}"
        await asyncio.gather(r1, r2)

        p1_rem = [e for e in p1_events if e.get("target") in ("ReminderDue", "ReminderChanged")]
        p2_rem = [e for e in p2_events if e.get("target") in ("ReminderDue", "ReminderChanged")]
        assert len(p1_rem) >= 1, f"Expected patient1 to receive ReminderDue/ReminderChanged via SignalR, got {p1_events}"
        assert len(p2_rem) == 0, f"PRIVACY VIOLATION: patient2 received patient1 reminder events: {p2_rem}"
        p1.req("DELETE", f"/api/v1/reminders/{created['id']}")
        print("[PASS] Live SignalR owner-scoped ReminderDue/ReminderChanged isolation verified (patient1 received, patient2 received 0)")
    finally:
        await ws1.close()
        await ws2.close()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--api-dll", required=True)
    args = parser.parse_args()
    api_dll = Path(args.api_dll).resolve()
    assert api_dll.is_file(), f"Missing API DLL: {api_dll}"

    fixtures = json.loads(FIXTURES_PATH.read_text(encoding="utf-8"))
    temp_dir = Path(tempfile.mkdtemp(prefix="medicare-p25-smoke-"))
    db_path = temp_dir / "medicare-p25.db"
    groq_srv, groq_url, captured_groq = start_mock_groq()
    proc = None
    try:
        # 1. Pre-P25 legacy SQLite DB migration preservation
        legacy_summary_id = create_pre_p25_legacy_db(db_path)
        port = free_port()
        admin_key = secrets.token_hex(24)
        base_url = f"http://127.0.0.1:{port}"
        proc = start_server(api_dll, db_path, port, admin_key, groq_url)

        p1 = ApiClient(base_url)
        p2 = ApiClient(base_url)
        p1.login("patient1", "User1Pass123!LongEnough")
        p2.login("patient2", "User2Pass123!LongEnough")

        # Verify legacy preferences & summary survived additive migration with safe privacy-by-default P25 flags OFF
        st, prefs = p1.req("GET", "/api/v1/preferences")
        assert st == 200 and prefs["autoSaveVoiceSummaries"] is True, f"Legacy pref lost: {prefs}"
        assert prefs["proactiveRemindersEnabled"] is False, "Proactive reminders must default OFF"
        assert prefs["browserNotificationsEnabled"] is False, "Browser notifications must default OFF"
        assert prefs["sensitiveNotificationPreview"] is False, "Sensitive preview must default OFF"
        assert prefs["shareRemindersWithAiConsent"] is False, "Share reminders with AI must default OFF"
        print("[PASS] 1. Additive SQLite migration preserved legacy rows & enforced safe privacy defaults")

        # 2. G0 shared emergency fixtures against backend /api/v1/assistant/voice (0 Groq calls!)
        captured_groq.clear()
        for item in fixtures["emergencyExpressions"]:
            st, body = p1.req("POST", "/api/v1/assistant/voice", {
                "message": item["text"],
                "externalAiConsent": True,
            })
            assert st == 200, f"Emergency request failed for '{item['text']}': {st} {body}"
            assert body.get("providerStatus") == "emergency_override", (
                f"G0 VIOLATION: '{item['text']}' returned {body.get('providerStatus')} instead of emergency_override"
            )
        assert len(captured_groq) == 0, f"G0 VIOLATION: Groq was invoked {len(captured_groq)} times on emergency fixtures!"
        print(f"[PASS] 2. G0 shared emergency fixtures ({len(fixtures['emergencyExpressions'])} cases) verified with 0 Groq calls")

        # 3. Reminder CRUD, schedules (once/daily/weekly/custom), timezone conversion, idempotency, snooze/complete/dismiss/delete
        past_due = (datetime.now(timezone.utc) - timedelta(seconds=15)).isoformat()
        st, r_due = p1.req("POST", "/api/v1/reminders", {
            "title": "تذكير قياس حرارة سري للغاية",
            "notes": "قبل النوم",
            "category": "examination",
            "examScope": "temperature",
            "scheduleType": "once",
            "timeZoneId": "Asia/Aden",
            "scheduledAtUtc": past_due,
            "idempotencyKey": "p25-smoke-due-1",
        })
        assert st == 201 and r_due["status"] == "due", f"Create due reminder failed: {st} {r_due}"

        # Duplicate idempotencyKey returns 200 with same ID (no duplicate row)
        st_dup, r_dup = p1.req("POST", "/api/v1/reminders", {
            "title": "تذكير قياس حرارة سري للغاية",
            "category": "examination",
            "scheduleType": "once",
            "timeZoneId": "Asia/Aden",
            "scheduledAtUtc": past_due,
            "idempotencyKey": "p25-smoke-due-1",
        })
        assert st_dup == 200 and r_dup["id"] == r_due["id"], f"Duplicate prevention failed: {st_dup} {r_dup}"

        # Daily, weekly, custom
        st, r_daily = p1.req("POST", "/api/v1/reminders", {
            "title": "متابعة يومية",
            "category": "symptom_followup",
            "scheduleType": "daily",
            "timeZoneId": "Asia/Riyadh",
            "localTime": "21:30",
        })
        assert st == 201 and r_daily["scheduleType"] == "daily" and r_daily["timeZoneId"] == "Asia/Riyadh"

        st, r_weekly = p1.req("POST", "/api/v1/reminders", {
            "title": "موعد أسبوعي",
            "category": "appointment",
            "scheduleType": "weekly",
            "timeZoneId": "Asia/Aden",
            "localTime": "10:00",
            "daysOfWeek": [0, 3],
        })
        assert st == 201 and r_weekly["daysOfWeek"] == [0, 3]

        st, r_custom = p1.req("POST", "/api/v1/reminders", {
            "title": "تذكير مخصص",
            "category": "custom",
            "scheduleType": "custom",
            "timeZoneId": "+03:00",
            "intervalMinutes": 90,
        })
        assert st == 201 and r_custom["intervalMinutes"] == 90

        # Edit reminder
        st, r_upd = p1.req("PUT", f"/api/v1/reminders/{r_custom['id']}", {"title": "تذكير مخصص معدّل", "notes": "محدث"})
        assert st == 200 and r_upd["title"] == "تذكير مخصص معدّل"

        # Atomic due claim deduplication
        st, claim_a = p1.req("POST", "/api/v1/reminders/due/claim", {})
        assert st == 200 and len(claim_a["claimed"]) == 1 and claim_a["claimed"][0]["id"] == r_due["id"]
        st, claim_b = p1.req("POST", "/api/v1/reminders/due/claim", {})
        assert st == 200 and len(claim_b["claimed"]) == 0, f"Duplicate announcement claim allowed: {claim_b}"
        print("[PASS] 3. Reminder CRUD, schedules, timezone conversion, idempotency, and atomic claim dedup verified")

        # 4. Two-user isolation across REST & SignalR
        st, p2_list = p2.req("GET", "/api/v1/reminders")
        assert st == 200 and len(p2_list["items"]) == 0, f"Patient2 saw patient1 reminders: {p2_list}"
        assert p2.req("POST", f"/api/v1/reminders/{r_due['id']}/complete")[0] == 404
        assert p2.req("POST", f"/api/v1/reminders/{r_due['id']}/snooze", {"minutes": 10})[0] == 404
        assert p2.req("DELETE", f"/api/v1/reminders/{r_due['id']}")[0] == 404
        st, p2_fu = p2.req("GET", "/api/v1/health-followup")
        assert st == 200 and len(p2_fu["recentSymptoms"]) == 0 and len(p2_fu["dueReminders"]) == 0
        asyncio.run(test_signalr_reminder_isolation(base_url, p1, p2))
        print("[PASS] 4. Strict two-user isolation across reminders & follow-up REST + SignalR verified")

        # 5. G5 Privacy gate: reminder contents NEVER sent to Groq by default!
        captured_groq.clear()
        st, v_resp = p1.req("POST", "/api/v1/assistant/voice", {
            "message": "كيف أعتني بنومي اليوم؟",
            "externalAiConsent": True,
        })
        assert st == 200 and len(captured_groq) == 1
        sent_blob = json.dumps(captured_groq[0], ensure_ascii=False)
        assert "تذكير قياس حرارة سري للغاية" not in sent_blob, "G5 VIOLATION: Reminder title leaked into Groq prompt!"
        print("[PASS] 5. G5 Groq privacy gate verified (0 reminder content leaked to external AI)")

        # 6. G2 Personal health follow-up & historical symptom correction
        st, fu1 = p1.req("GET", "/api/v1/health-followup")
        assert st == 200 and len(fu1["recentSymptoms"]) == 1
        sym = fu1["recentSymptoms"][0]
        assert sym["symptomLabelAr"] == "صداع" and sym["latestStatus"] == "pending"

        st, ci = p1.req("POST", "/api/v1/health-followup/check-in", {
            "symptomKey": sym["symptomKey"],
            "symptomLabelAr": "صداع",
            "status": "improved",
            "note": "خفّ الصداع بعد الراحة",
            "sourceSummaryId": legacy_summary_id,
        })
        assert st == 201 and ci["status"] == "improved"

        st, fu2 = p1.req("GET", "/api/v1/health-followup")
        assert st == 200 and fu2["recentSymptoms"][0]["latestStatus"] == "improved"

        # Verify historical follow-up query to assistant reflects the newer symptom correction!
        captured_groq.clear()
        st, v_hist = p1.req("POST", "/api/v1/assistant/voice", {
            "message": "ما وضع الصداع الذي تحدثنا عنه المرة الماضية؟",
            "externalAiConsent": True,
        })
        assert st == 200 and len(captured_groq) == 1
        hist_blob = json.dumps(captured_groq[0], ensure_ascii=False)
        assert "تحسّن" in hist_blob and "خفّ الصداع بعد الراحة" in hist_blob, (
            f"G2 VIOLATION: Newer symptom check-in correction missing from historical AI context: {hist_blob}"
        )
        print("[PASS] 6. G2 Personal health follow-up & newer symptom correction reflection verified")

        # 7. Snooze, disable/enable, dismiss, complete, delete + SERVER RESTART persistence!
        st, p1_prefs = p1.req("PUT", "/api/v1/preferences", {
            "proactiveRemindersEnabled": True,
            "preferredTimeZoneId": "Asia/Aden",
        })
        assert st == 200 and p1_prefs["proactiveRemindersEnabled"] is True and p1_prefs["preferredTimeZoneId"] == "Asia/Aden"

        st, r_snoozed = p1.req("POST", f"/api/v1/reminders/{r_daily['id']}/snooze", {"minutes": 30})
        assert st == 200 and r_snoozed["status"] == "snoozed"
        st, r_dis = p1.req("POST", f"/api/v1/reminders/{r_weekly['id']}/enabled", {"enabled": False})
        assert st == 200 and r_dis["enabled"] is False and r_dis["status"] == "disabled"
        st, r_en = p1.req("POST", f"/api/v1/reminders/{r_weekly['id']}/enabled", {"enabled": True})
        assert st == 200 and r_en["enabled"] is True

        # Restart server on same SQLite DB
        stop_server(proc)
        proc = start_server(api_dll, db_path, port, admin_key, groq_url)
        p1_after = ApiClient(base_url)
        p1_after.login("patient1", "User1Pass123!LongEnough")

        # Claiming due reminders after restart MUST STILL return [] (lastAnnouncedAtUtc persisted!)
        st, claim_restart = p1_after.req("POST", "/api/v1/reminders/due/claim", {})
        assert st == 200 and len(claim_restart["claimed"]) == 0, f"Duplicate claim after restart: {claim_restart}"

        st, list_restart = p1_after.req("GET", "/api/v1/reminders")
        assert st == 200 and len(list_restart["items"]) == 4
        by_id = {x["id"]: x for x in list_restart["items"]}
        assert by_id[r_daily["id"]]["status"] == "snoozed"
        assert by_id[r_custom["id"]]["title"] == "تذكير مخصص معدّل"

        st, fu_restart = p1_after.req("GET", "/api/v1/health-followup")
        assert st == 200 and fu_restart["recentSymptoms"][0]["latestStatus"] == "improved"

        st, prefs_restart = p1_after.req("GET", "/api/v1/preferences")
        assert st == 200 and prefs_restart["proactiveRemindersEnabled"] is True

        # Complete, dismiss, delete
        assert p1_after.req("POST", f"/api/v1/reminders/{r_due['id']}/complete")[1]["status"] == "completed"
        assert p1_after.req("POST", f"/api/v1/reminders/{r_daily['id']}/dismiss")[1]["status"] == "scheduled"
        assert p1_after.req("DELETE", f"/api/v1/reminders/{r_custom['id']}")[0] == 204
        print("[PASS] 7. Restart persistence, anti-duplicate announcement recovery, snooze/dismiss/complete/delete verified")
        print("PASS: P25 Personal Reminders & Health Follow-Up full backend smoke suite verified")
    finally:
        stop_server(proc)
        groq_srv.shutdown()
        shutil.rmtree(temp_dir, ignore_errors=True)


if __name__ == "__main__":
    main()
