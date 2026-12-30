#!/usr/bin/env python3
"""
Live Same-Origin smoke & security test for the ASP.NET Core-hosted Vanilla Web UI (wwwroot).

Verifies:
1. GET / serves Arabic RTL HTML5 index with strict CSP (script-src 'self'), security headers, and zero external CDN URLs.
2. Local /vendor/signalr.min.js, /css/app.css, and all ES modules under /js/*.js load with 200 and expose zero secret keys.
3. Same-Origin Cookie Auth (admin & user) works directly against ASP.NET Core without Vite proxy or X-Admin-Key injection.
4. RBAC enforced: user receives 403 on admin device registration, 201 on session creation, and 200 on assistant chat.
5. Direct Same-Origin SignalR WebSocket/WSS works with session cookie and terminates cleanly when logged out.
"""

from __future__ import annotations

import argparse
import asyncio
import http.cookiejar
import json
import ssl
import sys
import urllib.error
import urllib.request
from typing import Any

import websockets

RECORD_SEP = "\x1e"

JS_MODULES = [
    "/js/main.js",
    "/js/identity.js",
    "/js/robotStateMachine.js",
    "/js/micSuspension.js",
    "/js/glbLoader.js",
    "/js/robotScene.js",
    "/js/app.js",
    "/js/api.js",
    "/js/realtime.js",
    "/js/voice.js",
    "/js/state.js",
    "/js/reliability.js",
    "/js/format.js",
]

FORBIDDEN_ASSET_SUBSTRINGS = [
    "X-Admin-Key",
    "X-Device-Key",
    "MEDICARE_ADMIN_KEY",
    "MEDICARE_AUTH_ADMIN_PASSWORD",
    "MEDICARE_AUTH_USER_PASSWORD",
    "dev-admin-key",
]

FORBIDDEN_CDN_SUBSTRINGS = [
    "http://",
    "https://",
    "unpkg.com",
    "jsdelivr.net",
    "cdnjs.cloudflare.com",
    "fonts.googleapis.com",
]


def build_ssl_context(ca_cert: str | None) -> ssl.SSLContext | None:
    if not ca_cert:
        return None
    ctx = ssl.create_default_context(cafile=ca_cert)
    ctx.minimum_version = ssl.TLSVersion.TLSv1_2
    return ctx


def make_opener(ssl_ctx: ssl.SSLContext | None) -> tuple[urllib.request.OpenerDirector, http.cookiejar.CookieJar]:
    jar = http.cookiejar.CookieJar()
    handlers: list[Any] = [urllib.request.HTTPCookieProcessor(jar)]
    if ssl_ctx is not None:
        handlers.append(urllib.request.HTTPSHandler(context=ssl_ctx))
    return urllib.request.build_opener(*handlers), jar


def request_raw(
    opener: urllib.request.OpenerDirector,
    method: str,
    url: str,
    payload: dict[str, Any] | None = None,
    headers: dict[str, str] | None = None,
) -> tuple[int, dict[str, str], str]:
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    req_headers = dict(headers or {})
    if payload is not None:
        req_headers.setdefault("Content-Type", "application/json")
    req = urllib.request.Request(url, data=data, headers=req_headers, method=method)
    try:
        with opener.open(req, timeout=10) as resp:
            hdrs = {k.lower(): v for k, v in resp.headers.items()}
            return resp.status, hdrs, resp.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as exc:
        hdrs = {k.lower(): v for k, v in exc.headers.items()}
        body = exc.read().decode("utf-8", errors="replace")
        return exc.code, hdrs, body


def cookie_header_from_jar(jar: http.cookiejar.CookieJar) -> str:
    return "; ".join(f"{c.name}={c.value}" for c in jar)


async def verify_signalr_cookie_session(
    base_url: str,
    cookie_header: str,
    ssl_ctx: ssl.SSLContext | None,
    opener: urllib.request.OpenerDirector,
) -> None:
    ws_base = base_url.replace("https://", "wss://", 1).replace("http://", "ws://", 1)
    ws_url = f"{ws_base}/hubs/simulation"
    ws_kwargs: dict[str, Any] = {
        "additional_headers": {
            "Cookie": cookie_header,
            "Origin": base_url,
        },
        "open_timeout": 10,
        "close_timeout": 5,
    }
    if ws_url.startswith("wss://"):
        ws_kwargs["ssl"] = ssl_ctx

    async with websockets.connect(ws_url, **ws_kwargs) as ws:
        await ws.send(json.dumps({"protocol": "json", "version": 1}) + RECORD_SEP)
        handshake = await asyncio.wait_for(ws.recv(), timeout=5)
        assert handshake == "{}" + RECORD_SEP, f"Unexpected SignalR handshake: {handshake!r}"

        # Logout via same-origin cookie and verify live SignalR connection closes promptly
        status, _, _ = request_raw(opener, "POST", f"{base_url}/api/v1/auth/logout", headers={"Origin": base_url})
        assert status in (200, 204), f"Expected 200/204 on logout, got {status}"

        closed = False
        try:
            while True:
                msg = await asyncio.wait_for(ws.recv(), timeout=5)
                if not msg:
                    closed = True
                    break
        except websockets.exceptions.ConnectionClosed:
            closed = True
        assert closed, "Live SignalR connection did not terminate after cookie logout"


def main() -> int:
    parser = argparse.ArgumentParser(description="Live wwwroot Same-Origin smoke test")
    parser.add_argument("--base-url", required=True, help="e.g. http://127.0.0.1:5100 or https://127.0.0.1:5443")
    parser.add_argument("--ca-cert", default=None, help="CA certificate path for HTTPS verification")
    parser.add_argument("--admin-user", default="admin")
    parser.add_argument("--admin-password", default="AdminDemoPass!2026")
    parser.add_argument("--user-name", default="operator")
    parser.add_argument("--user-password", default="UserDemoPass!2026")
    parser.add_argument("--device-id", default="sim-wwwroot-01")
    args = parser.parse_args()

    base = args.base_url.rstrip("/")
    ssl_ctx = build_ssl_context(args.ca_cert)
    anon_opener, _ = make_opener(ssl_ctx)

    # 1. Index HTML + Security Headers + Offline/RTL check
    status, headers, html = request_raw(anon_opener, "GET", f"{base}/")
    assert status == 200, f"GET / returned {status}"
    assert "text/html" in headers.get("content-type", ""), f"Unexpected content-type: {headers.get('content-type')}"
    assert 'lang="ar"' in html and 'dir="rtl"' in html, "index.html missing Arabic RTL attributes"
    assert '/vendor/signalr.min.js' in html, "index.html missing local SignalR script"
    assert '/js/main.js' in html, "index.html missing ES module entry"
    for forbidden in FORBIDDEN_CDN_SUBSTRINGS:
        assert forbidden not in html, f"index.html contains external CDN reference: {forbidden}"

    csp = headers.get("content-security-policy", "")
    assert "default-src 'self'" in csp and "script-src 'self'" in csp, f"Weak or missing CSP: {csp!r}"
    assert headers.get("x-content-type-options", "").lower() == "nosniff", "Missing X-Content-Type-Options"
    assert headers.get("x-frame-options", "").upper() == "DENY", "Missing X-Frame-Options"

    # 2. Local SignalR + license notice + CSS + ES Modules (200 & zero secrets)
    for asset in ["/vendor/signalr.min.js", "/vendor/SIGNALR-NOTICE.md", "/css/app.css", "/css/tokens.css", *JS_MODULES]:
        st, _, body = request_raw(anon_opener, "GET", f"{base}{asset}")
        assert st == 200, f"GET {asset} returned {st}"
        assert len(body) > 50, f"Asset {asset} unexpectedly empty"
        if asset == "/vendor/SIGNALR-NOTICE.md":
            assert "8.0.29" in body and "MIT" in body, "SIGNALR-NOTICE.md missing version or MIT license"
        if asset.startswith("/js/"):
            for secret in FORBIDDEN_ASSET_SUBSTRINGS:
                assert secret.lower() not in body.lower(), f"Asset {asset} leaked forbidden token {secret}"

    # 2b. Self-hosted Yaraani GLB 3D character asset (200, model/gltf-binary, valid GLB magic, <= 3 MB)
    glb_req = urllib.request.Request(f"{base}/models/yaraani-character.glb", method="GET")
    with anon_opener.open(glb_req, timeout=10) as glb_resp:
        glb_status = glb_resp.status
        glb_ct = glb_resp.headers.get("Content-Type", "")
        glb_bytes = glb_resp.read()
    assert glb_status == 200, f"GET /models/yaraani-character.glb returned {glb_status}"
    assert "model/gltf-binary" in glb_ct, f"Unexpected GLB content-type: {glb_ct!r}"
    assert glb_bytes[:4] == b"glTF", "GLB asset missing glTF magic header"
    assert 50_000 < len(glb_bytes) <= 3 * 1024 * 1024, f"Unexpected GLB size: {len(glb_bytes)} bytes"

    # 3. Same-Origin Admin Cookie Login -> register device
    admin_opener, admin_jar = make_opener(ssl_ctx)
    st, _, body = request_raw(
        admin_opener,
        "POST",
        f"{base}/api/v1/auth/login",
        {"username": args.admin_user, "password": args.admin_password},
        headers={"Origin": base},
    )
    assert st == 200, f"Admin login failed ({st}): {body}"
    assert len(admin_jar) >= 1, "Admin login did not set HttpOnly session cookie"

    st, _, body = request_raw(
        admin_opener,
        "POST",
        f"{base}/api/v1/devices",
        {"deviceId": args.device_id},
        headers={"Origin": base},
    )
    assert st in (201, 409), f"Admin device registration failed ({st}): {body}"

    # 4. Same-Origin User Cookie Login -> RBAC (403 on admin action, 201 session, 200 chat)
    user_opener, user_jar = make_opener(ssl_ctx)
    st, _, body = request_raw(
        user_opener,
        "POST",
        f"{base}/api/v1/auth/login",
        {"username": args.user_name, "password": args.user_password},
        headers={"Origin": base},
    )
    assert st == 200, f"User login failed ({st}): {body}"
    me_st, _, me_body = request_raw(user_opener, "GET", f"{base}/api/v1/auth/me")
    assert me_st == 200 and json.loads(me_body).get("role") == "user", f"Unexpected /auth/me: {me_body}"

    st, _, _ = request_raw(
        user_opener,
        "POST",
        f"{base}/api/v1/devices",
        {"deviceId": "forbidden-user-dev"},
        headers={"Origin": base},
    )
    assert st == 403, f"RBAC violation: user role must receive 403 on POST /api/v1/devices, got {st}"

    st, _, sess_body = request_raw(
        user_opener,
        "POST",
        f"{base}/api/v1/simulation/sessions",
        {"deviceId": args.device_id},
        headers={"Origin": base},
    )
    assert st == 201, f"User start session failed ({st}): {sess_body}"
    session_id = json.loads(sess_body)["id"]

    st, _, chat_body = request_raw(
        user_opener,
        "POST",
        f"{base}/api/v1/assistant/chat",
        {"sessionId": session_id, "message": "اشرح حالة القراءات الحالية"},
        headers={"Origin": base},
    )
    assert st == 200, f"User assistant chat failed ({st}): {chat_body}"
    assert len(json.loads(chat_body).get("reply", "")) > 0

    st, _, _ = request_raw(
        user_opener,
        "POST",
        f"{base}/api/v1/simulation/sessions/{session_id}/finish",
        headers={"Origin": base},
    )
    assert st == 200, f"User finish session failed ({st})"

    # 5. Live Same-Origin SignalR WebSocket/WSS + Logout Invalidation
    cookie_hdr = cookie_header_from_jar(user_jar)
    asyncio.run(verify_signalr_cookie_session(base, cookie_hdr, ssl_ctx, user_opener))

    # Logout admin too
    request_raw(admin_opener, "POST", f"{base}/api/v1/auth/logout", headers={"Origin": base})

    print(f"PASS: wwwroot Same-Origin smoke & security verification passed against {base}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
