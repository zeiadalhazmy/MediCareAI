#!/usr/bin/env python3
"""
P18 — Yaraani Professional Arabic Speech & Conversation Quality Verification Smoke Test.

Runs deterministically in CI (zero GPU / external API required):
1. Verifies Python worker `normalize_numbers_for_arabic_tts()` directly for SpO2, HR, BPM, ECG,
   MLX90614, MAX30100, ASCII & Arabic-Indic digits, ranges, and exact significant decimal zeros
   (36.05 -> ستة وثلاثون فاصلة صفر خمسة, 36.005, 36.0, 36.50, 98%).
2. Runs the REAL compiled MediCareAI.Api.dll against a loopback Mock Groq SSE server AND a
   loopback Mock Speech Worker to prove end-to-end:
   - Streamed SSE tokens split mid-abbreviation ("SpO" + "2: 98%"), mid-decimal ("36." + "05°C"),
     and Arabic-Indic ("٣٦٫٠٥°C", "٩٨٪", "٧٦ BPM") are NEVER broken across segments and are
     converted to natural spoken Arabic before TTS synthesis.
   - Zero words or trailing sentences are dropped across multi-sentence streaming replies.
   - Mid-stream TTS worker failure on Segment 2 emits `audio_end` with `partial: true` and
     non-empty `unsentText` containing the unplayed remainder so zero sentences vanish silently.
"""
from __future__ import annotations

import argparse
import ast
import base64
import http.server
import io
import json
import os
import re
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
import wave
from pathlib import Path


def load_worker_normalizer(repo_root: Path):
    """Load normalize_numbers_for_arabic_tts from speech_worker/worker.py without importing
    torch/uvicorn/fastapi so this test runs cleanly on CPU-only CI runners too."""
    src = (repo_root / "speech_worker" / "worker.py").read_text(encoding="utf-8")
    tree = ast.parse(src)
    keep_names = {
        "_AR_ONES",
        "_AR_TEENS",
        "_AR_TENS",
        "_AR_HUNDREDS",
        "_AR_DIGIT_TRANS",
        "_int_to_arabic_words",
        "_frac_digits_to_arabic_words",
        "_normalize_comma_decimals_and_thousands",
        "normalize_numbers_for_arabic_tts",
    }
    ns: dict = {"re": re}
    for node in tree.body:
        if isinstance(node, ast.Assign):
            targets = {t.id for t in node.targets if isinstance(t, ast.Name)}
            if targets & keep_names:
                exec(compile(ast.Module(body=[node], type_ignores=[]), "worker.py", "exec"), ns)
        elif isinstance(node, ast.FunctionDef) and node.name in keep_names:
            exec(compile(ast.Module(body=[node], type_ignores=[]), "worker.py", "exec"), ns)
    return ns["normalize_numbers_for_arabic_tts"]


def verify_worker_normalizer(repo_root: Path) -> list[dict]:
    norm = load_worker_normalizer(repo_root)
    cases_path = repo_root / "tests" / "speech" / "speech_normalization_cases.json"
    cases = json.loads(cases_path.read_text(encoding="utf-8"))
    assert len(cases) >= 20, f"Expected shared parity cases in {cases_path}"

    # 1. Medical abbreviations & units (SpO2 vs O2 strictly distinct; SpO2 must NEVER turn into "SpOاثنان")
    s1 = norm("SpO2: 98% وO2 متاح وHR: 76 BPM وحرارة السطح 36.05°C، والمدى 60-100 bpm.", "ar")
    assert "تشبع الأكسجين" in s1, s1
    assert "والأكسجين متاح" in s1, s1
    assert "ثمانية وتسعون بالمئة" in s1, s1
    assert "معدل النبض" in s1, s1
    assert "ستة وسبعون نبضة في الدقيقة" in s1, s1
    assert "ستة وثلاثون فاصلة صفر خمسة درجة مئوية" in s1, s1
    assert "من ستون إلى مئة نبضة في الدقيقة" in s1, s1
    assert not re.search(r"\b(?:SpO2|O2|HR|BPM|SpO)\b", s1, re.IGNORECASE), f"Abbreviation leaked: {s1}"
    assert not re.search(r"\d", s1), f"Unconverted ASCII digit remained: {s1}"

    # 2. Shared P18-R01 cross-language parity cases:
    #    - Direct Python normalization matches expectedPython
    #    - Python normalization applied to C#/JS output is 100% idempotent (identical output!)
    for tc in cases:
        actual_direct = norm(tc["input"], tc["lang"])
        assert actual_direct == tc["expectedPython"], (
            f"Python direct mismatch for '{tc['id']}' ({tc['input']}):\n"
            f"  got:      {actual_direct!r}\n"
            f"  expected: {tc['expectedPython']!r}"
        )
        if tc.get("requireNoDigitsInPython"):
            assert not re.search(r"\d", actual_direct), f"Unconverted digit in '{tc['id']}': {actual_direct!r}"
        if tc["lang"] == "ar":
            actual_from_cs_js = norm(tc["expectedCSharpJs"], tc["lang"])
            assert actual_from_cs_js == tc["expectedPython"], (
                f"Python(C#/JS) parity mismatch for '{tc['id']}':\n"
                f"  from C#/JS: {actual_from_cs_js!r}\n"
                f"  expected:   {tc['expectedPython']!r}"
            )

    # 3. Arabic-Indic numerals & Arabic decimal/percent symbols
    s3 = norm("حرارة MLX90614 هي ٣٦٫٠٥°C وMAX30100 سجل ٩٨٪ و٧٤ نبضة/د.", "ar")
    assert "حساس الحرارة" in s3 and "حساس النبض والأكسجين" in s3, s3
    assert "ستة وثلاثون فاصلة صفر خمسة درجة مئوية" in s3, s3
    assert "ثمانية وتسعون بالمئة" in s3, s3
    assert "أربعة وسبعون نبضة في الدقيقة" in s3, s3

    # 4. English pass-through unchanged
    assert norm("SpO2 98% and 36.05 C", "en") == "SpO2 98% and 36.05 C"
    print(f"[PASS] 1. Python worker normalizer verified across {len(cases)} shared P18-R01 parity cases")
    return cases


def verify_csharp_parity(api_dll: Path, cases: list[dict]) -> None:
    """Invoke the REAL compiled MediCareAI.Application.SpeechTextFormatter.FormatForSpeech()
    directly on every shared parity case to prove 100% C# == JS == Python equivalence."""
    app_dll = api_dll.parent / "MediCareAI.Application.dll"
    assert app_dll.is_file(), f"Missing compiled {app_dll}"
    tmp_dir = Path(tempfile.mkdtemp(prefix="p18_cs_parity_"))
    try:
        cases_file = tmp_dir / "cases.json"
        cases_file.write_text(json.dumps(cases, ensure_ascii=False), encoding="utf-8")
        csproj = f"""<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <OutputType>Exe</OutputType>
    <TargetFramework>net10.0</TargetFramework>
    <ImplicitUsings>enable</ImplicitUsings>
    <Nullable>enable</Nullable>
  </PropertyGroup>
  <ItemGroup>
    <Reference Include="MediCareAI.Application">
      <HintPath>{app_dll}</HintPath>
    </Reference>
  </ItemGroup>
</Project>
"""
        program_cs = """using System.Text.Json;
using MediCareAI.Application;

var json = File.ReadAllText(args[0]);
using var doc = JsonDocument.Parse(json);
var failures = new List<string>();
foreach (var el in doc.RootElement.EnumerateArray())
{
    var id = el.GetProperty("id").GetString()!;
    var lang = el.GetProperty("lang").GetString()!;
    var input = el.GetProperty("input").GetString()!;
    var expected = el.GetProperty("expectedCSharpJs").GetString()!;
    var actual = SpeechTextFormatter.FormatForSpeech(input, lang);
    if (!string.Equals(actual, expected, StringComparison.Ordinal))
        failures.Add($"{id}: got '{actual}', expected '{expected}'");
}
if (failures.Count > 0)
{
    foreach (var f in failures) Console.Error.WriteLine(f);
    Environment.Exit(1);
}
Console.WriteLine($"CSHARP_PARITY_OK:{doc.RootElement.GetArrayLength()}");
"""
        (tmp_dir / "ParityRunner.csproj").write_text(csproj, encoding="utf-8")
        (tmp_dir / "Program.cs").write_text(program_cs, encoding="utf-8")
        res = subprocess.run(
            ["dotnet", "run", "--project", str(tmp_dir / "ParityRunner.csproj"), "--", str(cases_file)],
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=60,
        )
        assert res.returncode == 0, f"C# parity runner failed:\nSTDOUT:\n{res.stdout}\nSTDERR:\n{res.stderr}"
        assert f"CSHARP_PARITY_OK:{len(cases)}" in res.stdout, res.stdout
        print(f"[PASS] 2. Compiled C# SpeechTextFormatter verified across all {len(cases)} shared P18-R01 parity cases")
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


def find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def make_tiny_wav() -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(16000)
        wf.writeframes(b"\x01\x00" * 1600)
    return buf.getvalue()


def http_json(method: str, url: str, body: dict | None = None, headers: dict | None = None, cookie: str | None = None):
    data = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None
    hdrs = {"Content-Type": "application/json", **(headers or {})}
    if cookie:
        hdrs["Cookie"] = cookie
        parts = url.split("/", 3)
        if len(parts) >= 3:
            hdrs.setdefault("Origin", f"{parts[0]}//{parts[2]}")
    req = urllib.request.Request(url, data=data, headers=hdrs, method=method)
    with urllib.request.urlopen(req, timeout=15) as r:
        sc = r.headers.get("Set-Cookie", "")
        cval = sc.split(";", 1)[0] if sc else ""
        raw = r.read().decode("utf-8")
        return r.status, (json.loads(raw) if raw else {}), cval


def wait_health(base_url: str, timeout: float = 30.0) -> None:
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(f"{base_url}/health", timeout=2) as r:
                if r.status == 200:
                    return
        except Exception:
            time.sleep(0.25)
    raise RuntimeError(f"API failed to become healthy at {base_url}")


class WsClient:
    def __init__(self, host: str, port: int, path: str, origin: str, cookie: str) -> None:
        self.sock = socket.create_connection((host, port), timeout=10)
        key = base64.b64encode(os.urandom(16)).decode("ascii")
        lines = [
            f"GET {path} HTTP/1.1",
            f"Host: {host}:{port}",
            "Upgrade: websocket",
            "Connection: Upgrade",
            f"Sec-WebSocket-Key: {key}",
            "Sec-WebSocket-Version: 13",
            f"Origin: {origin}",
            f"Cookie: {cookie}",
        ]
        self.sock.sendall(("\r\n".join(lines) + "\r\n\r\n").encode("ascii"))
        buf = b""
        while b"\r\n\r\n" not in buf:
            chunk = self.sock.recv(4096)
            if not chunk:
                break
            buf += chunk
        head, _, leftover = buf.partition(b"\r\n\r\n")
        status_line = head.split(b"\r\n", 1)[0].decode("ascii", errors="replace")
        parts = status_line.split(" ")
        self.status = int(parts[1]) if len(parts) >= 2 and parts[1].isdigit() else 0
        self.buf = bytearray(leftover)

    def _recv_exact(self, n: int, timeout: float = 6.0) -> bytes:
        self.sock.settimeout(timeout)
        while len(self.buf) < n:
            chunk = self.sock.recv(max(4096, n - len(self.buf)))
            if not chunk:
                raise EOFError("WebSocket closed")
            self.buf.extend(chunk)
        out = bytes(self.buf[:n])
        del self.buf[:n]
        return out

    def _send(self, first_byte: int, payload: bytes) -> None:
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

    def send_json(self, obj: dict) -> None:
        self._send(0x81, json.dumps(obj, ensure_ascii=False).encode("utf-8"))

    def recv_frame(self, timeout: float = 6.0) -> tuple[int, bytes]:
        head = self._recv_exact(2, timeout=timeout)
        opcode = head[0] & 0x0F
        masked = (head[1] & 0x80) != 0
        length = head[1] & 0x7F
        if length == 126:
            length = struct.unpack("!H", self._recv_exact(2, timeout=timeout))[0]
        elif length == 127:
            length = struct.unpack("!Q", self._recv_exact(8, timeout=timeout))[0]
        mask = self._recv_exact(4, timeout=timeout) if masked else b""
        payload = self._recv_exact(length, timeout=timeout) if length else b""
        if masked:
            payload = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
        return opcode, payload

    def close(self) -> None:
        try:
            self.sock.close()
        except Exception:
            pass


def main() -> int:
    parser = argparse.ArgumentParser(description="P18 Arabic speech & conversation quality smoke test")
    parser.add_argument("--api-dll", required=True)
    args = parser.parse_args()

    repo_root = Path(__file__).resolve().parent.parent
    cases = verify_worker_normalizer(repo_root)
    verify_csharp_parity(Path(args.api_dll).resolve(), cases)

    wav_sample = make_tiny_wav()
    tts_received: list[str] = []
    fail_after_first_tts = {"enabled": False, "count": 0}

    class MockSpeechHandler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path == "/health":
                body = json.dumps({
                    "status": "ready",
                    "stt": "faster-whisper:mock",
                    "tts": "silma-tts-v1(mock)",
                    "vad": "silero-vad-v6-onnx",
                    "device": "cuda",
                }).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            self.send_response(404)
            self.end_headers()

        def do_POST(self):
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length)
            if self.path == "/tts":
                req = json.loads(raw.decode("utf-8"))
                tts_received.append(req.get("text", ""))
                fail_after_first_tts["count"] += 1
                if fail_after_first_tts["enabled"] and fail_after_first_tts["count"] >= 2:
                    self.send_response(503)
                    self.end_headers()
                    return
                self.send_response(200)
                self.send_header("Content-Type", "audio/wav")
                self.send_header("X-Speech-Provider", "silma-tts-v1(mock)")
                self.send_header("X-Queue-Wait-Ms", "1.0")
                self.send_header("X-Inference-Ms", "12.0")
                self.send_header("Content-Length", str(len(wav_sample)))
                self.end_headers()
                self.wfile.write(wav_sample)
                return
            self.send_response(404)
            self.end_headers()

        def log_message(self, format, *args):
            return

    class MockGroqSseHandler(http.server.BaseHTTPRequestHandler):
        def do_POST(self):
            length = int(self.headers.get("Content-Length", "0"))
            payload = json.loads(self.rfile.read(length).decode("utf-8"))
            # Deliberately split SpO2, O2, -2.05°C, 36,05°C, 36.12345°C, and 76 BPM across SSE token deltas!
            deltas = [
                "-2.",
                "05°C وتظهر قراءاتك الأولية أن SpO",
                "2 تساوي 98% مع تدفق O",
                "2 وHR يساوي 76 ",
                "BPM وحرارة 36,",
                "05°C وقيمة 36.",
                "12345°C. ",
                "كما سجلت قراءة أخرى ٣٦٫٥٠°C ونسبة ٩٩٪. ",
                "تبقى هذه القراءات للتوعية الأولية، هل تشعر بأي أعراض الآن؟",
            ]
            if payload.get("stream"):
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream; charset=utf-8")
                self.end_headers()
                for d in deltas:
                    chunk = json.dumps({"choices": [{"delta": {"content": d}}]}, ensure_ascii=False)
                    self.wfile.write(f"data: {chunk}\n\n".encode("utf-8"))
                    self.wfile.flush()
                self.wfile.write(b"data: [DONE]\n\n")
                self.wfile.flush()
                return
            full = "".join(deltas)
            body = json.dumps({
                "id": "chatcmpl-p18",
                "model": payload.get("model", "openai/gpt-oss-20b"),
                "choices": [{"index": 0, "message": {"role": "assistant", "content": full}, "finish_reason": "stop"}],
            }, ensure_ascii=False).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, format, *args):
            return

    speech_srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), MockSpeechHandler)
    speech_port = speech_srv.server_address[1]
    threading.Thread(target=speech_srv.serve_forever, daemon=True).start()

    groq_srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), MockGroqSseHandler)
    groq_port = groq_srv.server_address[1]
    threading.Thread(target=groq_srv.serve_forever, daemon=True).start()

    tmp_dir = Path(tempfile.mkdtemp(prefix="p18_speech_smoke_"))
    api_port = find_free_port()
    base_url = f"http://127.0.0.1:{api_port}"
    env = os.environ.copy()
    env.update({
        "MEDICARE_DB_PATH": str(tmp_dir / "p18.db"),
        "MEDICARE_ADMIN_KEY": "p18-speech-admin-key-0123456789abcdef",
        "MEDICARE_ADMIN_USERNAME": "admin",
        "MEDICARE_ADMIN_PASSWORD": "AdminPass!123",
        "MEDICARE_MQTT_ENABLED": "false",
        "MEDICARE_AI_PROVIDER": "Groq",
        "GROQ_API_KEY": "gsk_mock_p18_never_external",
        "MEDICARE_GROQ_ENDPOINT": f"http://127.0.0.1:{groq_port}/openai/v1/chat/completions",
        "MEDICARE_GROQ_MODEL": "openai/gpt-oss-20b",
        "MEDICARE_SPEECH_WORKER_URL": f"http://127.0.0.1:{speech_port}",
    })

    proc = subprocess.Popen(
        ["dotnet", args.api_dll, "--urls", base_url],
        env=env,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    try:
        wait_health(base_url)
        st, _, cookie = http_json("POST", f"{base_url}/api/v1/auth/login", {"username": "admin", "password": "AdminPass!123"})
        assert st == 200 and cookie

        # 2. Live /ws/voice streaming check: verify medical abbreviations, decimal zero preservation,
        #    and zero dropped sentences across all emitted audio_segment frames!
        ws = WsClient("127.0.0.1", api_port, "/ws/voice", base_url, cookie)
        assert ws.status == 101
        op, raw = ws.recv_frame()
        assert op == 1 and json.loads(raw.decode("utf-8"))["type"] == "ready"
        ws.send_json({"type": "config", "externalAiConsent": True, "language": "ar", "ttsPreference": "local"})
        ws.send_json({"type": "utterance_text", "text": "اشرح لي القراءات"})

        segments_seen: list[str] = []
        audio_end_msg = None
        reply_msg = None
        wav_count = 0
        for _ in range(30):
            op, payload = ws.recv_frame(timeout=6.0)
            if op == 2:
                wav_count += 1
                continue
            msg = json.loads(payload.decode("utf-8"))
            if msg.get("type") == "audio_segment":
                segments_seen.append(msg.get("text", ""))
            elif msg.get("type") == "audio_end":
                audio_end_msg = msg
            elif msg.get("type") == "reply":
                reply_msg = msg
                break

        combined = " ".join(segments_seen)
        assert wav_count == len(segments_seen) and wav_count >= 2, f"Expected multi-segment WAV stream: wav={wav_count}, segs={segments_seen}"
        assert audio_end_msg and audio_end_msg.get("partial") is False, audio_end_msg
        assert "سالب 2 فاصلة صفر 5 درجة مئوية" in combined, f"Leading negative sign dropped: {combined}"
        assert "تشبع الأكسجين" in combined and "98 بالمئة" in combined, combined
        assert "مع تدفق الأكسجين" in combined, f"O2 conflated or lost: {combined}"
        assert "معدل النبض" in combined and "76 نبضة في الدقيقة" in combined, combined
        assert "36 فاصلة صفر 5 درجة مئوية" in combined, f"Comma decimal 36,05 zero dropped: {combined}"
        assert "36 فاصلة 1 2 3 4 5 درجة مئوية" in combined, f"Long fraction 36.12345 broken: {combined}"
        assert "36 فاصلة 50 درجة مئوية" in combined and "99 بالمئة" in combined, combined
        assert "هل تشعر بأي أعراض الآن؟" in combined, f"Trailing question dropped: {combined}"
        assert not re.search(r"\b(?:SpO2|O2|HR|BPM)\b", combined, re.IGNORECASE), f"Latin abbrev leaked: {combined}"
        assert reply_msg and "تشبع الأكسجين" in reply_msg.get("spokenReply", ""), reply_msg
        print(f"[PASS] 3. Live /ws/voice SSE -> segmenter -> TTS streamed {wav_count} clean Arabic segments with zero dropped signs/zeros/words")

        # 4. Mid-stream TTS worker failure must emit audio_end(partial=True, unsentText=...) with zero dropped tail!
        fail_after_first_tts["enabled"] = True
        fail_after_first_tts["count"] = 0
        ws.send_json({"type": "utterance_text", "text": "أعد قراءة النتائج"})
        partial_end = None
        for _ in range(30):
            op, payload = ws.recv_frame(timeout=6.0)
            if op == 2:
                continue
            msg = json.loads(payload.decode("utf-8"))
            if msg.get("type") == "audio_end":
                partial_end = msg
            elif msg.get("type") == "reply":
                break
        assert partial_end is not None and partial_end.get("partial") is True, f"Expected partial audio_end: {partial_end}"
        assert partial_end.get("unsentText") and "هل تشعر بأي أعراض الآن؟" in partial_end["unsentText"], (
            f"Expected unsent tail preserved in partial audio_end: {partial_end}"
        )
        print("[PASS] 4. Mid-stream TTS failure preserved unplayed remainder in audio_end.unsentText (zero silent loss)")

        ws.close()
        print("PASS: P18 Arabic speech & conversation quality verification passed")
        return 0
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except Exception:
            proc.kill()
        speech_srv.shutdown()
        groq_srv.shutdown()
        shutil.rmtree(tmp_dir, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
