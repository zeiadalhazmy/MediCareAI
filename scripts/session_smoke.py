"""Exam session lifecycle, isolation, and restart regression tests."""
import json
import os
import sys
import uuid
import urllib.error
import urllib.request
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor

BASE = "http://127.0.0.1:5100/api/v1"
ADMIN = {"X-Admin-Key": os.environ["MEDICARE_ADMIN_KEY"]}
statefile = Path(sys.argv[1])

def req(path, body=None, headers=ADMIN, expected=200):
    data = None if body is None else json.dumps(body).encode()
    r = urllib.request.Request(BASE + path, data=data,
        headers={**headers, "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(r, timeout=10) as res:
            assert res.status == expected, (path, res.status, expected)
            raw = res.read()
            return json.loads(raw) if raw else None
    except urllib.error.HTTPError as e:
        assert e.code == expected, (path, e.code, expected)

def register():
    d = "exam-" + uuid.uuid4().hex
    return d, {"X-Device-Key": req("/devices", {"deviceId": d}, expected=201)["deviceKey"]}

def start(d, expected=201):
    return req("/simulation/sessions", {"deviceId": d}, expected=expected)

def submit(d, key, s=None, expected=200):
    body = {"deviceId": d, "heartRateBpm": 80}
    if s is not None:
        body["sessionId"] = s
    return req("/simulation/readings", body, key, expected)

def detail(s):
    return req("/simulation/sessions/" + s)

def end(s, action, expected=200):
    return req("/simulation/sessions/" + s + "/" + action, {}, expected=expected)

if "--restart" in sys.argv:
    state = json.loads(statefile.read_text())
    result = detail(state["completed"])
    assert result["session"]["status"] == "completed"
    assert [r["id"] for r in result["readings"]] == [state["reading"]]
    assert detail(state["cancelled"])["session"]["status"] == "cancelled"
    assert detail(state["active"])["session"]["status"] == "active"
    assert end(state["active"], "cancel")["status"] == "cancelled"
    print("PASS: session outcomes, archive, active session survive restart")
    sys.exit(0)

a, ka = register()
b, kb = register()
req("/simulation/sessions", {"deviceId": a}, {}, 401)
start("missing-device", 404)
# Concurrent requests: exactly one may create an active session.
def competing_start(_):
    try:
        return start(a)["id"]
    except AssertionError as ex:
        assert ex.args[0][1:] == (409, 201), ex
        return None
with ThreadPoolExecutor(max_workers=2) as pool:
    ids = [s for s in pool.map(competing_start, range(2)) if s]
assert len(ids) == 1
s = ids[0]
start(a, 409)
t = start(b)["id"]
submit(a, ka)
assert detail(s)["readings"] == []
submit(a, ka, t, 409)
submit(b, kb, s, 409)
reading = submit(a, ka, s)
assert detail(s)["readings"][0]["id"] == reading["id"]
assert detail(t)["readings"] == []
result = end(s, "finish")
assert result["status"] == "completed" and result["endedAtUtc"]
assert end(s, "finish") == result
end(s, "cancel", 409)
submit(a, ka, s, 409)
new_session = start(a)["id"]
submit(a, ka, s, 409)
assert detail(new_session)["readings"] == []
req("/devices/" + b + "/revoke", {}, expected=204)
assert detail(t)["session"]["status"] == "cancelled"
submit(b, kb, t, 401)
start(b, 409)
# Roll general device history past its limit without losing the archived exam.
for _ in range(101):
    submit(a, ka)
assert len(req("/simulation/readings/" + a + "/history?limit=100")) == 100
assert detail(s)["readings"][0]["id"] == reading["id"]
assert len(req("/simulation/sessions?deviceId=" + a)) == 2
statefile.write_text(json.dumps({"completed": s, "cancelled": t, "active": new_session, "reading": reading["id"]}))
print("PASS: concurrent start, auth, device/session isolation, finish, cancel, revocation, stable archive")
