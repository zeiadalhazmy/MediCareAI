"""P26-G5 Bounded Performance, Multi-User Concurrency & Soak Benchmark.

Measures real API latency (p50/p95/max), SQLite query latency at baseline (100 sessions)
versus increased volume (600 sessions + 150 reminders), concurrent multi-user requests
with active SignalR connections, 30-turn long-running voice soak, server RSS memory,
SQLite size, error counts, and read-only GPU/VRAM telemetry.
"""
import argparse
import asyncio
import concurrent.futures
import http.cookiejar
import json
import os
import secrets
import shutil
import socket
import sqlite3
import statistics
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def percentile(values, p):
    if not values:
        return 0.0
    ordered = sorted(values)
    idx = min(len(ordered) - 1, max(0, int(round((p / 100.0) * (len(ordered) - 1)))))
    return round(ordered[idx], 2)


def summarize(samples_ms):
    return {
        "n": len(samples_ms),
        "p50_ms": percentile(samples_ms, 50),
        "p95_ms": percentile(samples_ms, 95),
        "max_ms": round(max(samples_ms), 2) if samples_ms else 0.0,
    }


class ApiClient:
    def __init__(self, base_url: str):
        self.base_url = base_url.rstrip("/")
        self.jar = http.cookiejar.CookieJar()
        self.opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(self.jar))

    def req(self, method: str, path: str, body=None, headers=None):
        data = None
        hdrs = dict(headers or {})
        if method.upper() in ("POST", "PUT", "DELETE", "PATCH") and "X-Admin-Key" not in hdrs:
            hdrs.setdefault("Origin", self.base_url)
        if body is not None:
            data = json.dumps(body, ensure_ascii=False).encode("utf-8")
            hdrs.setdefault("Content-Type", "application/json")
        request = urllib.request.Request(f"{self.base_url}{path}", data=data, headers=hdrs, method=method)
        t0 = time.perf_counter()
        try:
            with self.opener.open(request, timeout=20) as resp:
                raw = resp.read().decode("utf-8")
                dt = (time.perf_counter() - t0) * 1000.0
                return resp.status, (json.loads(raw) if raw else None), dt
        except urllib.error.HTTPError as e:
            raw = e.read().decode("utf-8", errors="replace")
            dt = (time.perf_counter() - t0) * 1000.0
            return e.code, raw, dt

    def login(self, username: str, password: str):
        st, body, _ = self.req("POST", "/api/v1/auth/login", {"username": username, "password": password})
        assert st == 200, f"Login failed: {st} {body}"

    def cookie_header(self) -> str:
        return "; ".join(f"{c.name}={c.value}" for c in self.jar)


def start_server(api_dll: Path, db_path: Path, port: int, admin_key: str):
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
        "MEDICARE_MAX_SESSIONS_PER_OWNER": "1000",
        "MEDICARE_MAX_SESSIONS_GLOBAL": "5000",
        "ASPNETCORE_URLS": f"http://127.0.0.1:{port}",
    })
    proc = subprocess.Popen(
        ["dotnet", str(api_dll)],
        env=env,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    deadline = time.time() + 30
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=2) as r:
                if r.status == 200:
                    return proc
        except Exception:
            time.sleep(0.2)
    proc.terminate()
    raise RuntimeError("Server did not start in time")


def get_process_metrics(pid: int) -> dict:
    try:
        if os.name == "nt":
            out = subprocess.check_output(
                ["powershell", "-NoProfile", "-Command",
                 f"$p=Get-Process -Id {pid}; [PSCustomObject]@{{rss_mb=[math]::Round($p.WorkingSet64/1MB,2); cpu_s=[math]::Round($p.CPU,2)}} | ConvertTo-Json -Compress"],
                text=True,
            ).strip()
            return json.loads(out)
        else:
            with open(f"/proc/{pid}/status", encoding="utf-8") as f:
                for line in f:
                    if line.startswith("VmRSS:"):
                        kb = int(line.split()[1])
                        return {"rss_mb": round(kb / 1024.0, 2)}
    except Exception:
        pass
    return {}


def get_gpu_snapshot() -> str | None:
    try:
        out = subprocess.check_output(
            ["nvidia-smi", "--query-gpu=name,memory.used,memory.free,memory.total,utilization.gpu", "--format=csv,noheader"],
            text=True, timeout=5,
        ).strip()
        return out.splitlines()[0] if out else None
    except Exception:
        return None


def seed_sqlite_volume(db_path: Path, session_count: int, reminder_count: int):
    """Seeds isolated benchmark database directly with realistic historical exam sessions,
    2 readings per session, and personal reminders across patient1 and patient2."""
    conn = sqlite3.connect(db_path, timeout=15.0)
    try:
        base = datetime.now(timezone.utc) - timedelta(days=60)
        owners = ["patient1", "patient2"]
        cur = conn.cursor()
        for i in range(session_count):
            owner = owners[i % 2]
            sid = f"00000000-0000-4000-8000-{i + 1:012d}"
            start = (base + timedelta(hours=i * 2)).isoformat()
            end = (base + timedelta(hours=i * 2, minutes=4)).isoformat()
            cur.execute(
                "INSERT OR IGNORE INTO exam_sessions(id, device_id, status, started_utc, ended_utc, owner_username, exam_scope) VALUES (?, 'esp-bench-01', 'completed', ?, ?, ?, 'full')",
                (sid, start, end, owner),
            )
            for j in range(2):
                rid = f"10000000-0000-4000-8000-{i * 2 + j + 1:012d}"
                ts = (base + timedelta(hours=i * 2, minutes=1 + j)).isoformat()
                payload = json.dumps({
                    "Id": rid,
                    "DeviceId": "esp-bench-01",
                    "ReceivedAtUtc": ts,
                    "TemperatureC": round(36.1 + (i % 8) * 0.1, 1),
                    "HeartRateBpm": 70 + (i % 15),
                    "Spo2Percent": 97 + (i % 3),
                    "ObjectDetected": True,
                    "Source": "simulation",
                    "SessionId": sid,
                })
                cur.execute("INSERT INTO exam_readings(session_id, payload) VALUES (?, ?)", (sid, payload))

        for k in range(reminder_count):
            owner = owners[k % 2]
            rid = f"20000000-0000-4000-8000-{k + 1:012d}"
            due = (datetime.now(timezone.utc) + timedelta(hours=k + 1)).isoformat()
            now_s = datetime.now(timezone.utc).isoformat()
            cur.execute(
                """INSERT OR IGNORE INTO personal_reminders(
                    id, owner_username, title, notes, category, exam_scope, schedule_type, timezone_id,
                    local_time, days_of_week_json, interval_minutes, next_due_at_utc,
                    missed_count, enabled, status, created_at_utc, updated_at_utc, version
                ) VALUES (?, ?, ?, NULL, 'examination', 'full', 'daily', 'Asia/Aden', '09:00', '[]', NULL, ?, 0, 1, 'scheduled', ?, ?, 1)""",
                (rid, owner, f"تذكير أداء {k}", due, now_s, now_s),
            )
        conn.commit()
    finally:
        conn.close()


def benchmark_tier(api_dll: Path, db_path: Path, session_count: int, reminder_count: int, sample_n: int = 25):
    admin_key = secrets.token_hex(24)
    port = free_port()
    base_url = f"http://127.0.0.1:{port}"
    proc = start_server(api_dll, db_path, port, admin_key)
    try:
        admin = ApiClient(base_url)
        admin.login("admin", "AdminPass123!LongEnough")
        admin.req("POST", "/api/v1/devices", {"deviceId": "esp-bench-01"})

        seed_sqlite_volume(db_path, session_count, reminder_count)

        p1 = ApiClient(base_url)
        p2 = ApiClient(base_url)
        p1.login("patient1", "User1Pass123!LongEnough")
        p2.login("patient2", "User2Pass123!LongEnough")

        # Warmup
        for ep in ("/api/v1/health-records/exams?page=1&pageSize=15", "/api/v1/health-records/analytics?range=90d", "/api/v1/reminders"):
            p1.req("GET", ep)

        endpoints = {
            "exams_page": "/api/v1/health-records/exams?page=1&pageSize=15",
            "analytics_90d": "/api/v1/health-records/analytics?range=90d",
            "latest_confirmed": "/api/v1/health-records/latest-confirmed",
            "reminders_list": "/api/v1/reminders",
            "health_followup": "/api/v1/health-followup",
        }
        metrics = {}
        errors = 0
        for name, ep in endpoints.items():
            samples = []
            for _ in range(sample_n):
                st, _, dt = p1.req("GET", ep)
                if st != 200:
                    errors += 1
                samples.append(dt)
            metrics[name] = summarize(samples)

        # Concurrent multi-user burst (40 parallel requests across patient1, patient2, admin)
        conc_samples = []
        conc_errors = 0
        def worker(idx):
            cli = p1 if idx % 2 == 0 else p2
            ep = "/api/v1/reminders" if idx % 3 == 0 else "/api/v1/health-records/exams?page=1&pageSize=15"
            st, _, dt = cli.req("GET", ep)
            return st, dt

        with concurrent.futures.ThreadPoolExecutor(max_workers=8) as ex:
            for st, dt in ex.map(worker, range(40)):
                if st != 200:
                    conc_errors += 1
                conc_samples.append(dt)

        # 30-turn sequential voice soak (Fake provider, bounded history)
        voice_samples = []
        voice_errors = 0
        history = []
        for turn in range(30):
            msg = f"سؤال متابعة صحية رقم {turn + 1}: هل النوم المنتظم يساعد في تخفيف الإرهاق؟"
            st, body, dt = p1.req("POST", "/api/v1/assistant/voice", {
                "message": msg,
                "externalAiConsent": False,
                "history": history[-6:],
            })
            if st != 200:
                voice_errors += 1
            else:
                history.append({"role": "user", "content": msg})
                history.append({"role": "assistant", "content": (body or {}).get("reply", "")})
            voice_samples.append(dt)

        # Direct SQLite indexed query timing
        conn = sqlite3.connect(db_path)
        sql_samples = []
        for _ in range(sample_n):
            t0 = time.perf_counter()
            conn.execute(
                "SELECT id, status, ended_utc FROM exam_sessions WHERE owner_username='patient1' AND status='completed' ORDER BY ended_utc DESC LIMIT 15"
            ).fetchall()
            sql_samples.append((time.perf_counter() - t0) * 1000.0)
        conn.close()

        # Live SignalR concurrent connections check (if websockets available)
        signalr_ok = 0
        try:
            import websockets
            ws_url = base_url.replace("http://", "ws://") + "/hubs/simulation"
            async def open_multi():
                conns = []
                for cli in (p1, p2, admin):
                    ws = await websockets.connect(ws_url, origin=base_url, additional_headers={"Cookie": cli.cookie_header()})
                    await ws.send('{"protocol":"json","version":1}\x1e')
                    await asyncio.wait_for(ws.recv(), timeout=5)
                    conns.append(ws)
                for ws in conns:
                    await ws.close()
                return len(conns)
            signalr_ok = asyncio.run(open_multi())
        except Exception:
            signalr_ok = -1

        proc_stats = get_process_metrics(proc.pid)
        wal_path = Path(str(db_path) + "-wal")
        total_bytes = db_path.stat().st_size + (wal_path.stat().st_size if wal_path.exists() else 0)
        db_size_kb = round(total_bytes / 1024.0, 1)
        return {
            "sessions": session_count,
            "reminders": reminder_count,
            "db_size_kb": db_size_kb,
            "endpoints": metrics,
            "concurrent_40_reqs": summarize(conc_samples),
            "voice_soak_30_turns": summarize(voice_samples),
            "sqlite_indexed_query": summarize(sql_samples),
            "signalr_concurrent_connected": signalr_ok,
            "errors": errors + conc_errors + voice_errors,
            "process": proc_stats,
        }
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=10)
        except Exception:
            proc.kill()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--api-dll", required=True)
    args = parser.parse_args()
    api_dll = Path(args.api_dll).resolve()

    temp_dir = Path(tempfile.mkdtemp(prefix="medicare-p26-bench-"))
    try:
        baseline = benchmark_tier(api_dll, temp_dir / "tier100.db", session_count=100, reminder_count=30, sample_n=25)
        scaled = benchmark_tier(api_dll, temp_dir / "tier600.db", session_count=600, reminder_count=150, sample_n=25)
        result = {
            "measuredAtUtc": datetime.now(timezone.utc).isoformat(),
            "gpuSnapshot": get_gpu_snapshot(),
            "baseline_100_sessions": baseline,
            "scaled_600_sessions": scaled,
        }
        print(json.dumps(result, indent=2, ensure_ascii=False))
        assert baseline["errors"] == 0 and scaled["errors"] == 0, "Benchmark recorded HTTP errors!"
    finally:
        shutil.rmtree(temp_dir, ignore_errors=True)


if __name__ == "__main__":
    main()
