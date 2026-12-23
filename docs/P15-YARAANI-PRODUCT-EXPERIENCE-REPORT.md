# Yaraani (`يرعاني`) — P15 Professional Product Experience Report

## 1. Starting Checkpoint & Scope

- **Repository:** `zeiadalhazmy/MediCareAI`
- **Branch:** `feature/interactive-robot` (Draft PR `#14` — kept open, not merged)
- **Starting Checkpoint:** `977fbc9c268e0327bf8122fd4e668c8596b53595` (P14)
- **Public Identity:** **يرعاني** — **نرعاك بين أهلك** (`MediCareAI` retained strictly for internal repository/component identifiers).
- **Zero Backend / Speech / Firmware / Schema Disruptions:** All P13/P14 backend APIs, SQLite tables, Groq SSE streaming, optimized local SILMA TTS (`~2.53 s` dynamic / `~0.34 s` cached), Faster-Whisper STT, MQTT TLS, authentication, and local firmware (`MediCareAI.ino`, `DeviceSecrets.h`) were preserved untouched.

---

## 2. Yaraani Design System (`wwwroot/css/tokens.css`)

Created a dedicated, offline-only, strict-CSP (`style-src 'self'`) design token stylesheet defining:
- **Healthcare Palette:** Primary Teal (`#0a7478`, `#07595d`), Deep Navy (`#0d2230`, `#163447`), Soft Mint (`#1db496`, `#def6f0`, `#f2fbf8`), Warm White & Accessible Neutrals (`#f5f9f9`, `#ffffff`, `#fafcfc`, `#d5e3e6`), and WCAG AA+ semantic status tokens (`ok`, `info`, `warn`, `danger`).
- **Arabic-First Typography & RTL:** Fluid Arabic-first sans stack (`'Tajawal', 'Cairo', 'Segoe UI', 'Tahoma', system-ui, sans-serif` — zero remote font CDNs), `font-variant-numeric: tabular-nums` on vital signs, and `overflow-x: clip` guaranteeing zero horizontal overflow across desktop (`1280×860`), tablet (`768×1024`), and mobile (`390×844`).
- **Motion & Accessibility:** Centralized durations (`--yr-dur-fast`, `--yr-dur-base`), focus rings (`focus-visible`), and global `@media (prefers-reduced-motion: reduce)` handling.

---

## 3. 3D Robot Evaluation, 11-State Animation Machine & Adaptive Rendering

### Character Implementation Approach Evaluation
| Option | Licensing & Offline Safety | Bundle Size / Load | Maintainability | Verdict |
|---|---|---|---|---|
| **A. Refined Procedural Three.js Yaraani (Adopted in P15)** | 100% original, zero external licenses or CDN | `~18 KB` (`robotScene.js` + `robotStateMachine.js`), instant load | High — full programmatic control over all 11 states, audio-driven mouth, reduced motion | **Adopted for P15** — delivers immediate production craft without unapproved asset purchases |
| **B. Bespoke Rigged GLB (`<= 3 MB`, Draco)** | Requires custom Blender authoring or commercial license approval | `~2–3 MB` local file | Medium — plugs cleanly behind existing `IRobotAvatar` interface | **Proposed for optional P15-B** upon owner design approval |

### Coherent 11-State Machine (`wwwroot/js/robotStateMachine.js` + `wwwroot/js/robotScene.js`)
Driven exclusively by actual application state (never simulated):
1. `idle` — calm breathing levitation, soft teal aura, gentle eye micro-saccades, natural asymmetric blinking.
2. `greeting` — warm crescent-eye smile and welcoming right-hand wave.
3. `listening` — attentive forward head tilt, mint aura, focused pupils.
4. `thinking` — thoughtful upward gaze, cyan-blue aura, animated visor dots, chin-rest gesture.
5. `speaking` — smooth audio-driven luminous mouth amplitude driven by actual Web Audio RMS, natural hand cadence.
6. `interrupted` — brief attentive pause and quick head re-orientation triggered on actual barge-in.
7. `guiding_exam` — calm beckoning gesture during active exam presence step.
8. `waiting_measurements` — steady patient hold-still palm / thermal guidance pose during temperature & pulse steps.
9. `presenting_results` — pleased expression with open right-hand presentation gesture toward the floating results card (positioned beside the torso on desktop/tablet and cleanly below the face on mobile so the robot's face is never obstructed).
10. `connection_recovery` — calm amber halo and subtle searching gaze during SignalR reconnect or active-exam device drop.
11. `emergency` — highest priority override; serious upright posture, high-contrast crimson-amber visor and chest alert halo.

### Performance & Resource Hygiene
- Upgraded visor canvas to sharp `768×384` (2.25× sharper on Retina displays).
- Added `detectRenderTier()` adaptive rendering (`high`: up to `1.75` DPR, `60/30 FPS`; `balanced`: `1.35` DPR, `30/20 FPS`; `low`: `1.0` DPR, `antialias: false`, `30/15 FPS`).
- **Zero background rendering:** RAF loop immediately stops when `document.hidden` is true OR when switching away from the Robot tab (`setVisible(false)`), and stops completely under `prefers-reduced-motion: reduce` (rendering cleanly on state changes only).
- **Complete cleanup:** Disposes every geometry, material, canvas texture, WebGL renderer, `ResizeObserver`, `visibilitychange`, `reducedMotion` listener, and global diagnostic hook on unmount.

---

## 4. Screen-by-Screen UX Improvements

1. **Login (`p15-login-desktop.png`):** Polished Yaraani emblem + **يرعاني / نرعاك بين أهلك** lockup, clear Arabic validation & error alerts, Same-Origin HttpOnly cookie auth.
2. **Home (`p15-home-desktop.png`, `p15-home-mobile.png`):** Personalized greeting (`مرحبًا، <username>`), live status chips (device connectivity, active examination, saved summaries count — 100% real server data, zero invented features), and 4 quick-action tiles.
3. **Robot (`p13-robot-product-desktop.png`, `p15-robot-tablet.png`, `p13-robot-product-mobile.png`):** Zero-scroll `100dvh` stage keeping Yaraani central, unobtrusive floating dock, synchronized audio captions at bottom edge, and non-overlapping measurement cards.
4. **Written Chat (`p15-chat-desktop.png`):** Distinct conversation layout with timestamps, accessible PTT/TTS controls, and `.chat-typing-status` feedback pill while awaiting a reply.
5. **Examination (`p15-exam-desktop.png`):** Clear 3-step visual progress indicator (`1. كشف وجود الهدف` → `2. قياس حرارة السطح` → `3. قياس النبض والأكسجين`) driven strictly by real accepted sensor observations (never timers, never fabricated values).
6. **Results & Conversation Summaries (`p15-results-desktop.png`, `p13-09-summaries-desktop.png`, `p13-09-summaries-mobile.png`):** Clean 2-tab switcher inside `النتائج`, tabular numeric formatting, historical vs live distinction, explicit surface-temperature/experimental labels, debounced search, continuation, deletion, and tombstone anti-resurrection.
7. **Settings (`p15-settings-desktop.png`):** Plain-Arabic grouped sections (**الخصوصية والملخصات**, **تفضيلات العرض والصوت**) with technical speech diagnostics and the management link neatly tucked inside a native collapsible `<details>` block (`خيارات متقدمة وتشخيص تقني`).
8. **Administration (`?view=management`):** Consistent Yaraani design tokens preserving full Admin/User RBAC and device management functionality.

---

## 5. Confirmed Defects Audited & Fixed

| Area | Finding | Correction |
|---|---|---|
| Mobile Result Overlay | On narrow viewports (`390×844`), `.product-result` (`top: 50%`) could sit close to the robot's lower face/torso edge. | Repositioned `.product-result` cleanly to `bottom: 72px; right: 3%` on `<= 680px` viewports so the robot's face is never obscured. |
| Hidden / Reduced-Motion GPU Work | Previous `robotScene.js` kept running a continuous 60 FPS `requestAnimationFrame` loop even when idle or under `prefers-reduced-motion: reduce`. | Added idle FPS throttling (`30/20/15 FPS`), adaptive DPR/antialiasing, immediate stop on hidden/inactive tab, and static on-demand rendering under `prefers-reduced-motion: reduce`. |
| Settings Jargon Clutter | Raw `WSS / STT / TTS / Latency` technical diagnostics were always visible directly on the patient Settings card. | Grouped Settings into plain-Arabic sections and moved diagnostics + management link into collapsible `<details>` (`خيارات متقدمة وتشخيص تقني`). |
| Chat Loading Feedback | Sending a written chat message only changed button text without an inline status indicator in the conversation area. | Added `.chat-typing-status` (`role="status" aria-live="polite"`) while awaiting a response. |
| Cleanup Hygiene | `window.__yaraaniRobotStats` diagnostic hook needed explicit cleanup on avatar unmount. | Cleaned up cleanly inside `disposeProductRobot()`. |

---

## 6. Performance, Asset & Accessibility Verification

- **Total Self-Hosted `wwwroot` Footprint:** `30` files, `1,106.9 KB` total (including local Three.js + SignalR; zero external CDNs).
- **Voice Latency Impact:** **Zero regression** (`0 ms` impact — backend, SSE streaming, and `speech_worker/worker.py` were not modified; P14 verified `2,531.4 ms` p50 uncached dynamic / `339.4 ms` p50 cached).
- **Browser WebGL & Responsive Checks (Playwright CI):**
  - Verified WebGL renders cleanly (`data-renderer="webgl"`), `framesRendered >= 1`, RAF loop pauses (`active: false`) when switching away from Robot tab, and stops completely under `prefers-reduced-motion: reduce`.
  - Verified **zero horizontal overflow** (`scrollWidth <= innerWidth + 1`) across Desktop (`1280×860`), Tablet (`768×1024`), and Mobile (`390×844`), and **zero vertical scroll** (`<= 12 px`) on Desktop and Mobile Robot views.
  - Verified **zero CSP errors**, **zero console/page errors**, and **zero external requests**.

---

## 7. Automated Regression Results

- `python scripts/check_architecture.py` — **PASS**
- `dotnet build MediCareAI.slnx -c Release` — **PASS (`0` warnings, `0` errors)**
- `node --test tests/wwwroot/wwwroot.test.mjs` — **PASS (`31/31`)** (including all 11 robot states, strict emergency/interruption priority, adaptive render tiers, offline `tokens.css` check, centralized Yaraani identity, synced captions, adaptive VAD)
- ESP32 C++ unit/TLS tests, MQTT smoke, `idempotency_smoke.py`, `session_smoke.py`, `realtime_smoke.py`, `assistant_smoke.py`, `device_sync_smoke.py`, `groq_mock_smoke.py`, `voice_ws_smoke.py`, `conversation_memory_smoke.py`, R05 SQLite compatibility from `0558fa9b`, `security_smoke.py`, `wwwroot_smoke.py`, and full desktop/tablet/mobile `e2e_playwright.py` — **ALL PASS** in GitHub Actions `Backend CI`.

---

## 8. Remaining Limitations & Owner Physical Acceptance Checklist

- **Limitations:** Automated Chromium/synthetic tests cannot substitute for physical room acoustics, real smartphone touch ergonomics, or live `GROQ_API_KEY` end-to-end latency. Optional bespoke rigged GLB character replacement remains pending owner approval (P15-B).
- **Physical Acceptance Steps:**
  1. Restart `MediCareAI.Api` (and `speech_worker/worker.py` if not already running P14) and hard-refresh the browser (`Ctrl+Shift+R`) on laptop and phone.
  2. Walk through Login → Home → Robot → Written Chat → Examination → Results → Conversation Summaries → Settings on both desktop and phone, confirming zero clutter, clean Arabic RTL layout, collapsible technical diagnostics, and smooth Yaraani animation across listening, thinking, speaking, barge-in interruption, and emergency guidance.
