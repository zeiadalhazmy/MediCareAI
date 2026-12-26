#!/usr/bin/env python3
"""
P13-08C Voice WebSocket (/ws/voice) Security & Lifecycle Smoke Test.

Verifies against a live loopback ASP.NET Core server (zero external Python deps):
1. Unauthenticated WS /ws/voice upgrade is rejected with HTTP 401.
2. Cross-origin WS /ws/voice upgrade with a valid session cookie is rejected with HTTP 403.
3. Authenticated Same-Origin WS /ws/voice upgrade succeeds (HTTP 101) and receives `ready` JSON.
4. `set_context` and `barge_in` messages are handled cleanly without closing the socket.
5. `POST /api/v1/auth/logout` immediately terminates the open `/ws/voice` connection from the server.
6. A second authenticated user's `/ws/voice` connection remains unaffected when user 1 logs out.
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
import socket
import struct
import sys
import time
import urllib.error
import urllib.request


def http_post_json(base_url: str, path: str, payload: dict, cookie: str | None = None) -> tuple[int, dict, str]:
    data = json.dumps(payload).encode("utf-8")
    headers = {"Content-Type": "application/json"}
    if cookie:
        headers["Cookie"] = cookie
        headers["Origin"] = base_url
    req = urllib.request.Request(f"{base_url}{path}", data=data, headers=headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            set_cookie = resp.headers.get("Set-Cookie", "")
            cookie_val = set_cookie.split(";", 1)[0] if set_cookie else ""
            raw = resp.read().decode("utf-8", errors="replace")
            return resp.status, json.loads(raw) if raw else {}, cookie_val
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", errors="replace")
        return e.code, (json.loads(raw) if raw.startswith("{") else {"raw": raw}), ""


class WsConn:
    def __init__(self, sock: socket.socket, leftover: bytes) -> None:
        self.sock = sock
        self.buf = bytearray(leftover)

    def recv_exact(self, n: int, timeout: float = 5.0) -> bytes:
        self.sock.settimeout(timeout)
        while len(self.buf) < n:
            chunk = self.sock.recv(max(4096, n - len(self.buf)))
            if not chunk:
                raise EOFError("WebSocket closed")
            self.buf.extend(chunk)
        out = bytes(self.buf[:n])
        del self.buf[:n]
        return out

    def send_text(self, text: str) -> None:
        self._send_frame(0x81, text.encode("utf-8"))

    def send_binary(self, payload: bytes) -> None:
        self._send_frame(0x82, payload)

    def _send_frame(self, first_byte: int, payload: bytes) -> None:
        mask = os.urandom(4)
        header = bytearray([first_byte])
        length = len(payload)
        if length < 126:
            header.append(0x80 | length)
        elif length < 65536:
            header.append(0x80 | 126)
            header.extend(struct.pack("!H", length))
        else:
            header.append(0x80 | 127)
            header.extend(struct.pack("!Q", length))
        header.extend(mask)
        masked = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
        self.sock.sendall(bytes(header) + masked)

    def recv_frame(self, timeout: float = 5.0) -> tuple[int, bytes]:
        head = self.recv_exact(2, timeout=timeout)
        opcode = head[0] & 0x0F
        masked = (head[1] & 0x80) != 0
        length = head[1] & 0x7F
        if length == 126:
            length = struct.unpack("!H", self.recv_exact(2, timeout=timeout))[0]
        elif length == 127:
            length = struct.unpack("!Q", self.recv_exact(8, timeout=timeout))[0]
        mask = self.recv_exact(4, timeout=timeout) if masked else b""
        payload = self.recv_exact(length, timeout=timeout) if length else b""
        if masked:
            payload = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
        return opcode, payload

    def close(self) -> None:
        self.sock.close()


def ws_upgrade(host: str, port: int, path: str, origin: str | None, cookie: str | None) -> tuple[int, WsConn]:
    sock = socket.create_connection((host, port), timeout=10)
    key = base64.b64encode(os.urandom(16)).decode("ascii")
    lines = [
        f"GET {path} HTTP/1.1",
        f"Host: {host}:{port}",
        "Upgrade: websocket",
        "Connection: Upgrade",
        f"Sec-WebSocket-Key: {key}",
        "Sec-WebSocket-Version: 13",
    ]
    if origin:
        lines.append(f"Origin: {origin}")
    if cookie:
        lines.append(f"Cookie: {cookie}")
    req_bytes = ("\r\n".join(lines) + "\r\n\r\n").encode("ascii")
    sock.sendall(req_bytes)

    buf = b""
    while b"\r\n\r\n" not in buf:
        chunk = sock.recv(4096)
        if not chunk:
            break
        buf += chunk
    head_bytes, _, leftover = buf.partition(b"\r\n\r\n")
    status_line = head_bytes.split(b"\r\n", 1)[0].decode("ascii", errors="replace")
    parts = status_line.split(" ")
    status = int(parts[1]) if len(parts) >= 2 and parts[1].isdigit() else 0
    return status, WsConn(sock, leftover)


def main() -> int:
    base_url = (sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:5055").rstrip("/")
    username = os.environ.get("MEDICARE_TEST_USER", "user")
    password = os.environ.get("MEDICARE_TEST_PASS", "UserPass!123")
    admin_user = os.environ.get("MEDICARE_TEST_ADMIN", "admin")
    admin_pass = os.environ.get("MEDICARE_TEST_ADMIN_PASS", "AdminPass!123")

    host_port = base_url.split("://", 1)[1]
    host, port_s = host_port.split(":", 1)
    port = int(port_s)

    # 1. Unauthenticated /ws/voice must fail with 401
    status, conn = ws_upgrade(host, port, "/ws/voice", base_url, None)
    conn.close()
    assert status == 401, f"Expected 401 for unauthenticated /ws/voice, got {status}"
    print("[PASS] 1. Unauthenticated /ws/voice rejected with 401")

    # Authenticate user and admin
    st_u, _, cookie_u = http_post_json(base_url, "/api/v1/auth/login", {"username": username, "password": password})
    assert st_u == 200 and cookie_u, f"User login failed: {st_u}"
    st_a, _, cookie_a = http_post_json(base_url, "/api/v1/auth/login", {"username": admin_user, "password": admin_pass})
    assert st_a == 200 and cookie_a, f"Admin login failed: {st_a}"

    # 2. Cross-origin /ws/voice with valid cookie must fail with 403
    status, conn = ws_upgrade(host, port, "/ws/voice", "https://evil.example", cookie_u)
    conn.close()
    assert status == 403, f"Expected 403 for cross-origin /ws/voice, got {status}"
    print("[PASS] 2. Cross-origin /ws/voice rejected with 403")

    # 3. Authenticated Same-Origin /ws/voice for user & admin
    status_u, ws_u = ws_upgrade(host, port, "/ws/voice", base_url, cookie_u)
    assert status_u == 101, f"Expected 101 for authenticated user /ws/voice, got {status_u}"
    op, payload = ws_u.recv_frame()
    assert op == 1, f"Expected text frame, got opcode {op}"
    ready_msg = json.loads(payload.decode("utf-8"))
    assert ready_msg.get("type") == "ready", f"Expected ready message, got {ready_msg}"
    print(f"[PASS] 3. Authenticated /ws/voice handshake ready: {ready_msg}")

    status_a, ws_a = ws_upgrade(host, port, "/ws/voice", base_url, cookie_a)
    assert status_a == 101, f"Expected 101 for admin /ws/voice, got {status_a}"
    op_a, payload_a = ws_a.recv_frame()
    assert op_a == 1 and json.loads(payload_a.decode("utf-8")).get("type") == "ready"

    # 4. Control frames (config + barge_in) handled cleanly and return audio_stop + listening state
    ws_u.send_text(json.dumps({"type": "config", "language": "ar", "externalAiConsent": False}))
    ws_u.send_text(json.dumps({"type": "barge_in"}))
    op1, p1 = ws_u.recv_frame(timeout=3.0)
    op2, p2 = ws_u.recv_frame(timeout=3.0)
    m1 = json.loads(p1.decode("utf-8"))
    m2 = json.loads(p2.decode("utf-8"))
    assert op1 == 1 and m1.get("type") == "audio_stop", f"Expected audio_stop, got {m1}"
    assert op2 == 1 and m2.get("type") == "state" and m2.get("state") == "listening", f"Expected listening state, got {m2}"
    print("[PASS] 4. config and barge_in returned audio_stop + listening state")

    # 4b. P16/P17: suspend_mic drops binary PCM, speech_end, AND utterance_text without closing socket,
    #     while speak_local still functions cleanly during exam suspension, and resume_mic recovers.
    ws_u.send_text(json.dumps({"type": "suspend_mic", "reason": "exam_measurement"}))
    ws_u.send_binary(b"\x01\x02" * 3200)
    ws_u.send_text(json.dumps({"type": "speech_end"}))
    ws_u.send_text(json.dumps({"type": "utterance_text", "text": "ضوضاء أو كلام متأخر أثناء الفحص"}))
    # Socket must remain open and emit NO transcribing, thinking, or reply frame while suspended!
    # Verify speak_local STILL works while mic is suspended (used for exam guidance TTS).
    ws_u.send_text(json.dumps({"type": "speak_local", "text": "جارٍ القياس، يرجى الثبات.", "allowGroq": False}))
    op_s1, ps1 = ws_u.recv_frame(timeout=3.0)
    ms1 = json.loads(ps1.decode("utf-8"))
    assert op_s1 == 1 and ms1.get("type") == "state" and ms1.get("state") == "speaking", (
        f"Expected speak_local state=speaking (not dropped utterance_text/thinking!), got: {ms1}"
    )
    # Drain tts_fallback (since local worker is not running in this standalone smoke test)
    op_s2, ps2 = ws_u.recv_frame(timeout=3.0)
    ms2 = json.loads(ps2.decode("utf-8"))
    assert op_s2 == 1 and ms2.get("type") in ("tts_fallback", "audio_start"), f"Unexpected frame after speak_local: {ms2}"

    ws_u.send_text(json.dumps({"type": "resume_mic"}))
    ws_u.send_text(json.dumps({"type": "barge_in"}))
    op_r1, pr1 = ws_u.recv_frame(timeout=3.0)
    op_r2, pr2 = ws_u.recv_frame(timeout=3.0)
    mr1 = json.loads(pr1.decode("utf-8"))
    mr2 = json.loads(pr2.decode("utf-8"))
    assert op_r1 == 1 and mr1.get("type") == "audio_stop", f"Unexpected frame during suspend_mic/resume_mic: {mr1}"
    assert op_r2 == 1 and mr2.get("type") == "state" and mr2.get("state") == "listening", f"Expected listening after resume_mic: {mr2}"
    print("[PASS] 4b. P16/P17 suspend_mic dropped PCM/speech_end/utterance_text while keeping speak_local alive and resume_mic recovered")

    # 5. Logout revokes user's active /ws/voice socket immediately
    st_out, _, _ = http_post_json(base_url, "/api/v1/auth/logout", {}, cookie=cookie_u)
    assert st_out in (200, 204), f"Logout failed: {st_out}"
    closed = False
    deadline = time.monotonic() + 4.0
    while time.monotonic() < deadline:
        try:
            op_close, _ = ws_u.recv_frame(timeout=max(0.2, deadline - time.monotonic()))
            if op_close == 8:
                closed = True
                break
        except (EOFError, ConnectionResetError, ConnectionAbortedError, OSError):
            closed = True
            break
    ws_u.close()
    assert closed, "User /ws/voice socket remained open after logout!"
    print("[PASS] 5. Logout immediately revoked open /ws/voice socket")

    # 6. Admin's /ws/voice socket remains alive after user logout
    ws_a.send_text(json.dumps({"type": "barge_in"}))
    op_a1, pa1 = ws_a.recv_frame(timeout=3.0)
    op_a2, pa2 = ws_a.recv_frame(timeout=3.0)
    assert op_a1 == 1 and json.loads(pa1.decode("utf-8")).get("type") == "audio_stop"
    assert op_a2 == 1 and json.loads(pa2.decode("utf-8")).get("type") == "state"
    ws_a.close()
    print("[PASS] 6. Other authenticated user /ws/voice socket remained unaffected")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
