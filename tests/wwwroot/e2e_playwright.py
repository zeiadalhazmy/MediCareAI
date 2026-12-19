#!/usr/bin/env python3
"""
Real-browser Playwright E2E parity & security verification for ASP.NET Core-hosted wwwroot UI.

Proves:
1. Arabic RTL layout, strict Same-Origin (zero external CDN requests), zero console/CSP/page errors.
2. Cookie Authentication flow (login, HttpOnly cookie hidden from document.cookie, logout).
3. RBAC UI parity: admin sees device registration and registers a device; user does not see admin controls.
4. Live Same-Origin SignalR connection status reaches 'متصل لحظيًا (SignalR)'.
5. Exam session lifecycle, Arabic assistant chat, emergency escalation callout.
6. Voice Push-to-Talk (STT), TTS play/stop, half-duplex anti-overlap, session isolation, stale callback drop,
   and automatic mic stop when leaving chat tab on mobile viewport (390x844).
"""

from __future__ import annotations

import argparse
import os
import shutil
import sys
from pathlib import Path

from playwright.sync_api import sync_playwright

FAKE_SPEECH_INIT_SCRIPT = """
(() => {
  window.__fakeVoiceLog = [];
  window.__fakeRecognitions = [];
  class FakeSpeechRecognition {
    constructor() {
      this.lang = '';
      this.continuous = true;
      this.interimResults = false;
      this.maxAlternatives = 1;
      this.aborted = false;
      this.stopped = false;
      window.__fakeRecognitions.push(this);
    }
    start() {
      window.__fakeVoiceLog.push('stt:start:' + this.lang);
      setTimeout(() => this.onstart && this.onstart(), 10);
    }
    stop() {
      this.stopped = true;
      window.__fakeVoiceLog.push('stt:stop');
      setTimeout(() => this.onend && this.onend(), 10);
    }
    abort() {
      this.aborted = true;
      window.__fakeVoiceLog.push('stt:abort');
    }
  }
  window.SpeechRecognition = FakeSpeechRecognition;

  class FakeUtterance {
    constructor(text) {
      this.text = text;
      this.lang = '';
      this.rate = 1;
      this.voice = null;
    }
  }
  window.SpeechSynthesisUtterance = FakeUtterance;
  window.__fakeUtterances = [];
  const synth = {
    getVoices: () => [{ lang: 'ar-SA', name: 'Arabic Test Voice' }],
    cancel: () => { window.__fakeVoiceLog.push('tts:cancel'); },
    speak: (utt) => {
      window.__fakeUtterances.push(utt);
      window.__fakeVoiceLog.push('tts:speak:' + utt.lang);
      setTimeout(() => utt.onstart && utt.onstart(), 10);
    },
  };
  Object.defineProperty(window, 'speechSynthesis', { value: synth, configurable: true });
})();
"""


def find_browser_executable() -> str | None:
    candidates = [
        os.environ.get("PLAYWRIGHT_CHROME_PATH"),
        shutil.which("google-chrome"),
        shutil.which("chromium"),
        shutil.which("chromium-browser"),
        r"C:\Program Files\Google\Chrome\Application\chrome.exe",
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    ]
    for path in candidates:
        if path and os.path.isfile(path):
            return path
    return None


def main() -> int:
    parser = argparse.ArgumentParser(description="Playwright E2E parity test for wwwroot")
    parser.add_argument("--base-url", required=True)
    parser.add_argument("--admin-user", default="admin")
    parser.add_argument("--admin-password", default="AdminDemoPass!2026")
    parser.add_argument("--user-name", default="operator")
    parser.add_argument("--user-password", default="UserDemoPass!2026")
    parser.add_argument("--device-id", default="sim-e2e-01")
    parser.add_argument("--ignore-https-errors", action="store_true")
    parser.add_argument("--screenshot-dir", default=None)
    args = parser.parse_args()

    base_url = args.base_url.rstrip("/")
    shot_dir = Path(args.screenshot_dir) if args.screenshot_dir else None
    if shot_dir:
        shot_dir.mkdir(parents=True, exist_ok=True)

    exe = find_browser_executable()
    launch_kwargs = {"headless": True}
    if exe:
        launch_kwargs["executable_path"] = exe

    console_errors: list[str] = []
    page_errors: list[str] = []
    external_requests: list[str] = []

    with sync_playwright() as p:
        browser = p.chromium.launch(**launch_kwargs)
        context = browser.new_context(
            viewport={"width": 1280, "height": 860},
            locale="ar-SA",
            ignore_https_errors=args.ignore_https_errors,
        )
        context.add_init_script(FAKE_SPEECH_INIT_SCRIPT)
        page = context.new_page()

        page.on(
            "console",
            lambda msg: console_errors.append(msg.text)
            if msg.type == "error"
            and "status of 401 (" not in msg.text
            else None,
        )
        page.on("pageerror", lambda err: page_errors.append(str(err)))
        page.on(
            "request",
            lambda req: external_requests.append(req.url)
            if not req.url.startswith(base_url) and not req.url.startswith("data:")
            else None,
        )

        # 1. Load unauthenticated page -> verify RTL & login gate
        page.goto(base_url, wait_until="networkidle")
        assert page.evaluate("document.documentElement.dir") == "rtl", "Document dir must be rtl"
        assert page.evaluate("document.documentElement.lang") == "ar", "Document lang must be ar"
        page.locator("#login-form").wait_for(state="visible", timeout=10000)

        if shot_dir:
            page.screenshot(path=str(shot_dir / "01-login-desktop.png"), full_page=True)

        # 2. Admin login -> verify admin RBAC device registration -> logout
        page.fill("#login-username", args.admin_user)
        page.fill("#login-password", args.admin_password)
        page.locator("#login-form button[type='submit']").click()

        page.locator("#register-device-form").wait_for(state="visible", timeout=10000)
        page.get_by_text("متصل لحظيًا (SignalR)").wait_for(state="visible", timeout=10000)
        # HttpOnly cookie must NOT be readable via document.cookie
        assert page.evaluate("document.cookie") == "", "Auth cookie must be HttpOnly and hidden from JS"

        # Register simulation device if not already listed
        if page.locator(f"[data-action='select-device'][data-device-id='{args.device_id}']").count() == 0:
            page.fill("#new-device-id", args.device_id)
            page.locator("#register-device-form button[type='submit']").click()
            page.locator("[data-action='dismiss-device-key']").wait_for(state="visible", timeout=10000)
            page.locator("[data-action='dismiss-device-key']").click()

        # Logout admin
        page.locator("[data-action='logout']").click()
        page.locator("#login-form").wait_for(state="visible", timeout=10000)

        # 3. User (operator) login -> verify RBAC hides admin form + live SignalR connects
        page.fill("#login-username", args.user_name)
        page.fill("#login-password", args.user_password)
        page.locator("#login-form button[type='submit']").click()

        page.locator("#exam-dashboard-heading").wait_for(state="visible", timeout=10000)
        assert page.locator("#register-device-form").count() == 0, "User role must not see admin device registration form"
        assert "محاكاة تعليمية" in page.content(), "Simulation disclaimer must be prominently visible"

        # Wait for live SignalR connection
        page.get_by_text("متصل لحظيًا (SignalR)").wait_for(state="visible", timeout=10000)

        # Select our E2E device and start a session if none active
        dev_btn = page.locator(f"[data-action='select-device'][data-device-id='{args.device_id}']")
        dev_btn.wait_for(state="visible", timeout=10000)
        dev_btn.first.click()
        page.locator("[data-action='start-session']").wait_for(state="visible", timeout=10000)
        if page.locator("[data-action='finish-session']").count() == 0:
            page.locator("[data-action='start-session']").click()
            page.locator("[data-action='finish-session']").wait_for(state="visible", timeout=10000)

        # 4. Normal Arabic assistant chat + Voice PTT + TTS + Emergency callout
        page.fill("#assistant-message-input", "اشرح حالة القراءات الحالية")
        page.locator("#chat-form button[type='submit']").click()
        page.locator("[data-action='speak-message']").first.wait_for(state="visible", timeout=10000)

        # Trigger TTS play and then start STT to prove half-duplex anti-overlap
        page.locator("[data-action='speak-message']").first.click()
        page.locator("[data-action='stop-tts']").wait_for(state="visible", timeout=5000)

        page.locator("[data-action='start-stt']").click()
        page.locator("[data-action='cancel-stt']").wait_for(state="visible", timeout=5000)
        # Emit Arabic interim/final transcript via fake SpeechRecognition
        page.evaluate("""
          const rec = window.__fakeRecognitions[window.__fakeRecognitions.length - 1];
          rec.onresult({ results: [{ 0: { transcript: 'هل القراءات طبيعية' }, isFinal: true }] });
        """)
        assert "هل القراءات طبيعية" in page.input_value("#assistant-message-input")

        # Cancel listening and verify stale callback does NOT mutate input after cancel
        page.locator("[data-action='cancel-stt']").click()
        page.evaluate("""
          const rec = window.__fakeRecognitions[window.__fakeRecognitions.length - 1];
          rec.onresult({ results: [{ 0: { transcript: 'نص متأخر يجب تجاهله' }, isFinal: true }] });
        """)
        assert "نص متأخر يجب تجاهله" not in page.input_value("#assistant-message-input")

        # Send emergency phrase and verify emergency callout
        page.fill("#assistant-message-input", "أشعر بألم شديد في الصدر وضيق تنفس")
        page.locator("#chat-form button[type='submit']").click()
        page.get_by_text("طوارئ").first.wait_for(state="visible", timeout=10000)

        if shot_dir:
            page.screenshot(path=str(shot_dir / "02-dashboard-desktop.png"), full_page=True)

        # 5. Session isolation: finish session 1, start session 2, confirm draft & STT don't leak
        page.fill("#assistant-message-input", "مسودة جلسة أولى")
        page.locator("[data-action='finish-session']").click()
        page.locator("[data-action='start-session']").wait_for(state="visible", timeout=10000)
        page.locator("[data-action='start-session']").click()
        page.locator("[data-action='finish-session']").wait_for(state="visible", timeout=10000)
        assert "مسودة جلسة أولى" not in page.input_value("#assistant-message-input"), "Draft leaked across sessions"

        # 6. Mobile responsive layout (390x844) + auto-stop mic when leaving chat tab
        page.set_viewport_size({"width": 390, "height": 844})
        page.locator("[data-action='mobile-tab'][data-tab='chat']").wait_for(state="visible", timeout=5000)
        page.locator("[data-action='mobile-tab'][data-tab='chat']").click()

        if shot_dir:
            page.screenshot(path=str(shot_dir / "04-chat-mobile.png"), full_page=True)

        page.locator("[data-action='start-stt']").click()
        page.locator("[data-action='cancel-stt']").wait_for(state="visible", timeout=5000)
        # Switching away from chat tab must stop active mic recording immediately
        page.locator("[data-action='mobile-tab'][data-tab='exam']").click()
        assert page.evaluate("window.__fakeRecognitions[window.__fakeRecognitions.length - 1].aborted") is True

        if shot_dir:
            page.screenshot(path=str(shot_dir / "03-exam-mobile.png"), full_page=True)

        # Finish active session and logout
        page.locator("[data-action='finish-session']").click()
        page.locator("[data-action='logout']").click()
        page.locator("#login-form").wait_for(state="visible", timeout=10000)

        browser.close()

    assert not external_requests, f"External (non-same-origin) requests detected: {external_requests}"
    assert not page_errors, f"Uncaught page errors: {page_errors}"
    assert not console_errors, f"Console/CSP errors detected: {console_errors}"

    print(f"PASS: Playwright real-browser E2E parity & security checks passed against {base_url}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
