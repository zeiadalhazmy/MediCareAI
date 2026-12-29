#!/usr/bin/env python3
"""
Real-browser Playwright E2E parity & security verification for ASP.NET Core-hosted wwwroot UI.

Proves:
1. Arabic RTL layout, strict Same-Origin (zero external CDN requests), zero console/CSP/page errors.
2. Cookie Authentication flow (login, HttpOnly cookie hidden from document.cookie, logout).
3. RBAC UI parity: admin sees device registration and registers a device; user does not see admin controls.
4. Live Same-Origin SignalR connection status reaches 'متصل لحظيًا (SignalR)' AND live ReadingReceived
   updates do NOT lose focus, caret/selection, or unsaved text in chat or device registration inputs.
5. Exam session lifecycle, Arabic assistant chat, emergency escalation callout.
6. Voice Push-to-Talk (STT) distinguishes normal Finish (accepts delayed final transcript before onend)
   vs Cancel (restores base draft and drops delayed transcripts), TTS play/stop, half-duplex anti-overlap,
   session isolation, and automatic mic stop when leaving chat tab on mobile viewport (390x844).
7. Strict authEpoch isolation across logout, user switch, and 401 expiry: late device registration keys
   and late chat replies never leak across users or trigger TTS.
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import time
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
      // Leave onend to be driven deterministically by the test (mirroring real browser delay
      // where final onresult arrives between stop() and onend()).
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

  // Deterministic in-flight fetch deferral hook (test-only) for late-response isolation tests
  const origFetch = window.fetch.bind(window);
  window.__deferredFetches = [];
  window.__deferRule = null;
  window.fetch = (input, init) => {
    const url = typeof input === 'string' ? input : input?.url || '';
    const method = (init?.method || 'GET').toUpperCase();
    if (
      window.__deferRule &&
      url.includes(window.__deferRule.urlPart) &&
      method === window.__deferRule.method
    ) {
      const rule = window.__deferRule;
      window.__deferRule = null;
      return new Promise((resolve, reject) => {
        window.__deferredFetches.push(() => {
          if (rule.rejectNetwork) {
            reject(new TypeError('Failed to fetch'));
            return;
          }
          resolve(
            new Response(JSON.stringify(rule.body), {
              status: rule.status,
              headers: { 'Content-Type': 'application/json' },
            }),
          );
        });
      });
    }
    return origFetch(input, init);
  };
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


def wait_until(page, predicate, timeout_sec: float = 10.0, message: str = "Condition timed out") -> None:
    """CSP-safe polling helper (avoids Playwright wait_for_function eval under strict script-src 'self')."""
    deadline = time.time() + timeout_sec
    while time.time() < deadline:
        if predicate():
            return
        page.wait_for_timeout(30)
    raise AssertionError(message)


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
    launch_kwargs = {"headless": True, "args": ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"]}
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
        page.goto(base_url + "/?view=management", wait_until="networkidle")
        assert page.evaluate("document.documentElement.dir") == "rtl", "Document dir must be rtl"
        assert page.evaluate("document.documentElement.lang") == "ar", "Document lang must be ar"
        page.locator("#login-form").wait_for(state="visible", timeout=10000)

        if shot_dir:
            page.screenshot(path=str(shot_dir / "01-login-desktop.png"), full_page=True)

        # 2. Admin login -> verify admin RBAC device registration + capture device key
        page.fill("#login-username", args.admin_user)
        page.fill("#login-password", args.admin_password)
        page.locator("#login-form button[type='submit']").click()

        page.locator("#register-device-form").wait_for(state="visible", timeout=10000)
        page.get_by_text("متصل لحظيًا (SignalR)").wait_for(state="visible", timeout=10000)
        assert page.evaluate("document.cookie") == "", "Auth cookie must be HttpOnly and hidden from JS"

        device_key = None
        if page.locator(f"[data-action='select-device'][data-device-id='{args.device_id}']").count() == 0:
            page.fill("#new-device-id", args.device_id)
            page.locator("#register-device-form button[type='submit']").click()
            page.locator("[data-action='dismiss-device-key']").wait_for(state="visible", timeout=10000)
            device_key = page.locator(".one-time-key").inner_text().strip()
            assert len(device_key) >= 12, "Expected non-empty one-time device key"
            page.locator("[data-action='dismiss-device-key']").click()

        # Verify P09-B1 / P09-B1-FIX-01:
        # 1) Newly registered device shows 'تسجيل مفعّل' + 'لم يتصل بعد'.
        # 2) Heartbeat switches live to 'متصل الآن' (SignalR DeviceChanged).
        # 3) Without any manual resync/reload, device automatically transitions to 'غير متصل'
        #    after deviceOnlineWindowSeconds while preserving focus/caret/text on #new-device-id.
        # 4) A new heartbeat automatically restores 'متصل الآن' without manual resync or focus loss.
        if device_key:
            sim_item = page.locator(f".device-item:has([data-device-id='{args.device_id}'])")
            assert "تسجيل مفعّل" in sim_item.inner_text()
            assert "لم يتصل بعد" in sim_item.inner_text()

            hb_resp = context.request.post(
                f"{base_url}/api/v1/simulation/devices/{args.device_id}/heartbeat",
                headers={"X-Device-Key": device_key},
            )
            assert hb_resp.status == 200, f"Heartbeat failed: {hb_resp.status}"
            sim_item.get_by_text("متصل الآن").wait_for(state="visible", timeout=10000)

            caps = context.request.get(f"{base_url}/api/v1/capabilities").json()
            online_window_sec = int(caps.get("deviceOnlineWindowSeconds") or 60)
            if online_window_sec <= 10:
                hb_input = page.locator("#new-device-id")
                hb_input.click()
                hb_input.fill("keep-focus-hb")
                page.evaluate("""
                  const el = document.getElementById('new-device-id');
                  window.__savedHbInput = el;
                  el.focus();
                  el.setSelectionRange(4, 4);
                """)
                # Wait for automatic online -> offline transition WITHOUT manual resync/reload
                sim_item.get_by_text("غير متصل").wait_for(
                    state="visible", timeout=(online_window_sec + 8) * 1000
                )
                assert "تسجيل مفعّل" in sim_item.inner_text(), "Registration validity must stay active when offline"
                hb_focus_offline = page.evaluate("""
                  () => {
                    const el = document.getElementById('new-device-id');
                    return {
                      sameNode: el === window.__savedHbInput,
                      focused: document.activeElement === el,
                      value: el.value,
                      start: el.selectionStart,
                      end: el.selectionEnd,
                    };
                  }
                """)
                assert hb_focus_offline["sameNode"] is True, f"Input node rebuilt on auto-offline: {hb_focus_offline}"
                assert hb_focus_offline["focused"] is True, f"Input lost focus on auto-offline: {hb_focus_offline}"
                assert hb_focus_offline["value"] == "keep-focus-hb", f"Input value changed: {hb_focus_offline}"
                assert hb_focus_offline["start"] == 4 and hb_focus_offline["end"] == 4, f"Caret moved: {hb_focus_offline}"

                # New heartbeat automatically transitions offline -> online without manual resync or focus loss
                hb_resp2 = context.request.post(
                    f"{base_url}/api/v1/simulation/devices/{args.device_id}/heartbeat",
                    headers={"X-Device-Key": device_key},
                )
                assert hb_resp2.status == 200, f"Second heartbeat failed: {hb_resp2.status}"
                sim_item.get_by_text("متصل الآن").wait_for(state="visible", timeout=10000)
                hb_focus_online = page.evaluate("""
                  () => {
                    const el = document.getElementById('new-device-id');
                    return {
                      sameNode: el === window.__savedHbInput,
                      focused: document.activeElement === el,
                      value: el.value,
                      start: el.selectionStart,
                      end: el.selectionEnd,
                    };
                  }
                """)
                assert hb_focus_online["sameNode"] is True and hb_focus_online["focused"] is True
                assert hb_focus_online["value"] == "keep-focus-hb"
                assert hb_focus_online["start"] == 4 and hb_focus_online["end"] == 4
                hb_input.fill("")

        # Verify Admin #new-device-id keeps focus, caret, and text during live owner-scoped SignalR ReadingReceived
        if device_key:
            adm_sess_resp = context.request.post(
                f"{base_url}/api/v1/simulation/sessions",
                headers={"Origin": base_url, "Content-Type": "application/json"},
                data=json.dumps({"deviceId": args.device_id, "scope": "full"}),
            )
            assert adm_sess_resp.status == 201, f"Admin focus-test session start failed: {adm_sess_resp.status}"
            adm_focus_sid = adm_sess_resp.json()["id"]
            page.locator("[data-action='history-view'][data-view='device']").click()
            dev_input = page.locator("#new-device-id")
            dev_input.click()
            dev_input.fill("draft-dev-99")
            page.evaluate("""
              const el = document.getElementById('new-device-id');
              window.__savedDevInput = el;
              el.focus();
              el.setSelectionRange(5, 5);
            """)
            resp = context.request.post(
                f"{base_url}/api/v1/simulation/readings",
                headers={"X-Device-Key": device_key, "Content-Type": "application/json"},
                data=json.dumps({
                    "deviceId": args.device_id,
                    "sessionId": adm_focus_sid,
                    "temperatureC": 36.6,
                    "heartRateBpm": 72,
                    "spo2Percent": 99,
                    "objectDetected": True,
                }),
            )
            assert resp.status in (200, 201), f"Reading ingest failed: {resp.status}"
            page.get_by_text("36.6 °C").first.wait_for(state="visible", timeout=10000)
            dev_check = page.evaluate("""
              () => {
                const el = document.getElementById('new-device-id');
                return {
                  sameNode: el === window.__savedDevInput,
                  focused: document.activeElement === el,
                  value: el.value,
                  start: el.selectionStart,
                  end: el.selectionEnd,
                };
              }
            """)
            assert dev_check["sameNode"] is True, "Device input node was recreated on SignalR reading"
            assert dev_check["focused"] is True, "Device input lost focus on SignalR reading"
            assert dev_check["value"] == "draft-dev-99", f"Device input text mutated: {dev_check}"
            assert dev_check["start"] == 5 and dev_check["end"] == 5, f"Device caret moved: {dev_check}"
            dev_input.fill("")
            fin_adm = context.request.post(
                f"{base_url}/api/v1/simulation/sessions/{adm_focus_sid}/finish",
                headers={"Origin": base_url},
            )
            assert fin_adm.status == 200

        # 3. Late device registration key isolation across Logout -> User switch (R03-FIX-01)
        page.evaluate("""
          window.__deferRule = {
            method: 'POST',
            urlPart: '/api/v1/devices',
            status: 201,
            body: { deviceId: 'leaked-dev-99', deviceKey: 'SECRET-LEAK-KEY-999' },
          };
        """)
        page.fill("#new-device-id", "leaked-dev-99")
        page.locator("#register-device-form button[type='submit']").click()
        wait_until(
            page,
            lambda: page.evaluate("() => window.__deferredFetches.length === 1"),
            5.0,
            "Expected deferred in-flight request",
        )

        page.locator("[data-action='logout']").click()
        page.locator("#login-form").wait_for(state="visible", timeout=10000)
        wait_until(
            page,
            lambda: page.evaluate("() => !document.getElementById('login-submit-btn')?.disabled"),
            10.0,
            "Expected login button to re-enable after logout",
        )

        # Login as User (operator), then release the late 201 admin response containing a secret key
        page.fill("#login-username", args.user_name)
        page.fill("#login-password", args.user_password)
        page.locator("#login-form button[type='submit']").click()

        page.locator("#exam-dashboard-heading").wait_for(state="visible", timeout=10000)
        page.get_by_text("متصل لحظيًا (SignalR)").wait_for(state="visible", timeout=10000)

        page.evaluate("window.__deferredFetches.shift()()")
        page.wait_for_timeout(200)

        html_after_switch = page.content()
        assert "SECRET-LEAK-KEY-999" not in html_after_switch, "Late admin device key leaked after logout/switch!"
        assert "leaked-dev-99" not in html_after_switch, "Late admin device leaked into user session!"
        assert page.locator("#register-device-form").count() == 0, "User role must not see admin device registration form"
        assert "محاكاة تعليمية" in html_after_switch, "Simulation disclaimer must be prominently visible"

        # 4. Select device, start active session, and verify chat input focus/caret/text survive live SignalR readings
        dev_btn = page.locator(f"[data-action='select-device'][data-device-id='{args.device_id}']")
        dev_btn.wait_for(state="visible", timeout=10000)
        dev_btn.first.click()
        page.locator("[data-action='start-session']").wait_for(state="visible", timeout=10000)
        if page.locator("[data-action='finish-session']").count() == 0:
            page.locator("[data-action='start-session']").click()
            page.locator("[data-action='finish-session']").wait_for(state="visible", timeout=10000)

        if device_key:
            active_session_id = page.locator("[data-action='select-session']").first.get_attribute("data-session-id")
            assert active_session_id, "Expected active session id in history panel"
            chat_input = page.locator("#assistant-message-input")
            chat_input.click()
            chat_input.fill("نص تجريبي أثناء البث اللحظي")
            page.evaluate("""
              const el = document.getElementById('assistant-message-input');
              window.__savedChatInput = el;
              el.focus();
              el.setSelectionRange(9, 9);
            """)
            resp2 = context.request.post(
                f"{base_url}/api/v1/simulation/readings",
                headers={"X-Device-Key": device_key, "Content-Type": "application/json"},
                data=json.dumps({
                    "deviceId": args.device_id,
                    "sessionId": active_session_id,
                    "temperatureC": 37.4,
                    "heartRateBpm": 84,
                    "spo2Percent": 98,
                    "objectDetected": True,
                }),
            )
            assert resp2.status in (200, 201), f"Session reading ingest failed: {resp2.status}"
            page.get_by_text("37.4 °C").first.wait_for(state="visible", timeout=10000)
            page.get_by_text("84 نبضة/دقيقة").first.wait_for(state="visible", timeout=10000)

            chat_check = page.evaluate("""
              () => {
                const el = document.getElementById('assistant-message-input');
                return {
                  sameNode: el === window.__savedChatInput,
                  focused: document.activeElement === el,
                  value: el.value,
                  start: el.selectionStart,
                  end: el.selectionEnd,
                };
              }
            """)
            assert chat_check["sameNode"] is True, "Chat textarea node was recreated on SignalR reading"
            assert chat_check["focused"] is True, "Chat textarea lost focus on SignalR reading"
            assert chat_check["value"] == "نص تجريبي أثناء البث اللحظي", f"Chat text mutated: {chat_check}"
            assert chat_check["start"] == 9 and chat_check["end"] == 9, f"Chat caret moved: {chat_check}"

        # 5. Voice PTT: Cancel STT vs Normal Finish STT (R03-FIX-01)
        # 5a. Cancel restores base draft and drops late final callback
        page.fill("#assistant-message-input", "ملاحظة:")
        page.locator("[data-action='start-stt']").click()
        page.locator("[data-action='cancel-stt']").wait_for(state="visible", timeout=5000)
        page.evaluate("""
          const rec = window.__fakeRecognitions[window.__fakeRecognitions.length - 1];
          rec.onresult({ results: [{ 0: { transcript: 'نص مؤقت سيتم إلغاؤه' }, isFinal: false }] });
        """)
        assert "نص مؤقت سيتم إلغاؤه" in page.input_value("#assistant-message-input")
        page.locator("[data-action='cancel-stt']").click()
        assert page.input_value("#assistant-message-input") == "ملاحظة:", "Cancel STT must restore base draft"
        page.evaluate("""
          const rec = window.__fakeRecognitions[window.__fakeRecognitions.length - 1];
          rec.onresult({ results: [{ 0: { transcript: 'نص متأخر بعد الإلغاء' }, isFinal: true }] });
          rec.onend && rec.onend();
        """)
        assert "نص متأخر بعد الإلغاء" not in page.input_value("#assistant-message-input")

        # 5b. Normal Finish (finish-stt) calls stop() and ACCEPTS delayed final transcript before onend
        page.locator("[data-action='start-stt']").click()
        page.locator("[data-action='finish-stt']").first.wait_for(state="visible", timeout=5000)
        page.evaluate("""
          const rec = window.__fakeRecognitions[window.__fakeRecognitions.length - 1];
          rec.onresult({ results: [{ 0: { transcript: 'حرارة' }, isFinal: false }] });
        """)
        page.locator(".alert-listening [data-action='finish-stt']").click()
        assert page.evaluate("window.__fakeRecognitions[window.__fakeRecognitions.length - 1].stopped") is True
        assert page.evaluate("window.__fakeRecognitions[window.__fakeRecognitions.length - 1].aborted") is False
        # Emit delayed final transcript after stop() and then onend()
        page.evaluate("""
          const rec = window.__fakeRecognitions[window.__fakeRecognitions.length - 1];
          rec.onresult({ results: [{ 0: { transcript: 'حرارة مرتفعة قليلًا' }, isFinal: true }] });
          rec.onend && rec.onend();
        """)
        page.locator(".alert-listening").wait_for(state="hidden", timeout=5000)
        assert page.input_value("#assistant-message-input") == "ملاحظة: حرارة مرتفعة قليلًا", (
            f"Normal finish STT must accept delayed final transcript, got: {page.input_value('#assistant-message-input')!r}"
        )

        # 6. Normal Arabic chat + TTS play/stop + half-duplex anti-overlap + Emergency callout
        page.fill("#assistant-message-input", "اشرح حالة القراءات الحالية")
        page.locator("#chat-form button[type='submit']").click()
        page.locator("[data-action='speak-message']").first.wait_for(state="visible", timeout=10000)

        page.locator("[data-action='speak-message']").first.click()
        page.locator("[data-action='stop-tts']").wait_for(state="visible", timeout=5000)

        page.locator("[data-action='start-stt']").click()
        page.locator("[data-action='cancel-stt']").wait_for(state="visible", timeout=5000)
        page.locator("[data-action='cancel-stt']").click()

        # Send additional turns so chat thread overflows max-height (390px), then verify latest emergency
        # reply auto-scrolls into view WITHOUT stealing focus from #assistant-message-input (R04).
        for follow_up in ("هل نسبة الأكسجين مستقرة؟", "ما دلالة معدل النبض الحالي؟"):
            page.fill("#assistant-message-input", follow_up)
            page.locator("#chat-form button[type='submit']").click()
            wait_until(
                page,
                lambda: page.evaluate("() => document.getElementById('assistant-message-input')?.value === ''"),
                10.0,
                "Expected chat input to clear after sending follow-up",
            )

        page.locator("#assistant-message-input").focus()
        page.fill("#assistant-message-input", "أشعر بألم شديد في الصدر وضيق تنفس")
        page.locator("#assistant-message-input").focus()
        page.evaluate("document.getElementById('chat-form').requestSubmit()")
        page.locator(".chat-bubble-emergency").first.wait_for(state="visible", timeout=10000)
        scroll_check = page.evaluate("""
          () => {
            const thread = document.getElementById('slot-chat-thread');
            const em = thread?.querySelector('.chat-bubble-emergency:last-of-type');
            const threadRect = thread?.getBoundingClientRect();
            const emRect = em?.getBoundingClientRect();
            return {
              focusedId: document.activeElement?.id || null,
              scrollTop: thread?.scrollTop ?? 0,
              scrollHeight: thread?.scrollHeight ?? 0,
              clientHeight: thread?.clientHeight ?? 0,
              emVisibleInThread: Boolean(threadRect && emRect && emRect.bottom <= threadRect.bottom + 4 && emRect.top >= threadRect.top - 4),
            };
          }
        """)
        assert scroll_check["focusedId"] == "assistant-message-input", f"Chat scroll/reply stole focus: {scroll_check}"
        assert scroll_check["scrollHeight"] > scroll_check["clientHeight"], f"Expected overflowing chat thread: {scroll_check}"
        assert scroll_check["emVisibleInThread"] is True, f"Latest emergency reply not scrolled into view: {scroll_check}"

        if shot_dir:
            page.screenshot(path=str(shot_dir / "02-dashboard-desktop.png"), full_page=True)

        # 7. Session isolation: finish session 1, start session 2, confirm draft doesn't leak
        page.fill("#assistant-message-input", "مسودة جلسة أولى")
        page.locator("[data-action='finish-session']").click()
        page.locator("[data-action='start-session']").wait_for(state="visible", timeout=10000)
        page.locator("[data-action='start-session']").click()
        page.locator("[data-action='finish-session']").wait_for(state="visible", timeout=10000)
        assert "مسودة جلسة أولى" not in page.input_value("#assistant-message-input"), "Draft leaked across sessions"

        # 8. Mobile responsive layout (390x844) + auto-stop mic when leaving chat tab
        page.set_viewport_size({"width": 390, "height": 844})
        page.locator("[data-action='mobile-tab'][data-tab='chat']").wait_for(state="visible", timeout=5000)
        page.locator("[data-action='mobile-tab'][data-tab='chat']").click()

        if shot_dir:
            page.screenshot(path=str(shot_dir / "04-chat-mobile.png"), full_page=True)

        page.locator("[data-action='start-stt']").click()
        page.locator("[data-action='cancel-stt']").wait_for(state="visible", timeout=5000)
        page.locator("[data-action='mobile-tab'][data-tab='exam']").click()
        assert page.evaluate("window.__fakeRecognitions[window.__fakeRecognitions.length - 1].aborted") is True

        if shot_dir:
            page.screenshot(path=str(shot_dir / "03-exam-mobile.png"), full_page=True)

        # 9. Late chat reply isolation across Logout -> User switch (R03-FIX-01)
        page.set_viewport_size({"width": 1280, "height": 860})
        page.locator("#auto-speak-toggle").check()
        utterances_before = page.evaluate("window.__fakeUtterances.length")

        page.evaluate(
            """(devId) => {
              window.__deferRule = {
                method: 'POST',
                urlPart: '/api/v1/assistant/chat',
                status: 200,
                body: {
                  replyId: 'late-reply-999',
                  sessionId: 'late-session',
                  deviceId: devId,
                  language: 'ar',
                  reply: 'رد متأخر من مستخدم سابق لا يجوز ظهوره',
                  provider: 'fake',
                  providerStatus: 'ok',
                  simulation: true,
                  createdAtUtc: '2026-12-19T12:00:00Z',
                  safetyFlags: [],
                  persisted: false,
                },
              };
            }""",
            args.device_id,
        )
        page.fill("#assistant-message-input", "رسالة قبل الخروج مباشرة")
        page.locator("#chat-form button[type='submit']").click()
        wait_until(
            page,
            lambda: page.evaluate("() => window.__deferredFetches.length === 1"),
            5.0,
            "Expected deferred in-flight request",
        )

        page.locator("[data-action='logout']").click()
        page.locator("#login-form").wait_for(state="visible", timeout=10000)
        wait_until(
            page,
            lambda: page.evaluate("() => !document.getElementById('login-submit-btn')?.disabled"),
            10.0,
            "Expected login button to re-enable after logout",
        )

        # Login as admin, then release the late chat reply from prior user
        page.fill("#login-username", args.admin_user)
        page.fill("#login-password", args.admin_password)
        page.locator("#login-form button[type='submit']").click()
        page.locator("#register-device-form").wait_for(state="visible", timeout=10000)

        page.evaluate("window.__deferredFetches.shift()()")
        page.wait_for_timeout(200)
        assert "رد متأخر من مستخدم سابق لا يجوز ظهوره" not in page.content(), "Late chat reply leaked after logout/switch!"
        assert page.evaluate("window.__fakeUtterances.length") == utterances_before, "Late chat reply triggered TTS after logout!"

        # P23 Track A: Admin MUST NOT see or finish operator's active personal session.
        assert page.locator("[data-action='finish-session']").count() == 0, (
            "P23 Track A violation: admin UI must not expose another user's active session"
        )
        # Finish operator's own active session via operator's own authorized context so the shared device is free.
        op_cleanup = browser.new_context(ignore_https_errors=args.ignore_https_errors)
        try:
            op_login = op_cleanup.request.post(
                f"{base_url}/api/v1/auth/login",
                data={"username": args.user_name, "password": args.user_password},
                headers={"Origin": base_url},
            )
            assert op_login.status == 200
            op_sess_resp = op_cleanup.request.get(
                f"{base_url}/api/v1/simulation/sessions?deviceId={args.device_id}"
            )
            assert op_sess_resp.status == 200
            op_sessions = op_sess_resp.json()
            for s in op_sessions:
                if s.get("status") == "active":
                    fin = op_cleanup.request.post(
                        f"{base_url}/api/v1/simulation/sessions/{s['id']}/finish",
                        headers={"Origin": base_url},
                    )
                    assert fin.status == 200
            op_cleanup.request.post(f"{base_url}/api/v1/auth/logout", headers={"Origin": base_url})
        finally:
            op_cleanup.close()

        # 9b. Independent Voice Assistant (P12-02): dedicated panel, one-time greeting, separate history,
        #     speech-clean TTS, auto-resume listening, and confirmed exam voice command
        page.set_viewport_size({"width": 1440, "height": 900})
        page.locator("#voice-assistant-card").wait_for(state="visible", timeout=10000)

        # Explicitly wait for args.device_id to load, select it, and wait for its context to hydrate
        dev_btn = page.locator(f"[data-action='select-device'][data-device-id='{args.device_id}']")
        dev_btn.wait_for(state="visible", timeout=10000)
        dev_btn.first.click()
        wait_until(
            page,
            lambda: (
                args.device_id in page.locator("#slot-voice-assistant-header").inner_text()
                and (
                    page.locator("[data-action='finish-session']").count() > 0
                    or page.locator("[data-action='start-session']:not([disabled])").count() > 0
                )
            ),
            10.0,
            f"Expected device {args.device_id} context and session controls to become ready",
        )
        if page.locator("[data-action='start-session']:not([disabled])").count() > 0:
            page.locator("[data-action='start-session']").click()
            page.locator("[data-action='finish-session']").wait_for(state="visible", timeout=10000)

        if device_key:
            hb_voice = context.request.post(
                f"{base_url}/api/v1/simulation/devices/{args.device_id}/heartbeat",
                headers={"X-Device-Key": device_key},
            )
            assert hb_voice.status == 200
            sim_item = page.locator(f".device-item:has([data-device-id='{args.device_id}'])")
            sim_item.get_by_text("متصل الآن").wait_for(state="visible", timeout=10000)

        def finish_all_fake_tts_chunks():
            page.evaluate("""
              (() => {
                for (let i = 0; i < 12; i++) {
                  const u = window.__fakeUtterances[window.__fakeUtterances.length - 1];
                  if (!u || u.__done) break;
                  u.__done = true;
                  u.onend?.();
                }
              })()
            """)

        page.evaluate("sessionStorage.clear()")
        utt_before_voice = page.evaluate("window.__fakeUtterances.length")
        page.locator("#voice-activate-btn").click()
        wait_until(
            page,
            lambda: page.evaluate(f"window.__fakeUtterances.length > {utt_before_voice}"),
            5.0,
            "Expected automatic one-time greeting when activating Voice Assistant with online device",
        )
        greeting_text = page.evaluate("window.__fakeUtterances[window.__fakeUtterances.length - 1].text")
        assert "**" not in greeting_text and "|" not in greeting_text
        utt_after_greeting = page.evaluate("window.__fakeUtterances.length")

        # Complete greeting TTS -> auto-resumes listening after echo guard
        recs_before_resume = page.evaluate("window.__fakeRecognitions.length")
        finish_all_fake_tts_chunks()
        try:
            wait_until(
                page,
                lambda: page.evaluate(f"window.__fakeRecognitions.length > {recs_before_resume}"),
                5.0,
                "Expected Voice Assistant to auto-resume listening after greeting finishes",
            )
        except AssertionError as exc:
            diag = page.evaluate(
                "() => ({ status: document.getElementById('voice-assistant-status-pill')?.innerText, uttCount: window.__fakeUtterances.length, recCount: window.__fakeRecognitions.length, log: window.__fakeVoiceLog.slice(-10) })"
            )
            raise AssertionError(f"{exc}; diag={diag}") from exc

        # Repeated heartbeat while continuously online must NOT re-greet
        if device_key:
            hb_voice2 = context.request.post(
                f"{base_url}/api/v1/simulation/devices/{args.device_id}/heartbeat",
                headers={"X-Device-Key": device_key},
            )
            assert hb_voice2.status == 200
            page.wait_for_timeout(200)
            assert page.evaluate("window.__fakeUtterances.length") == utt_after_greeting, (
                "Voice Assistant must not re-greet on subsequent heartbeats!"
            )

        # Speak a voice question -> stored ONLY in voice channel history, NOT text chat history
        utt_before_reply = page.evaluate("window.__fakeUtterances.length")
        page.evaluate("""
          (() => {
            const rec = window.__fakeRecognitions[window.__fakeRecognitions.length - 1];
            rec.onresult({
              results: [{ isFinal: true, 0: { transcript: 'سؤال صوتي مستقل عن القراءة' } }]
            });
          })()
        """)
        wait_until(
            page,
            lambda: "سؤال صوتي مستقل عن القراءة" in page.locator("#slot-voice-assistant-thread").inner_text(),
            10.0,
            "Expected voice turn to appear in independent Voice Assistant thread",
        )
        assert "سؤال صوتي مستقل عن القراءة" not in page.locator("#slot-chat-thread").inner_text(), (
            "Voice Assistant message leaked into Text Chat history!"
        )
        wait_until(
            page,
            lambda: page.evaluate(f"window.__fakeUtterances.length > {utt_before_reply}"),
            5.0,
            "Expected Voice Assistant reply to trigger TTS",
        )

        # Complete all reply TTS chunks -> auto-resumes listening -> issue voice command 'أنهِ الفحص' -> confirm
        recs_before_cmd = page.evaluate("window.__fakeRecognitions.length")
        finish_all_fake_tts_chunks()
        wait_until(
            page,
            lambda: page.evaluate(f"window.__fakeRecognitions.length > {recs_before_cmd}"),
            5.0,
            "Expected Voice Assistant to auto-resume listening after voice reply",
        )
        page.evaluate("""
          (() => {
            const rec = window.__fakeRecognitions[window.__fakeRecognitions.length - 1];
            rec.onresult({
              results: [{ isFinal: true, 0: { transcript: 'أنهِ الفحص' } }]
            });
          })()
        """)
        wait_until(
            page,
            lambda: "تأكيد أمر صوتي" in page.locator("#slot-voice-assistant-alerts").inner_text(),
            5.0,
            "Expected explicit confirmation prompt before finishing exam via voice command",
        )
        # Session must still be active until confirmed
        assert page.locator("[data-action='finish-session']").count() == 1
        page.locator("[data-action='voice-confirm-yes']").click()
        page.locator("[data-action='finish-session']").wait_for(state="detached", timeout=10000)
        page.locator("[data-action='start-session']").wait_for(state="visible", timeout=10000)

        # Deactivate Voice Assistant cleanly before testing logout
        page.locator("#voice-activate-btn").click()
        wait_until(
            page,
            lambda: "غير مفعّل" in page.locator("#voice-assistant-status-pill").inner_text(),
            5.0,
            "Expected Voice Assistant to return to inactive state",
        )

        if page.locator("[data-action='finish-session']").count() > 0:
            page.locator("[data-action='finish-session']").click()
            page.locator("[data-action='start-session']").wait_for(state="visible", timeout=10000)

        # 10. Logout overlap guard + network failure message (R04)
        page.evaluate("""
          window.__deferRule = {
            method: 'POST',
            urlPart: '/api/v1/auth/logout',
            rejectNetwork: true,
          };
        """)
        page.locator("[data-action='logout']").click()
        page.locator("#login-form").wait_for(state="visible", timeout=10000)
        wait_until(
            page,
            lambda: page.evaluate("() => window.__deferredFetches.length === 1"),
            5.0,
            "Expected deferred POST /api/v1/auth/logout",
        )
        assert page.locator("#login-submit-btn").is_disabled() is True, "Login must be blocked while logout is in-flight"
        assert "جارٍ إنهاء الجلسة السابقة" in page.locator("#login-submit-btn").inner_text()

        # Release the network failure on logout -> clear Arabic warning appears and login re-enables
        page.evaluate("window.__deferredFetches.shift()()")
        wait_until(
            page,
            lambda: page.evaluate("() => !document.getElementById('login-submit-btn')?.disabled"),
            5.0,
            "Expected login button to re-enable after failed logout",
        )
        assert "تعذر إبلاغ الخادم بإنهاء الجلسة" in page.content(), "Expected Arabic warning when logout fails due to network"

        # Log back in as admin to test 401 auth expiry
        page.fill("#login-username", args.admin_user)
        page.fill("#login-password", args.admin_password)
        page.locator("#login-form button[type='submit']").click()
        page.locator("#register-device-form").wait_for(state="visible", timeout=10000)

        # 11. Auth expiry (401) mid-session clears sensitive state & returns to login gate (R03-FIX-01)
        def expired_401_route(route):
            route.fulfill(status=401, content_type="application/json", body='{"error":"Session expired"}')

        page.route("**/api/v1/devices", expired_401_route)
        page.locator("[data-action='resync']").click()
        page.locator("#login-form").wait_for(state="visible", timeout=10000)
        assert "انتهت صلاحية جلسة المصادقة" in page.content(), "Expected session-expired Arabic message on 401"
        page.unroute("**/api/v1/devices", expired_401_route)

        # Default patient product is the actual authenticated app, not the design prototype.
        product = browser.new_context(viewport={"width": 1280, "height": 860},
                                      ignore_https_errors=args.ignore_https_errors)
        product.add_init_script(FAKE_SPEECH_INIT_SCRIPT)
        product.add_init_script("Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {value: () => Promise.reject(new Error('test microphone'))})")
        view = product.new_page()
        view.on("pageerror", lambda err: page_errors.append(str(err)))
        view.on("request", lambda req: external_requests.append(req.url)
                if not req.url.startswith(base_url) and not req.url.startswith("data:") else None)
        view.goto(base_url, wait_until="networkidle")
        if shot_dir:
            view.screenshot(path=str(shot_dir / "p15-login-desktop.png"))
        view.fill("#login-username", args.admin_user)
        view.fill("#login-password", args.admin_password)
        view.locator("#login-form button[type='submit']").click()
        view.locator("#product-avatar").wait_for(state="visible", timeout=15000)
        view.locator("#product-avatar[data-renderer]").wait_for(state="visible", timeout=20000)
        wait_until(
            view,
            lambda: view.locator("#product-avatar").get_attribute("data-model-source") == "glb",
            15.0,
            "Expected self-hosted Yaraani GLB character to load (data-model-source='glb')",
        )
        assert "يرعاني" in view.title(), f"Expected Yaraani title, got: {view.title()}"
        assert "يرعاني" in view.content() and "نرعاك بين أهلك" in view.content(), "Expected Yaraani identity & slogan in product UI"
        assert view.locator("#panel-slot-voice").is_visible()
        assert not view.locator("#panel-slot-exam").is_visible()
        renderer = view.locator("#product-avatar").get_attribute("data-renderer")
        assert renderer == "webgl", "Product must render the articulated WebGL robot in Chromium"
        assert view.locator("#product-avatar canvas").count() == 1
        # P17: Verify exact opening greeting appears once on login/open and capture greeting screenshot
        wait_until(
            view,
            lambda: view.evaluate("() => window.__fakeUtterances.some(u => (u.text || '').includes('هل ترغب في إجراء فحص صحي'))"),
            8.0,
            "Expected P17 automatic opening greeting on Robot screen",
        )
        assert "هل ترغب في إجراء فحص صحي" in view.locator("#product-spoken-caption").inner_text()
        if shot_dir:
            view.screenshot(path=str(shot_dir / "p17-greeting-desktop.png"))
        # P15 / P15-B: Verify real WebGL GLB performance stats and zero horizontal overflow on desktop
        view.wait_for_timeout(200)
        stats_active = view.evaluate("() => window.__yaraaniRobotStats?.() ?? null")
        assert stats_active and stats_active["framesRendered"] >= 1, f"Expected WebGL frames rendered: {stats_active}"
        assert stats_active.get("modelSource") == "glb", f"Expected modelSource='glb', got: {stats_active}"
        print(f"P15-B WebGL GLB stats (desktop active): {stats_active}")
        assert view.evaluate("() => document.documentElement.scrollWidth <= window.innerWidth + 1"), "Desktop Robot horizontal overflow"

        view.locator("[data-tab='home']").click()
        view.locator(".product-home").wait_for(state="visible")
        # P15: Switching away from Robot tab MUST pause WebGL RAF loop (zero background rendering!)
        stats_hidden = view.evaluate("() => window.__yaraaniRobotStats?.() ?? null")
        assert stats_hidden and stats_hidden["active"] is False, f"WebGL loop must pause when Robot tab hidden: {stats_hidden}"
        assert view.evaluate("() => document.documentElement.scrollWidth <= window.innerWidth + 1"), "Desktop Home horizontal overflow"
        if shot_dir:
            view.screenshot(path=str(shot_dir / "p15-home-desktop.png"))

        view.locator(".product-service[data-tab='exam']").click()
        view.locator("#panel-slot-exam").wait_for(state="visible")
        if shot_dir:
            view.screenshot(path=str(shot_dir / "p15-exam-desktop.png"))

        view.locator(".product-nav-chat").click()
        view.locator("#panel-slot-chat").wait_for(state="visible")
        if shot_dir:
            view.screenshot(path=str(shot_dir / "p15-chat-desktop.png"))

        view.locator(".product-nav-voice").click()
        view.locator("#product-avatar").wait_for(state="visible")
        # P13-08D: Robot screen auto-activates & auto-greets without manual activation click.
        wait_until(view, lambda: view.evaluate("window.__fakeUtterances.length + window.__fakeRecognitions.length > 0"))
        if view.locator("#voice-stop-btn").is_enabled():
            view.locator("#voice-stop-btn").click()
        wait_until(view, lambda: view.evaluate("window.__fakeRecognitions.length > 0"))
        with view.expect_response(lambda r: "/api/v1/assistant/voice" in r.url and r.request.method == "POST") as voice_response:
            view.evaluate("""window.__fakeRecognitions.at(-1).onresult({
              results: [{0: {transcript: 'ألم شديد في الصدر'}, isFinal: true}]
            })""")
        assert voice_response.value.status == 200
        assert voice_response.value.json()["persisted"] is False
        assert voice_response.value.json()["provider"] == "policy"
        # P15: Emergency reply must drive the robot state machine into 'emergency'
        wait_until(view, lambda: view.locator("#product-avatar").get_attribute("data-robot-state") == "emergency")
        # Explicit Stop must pause voice and NOT auto-restart when navigating away and back.
        view.locator("#voice-activate-btn").click()
        assert "ابدأ المحادثة" in view.locator("#voice-activate-btn").inner_text()
        view.locator("[data-tab='home']").click()
        view.locator(".product-home").wait_for(state="visible")
        view.locator(".product-nav-voice").click()
        view.locator("#product-avatar").wait_for(state="visible")
        assert "ابدأ المحادثة" in view.locator("#voice-activate-btn").inner_text()
        # P13-08C: Verify clean zero-scroll Robot layout on desktop (1280x860) and optional caption toggle
        desktop_overflow = view.evaluate("() => document.documentElement.scrollHeight - document.documentElement.clientHeight")
        assert desktop_overflow <= 12, f"Expected zero-scroll desktop Robot layout, got overflow={desktop_overflow}px"
        view.locator("#product-caption-toggle").click()
        assert view.locator("#product-spoken-caption").is_hidden()
        view.locator("#product-caption-toggle").click()
        assert view.locator("#product-spoken-caption").is_visible()
        if shot_dir:
            view.screenshot(path=str(shot_dir / "p13-robot-product-desktop.png"))
        # P15: Verify reduced-motion accessibility deterministically stops continuous RAF loop (zero extra frames)
        view.emulate_media(reduced_motion="reduce")
        wait_until(
            view,
            lambda: view.evaluate("() => { const s = window.__yaraaniRobotStats?.(); return Boolean(s && s.reducedMotion === true && s.active === false); }"),
            5.0,
            "Reduced-motion must stop continuous WebGL RAF loop",
        )
        frozen_frames = view.evaluate("() => window.__yaraaniRobotStats?.()?.framesRendered ?? -1")
        view.wait_for_timeout(300)
        stats_after_freeze = view.evaluate("() => window.__yaraaniRobotStats?.() ?? null")
        assert stats_after_freeze and stats_after_freeze["active"] is False and stats_after_freeze["framesRendered"] == frozen_frames, (
            f"Continuous WebGL RAF loop must remain halted under reduced-motion: before={frozen_frames}, after={stats_after_freeze}"
        )
        view.emulate_media(reduced_motion="no-preference")
        wait_until(
            view,
            lambda: view.evaluate("() => { const s = window.__yaraaniRobotStats?.(); return Boolean(s && s.reducedMotion === false && s.active === true); }"),
            5.0,
            "Disabling reduced-motion must resume continuous WebGL RAF loop cleanly",
        )

        # P16: Verify automatic microphone suspension during active measurement + UI safety escape controls
        if device_key:
            # Ensure args.device_id is selected (earlier CI smoke tests may have registered alphabetically earlier devices)
            view.locator(".product-nav-devices").click()
            adv_details = view.locator(".settings-advanced-details")
            adv_details.wait_for(state="visible", timeout=10000)
            if adv_details.get_attribute("open") is None:
                adv_details.locator("summary").click()
            p16_dev_btn = view.locator(f"[data-action='select-device'][data-device-id='{args.device_id}']")
            p16_dev_btn.wait_for(state="visible", timeout=10000)
            p16_dev_btn.first.click()
            view.locator(".product-nav-voice").click()
            view.locator("#product-avatar").wait_for(state="visible", timeout=10000)

            hb_p16 = product.request.post(
                f"{base_url}/api/v1/simulation/devices/{args.device_id}/heartbeat",
                headers={"X-Device-Key": device_key},
            )
            assert hb_p16.status == 200
            start_btn = view.locator("#product-exam-links [data-action='start-session']")
            wait_until(view, lambda: start_btn.count() > 0 and not start_btn.first.is_disabled(), 10.0, "Expected enabled start-session button on Robot screen")
            start_btn.first.click()
            view.locator("#product-exam-links [data-action='cancel-session']").wait_for(state="visible", timeout=10000)
            view.locator("#product-exam-links [data-action='trigger-emergency-help']").wait_for(state="visible", timeout=10000)

            hb_sess = product.request.post(
                f"{base_url}/api/v1/simulation/devices/{args.device_id}/heartbeat",
                headers={"X-Device-Key": device_key},
            ).json()
            p16_sid = (hb_sess.get("activeSession") or {}).get("id")
            assert p16_sid, f"Expected active session id in P16 E2E: {hb_sess}"

            # Send 2 distinct fresh presence observations -> enters Step 2 (temperature acquisition -> mic suspended)
            for idx in range(2):
                r_p16 = product.request.post(
                    f"{base_url}/api/v1/simulation/readings",
                    headers={"X-Device-Key": device_key, "Content-Type": "application/json"},
                    data=json.dumps({
                        "deviceId": args.device_id,
                        "sessionId": p16_sid,
                        "measurementId": f"p16-e2e-pres-{idx}",
                        "objectDetected": True,
                    }),
                )
                assert r_p16.status in (200, 201)
                view.wait_for_timeout(350)

            wait_until(
                view,
                lambda: "الاستماع متوقف مؤقتًا أثناء القياس" in view.locator("#product-voice-state").inner_text(),
                10.0,
                "Expected automatic microphone suspension indicator during measurement acquisition",
            )
            assert "جارٍ القياس، يرجى الثبات." in view.locator("#product-guided-progress").inner_text()
            if shot_dir:
                view.screenshot(path=str(shot_dir / "p16-exam-suspended-desktop.png"))

            # Verify emergency escape button works immediately during suspended measurement,
            # halts automatic exam progression even if fresh readings arrive, and exposes explicit safe exit
            view.locator("#product-exam-links [data-action='trigger-emergency-help']").click()
            wait_until(view, lambda: view.locator("#product-avatar").get_attribute("data-robot-state") == "emergency", 5.0)
            assert "تنبيه سلامة فوري" in view.locator("#product-spoken-caption").inner_text()
            view.locator("#product-exam-links [data-action='clear-emergency-state']").wait_for(state="visible", timeout=5000)
            # Send 2 temperature readings while in emergency -> must NOT auto-advance or hide emergency state!
            for idx, tv in enumerate([36.5, 36.6]):
                product.request.post(
                    f"{base_url}/api/v1/simulation/readings",
                    headers={"X-Device-Key": device_key, "Content-Type": "application/json"},
                    data=json.dumps({
                        "deviceId": args.device_id,
                        "sessionId": p16_sid,
                        "measurementId": f"p17r01-em-freeze-{idx}",
                        "objectDetected": True,
                        "temperatureC": tv,
                    }),
                )
            view.wait_for_timeout(250)
            assert view.locator("#product-avatar").get_attribute("data-robot-state") == "emergency", (
                "Readings during emergency state must NOT override emergency or advance exam automatically!"
            )

            # Cancel examination cleanly via UI escape button (also exits emergency safely)
            view.locator("#product-exam-links [data-action='cancel-session']").click()
            view.locator("#product-exam-links [data-action='start-session']").wait_for(state="visible", timeout=10000)

            # P17: Full Intelligent Health Journey E2E in real Chromium:
            # 1) Negation ("لا أريد أن أبدأ الفحص") must NOT start an exam; routes as conversation
            # 2) Direct Arabic command ("فحص") starts immediately WITHOUT redundant confirmation
            # 3) Full-cycle mic suspension engages BEFORE exam_intro ("بالتأكيد، لنبدأ الفحص")
            # 4) Readings arriving DURING step instruction TTS do NOT skip the step
            # 5) Presence -> Temp -> Pulse auto-finishes session ONCE, narrates authoritative snapshot,
            #    and automatically resumes listening ONLY AFTER result narration completes!
            def finish_one_tts_chunk():
                fired = view.evaluate("""
                  (() => {
                    const pending = window.__fakeUtterances.filter(u => !u.__done);
                    if (!pending.length) return false;
                    const u = pending[0];
                    u.__done = true;
                    if (u.onend) u.onend();
                    return true;
                  })()
                """)
                if fired:
                    view.wait_for_timeout(40)
                return fired

            def finish_product_tts():
                for _ in range(16):
                    if not finish_one_tts_chunk():
                        break

            # Re-enable hands-free voice (was explicitly stopped in earlier P13-08D test)
            recs_before_p17 = view.evaluate("window.__fakeRecognitions.length")
            view.locator("#voice-activate-btn").click()
            finish_product_tts()
            wait_until(
                view,
                lambda: view.evaluate(f"window.__fakeRecognitions.length > {recs_before_p17}"),
                8.0,
                "Expected hands-free listening after re-activating voice for P17 journey",
            )

            # Negation must NOT start a session; routes to /api/v1/assistant/voice as conversation
            utts_before_neg = view.evaluate("window.__fakeUtterances.length")
            with view.expect_response(lambda r: "/api/v1/assistant/voice" in r.url and r.request.method == "POST") as neg_resp:
                view.evaluate("""window.__fakeRecognitions.at(-1).onresult({
                  results: [{0: {transcript: 'لا أريد أن أبدأ الفحص'}, isFinal: true}]
                })""")
            assert neg_resp.value.status == 200
            assert view.locator("#product-exam-links [data-action='start-session']").count() == 1, "Negation must NOT start exam!"
            wait_until(view, lambda: view.evaluate(f"window.__fakeUtterances.length > {utts_before_neg}"), 5.0)
            if shot_dir:
                view.screenshot(path=str(shot_dir / "p17-conversation-desktop.png"))

            # Finish conversation reply TTS -> auto-resumes listening
            recs_before_start = view.evaluate("window.__fakeRecognitions.length")
            finish_product_tts()
            wait_until(
                view,
                lambda: view.evaluate(f"window.__fakeRecognitions.length > {recs_before_start}"),
                8.0,
                "Expected auto-resume listening after conversation reply",
            )

            # P17-R01: Treatment query ("أريد علاج السخونة") and mixed emergency ("عندي ألم شديد في الصدر ابدأ الفحص")
            # MUST NOT start an exam; mixed emergency MUST route to deterministic policy emergency!
            with view.expect_response(lambda r: "/api/v1/assistant/voice" in r.url and r.request.method == "POST") as treat_resp:
                view.evaluate("""window.__fakeRecognitions.at(-1).onresult({
                  results: [{0: {transcript: 'أريد علاج السخونة'}, isFinal: true}]
                })""")
            assert treat_resp.value.status == 200
            assert view.locator("#product-exam-links [data-action='start-session']").count() == 1, "Treatment query must NOT start exam!"
            recs_before_em = view.evaluate("window.__fakeRecognitions.length")
            finish_product_tts()
            wait_until(view, lambda: view.evaluate(f"window.__fakeRecognitions.length > {recs_before_em}"), 8.0)

            with view.expect_response(lambda r: "/api/v1/assistant/voice" in r.url and r.request.method == "POST") as em_mix_resp:
                view.evaluate("""window.__fakeRecognitions.at(-1).onresult({
                  results: [{0: {transcript: 'عندي ألم شديد في الصدر ابدأ الفحص'}, isFinal: true}]
                })""")
            assert em_mix_resp.value.status == 200
            assert em_mix_resp.value.json().get("providerStatus") == "emergency_override"
            assert view.locator("#product-exam-links [data-action='start-session']").count() == 1, "Mixed emergency must NOT start exam!"
            wait_until(view, lambda: view.locator("#product-avatar").get_attribute("data-robot-state") == "emergency", 5.0)
            recs_before_start = view.evaluate("window.__fakeRecognitions.length")
            finish_product_tts()
            view.locator("#product-exam-links [data-action='clear-emergency-state']").click()
            wait_until(
                view,
                lambda: view.evaluate(f"window.__fakeRecognitions.length > {recs_before_start}"),
                8.0,
                "Expected auto-resume listening after clearing emergency alert",
            )

            # P24-R01 (FIX-01 browser-level E2E): Attached-conjunction urgent mixed-intent transcripts
            # MUST NOT issue ANY POST /api/v1/simulation/sessions request and MUST receive deterministic emergency_override.
            exam_start_requests = []
            def track_session_starts(req):
                if "/api/v1/simulation/sessions" in req.url and req.method == "POST" and not req.url.endswith(("/finish", "/cancel")):
                    exam_start_requests.append(req.post_data_json)

            view.on("request", track_session_starts)
            try:
                for urgent_conj in ["ابدأ الفحص وضيق نفس", "ابدأ الفحص وألم صدر", "ابدأ الفحص وصعوبة في التنفس"]:
                    exam_start_requests.clear()
                    utts_before_conj = view.evaluate("window.__fakeUtterances.length")
                    with view.expect_response(lambda r: "/api/v1/assistant/voice" in r.url and r.request.method == "POST") as conj_em_resp:
                        view.evaluate(
                            """(t) => window.__fakeRecognitions.at(-1).onresult({
                              results: [{0: {transcript: t}, isFinal: true}]
                            })""",
                            urgent_conj,
                        )
                    assert conj_em_resp.value.status == 200
                    assert conj_em_resp.value.json().get("providerStatus") == "emergency_override", (
                        f"Expected deterministic emergency_override for '{urgent_conj}'"
                    )
                    assert len(exam_start_requests) == 0, (
                        f"FIX-01 VIOLATION: urgent transcript '{urgent_conj}' issued exam-start request: {exam_start_requests}"
                    )
                    wait_until(view, lambda: view.locator("#product-avatar").get_attribute("data-robot-state") == "emergency", 5.0)
                    wait_until(view, lambda: view.evaluate(f"window.__fakeUtterances.length > {utts_before_conj}"), 5.0)
                    recs_before_clr = view.evaluate("window.__fakeRecognitions.length")
                    finish_product_tts()
                    view.locator("#product-exam-links [data-action='clear-emergency-state']").click()
                    wait_until(view, lambda: view.evaluate(f"window.__fakeRecognitions.length > {recs_before_clr}"), 8.0)

                # P24-R01 (FIX-02 browser-level E2E): Assistant scoped offer -> user affirmation -> exact scope sent to POST /api/v1/simulation/sessions!
                # Also verify ambiguous offer ("الحرارة أم النبض") does NOT auto-start on "نعم".
                mock_offer_reply = {"text": ""}
                def fulfill_mock_offer(route):
                    if route.request.method == "POST":
                        route.fulfill(
                            status=200,
                            content_type="application/json",
                            body=json.dumps({
                                "replyId": "00000000-0000-0000-0000-000000000024",
                                "sessionId": None,
                                "deviceId": args.device_id,
                                "language": "ar",
                                "reply": mock_offer_reply["text"],
                                "spokenReply": mock_offer_reply["text"],
                                "provider": "fake",
                                "providerStatus": "ready",
                                "simulation": True,
                                "createdAtUtc": "2026-12-27T10:00:00Z",
                                "contextSummary": {"sessionStatus": "none", "readingCount": 0, "reliability": "unavailable", "isStale": False, "missingFields": [], "unreliableFields": []},
                                "safetyFlags": ["educational_simulation_only", "transient_voice"],
                                "persisted": False,
                                "channel": "voice",
                            }, ensure_ascii=False),
                        )
                    else:
                        route.continue_()

                view.route("**/api/v1/assistant/voice", fulfill_mock_offer)
                try:
                    for offer_text, expected_scope in [
                        ("ذكرت أن نبضك سريع. هل ترغب في بدء قياس حرارة السطح الآن؟", "temperature"),
                        ("حرارة السطح غير متاحة. هل ترغب في قياس النبض؟", "pulse"),
                        ("هل ترغب في قياس النبض وليس الحرارة؟", "pulse"),
                    ]:
                        hb_fix2 = product.request.post(
                            f"{base_url}/api/v1/simulation/devices/{args.device_id}/heartbeat",
                            headers={"X-Device-Key": device_key},
                        )
                        assert hb_fix2.status == 200
                        wait_until(
                            view,
                            lambda: "الجهاز متصل" in view.locator("#product-device-state").inner_text(),
                            5.0,
                            "Expected device online before FIX-02 offer turn",
                        )
                        mock_offer_reply["text"] = offer_text
                        utts_before_offer = view.evaluate("window.__fakeUtterances.length")
                        recs_before_offer = view.evaluate("window.__fakeRecognitions.length")
                        with view.expect_response(lambda r: "/api/v1/assistant/voice" in r.url and r.request.method == "POST"):
                            view.evaluate("""window.__fakeRecognitions.at(-1).onresult({
                              results: [{0: {transcript: 'عندي تعب خفيف اليوم'}, isFinal: true}]
                            })""")
                        wait_until(view, lambda: view.evaluate(f"window.__fakeUtterances.length > {utts_before_offer}"), 5.0)
                        finish_product_tts()
                        wait_until(view, lambda: view.evaluate(f"window.__fakeRecognitions.length > {recs_before_offer}"), 8.0)

                        # Keep device fresh right before affirming exam offer
                        hb_fix2_affirm = product.request.post(
                            f"{base_url}/api/v1/simulation/devices/{args.device_id}/heartbeat",
                            headers={"X-Device-Key": device_key},
                        )
                        assert hb_fix2_affirm.status == 200
                        exam_start_requests.clear()
                        with view.expect_response(
                            lambda r: "/api/v1/simulation/sessions" in r.url and r.request.method == "POST" and not r.url.endswith(("/finish", "/cancel"))
                        ) as start_offer_resp:
                            view.evaluate("""window.__fakeRecognitions.at(-1).onresult({
                              results: [{0: {transcript: 'أيوه'}, isFinal: true}]
                            })""")
                        assert start_offer_resp.value.status == 201
                        assert start_offer_resp.value.json().get("examScope") == expected_scope, (
                            f"FIX-02 VIOLATION: offer '{offer_text}' started wrong scope: {start_offer_resp.value.json()}"
                        )
                        assert exam_start_requests and exam_start_requests[-1].get("scope") == expected_scope
                        recs_before_cancel = view.evaluate("window.__fakeRecognitions.length")
                        finish_product_tts()
                        view.locator("#product-exam-links [data-action='cancel-session']").click()
                        view.locator("#product-exam-links [data-action='start-session']").wait_for(state="visible", timeout=10000)
                        finish_product_tts()
                        wait_until(
                            view,
                            lambda: view.evaluate(f"window.__fakeRecognitions.length > {recs_before_cancel}"),
                            8.0,
                            "Expected hands-free listening to resume after cancelling FIX-02 exam",
                        )

                    # Ambiguous choice ("الحرارة أم النبض") MUST NOT arm an exam offer -> "نعم" sends ZERO session-start requests!
                    mock_offer_reply["text"] = "هل ترغب في قياس الحرارة أم النبض؟"
                    utts_before_amb = view.evaluate("window.__fakeUtterances.length")
                    recs_before_amb = view.evaluate("window.__fakeRecognitions.length")
                    with view.expect_response(lambda r: "/api/v1/assistant/voice" in r.url and r.request.method == "POST"):
                        view.evaluate("""window.__fakeRecognitions.at(-1).onresult({
                          results: [{0: {transcript: 'محتاج متابعة صحية'}, isFinal: true}]
                        })""")
                    wait_until(view, lambda: view.evaluate(f"window.__fakeUtterances.length > {utts_before_amb}"), 5.0)
                    finish_product_tts()
                    wait_until(view, lambda: view.evaluate(f"window.__fakeRecognitions.length > {recs_before_amb}"), 8.0)
                    exam_start_requests.clear()
                    utts_before_yes = view.evaluate("window.__fakeUtterances.length")
                    recs_after_amb = view.evaluate("window.__fakeRecognitions.length")
                    with view.expect_response(lambda r: "/api/v1/assistant/voice" in r.url and r.request.method == "POST"):
                        view.evaluate("""window.__fakeRecognitions.at(-1).onresult({
                          results: [{0: {transcript: 'نعم'}, isFinal: true}]
                        })""")
                    assert len(exam_start_requests) == 0, (
                        f"FIX-02 VIOLATION: ambiguous offer auto-started exam on 'نعم': {exam_start_requests}"
                    )
                    wait_until(view, lambda: view.evaluate(f"window.__fakeUtterances.length > {utts_before_yes}"), 5.0)
                    finish_product_tts()
                    wait_until(view, lambda: view.evaluate(f"window.__fakeRecognitions.length > {recs_after_amb}"), 8.0)
                finally:
                    view.unroute("**/api/v1/assistant/voice", fulfill_mock_offer)
            finally:
                view.remove_listener("request", track_session_starts)

            # Refresh device heartbeat so device stays within CI's 5s MEDICARE_DEVICE_ONLINE_SECONDS window
            hb_refresh = product.request.post(
                f"{base_url}/api/v1/simulation/devices/{args.device_id}/heartbeat",
                headers={"X-Device-Key": device_key},
            )
            assert hb_refresh.status == 200
            wait_until(
                view,
                lambda: "الجهاز متصل" in view.locator("#product-device-state").inner_text(),
                5.0,
                "Expected device online before voice exam start",
            )

            # Direct Arabic exam request ("فحص") -> starts immediately without redundant confirmation!
            utts_before_exam = view.evaluate("window.__fakeUtterances.length")
            view.evaluate("""window.__fakeRecognitions.at(-1).onresult({
              results: [{0: {transcript: 'فحص'}, isFinal: true}]
            })""")
            view.locator("#product-exam-links [data-action='cancel-session']").wait_for(state="visible", timeout=10000)
            wait_until(
                view,
                lambda: "الاستماع متوقف مؤقتًا أثناء القياس" in view.locator("#product-voice-state").inner_text(),
                5.0,
                "P17 full-cycle mic suspension must engage immediately on exam start (before Step 1)",
            )
            wait_until(
                view,
                lambda: view.evaluate(f"() => window.__fakeUtterances.slice({utts_before_exam}).some(u => (u.text || '').includes('بالتأكيد، لنبدأ الفحص'))"),
                5.0,
                "Expected exact P17 exam start phrase",
            )

            hb_p17 = product.request.post(
                f"{base_url}/api/v1/simulation/devices/{args.device_id}/heartbeat",
                headers={"X-Device-Key": device_key},
            ).json()
            p17_sid = (hb_p17.get("activeSession") or {}).get("id")
            assert p17_sid, f"Expected active P17 session id: {hb_p17}"

            # Complete ONLY exam_intro TTS -> Yaraani starts speaking Step 1 (presence) and stays in speaking state
            utts_before_pres = view.evaluate("window.__fakeUtterances.length")
            assert finish_one_tts_chunk(), "Expected exam_intro utterance to complete"
            wait_until(
                view,
                lambda: view.evaluate(f"() => window.__fakeUtterances.slice({utts_before_pres}).some(u => (u.text || '').includes('حساس الأجسام'))"),
                6.0,
                "Expected presence step instruction after exam_intro",
            )

            # Send 2 presence readings WHILE presence instruction is still speaking -> MUST NOT skip Step 1!
            for idx in range(2):
                product.request.post(
                    f"{base_url}/api/v1/simulation/readings",
                    headers={"X-Device-Key": device_key, "Content-Type": "application/json"},
                    data=json.dumps({
                        "deviceId": args.device_id,
                        "sessionId": p17_sid,
                        "measurementId": f"p17-midspeech-pres-{idx}",
                        "objectDetected": True,
                    }),
                )
                view.wait_for_timeout(150)
            assert "الخطوة 1 من 4" in view.locator("#product-guided-progress").inner_text(), "Mid-speech readings must NOT skip presence step!"

            # Complete ONLY presence TTS -> send 2 fresh presence readings -> advances to Step 2 (temperature)
            utts_before_temp = view.evaluate("window.__fakeUtterances.length")
            assert finish_one_tts_chunk(), "Expected presence utterance to complete"
            for idx in range(2):
                r = product.request.post(
                    f"{base_url}/api/v1/simulation/readings",
                    headers={"X-Device-Key": device_key, "Content-Type": "application/json"},
                    data=json.dumps({
                        "deviceId": args.device_id,
                        "sessionId": p17_sid,
                        "measurementId": f"p17-pres-{idx}",
                        "objectDetected": True,
                    }),
                )
                assert r.status in (200, 201)
                view.wait_for_timeout(200)
            wait_until(
                view,
                lambda: view.evaluate(f"() => window.__fakeUtterances.slice({utts_before_temp}).some(u => (u.text || '').includes('حساس الحرارة'))"),
                8.0,
                "Expected temperature step instruction after presence confirmed",
            )
            if shot_dir:
                view.screenshot(path=str(shot_dir / "p17-exam-guidance-desktop.png"))

            # Complete ONLY temperature TTS -> send 2 consistent surface temp readings -> advances to Step 3 (pulse)
            utts_before_pulse = view.evaluate("window.__fakeUtterances.length")
            assert finish_one_tts_chunk(), "Expected temperature utterance to complete"
            for idx, val in enumerate([36.6, 36.7]):
                r = product.request.post(
                    f"{base_url}/api/v1/simulation/readings",
                    headers={"X-Device-Key": device_key, "Content-Type": "application/json"},
                    data=json.dumps({
                        "deviceId": args.device_id,
                        "sessionId": p17_sid,
                        "measurementId": f"p17-temp-{idx}",
                        "objectDetected": True,
                        "temperatureC": val,
                    }),
                )
                assert r.status in (200, 201)
                view.wait_for_timeout(200)
            wait_until(
                view,
                lambda: view.evaluate(f"() => window.__fakeUtterances.slice({utts_before_pulse}).some(u => (u.text || '').includes('حساس النبض'))"),
                8.0,
                "Expected pulse step instruction after temperature confirmed",
            )

            # Complete ONLY pulse TTS -> send 2 consistent pulse/SpO2 readings -> advances to Step 4 (weight), NEVER completing prematurely!
            utts_before_weight = view.evaluate("window.__fakeUtterances.length")
            assert finish_one_tts_chunk(), "Expected pulse utterance to complete"
            for idx, (hr, sp) in enumerate([(75, 98), (76, 98)]):
                r = product.request.post(
                    f"{base_url}/api/v1/simulation/readings",
                    headers={"X-Device-Key": device_key, "Content-Type": "application/json"},
                    data=json.dumps({
                        "deviceId": args.device_id,
                        "sessionId": p17_sid,
                        "measurementId": f"p17-pulse-{idx}",
                        "objectDetected": False,
                        "heartRateBpm": hr,
                        "spo2Percent": sp,
                    }),
                )
                assert r.status in (200, 201)
                view.wait_for_timeout(200)
            wait_until(
                view,
                lambda: view.evaluate(f"() => window.__fakeUtterances.slice({utts_before_weight}).some(u => (u.text || '').includes('الميزان'))"),
                8.0,
                "Expected weight step instruction after pulse/SpO2 confirmed",
            )
            assert "الخطوة 4 من 4" in view.locator("#product-guided-progress").inner_text(), "Full exam must enter Step 4 (weight) before finishing!"

            # Complete ONLY weight TTS -> send unstable weight (must NOT finish) then confirmed stable weight -> AUTO-FINISH + AUTHORITATIVE NARRATION!
            utts_before_narration = view.evaluate("window.__fakeUtterances.length")
            assert finish_one_tts_chunk(), "Expected weight utterance to complete"
            r_live_w = product.request.post(
                f"{base_url}/api/v1/simulation/readings",
                headers={"X-Device-Key": device_key, "Content-Type": "application/json"},
                data=json.dumps({
                    "deviceId": args.device_id,
                    "sessionId": p17_sid,
                    "measurementId": "p17-weight-live",
                    "weightKg": 60.05,
                    "weightStable": False,
                    "weightSource": "ble_scale_if_fff0",
                }),
            )
            assert r_live_w.status in (200, 201)
            view.wait_for_timeout(200)
            assert view.locator("#product-exam-links [data-action='cancel-session']").count() == 1, "Unstable weight must NOT finish full exam!"
            r_stable_w = product.request.post(
                f"{base_url}/api/v1/simulation/readings",
                headers={"X-Device-Key": device_key, "Content-Type": "application/json"},
                data=json.dumps({
                    "deviceId": args.device_id,
                    "sessionId": p17_sid,
                    "measurementId": "p17-weight-stable",
                    "weightKg": 60.20,
                    "weightStable": True,
                    "weightSource": "ble_scale_if_fff0",
                }),
            )
            assert r_stable_w.status in (200, 201)

            # Session MUST auto-finish on server and narrate exact 4-metric snapshot values while mic remains suspended!
            wait_until(
                view,
                lambda: view.locator("#product-exam-links [data-action='start-session']").count() == 1,
                10.0,
                "Expected automatic session finish after all 4 measurements stabilized",
            )
            wait_until(
                view,
                lambda: view.evaluate(f"() => window.__fakeUtterances.slice({utts_before_narration}).some(u => (u.text || '').includes('36 فاصلة 7') && (u.text || '').includes('76') && (u.text || '').includes('98') && (u.text || '').includes('60 فاصلة 2'))"),
                10.0,
                "Expected authoritative snapshot narration matching 36.7 C, 76 bpm, 98%, 60.2 kg",
            )
            assert "الاستماع متوقف مؤقتًا أثناء القياس" in view.locator("#product-voice-state").inner_text(), (
                "Mic must remain suspended until final result narration finishes!"
            )
            assert view.locator("#product-result").is_visible()
            result_text = view.locator("#product-result").inner_text()
            assert "36.7" in result_text and "60.20" in result_text
            assert "عرض التقرير الكامل" in result_text
            assert "نتائج الفحص" in result_text and "نتائج فحص سابق" not in result_text, (
                f"Just-completed exam must display current results label, got: {result_text}"
            )
            if shot_dir:
                view.screenshot(path=str(shot_dir / "p17-results-desktop.png"))

            # Complete result narration TTS -> mic suspension lifts & hands-free listening resumes automatically!
            recs_before_resume = view.evaluate("window.__fakeRecognitions.length")
            finish_product_tts()
            wait_until(
                view,
                lambda: "الاستماع متوقف مؤقتًا أثناء القياس" not in view.locator("#product-voice-state").inner_text(),
                8.0,
                "Mic suspension must clear automatically after result narration ends",
            )
            wait_until(
                view,
                lambda: view.evaluate(f"window.__fakeRecognitions.length > {recs_before_resume}"),
                8.0,
                "Hands-free listening must resume automatically after result narration ends",
            )
            # Stop voice cleanly before proceeding to P22-R01 & Settings/History/Mobile checks
            view.locator("#voice-activate-btn").click()

            # P22-R01 (FIX-02): Authoritative Latest Confirmed Exam on Home
            # 1. Home shows confirmed results (36.7 C, 76 bpm, 98%) from just-completed P17 exam
            view.locator(".product-nav-home").click()
            view.locator(".product-home-latest").wait_for(state="visible", timeout=5000)
            wait_until(
                view,
                lambda: "36.7" in view.locator(".product-home-latest").inner_text()
                and "76" in view.locator(".product-home-latest").inner_text()
                and "98" in view.locator(".product-home-latest").inner_text(),
                8.0,
                "Expected authoritative confirmed exam results (36.7, 76, 98) on Home",
            )

            # 2. Selecting an older/cancelled session in History MUST NOT alter Home's latest confirmed card
            view.locator(".product-nav-history").click()
            view.locator("[data-action='select-session']").first.wait_for(state="visible", timeout=5000)
            sess_buttons = view.locator("[data-action='select-session']")
            if sess_buttons.count() > 1:
                sess_buttons.last.click()
                view.wait_for_timeout(300)
            view.locator(".product-nav-home").click()
            view.locator(".product-home-latest").wait_for(state="visible", timeout=5000)
            home_after_hist = view.locator(".product-home-latest").inner_text()
            assert "36.7" in home_after_hist and "76" in home_after_hist and "98" in home_after_hist, (
                f"History session selection must not overwrite Home latest confirmed results: {home_after_hist}"
            )

            # 3. Offline device clarity (FIX-03) & per-device isolation (FIX-02)
            offline_dev_id = f"p22-offline-{int(time.time() * 1000) % 100000}"
            reg_off = product.request.post(
                f"{base_url}/api/v1/devices",
                headers={"Content-Type": "application/json", "Origin": base_url},
                data=json.dumps({"deviceId": offline_dev_id}),
            )
            assert reg_off.status in (200, 201), f"Failed to register temporary offline device: {reg_off.status}"
            view.locator(".product-nav-devices").click()
            adv_off = view.locator(".settings-advanced-details")
            if adv_off.get_attribute("open") is None:
                adv_off.locator("summary").click()
            off_btn = view.locator(f"[data-action='select-device'][data-device-id='{offline_dev_id}']")
            off_btn.wait_for(state="visible", timeout=10000)
            off_btn.first.click()
            view.locator(".product-nav-home").click()
            view.locator(".product-home").wait_for(state="visible", timeout=5000)
            wait_until(
                view,
                lambda: "لا توجد نتائج فحص مؤكدة بعد" in view.locator(".product-home-latest").inner_text(),
                8.0,
                "Offline device with no completed exams must show clean empty state (never leak another device's results)",
            )
            assert "36.7" not in view.locator(".product-home-latest").inner_text()
            # Tapping a scoped exam on an offline device must display clear alert without creating a session
            view.locator(".product-service[data-action='start-scoped-exam'][data-exam-scope='temperature']").click()
            view.locator("#home-exam-notice").wait_for(state="visible", timeout=5000)
            assert "غير متصل" in view.locator("#home-exam-notice").inner_text()

            # 4. Full page reload + re-select args.device_id MUST recover authoritative 36.7/76/98 cleanly
            #    (and also resets voiceUserStopped=false so FIX-01 auto-voice exam launch can be tested live!)
            view.reload(wait_until="networkidle")
            view.locator("#product-avatar").wait_for(state="visible", timeout=15000)
            # Complete any initial greeting TTS after reload cleanly
            view.wait_for_timeout(300)
            finish_product_tts()
            view.locator(".product-nav-devices").click()
            adv_rel = view.locator(".settings-advanced-details")
            if adv_rel.get_attribute("open") is None:
                adv_rel.locator("summary").click()
            rel_dev_btn = view.locator(f"[data-action='select-device'][data-device-id='{args.device_id}']")
            rel_dev_btn.wait_for(state="visible", timeout=10000)
            rel_dev_btn.first.click()
            # Refresh device heartbeat so it is definitely online for FIX-01 live scoped tests
            hb_rel = product.request.post(
                f"{base_url}/api/v1/simulation/devices/{args.device_id}/heartbeat",
                headers={"X-Device-Key": device_key},
            )
            assert hb_rel.status == 200
            view.locator(".product-nav-home").click()
            view.locator(".product-home-latest").wait_for(state="visible", timeout=5000)
            wait_until(
                view,
                lambda: "36.7" in view.locator(".product-home-latest").inner_text()
                and "76" in view.locator(".product-home-latest").inner_text()
                and "98" in view.locator(".product-home-latest").inner_text(),
                10.0,
                "Home must recover authoritative confirmed exam results after full page reload",
            )

            # 5. P22-R01 (FIX-01): Launch temperature-scoped exam directly from Home -> auto-initializes voice,
            #    suspends mic BEFORE speaking, speaks intro + instructions without overlap, prevents duplicate sessions,
            #    completes, narrates, resumes listening, and updates Home's authoritative latest confirmed card to 36.8 C!
            sessions_before_scoped = len(
                product.request.get(f"{base_url}/api/v1/simulation/sessions?deviceId={args.device_id}").json()
            )
            utts_before_home_temp = view.evaluate("window.__fakeUtterances.length")
            # Fire two rapid clicks on the scoped exam card -> MUST create strictly ONE session (no duplicates!)
            view.evaluate(
                "() => { const b = document.querySelector(\".product-service[data-action='start-scoped-exam'][data-exam-scope='temperature']\"); b?.click(); b?.click(); }"
            )
            view.locator("#product-avatar").wait_for(state="visible", timeout=10000)
            view.locator("#product-exam-links [data-action='cancel-session']").wait_for(state="visible", timeout=10000)
            sessions_after_scoped = product.request.get(
                f"{base_url}/api/v1/simulation/sessions?deviceId={args.device_id}"
            ).json()
            assert len(sessions_after_scoped) == sessions_before_scoped + 1, (
                f"Rapid double-click must create strictly 1 session, got {len(sessions_after_scoped) - sessions_before_scoped}"
            )
            wait_until(
                view,
                lambda: view.locator("#voice-activate-btn").inner_text().strip() == "إيقاف",
                8.0,
                "FIX-01: Launching scoped exam from Home must auto-activate voice assistant when allowed",
            )
            wait_until(
                view,
                lambda: "الاستماع متوقف مؤقتًا أثناء القياس" in view.locator("#product-voice-state").inner_text(),
                6.0,
                "FIX-01: Mic must be suspended BEFORE exam guidance and measurement",
            )
            wait_until(
                view,
                lambda: view.evaluate(f"() => window.__fakeUtterances.slice({utts_before_home_temp}).some(u => (u.text || '').includes('بالتأكيد، لنبدأ الفحص'))"),
                6.0,
                "FIX-01: Exam intro must be spoken after launching temperature exam from Home",
            )
            # Confirm welcome greeting did NOT overlap exam launch
            assert not view.evaluate(
                f"() => window.__fakeUtterances.slice({utts_before_home_temp}).some(u => (u.text || '').includes('هل ترغب في إجراء فحص صحي'))"
            ), "Welcome greeting must NOT overlap scoped exam launch from Home!"

            hb_t = product.request.post(
                f"{base_url}/api/v1/simulation/devices/{args.device_id}/heartbeat",
                headers={"X-Device-Key": device_key},
            ).json()
            temp_sid = (hb_t.get("activeSession") or {}).get("id")
            assert temp_sid, f"Expected active temperature exam session: {hb_t}"

            # Complete exam_intro -> presence instruction spoken
            utts_t1 = view.evaluate("window.__fakeUtterances.length")
            assert finish_one_tts_chunk(), "Expected exam_intro TTS to finish"
            wait_until(
                view,
                lambda: view.evaluate(f"() => window.__fakeUtterances.slice({utts_t1}).some(u => (u.text || '').includes('حساس الأجسام'))"),
                6.0,
                "Expected presence instruction after exam_intro",
            )
            assert finish_one_tts_chunk(), "Expected presence TTS to finish"
            for idx in range(2):
                r = product.request.post(
                    f"{base_url}/api/v1/simulation/readings",
                    headers={"X-Device-Key": device_key, "Content-Type": "application/json"},
                    data=json.dumps({
                        "deviceId": args.device_id,
                        "sessionId": temp_sid,
                        "measurementId": f"p22-r01-pres-{idx}",
                        "objectDetected": True,
                    }),
                )
                assert r.status in (200, 201)
                view.wait_for_timeout(180)
            wait_until(
                view,
                lambda: view.evaluate(f"() => window.__fakeUtterances.slice({utts_t1}).some(u => (u.text || '').includes('حساس الحرارة'))"),
                8.0,
                "Expected temperature instruction for temperature-scoped exam",
            )
            utts_t2 = view.evaluate("window.__fakeUtterances.length")
            assert finish_one_tts_chunk(), "Expected temperature instruction TTS to finish"
            for idx, val in enumerate([36.8, 36.8]):
                r = product.request.post(
                    f"{base_url}/api/v1/simulation/readings",
                    headers={"X-Device-Key": device_key, "Content-Type": "application/json"},
                    data=json.dumps({
                        "deviceId": args.device_id,
                        "sessionId": temp_sid,
                        "measurementId": f"p22-r01-temp-{idx}",
                        "objectDetected": True,
                        "temperatureC": val,
                    }),
                )
                assert r.status in (200, 201)
                view.wait_for_timeout(180)
            # Temperature-only exam auto-finishes, narrates 36.8, and resumes listening after narration!
            wait_until(
                view,
                lambda: view.locator("#product-exam-links [data-action='start-session']").count() == 1,
                10.0,
                "Expected temperature-scoped exam to auto-finish after stable readings",
            )
            wait_until(
                view,
                lambda: view.evaluate(f"() => window.__fakeUtterances.slice({utts_t2}).some(u => (u.text || '').includes('36 فاصلة 8'))"),
                8.0,
                "Expected authoritative narration of 36.8 C",
            )
            recs_before_t_resume = view.evaluate("window.__fakeRecognitions.length")
            finish_product_tts()
            wait_until(
                view,
                lambda: "الاستماع متوقف مؤقتًا أثناء القياس" not in view.locator("#product-voice-state").inner_text(),
                8.0,
                "Mic suspension must lift after scoped exam result narration finishes",
            )
            wait_until(
                view,
                lambda: view.evaluate(f"window.__fakeRecognitions.length > {recs_before_t_resume}"),
                8.0,
                "Hands-free listening must resume automatically after scoped exam finishes",
            )

            # 6. Launch Pulse, Oxygen, and Full exams from Home -> verify each enters guided voice lifecycle cleanly
            #    and cancelling preserves Home's authoritative 36.8 C results (FIX-01 + FIX-02)!
            for selector, expected_step_label in [
                (".product-service[data-action='start-scoped-exam'][data-exam-scope='pulse'] >> nth=0", "الخطوة 1 من 1"),
                (".product-service[data-action='start-scoped-exam'][data-exam-scope='pulse'] >> nth=1", "الخطوة 1 من 1"),
                (".product-home-cta-row [data-action='start-scoped-exam'][data-exam-scope='full']", "الخطوة 1 من 4"),
            ]:
                # Keep simulated ESP32 alive within CI's short 5s online window
                assert product.request.post(
                    f"{base_url}/api/v1/simulation/devices/{args.device_id}/heartbeat",
                    headers={"X-Device-Key": device_key},
                ).status == 200
                view.locator(".product-nav-home").click()
                view.locator(".product-home-latest").wait_for(state="visible", timeout=5000)
                assert "36.8" in view.locator(".product-home-latest").inner_text(), (
                    "Home must preserve latest confirmed 36.8 C across subsequent exam starts/cancels"
                )
                utts_before_scoped = view.evaluate("window.__fakeUtterances.length")
                view.locator(selector).click()
                view.locator("#product-exam-links [data-action='cancel-session']").wait_for(state="visible", timeout=10000)
                wait_until(
                    view,
                    lambda: view.locator("#voice-activate-btn").inner_text().strip() == "إيقاف"
                    and "الاستماع متوقف مؤقتًا أثناء القياس" in view.locator("#product-voice-state").inner_text(),
                    8.0,
                    f"Scoped exam ({selector}) must activate voice and suspend mic cleanly",
                )
                wait_until(
                    view,
                    lambda prev=utts_before_scoped: view.evaluate(
                        f"() => window.__fakeUtterances.slice({prev}).some(u => (u.text || '').includes('بالتأكيد، لنبدأ الفحص'))"
                    ),
                    6.0,
                    f"Expected exam_intro utterance for {selector}",
                )
                assert finish_one_tts_chunk(), f"Expected exam_intro TTS to finish for {selector}"
                wait_until(
                    view,
                    lambda lbl=expected_step_label: lbl in view.locator("#product-guided-progress").inner_text(),
                    8.0,
                    f"Expected {expected_step_label} after exam intro for {selector}",
                )
                finish_product_tts()
                view.locator("#product-exam-links [data-action='cancel-session']").click()
                view.locator("#product-exam-links [data-action='start-session']").wait_for(state="visible", timeout=10000)

            # 7. Respect explicit user stop + visual instruction fallback (FIX-01)
            assert product.request.post(
                f"{base_url}/api/v1/simulation/devices/{args.device_id}/heartbeat",
                headers={"X-Device-Key": device_key},
            ).status == 200
            view.locator("#voice-activate-btn").click()
            wait_until(
                view,
                lambda: "ابدأ المحادثة" in view.locator("#voice-activate-btn").inner_text(),
                5.0,
                "Expected explicit voice stop before visual-fallback check",
            )
            view.locator(".product-nav-home").click()
            view.locator(".product-home").wait_for(state="visible", timeout=5000)
            # Cancelling earlier exams MUST have preserved 36.8 C on Home
            assert "36.8" in view.locator(".product-home-latest").inner_text()
            view.locator(".product-service[data-action='start-scoped-exam'][data-exam-scope='temperature']").click()
            view.locator("#product-exam-links [data-action='cancel-session']").wait_for(state="visible", timeout=10000)
            assert "ابدأ المحادثة" in view.locator("#voice-activate-btn").inner_text(), (
                "Explicit user voice stop MUST be respected when launching exam from Home!"
            )
            wait_until(
                view,
                lambda: "الخطوة 1 من 2" in view.locator("#product-guided-progress").inner_text()
                and "حساس الأجسام" in view.locator("#product-spoken-caption").inner_text(),
                6.0,
                "Clear visual instructions must appear in both progress banner and caption when voice is stopped",
            )
            view.locator("#product-exam-links [data-action='cancel-session']").click()
            view.locator("#product-exam-links [data-action='start-session']").wait_for(state="visible", timeout=10000)

            # 8. Explicit error vs empty state when authoritative latest-confirmed API fails (FIX-02 / P23 Track B)
            def fail_latest_route(route):
                route.fulfill(status=503, content_type="application/json", body='{"error":"Latest exam unavailable"}')

            view.route("**/api/v1/health-records/latest-confirmed*", fail_latest_route)
            view.locator(".product-nav-devices").click()
            adv_err = view.locator(".settings-advanced-details")
            if adv_err.get_attribute("open") is None:
                adv_err.locator("summary").click()
            view.locator(f"[data-action='select-device'][data-device-id='{offline_dev_id}']").first.click()
            view.wait_for_timeout(150)
            view.locator(f"[data-action='select-device'][data-device-id='{args.device_id}']").first.click()
            view.locator(".product-nav-home").click()
            view.locator(".product-home-latest-error").wait_for(state="visible", timeout=8000)
            assert "تعذر تحميل آخر نتائج الفحص المؤكدة" in view.locator(".product-home-latest-error").inner_text()
            view.unroute("**/api/v1/health-records/latest-confirmed*", fail_latest_route)
            # Trigger retry button -> recovers confirmed results cleanly!
            view.locator(".product-home-latest-error [data-action='resync']").click()
            wait_until(
                view,
                lambda: "36.8" in view.locator(".product-home-latest").inner_text(),
                8.0,
                "Retry action on Home error card must recover authoritative confirmed results",
            )

            # 9. P23 E2E: Personal Health Profile (save/persist/delete), Analytics SVG Charts, PDF Report & Historical Discussion
            view.locator(".product-nav-devices").click()
            view.locator("#health-profile-form").wait_for(state="visible", timeout=5000)
            assert view.locator("#profile-share-ai").is_checked() is False, "Profile AI sharing must default to OFF"
            view.fill("#profile-preferred-name", "أبو أحمد")
            view.fill("#profile-age", "52")
            view.fill("#profile-chronic", "متابعة ضغط")
            with view.expect_response(lambda r: "/api/v1/health-profile" in r.url and r.request.method == "PUT") as prof_save_resp:
                view.locator("#health-profile-form button[type='submit']").click()
            assert prof_save_resp.value.status == 200
            assert prof_save_resp.value.json()["profile"]["shareWithAiConsent"] is False
            view.locator(".product-nav-home").click()
            wait_until(
                view,
                lambda: "أبو أحمد" in view.locator(".product-home-hero").inner_text(),
                5.0,
                "Expected preferred name from Personal Health Profile on Home greeting",
            )

            # History -> Personal Exams filtering + Arabic RTL PDF Report Preview + Historical Exam Discussion
            view.locator(".product-nav-history").click()
            view.locator("#exam-search-input").wait_for(state="visible", timeout=5000)
            view.locator("#personal-exam-detail-card").wait_for(state="visible", timeout=8000)
            view.locator("[data-action='open-health-report']").first.click()
            view.locator("#health-report-modal").wait_for(state="visible", timeout=8000)
            view.locator("#printable-health-report").wait_for(state="visible", timeout=8000)
            report_text = view.locator("#printable-health-report").inner_text()
            assert "يرعاني" in report_text and "حدود النموذج التعليمي" in report_text
            # Opt-in include profile checkbox refreshes report with preferred name
            with view.expect_response(lambda r: "/report" in r.url and "includeProfile=true" in r.url) as rep_prof_resp:
                view.locator("#report-include-profile").check()
            assert rep_prof_resp.value.status == 200
            wait_until(
                view,
                lambda: "أبو أحمد" in view.locator("#printable-health-report").inner_text(),
                5.0,
                "Report must include profile info when opted in",
            )
            if shot_dir:
                view.screenshot(path=str(shot_dir / "p23-report-desktop.png"))
            view.locator("[data-action='close-health-report']").click()
            view.locator("#health-report-modal").wait_for(state="detached", timeout=5000)

            # Health Analytics sub-tab: 3 separate SVG charts + comparison card
            view.locator("[data-action='history-section'][data-section='analytics']").click()
            view.locator("#chart-heart-rate").wait_for(state="visible", timeout=8000)
            view.locator("#chart-spo2").wait_for(state="visible", timeout=8000)
            view.locator("#chart-temperature").wait_for(state="visible", timeout=8000)
            assert view.evaluate("() => document.documentElement.scrollWidth <= window.innerWidth + 1"), "Desktop Analytics horizontal overflow"
            if shot_dir:
                view.screenshot(path=str(shot_dir / "p23-analytics-desktop.png"))

            # Track F: Discuss historical exam with Yaraani -> switches to Robot with dismissible chip
            view.locator("[data-action='history-section'][data-section='exams']").click()
            view.locator("[data-action='discuss-personal-exam']").first.wait_for(state="visible", timeout=8000)
            view.locator("[data-action='discuss-personal-exam']").first.click()
            view.locator("#product-avatar").wait_for(state="visible", timeout=8000)
            wait_until(
                view,
                lambda: "مناقشة فحص سابق" in view.locator("#product-exam-links").inner_text(),
                5.0,
                "Expected historical exam discussion chip on Robot screen",
            )
            view.locator("[data-action='clear-discuss-exam']").click()

            # Cleanly delete Personal Health Profile
            view.locator(".product-nav-devices").click()
            view.locator("[data-action='delete-health-profile']").wait_for(state="visible", timeout=5000)
            with view.expect_response(lambda r: "/api/v1/health-profile" in r.url and r.request.method == "DELETE") as prof_del_resp:
                view.locator("[data-action='delete-health-profile']").click()
            assert prof_del_resp.value.status == 204

            # P25: Personal Reminders Dashboard, Notification Permission Denial, Voice Reminder Creation & Anti-Duplicate Claim
            view.locator(".product-nav-home").click()
            view.locator("#home-reminders-section").wait_for(state="visible", timeout=5000)
            view.locator("#home-followup-section").wait_for(state="visible", timeout=5000)
            view.locator("#open-reminder-form-btn").click()
            view.locator("#reminder-form").wait_for(state="visible", timeout=5000)
            view.locator("#reminder-title").fill("قياس الحرارة المسائي")
            view.locator("#reminder-schedule").select_option("daily")
            view.locator("#reminder-local-time").fill("20:30")
            view.locator("#reminder-timezone").fill("Asia/Aden")
            with view.expect_response(lambda r: "/api/v1/reminders" in r.url and r.request.method == "POST") as rem_create_resp:
                view.locator("#reminder-form button[type='submit']").click()
            assert rem_create_resp.value.status == 201
            created_rem_id = rem_create_resp.value.json()["id"]
            wait_until(view, lambda: "قياس الحرارة المسائي" in view.locator("#home-reminders-section").inner_text(), 5.0)

            # Seed one due reminder via authenticated browser context -> verify due banner, snooze & complete
            due_seed_resp = product.request.post(
                f"{base_url}/api/v1/reminders",
                data=json.dumps({
                    "title": "تذكير مستحق للفحص",
                    "category": "examination",
                    "examScope": "temperature",
                    "scheduleType": "once",
                    "timeZoneId": "Asia/Aden",
                    "scheduledAtUtc": "2020-01-01T00:00:00Z",
                }, ensure_ascii=False),
                headers={"Content-Type": "application/json", "Origin": base_url},
            )
            assert due_seed_resp.status == 201
            due_seed_id = due_seed_resp.json()["id"]
            view.reload(wait_until="networkidle")
            view.locator(".product-nav-home").click()
            view.locator("#home-due-reminders").wait_for(state="visible", timeout=8000)
            assert "تذكير مستحق للفحص" in view.locator("#home-due-reminders").inner_text()
            if shot_dir:
                view.screenshot(path=str(shot_dir / "p25-dashboard-desktop.png"))

            # Snooze due reminder from dashboard
            with view.expect_response(lambda r: f"/api/v1/reminders/{due_seed_id}/snooze" in r.url and r.request.method == "POST") as snz_resp:
                view.locator(f"#home-due-reminders [data-action='snooze-reminder'][data-reminder-id='{due_seed_id}']").click()
            assert snz_resp.value.status == 200
            assert snz_resp.value.json()["status"] == "snoozed"

            # Complete & delete cleanup
            with view.expect_response(lambda r: f"/api/v1/reminders/{due_seed_id}/complete" in r.url and r.request.method == "POST") as cmp_resp:
                view.locator(f"#home-reminders-section [data-action='complete-reminder'][data-reminder-id='{due_seed_id}']").click()
            assert cmp_resp.value.status == 200
            with view.expect_response(lambda r: f"/api/v1/reminders/{created_rem_id}" in r.url and r.request.method == "DELETE") as del_rem_resp:
                view.locator(f"#home-reminders-section [data-action='delete-reminder'][data-reminder-id='{created_rem_id}']").click()
            assert del_rem_resp.value.status == 204

            # Settings: verify privacy defaults OFF & browser notification permission denial degrades gracefully
            view.locator(".product-nav-devices").click()
            view.locator("#pref-proactive-reminders").wait_for(state="visible", timeout=5000)
            assert not view.locator("#pref-proactive-reminders").is_checked(), "Proactive reminders must default OFF"
            assert not view.locator("#pref-sensitive-preview").is_checked(), "Sensitive preview must default OFF"
            assert not view.locator("#pref-share-reminders-ai").is_checked(), "Share reminders with AI must default OFF"
            view.evaluate("""() => {
              window.Notification = function() {};
              window.Notification.permission = 'default';
              window.Notification.requestPermission = () => {
                window.Notification.permission = 'denied';
                return Promise.resolve('denied');
              };
            }""")
            with view.expect_response(lambda r: "/api/v1/preferences" in r.url and r.request.method == "PUT") as notif_deny_pref:
                view.locator("#pref-browser-notifications").check()
            assert notif_deny_pref.value.status == 200
            assert notif_deny_pref.value.json()["browserNotificationsEnabled"] is False
            wait_until(
                view,
                lambda: "تم رفض إذن إشعارات المتصفح" in view.locator("#slot-reminder-preferences").inner_text(),
                5.0,
                "Expected graceful Arabic notice when browser notification permission is denied",
            )
            if shot_dir:
                view.screenshot(path=str(shot_dir / "p25-settings-reminders-desktop.png"))

            # Enable proactive voice reminders -> verify single post-greeting announcement & zero duplicate across reload!
            with view.expect_response(lambda r: "/api/v1/preferences" in r.url and r.request.method == "PUT") as pro_pref_resp:
                view.locator("#pref-proactive-reminders").check()
            assert pro_pref_resp.value.status == 200 and pro_pref_resp.value.json()["proactiveRemindersEnabled"] is True

            pro_rem_resp = product.request.post(
                f"{base_url}/api/v1/reminders",
                data=json.dumps({
                    "title": "تذكير صوتي استباقي للفحص",
                    "category": "examination",
                    "examScope": "temperature",
                    "scheduleType": "once",
                    "timeZoneId": "Asia/Aden",
                    "scheduledAtUtc": "2020-01-01T00:00:00Z",
                }, ensure_ascii=False),
                headers={"Content-Type": "application/json", "Origin": base_url},
            )
            assert pro_rem_resp.status == 201
            pro_rem_id = pro_rem_resp.json()["id"]

            view.evaluate("sessionStorage.removeItem('medicare_voice_session_greeted')")
            view.reload(wait_until="networkidle")
            view.locator("#product-avatar").wait_for(state="visible", timeout=10000)
            wait_until(view, lambda: view.evaluate("window.__fakeUtterances.length > 0"), 8.0)
            utts_before_pro = view.evaluate("window.__fakeUtterances.length")
            with view.expect_response(lambda r: "/api/v1/reminders/due/reserve" in r.url and r.request.method == "POST") as resv1_resp:
                with view.expect_response(lambda r: "/api/v1/reminders/due/ack" in r.url and r.request.method == "POST") as ack1_resp:
                    finish_product_tts()
            assert resv1_resp.value.status == 200
            assert len(resv1_resp.value.json().get("reserved", [])) == 1
            assert ack1_resp.value.status == 200
            assert pro_rem_id in ack1_resp.value.json().get("acknowledgedIds", [])
            wait_until(view, lambda: view.evaluate(f"window.__fakeUtterances.length > {utts_before_pro}"), 6.0)
            assert "تذكير صوتي استباقي للفحص" in view.evaluate("window.__fakeUtterances.at(-1).text")
            finish_product_tts()

            # Reload again -> greeting finishes -> reserve MUST return [] and NEVER repeat the acknowledged occurrence!
            view.evaluate("sessionStorage.removeItem('medicare_voice_session_greeted')")
            view.reload(wait_until="networkidle")
            view.locator("#product-avatar").wait_for(state="visible", timeout=10000)
            wait_until(view, lambda: view.evaluate("window.__fakeUtterances.length > 0"), 8.0)
            with view.expect_response(lambda r: "/api/v1/reminders/due/reserve" in r.url and r.request.method == "POST") as resv2_resp:
                finish_product_tts()
            assert resv2_resp.value.status == 200
            assert len(resv2_resp.value.json().get("reserved", [])) == 0, "Proactive due reminder MUST NOT repeat after reload!"
            wait_until(view, lambda: view.evaluate("window.__fakeRecognitions.length > 0"), 8.0)
            all_utts_after_reload = view.evaluate("window.__fakeUtterances.map((u) => u.text)")
            assert not any("تذكير صوتي استباقي للفحص" in t for t in all_utts_after_reload), (
                f"Duplicate proactive announcement after reload: {all_utts_after_reload}"
            )
            product.request.delete(f"{base_url}/api/v1/reminders/{pro_rem_id}", headers={"Origin": base_url})

            # Voice-based reminder creation + confirmation via deterministic authenticated API
            utts_before_vrem = view.evaluate("window.__fakeUtterances.length")
            view.evaluate("""window.__fakeRecognitions.at(-1).onresult({
              results: [{0: {transcript: 'ذكرني بقياس الحرارة بعد ساعة'}, isFinal: true}]
            })""")
            wait_until(view, lambda: view.evaluate(f"window.__fakeUtterances.length > {utts_before_vrem}"), 5.0)
            confirm_spoken = view.evaluate("window.__fakeUtterances.at(-1).text")
            assert "هل أؤكد" in confirm_spoken, f"Expected voice confirmation prompt, got: {confirm_spoken}"
            recs_before_vyes = view.evaluate("window.__fakeRecognitions.length")
            finish_product_tts()
            wait_until(view, lambda: view.evaluate(f"window.__fakeRecognitions.length > {recs_before_vyes}"), 8.0)
            with view.expect_response(lambda r: "/api/v1/reminders" in r.url and r.request.method == "POST") as vrem_create:
                view.evaluate("""window.__fakeRecognitions.at(-1).onresult({
                  results: [{0: {transcript: 'نعم'}, isFinal: true}]
                })""")
            assert vrem_create.value.status == 201
            vrem_id = vrem_create.value.json()["id"]
            finish_product_tts()
            product.request.delete(f"{base_url}/api/v1/reminders/{vrem_id}", headers={"Origin": base_url})

        # P13-09 / P15: Verify persistent preferences in Settings (grouped & collapsible diagnostics) & Results/Summaries UX
        view.locator(".product-nav-devices").click()
        view.locator("#auto-save-summaries-toggle").wait_for(state="visible", timeout=5000)
        assert view.locator(".settings-advanced-details").count() == 1
        with view.expect_response(lambda r: "/api/v1/preferences" in r.url and r.request.method == "PUT") as pref_resp:
            view.locator("#auto-save-summaries-toggle").check()
        assert pref_resp.value.status == 200
        assert pref_resp.value.json()["autoSaveVoiceSummaries"] is True
        if shot_dir:
            view.screenshot(path=str(shot_dir / "p15-settings-desktop.png"))

        view.locator(".product-nav-history").click()
        view.locator("[data-action='history-section'][data-section='summaries']").wait_for(state="visible", timeout=5000)
        if shot_dir:
            view.screenshot(path=str(shot_dir / "p15-results-desktop.png"))
        view.locator("[data-action='history-section'][data-section='summaries']").click()
        view.locator("#summary-search-input").wait_for(state="visible", timeout=5000)
        if shot_dir:
            view.screenshot(path=str(shot_dir / "p13-09-summaries-desktop.png"))

        # Tablet viewport (768x1024) verification
        view.locator(".product-nav-voice").click()
        view.locator("#product-avatar").wait_for(state="visible")
        view.set_viewport_size({"width": 768, "height": 1024})
        view.wait_for_timeout(120)
        assert view.evaluate("() => document.documentElement.scrollWidth <= window.innerWidth + 1"), "Tablet Robot horizontal overflow"
        if shot_dir:
            view.screenshot(path=str(shot_dir / "p15-robot-tablet.png"))

        # Mobile viewport (390x844) verification
        view.set_viewport_size({"width": 390, "height": 844})
        view.wait_for_timeout(120)
        mobile_overflow = view.evaluate("() => document.documentElement.scrollHeight - document.documentElement.clientHeight")
        assert mobile_overflow <= 12, f"Expected zero-scroll mobile Robot layout, got overflow={mobile_overflow}px"
        assert view.evaluate("() => document.documentElement.scrollWidth <= window.innerWidth + 1"), "Mobile Robot horizontal overflow"
        if shot_dir:
            view.screenshot(path=str(shot_dir / "p13-robot-product-mobile.png"))
        view.locator(".product-nav-home").click()
        view.locator(".product-home").wait_for(state="visible")
        # P27-B01: Verify Weight examination card on Home and kg-only presentation (no pounds)
        assert view.locator(".product-home [data-action='start-scoped-exam'][data-exam-scope='weight']").is_visible(), "Weight examination card must be visible on Home"
        assert view.evaluate("() => document.documentElement.scrollWidth <= window.innerWidth + 1"), "Mobile Home horizontal overflow"
        # P22-R01 (FIX-03): Exam services must be reachable above the fold on 390x844 mobile
        mobile_services_top = view.evaluate("() => document.querySelector('.product-service-grid')?.getBoundingClientRect().top ?? 9999")
        assert mobile_services_top < 540, f"Mobile exam services pushed too far down viewport: top={mobile_services_top}px"
        home_mobile_text = view.locator(".product-home").inner_text()
        assert "حساس ودورة قياس مشتركة" in home_mobile_text, "Shared Pulse+SpO2 sensor cycle must be clearly indicated"
        assert "قياس الوزن" in home_mobile_text, "Weight card label must appear on Home"
        assert "lb" not in home_mobile_text.lower() and "باوند" not in home_mobile_text, "Pounds must never appear in Home UI"
        if shot_dir:
            view.screenshot(path=str(shot_dir / "p15-home-mobile.png"))
            view.screenshot(path=str(shot_dir / "p25-dashboard-mobile.png"))
        view.locator(".product-nav-history").click()
        view.locator("#summary-search-input").wait_for(state="visible", timeout=5000)
        assert view.evaluate("() => document.documentElement.scrollWidth <= window.innerWidth + 1"), "Mobile Summaries horizontal overflow"
        if shot_dir:
            view.screenshot(path=str(shot_dir / "p13-09-summaries-mobile.png"))
        # P23 + P27-B01: Mobile Analytics zero horizontal overflow + Weight chart check
        view.locator("[data-action='history-section'][data-section='analytics']").click()
        view.locator("#chart-temperature").wait_for(state="visible", timeout=8000)
        view.locator("#chart-weight").wait_for(state="visible", timeout=8000)
        assert view.evaluate("() => document.documentElement.scrollWidth <= window.innerWidth + 1"), "Mobile Analytics horizontal overflow"
        if shot_dir:
            view.screenshot(path=str(shot_dir / "p23-analytics-mobile.png"))

        # P15-B: Verify graceful procedural fallback when GLB asset fails to load (zero uncaught errors)
        view.set_viewport_size({"width": 1280, "height": 860})
        view.route("**/models/yaraani-character.glb", lambda route: route.abort())
        view.goto(base_url, wait_until="networkidle")
        view.locator("#product-avatar").wait_for(state="visible", timeout=15000)
        wait_until(
            view,
            lambda: view.locator("#product-avatar").get_attribute("data-model-source") == "fallback",
            15.0,
            "Expected graceful procedural fallback (data-model-source='fallback') when GLB fails to load",
        )
        fallback_stats = view.evaluate("() => window.__yaraaniRobotStats?.() ?? null")
        assert fallback_stats and fallback_stats.get("modelSource") == "fallback", f"Unexpected fallback stats: {fallback_stats}"
        if shot_dir:
            view.screenshot(path=str(shot_dir / "p15b-glb-fallback-desktop.png"))
        view.unroute("**/models/yaraani-character.glb")

        product.close()
        browser.close()

    assert not external_requests, f"External (non-same-origin) requests detected: {external_requests}"
    assert not page_errors, f"Uncaught page errors: {page_errors}"
    assert not console_errors, f"Console/CSP errors detected: {console_errors}"

    print(f"PASS: Playwright real-browser E2E parity & security checks passed against {base_url}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
