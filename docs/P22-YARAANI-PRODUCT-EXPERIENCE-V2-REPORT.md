# Yaraani — P22 Professional Product Experience 2.0 Report

- **Product Identity:** يرعاني — نرعاك بين أهلك (`Yaraani` / internal codebase `MediCareAI`)
- **Branch:** `feature/interactive-robot`
- **Base Checkpoint:** `f1d40cf46f3c566d5834445a8f17e581e26ae8da` (P21 Final Release Preparation)
- **Draft PR:** `#14` (unmerged)
- **Scope:** Product Experience 2.0 across Design System, Interactive 3D Robot, Login & Unified Navigation, Home Hub, Examination Experience, Chat, History, Settings, Responsive Layout (`320px`–`1920px`), and Accessibility — without changing Clean Architecture, speech worker engines, Groq provider, ESP32 firmware, GPIO wiring, `DeviceSecrets.h`, TLS certificates, or existing SQLite data.

---

## 1. Visual & UX Audit Findings (Before P22)

Before editing any file, we audited the actual live application built from `f1d40cf46f3c566d5834445a8f17e581e26ae8da` across all 7 screens and 5 viewports (`320×568`, `390×844`, `768×1024`, `1280×800`, `1920×1080`) using headless Chromium CDP captures (`docs/screenshots/p22/before_*.png`).

| # | Screen / Area | Confirmed Defect (Before P22) | Root Cause | P22 Fix |
|---|---|---|---|---|
| 1 | Login (Product Mode) | Top engineering management header (`MediCareAI`, `الحساب`, `المصادقة`) and technical jargon (`Same-Origin Cookie`, `وضع التشغيل التجريبي`) appeared above the login card. | `app.js` rendered the shared management header unconditionally even when unauthenticated in product mode. | Dedicated `.product-login-page` layout hiding management chrome and technical terms in product mode while keeping `?view=management` completely untouched. |
| 2 | Robot Screen (`320px` mobile) | Top status pills overlapped the top of the robot's head, and the `بدء فحص` dock button was half-buried behind the fixed bottom navigation bar. | `.product-avatar` used `inset: 8px 0 112px` on mobile without reserving safe top clearance, and wrapped action buttons overflowed the dock clearance. | Reserved top (`44px`/`46px`) and bottom (`82px`/`96px`) safe zones, adjusted portrait camera distance (`z = 7.85`), and compacted 320px dock padding. |
| 3 | 3D Robot Character & Lighting | Ceramic shading appeared flat under single-direction lighting, initial `data-robot-state` was unset (`none`) until the first event, and high-tier WebGL targeted 60 FPS / DPR 2.0 even alongside local GPU speech engines (SILMA + Faster-Whisper). | `robotScene.js` lacked a studio 3-point key/rim/bounce rig, did not initialize `dataset.robotState = 'idle'` on mount, and did not expose pointing gestures toward active instructions/results. | Added sculptural 3-point studio lighting (`toneMappingExposure = 0.96`), initialized `idle` state on mount, upgraded audio-RMS mouth sync with fast attack/smooth decay, added contextual open-palm pointing gestures toward `#product-result` and exam guidance, and capped render tiers (`high: 45/24 FPS, DPR 1.5`; `balanced: 30/18, 1.25`; `low: 24/15, 1.0`). |
| 4 | Navigation Bar | Bottom navigation used `الروبوت` and `النتائج` instead of the unified Yaraani 2.0 labels. | Hardcoded labels in `productNav()`. | Unified 5-tab bar: **`الرئيسية` \| `الدردشة` \| `يرعاني` \| `السجل` \| `الإعدادات`** while preserving all CSS/Playwright hook classes (`.product-nav-home`, `.product-nav-chat`, `.product-nav-voice`, `.product-nav-history`, `.product-nav-devices`). |
| 5 | Home Screen | Missing personal welcome, scoped single-metric examination quick starts, and a confirmed-only latest results summary card. | `productHome()` only exposed generic start/exam/chat/history links without binding real `latestConfirmed` examination snapshots. | Upgraded Home with personal welcome (`مرحبًا، <username>`), primary CTAs (`التحدث مع يرعاني` + `بدء فحص شامل`), real **آخر نتائج فحص مؤكدة** card (strictly `confirmed_stable` with timestamp — zero fake readings, zero unsupported sensors), and 6 real service cards (`فحص شامل`, `قياس الحرارة`, `قياس نبض القلب`, `قياس تشبع الأكسجين`, `الدردشة الصحية`, `السجل والملخصات`). |
| 6 | Examination Screen | Lacked clean scoped quick-launch bar, clear sensor iconography, and prominent microphone-suspension feedback during measurement. | Exam card only rendered a raw session table and start/finish buttons. | Added inline SVG sensor icons (`MLX90614`, `MAX30100`, `HW-511` — zero CDN), scoped quick-launch buttons reusing the verified P16/P17 session lifecycle, and clear Arabic step/mic-paused indicators. |
| 7 | Chat, History & Settings | Chat showed legacy Web Speech privacy text in product mode; History exposed raw GUID prefixes and English `simulation` badges; Settings displayed full device-management tables inline above user preferences. | Shared management templates rendered unfiltered in product mode. | Cleaned Chat header in product mode; localized History labels (`جلسة فحص`, `قراءات الجلسة المحددة`, `تجريبي`) in product mode only; placed Privacy & Display controls first in Settings and nested device management + diagnostics inside the single collapsible `<details class="settings-advanced-details">`. |
| 8 | RTL Numeric Direction | Pulse value rendered as `نبضة/د 74` inside an LTR metric span. | `dir="ltr"` was applied uniformly to Arabic unit strings as well as Latin units (`°C`, `%`). | Kept `dir="ltr"` for `°C` / `%` and applied `dir="rtl"` for Arabic `نبضة/د`, producing clean `74 نبضة/د` across Home, Exam, and History. |

---

## 2. Modified Files

All changes are strictly scoped to the presentation layer (`wwwroot`), unit tests, and P22 visual/documentation deliverables:

| File | Summary of Changes |
|---|---|
| `src/MediCareAI.Api/wwwroot/css/tokens.css` | Yaraani 2.0 WCAG AA+ healthcare color tokens, elderly-readable Arabic typography scale, `--yr-touch-min: 44px`, accessible focus rings, and consistent surface/radius/motion tokens. |
| `src/MediCareAI.Api/wwwroot/css/product.css` | Clean `.product-login-page` shell, refined top header & 5-tab navigation bar, zero-overlap robot stage (`320px`–`1920px`), Home confirmed-results card & 6-card service grid, Exam sensor icons & quickbar, and clean Chat/History/Settings surfaces. |
| `src/MediCareAI.Api/wwwroot/js/robotStateMachine.js` | GPU-friendly adaptive render tier budgets (`high: 45/24 FPS, maxDpr 1.5`; `balanced: 30/18, 1.25`; `low: 24/15, 1.0`) protecting RTX A3000 VRAM/compute headroom for SILMA TTS and Faster-Whisper STT. |
| `src/MediCareAI.Api/wwwroot/js/robotScene.js` | Sculptural 3-point studio lighting (`toneMappingExposure = 0.96`), immediate `data-robot-state="idle"` initialization on mount, improved RMS audio-driven mouth sync + sympathetic head nod, contextual pointing gestures toward instructions & docked results, and portrait framing (`aspect < 0.72 → z = 7.85`). |
| `src/MediCareAI.Api/wwwroot/js/productExperience.js` | Inline zero-CDN SVG brand/sensor icons (`productBrandMark`, `sensorIcon`), unified 5-tab `productNav()`, upgraded `productHome()` with confirmed-only latest results card and 6 real service cards (zero fake values, zero BP/weight/distance claims). |
| `src/MediCareAI.Api/wwwroot/js/app.js` | Clean product login shell, real `latestConfirmed` snapshot binding on Home, `start-scoped-exam` action reusing `handleStartSession({ scope })`, Exam sensor icons & scoped quickbar, clean product Chat/History labels, and Settings collapsible advanced section (`?view=management` left 100% intact). |
| `tests/wwwroot/wwwroot.test.mjs` | Added P22 unit test verifying unified 5-tab labels, real Home service hub (zero unsupported BP/weight/distance sensors), confirmed-only latest results filtering, inline zero-CDN sensor icons, and GPU-friendly render tier budgets (`50/50` tests passing). |
| `docs/screenshots/p22/*.png` | Representative Before and After screenshots captured directly from the compiled ASP.NET Core application in Chromium across desktop, tablet, and mobile viewports. |

---

## 3. Before vs. After Visual Comparison

### Login Screen (`1280×800`)
| Before P22 | After P22 |
|---|---|
| ![Before Login](screenshots/p22/before_01_login_1280.png) | ![After Login](screenshots/p22/after_01_login_1280.png) |

### Interactive Robot Screen — Desktop (`1280×800`) & Small Mobile (`320×568`)
| Before P22 (Desktop) | After P22 (Desktop) |
|---|---|
| ![Before Robot Desktop](screenshots/p22/before_02_voice_1280.png) | ![After Robot Desktop](screenshots/p22/after_02_voice_1280.png) |

| Before P22 (`320px` — overlap defect) | After P22 (`320px` — zero overlap) |
|---|---|
| ![Before Robot 320px](screenshots/p22/before_voice_320.png) | ![After Robot 320px](screenshots/p22/after_voice_320.png) |

### Home Screen (`1280×800` & `390×844` Mobile)
| Before P22 | After P22 (Desktop) | After P22 (Mobile `390px`) |
|---|---|---|
| ![Before Home](screenshots/p22/before_03_home_1280.png) | ![After Home](screenshots/p22/after_03_home_1280.png) | ![After Home Mobile](screenshots/p22/after_home_390.png) |

### Examination, Chat, History & Settings (`1280×800`)
| Before Exam | After Exam |
|---|---|
| ![Before Exam](screenshots/p22/before_04_exam_1280.png) | ![After Exam](screenshots/p22/after_04_exam_1280.png) |

| Before History | After History |
|---|---|
| ![Before History](screenshots/p22/before_06_history_1280.png) | ![After History](screenshots/p22/after_06_history_1280.png) |

| Before Settings | After Settings |
|---|---|
| ![Before Settings](screenshots/p22/before_07_devices_1280.png) | ![After Settings](screenshots/p22/after_07_devices_1280.png) |

| After Chat (`1280px`) | After Robot Tablet (`768px`) | After Robot Wide (`1920px`) |
|---|---|---|
| ![After Chat](screenshots/p22/after_05_chat_1280.png) | ![After Tablet](screenshots/p22/after_voice_768.png) | ![After Wide](screenshots/p22/after_voice_1920.png) |

---

## 4. WebGL Performance & Responsive Verification

### WebGL Benchmark (Headless Chromium SwiftShader Software WebGL, `1280×800`)

Measured directly via `window.__yaraaniRobotStats()` and `requestAnimationFrame` sampling in Chromium against the compiled Release `MediCareAI.Api.dll` (note: SwiftShader software rendering caps raw FPS well below hardware GPU; on the host RTX A3000 GPU, the configured active/idle FPS caps govern actual GPU utilization):

| Metric | Before P22 (`f1d40cf`) | After P22 | Notes |
|---|---|---|---|
| Renderer / Model Source | `webgl` / `glb` | `webgl` / `glb` | Self-hosted original Yaraani GLB preserved |
| Initial `data-robot-state` on Mount | `none` | `idle` | Deterministic state from first paint |
| High-Tier Active / Idle FPS Cap | `60 / 30` | `45 / 24` | Leaves GPU headroom for SILMA + Faster-Whisper |
| High-Tier Max DPR | `2.0` | `1.5` | Reduces pixel fill rate by ~44% on HiDPI displays |
| SwiftShader Measured `rafFps` | `6.0 FPS` | `6.7 FPS` | Slight software-WebGL improvement despite richer 3-point lighting |
| Measured `avgFrameMs` (SwiftShader) | N/A (unreported on initial mount) | `24.38 ms` | Measured over active idle frames |
| Hidden-Tab Pause | Verified in Playwright | Verified in Playwright | `active: false`, 0 background frames when leaving Robot tab |
| `prefers-reduced-motion: reduce` | Verified in Playwright | Verified in Playwright | Stops continuous RAF loop deterministically |

### Responsive Matrix (`30 / 30` Viewport × Screen Checks Passed)

Every screen (`voice`, `home`, `exam`, `chat`, `history`, `devices`) was programmatically verified across all 5 required viewports (`320px`, `390px`, `768px`, `1280px`, `1920px`):

- **Horizontal Overflow (`scrollWidth <= innerWidth + 1`):** `0` overflows across all 30 combinations.
- **Zero Face / Card Overlap:** Verified visually on `320px`, `390px`, `768px`, `1280px`, and `1920px`.
- **Navigation Bar Consistency:** `5` tabs (`الرئيسية | الدردشة | يرعاني | السجل | الإعدادات`) on all 5 viewports with `>= 44px` touch targets.
- **Console / CSP Errors:** `0` uncaught JS errors and `0` CSP violations (only the expected unauthenticated `401` probe on `/api/v1/auth/me` before login).

---

## 5. Verification Results (Automated vs. Physical)

### Automated Software Verification (Completed)
- **Clean Architecture Boundary Check:** `python scripts/check_architecture.py` — **PASS** (`Domain -> Application -> Infrastructure -> Api`).
- **Release Build:** `dotnet build MediCareAI.slnx -c Release` — **PASS** (`0 Warnings, 0 Errors`).
- **JavaScript Unit & Security Suite:** `node --test tests/wwwroot/wwwroot.test.mjs` — **PASS (`50/50`)** including the new P22 product experience 2.0 test.
- **Local Backend Integration Smoke Suites (against Release `MediCareAI.Api.dll`):**
  - `scripts/p16_exam_smoke.py` — **PASS**
  - `scripts/p17_journey_smoke.py` — **PASS**
  - `scripts/p18_speech_quality_smoke.py` — **PASS**
  - `scripts/p20_validation_smoke.py` — **PASS**
- **Local Visual & Responsive CDP Audit:** `0` horizontal overflows across all 30 screen×viewport pairs (`320, 390, 768, 1280, 1920`).
- **GitHub Actions CI (Full Backend + Playwright Desktop/Tablet/Mobile E2E + Firmware Native Tests):** Verified on the pushed P22 commit (links recorded in Draft PR `#14` and the P22 delivery summary).

### Pending Physical Hardware & Human Acceptance (Not Yet Executed by User)
The following checks require physical presence with the real laptop/phone browser, GPU speech worker, and ESP32 sensor kit:
1. Subjective Arabic voice + 3D mouth-sync smoothness check during live SILMA TTS speech on RTX A3000 GPU.
2. Live pointing gesture check on physical device while running a full guided examination (`MLX90614` + `MAX30100` + `HW-511`) and reviewing completed results.
3. Physical touch ergonomics and elderly-readability verification on the user's real smartphone screen over LAN HTTPS (`https://<LAN-IP>:5443`).
4. Confirming zero GPU stutter when Faster-Whisper STT + SILMA TTS + Three.js WebGL run concurrently on the physical machine.

---

## 6. Local Launch & Field-Test Commands

Start the full local stack (Speech Worker + ASP.NET Core Server + Readiness Checks):

```powershell
Set-Location "D:\IoT Project\MediCareAI"
.\scripts\start_yaraani.ps1 -CheckOnly
.\scripts\start_yaraani.ps1
```

Then open the application in Chrome/Edge on the desktop or phone browser (`https://localhost:5443` or `https://<LAN-IP>:5443`), sign in, and verify:
1. Clean login screen without engineering/management clutter.
2. Robot screen opens first with automatic greeting, crisp 3-point lighting, and zero overlap.
3. Switch across **`الرئيسية` | `الدردشة` | `يرعاني` | `السجل` | `الإعدادات`** — verify latest confirmed results on Home, scoped exam starts (`حرارة` / `نبض` / `أكسجين` / `شامل`), clean Arabic History labels, and collapsible technical diagnostics in Settings.
4. Run a physical examination on the ESP32 kit to verify pointing gestures, mic suspension during measurement, and clean result presentation.

---

## 7. Remaining Limitations & Deferred Scope

- External physical microphone/speaker hardware remains deferred by owner decision; voice interaction uses the phone/laptop microphone and speakers.
- All sensor measurements remain educational prototype readings (`حرارة السطح` vs. core body temperature; no clinical diagnosis or prescription).
- No additional frameworks, CDNs, or new AI/speech models were introduced.
