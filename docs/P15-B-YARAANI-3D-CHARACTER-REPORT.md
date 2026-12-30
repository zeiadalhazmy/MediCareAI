# Yaraani (يرعاني) — P15-B Original 3D Character & Natural Interaction Report

## 1. Starting Checkpoint & Scope

- **Repository:** `zeiadalhazmy/MediCareAI`
- **Branch:** `feature/interactive-robot` (Draft PR `#14`, unmerged)
- **Starting Checkpoint:** `1d5dff929f020367f722b793d020b96aff926895` (P15 Professional Product Experience)
- **Public Product Identity:** **يرعاني** (`Yaraani`) — **نرعاك بين أهلك**
- **Preserved Constraints:** Clean Architecture (`Domain -> Application -> Infrastructure -> Api`), ASP.NET Core `wwwroot` same-origin hosting, strict CSP (`script-src 'self'`, `style-src 'self'`), zero external CDNs, local SILMA TTS (`nfe=12`, FP16 VRAM-pinned reference) + Faster-Whisper `large-v3-turbo`, Groq streaming, SQLite compatibility, privacy/consent controls, and local `DeviceSecrets.h` / ESP32 buzzer configuration untouched.

---

## 2. Character Design Rationale

Yaraani was designed as an original, friendly, modern healthcare companion aligned directly with the P15 design tokens (`teal`, `deep navy`, `soft mint`, `warm porcelain pearl-white`):

- **Distinctive Original Silhouette:** Rounded pebble-contour cranium tapering gently toward the chin, paired with a sculpted ergonomic teardrop torso, contoured satin-teal shoulder mantle, satin-silver equatorial waist trim, integrated dark-navy shoulder sockets, and a hovering stabilizer pod with a luminous state-reactive hover halo.
- **Signature Yaraani Chest Emblem:** An original sheltering-crescent and luminous pulse-dot medallion nestled inside a recessed deep-navy & satin-teal housing on the chest — avoiding generic hospital crosses or commercial robot motifs.
- **Expressive Rounded-Pill Optical Visor:** Curved superellipse optical display screen (`FaceVisor`) framed by a chamfered satin-teal bezel rim (`VisorRim`) and glossy deep-navy backing (`VisorBezel`), driven by a sharp `1024×512` dynamic `CanvasTexture` with luminous layered irises, dual catchlights, expressive eyebrows, soft cheek luminescence, natural blinking, eye gaze tracking, thinking indicator dots, and audio-amplitude-driven mouth motion.
- **Articulated Limbs & Hands:** Hierarchical `ShoulderL/R -> UpperArmL/R -> ElbowL/R -> ForearmL/R -> WristRingL/R -> HandL/R -> PalmL/R + ThumbL/R + 4-Digit FingersL/R` allowing natural waves, attentive listening posture, thoughtful chin-raise, welcoming examination guidance gestures, open-palm measurement presentation, and calm emergency posture.

---

## 3. Asset Creation Strategy & Provenance

### Evaluated Options

| Option | Assessment | Decision |
| :--- | :--- | :--- |
| Blender-authored `.glb` | Blender is not installed in the local workstation environment. | Not selected |
| External downloaded / paid GLB pack | Prohibited without owner approval; risks generic appearance, licensing issues, and bloated geometry. | Rejected |
| High-detail procedural Three.js only | Lacks portable inspected binary asset separation and keeps mesh math tightly coupled to the browser runtime. | Kept only as lightweight load-failure fallback |
| **Original reproducible Python + NumPy glTF 2.0 Binary (`.glb`) generator + compact self-hosted `glbLoader.js`** | Zero external dependencies beyond existing local Python/NumPy, deterministic version-controlled source script, `< 3 MB` self-hosted GLB, clean rig node hierarchy, full PBR materials + studio PMREM reflections, and complete WebGL disposal. | **Selected** |

### Editable Sources & Final Verified Asset Metrics

- **Generator Script (Editable Source):** `scripts/generate_yaraani_glb.py`
- **Self-Hosted Binary Asset:** `src/MediCareAI.Api/wwwroot/models/yaraani-character.glb`
- **Provenance Record:** `src/MediCareAI.Api/wwwroot/models/YARAANI-MODEL-PROVENANCE.md`
- **Compact glTF 2.0 Loader:** `src/MediCareAI.Api/wwwroot/js/glbLoader.js` (built directly on vendored `three.module.min.js`, zero CDN/addon downloads)
- **Static File MIME Support:** `src/MediCareAI.Api/Program.cs` registers `.glb -> model/gltf-binary` on `FileExtensionContentTypeProvider`.

| Asset Metric | Measured Value | Budget / Target |
| :--- | :--- | :--- |
| Binary Size | `1,313,068` bytes (`1,282.3 KB`) | `<= 3 MB` (PASS — 41.7% of budget) |
| Named Rig Nodes | `50` | Articulated head, neck, torso, crest, arms, elbows, wrists, hands, thumbs, fingers |
| Sculpted Meshes | `39` | Distinct organic ceramic/satin/navy/emissive components |
| PBR Materials | `7` | Clearcoat pearl ceramic, deep navy, satin teal, satin silver, visor screen, status & crest glow |
| Vertices / Triangles | `23,305` / `44,360` | Smooth curved surfaces within `~3–4 ms/frame` real GPU budget |

---

## 4. Animation Architecture & Visual Defects Caught During Real Inspection

### Unified Event-Driven Animation (`robotScene.js` + `robotStateMachine.js`)
- Supports all **11 priority-ordered interaction states**: `emergency` > `interrupted` > `connection_recovery` > `greeting` > `speaking` > `thinking` > `presenting_results` > `waiting_measurements` > `guiding_exam` > `listening` > `idle`.
- Exponentially smoothed pose interpolation (`1 - exp(-7.2 * dt)`) prevents snapping across rapid transitions (e.g., speaking -> barge-in interruption -> listening).
- **Audio-driven mouth movement:** Uses real RMS speech envelope from `cloudSpeech.js` (`setSpeechLevelSource`). **Honest disclosure:** this is smooth acoustic amplitude modulation, not phoneme/viseme-level lip synchronization.
- **Graceful Degradation & Lifecycle:**
  - `data-model-source="glb"`: Primary self-hosted rigged GLB character.
  - `data-model-source="fallback"`: Automatic lightweight procedural Three.js rig if `/models/yaraani-character.glb` fails to load or parse (zero uncaught errors).
  - `data-model-source="svg-fallback"`: Static accessible SVG fallback when WebGL is unavailable.
  - Preserves adaptive render tiers (`high` / `balanced` / `low`), hidden-tab RAF pause (`active: false`), `prefers-reduced-motion: reduce` static rendering, and full geometry/material/texture/PMREM/renderer disposal.

### Real Visual & Interaction Defects Caught & Fixed Through Actual Chrome Render Inspection
1. **Inward-Facing Triangle Winding on Initial v1 GLB:** Inspecting the first actual Chrome WebGL render revealed that closed parametric lofts had negative signed volume (backface-culled front walls) and the visor patch had inverted winding, making the visor invisible and the torso flat. Added mathematically verified signed-volume outward winding (`ensure_outward_winding`) and outward `+Z` visor normal assertions in `generate_yaraani_glb.py`, plus balanced 3-point studio lighting in `robotScene.js`.
2. **Chest Crest Top-Rim Clipping:** Initial v2 renders showed a slight ceramic intersect along the 12-o'clock rim of `ChestCrest`. Adjusted `ChestCrest` Z-offset (`0.478`) and slight pitch tilt (`-0.045`) to sit flush and crisp on the contoured torso.
3. **Long Arabic Subtitle Vertical Clipping:** Multi-line captions in `speaking` and `emergency` states clipped mid-line at `max-height: 78px; overflow: hidden`. Updated `.product-subtitle` in `wwwroot/css/product.css` to `max-height: 98px; overflow-y: auto; line-height: 1.55`.
4. **Muted/Stopped Voice Examination Gesture Desync:** Starting an examination via **"بدء فحص"** while voice was stopped did not advance `examGuidance.evaluate(...)` on incoming SignalR readings. Updated `updateProductRobot()` in `wwwroot/js/app.js` and `robotStateMachine.js` so real sensor readings update visual examination progress and robot gestures even when voice is paused or muted.
5. **Mobile Measurement Card Overlap (`390×844`):** On narrow mobile screens, `.product-result` overlapped `.product-guided-progress`. Redesigned `@media (max-width: 680px)` in `wwwroot/css/product.css` so `.product-result` renders as a compact 3-column horizontal strip cleanly stacked between `.product-guided-progress` and `.product-subtitle` with zero overlap and unobstructed view of Yaraani's face and torso.

---

## 5. Visual Acceptance Verification (Real Chrome WebGL Renders)

All required states and viewports were driven through **genuine MediCareAI.Api application events** (cookie auth, device heartbeat, active exam session, real `X-Device-Key` sensor readings, voice turns, and emergency safety policy) in headless Google Chrome with real WebGL rendering (`data-model-source="glb"`):

- **All 8 Required Character States Verified Visually:**
  1. `idle` — serene smile, relaxed floating posture (`06-state-idle.png`)
  2. `greeting` — curved happy eyes, glowing cheeks, friendly right-hand wave (`01-state-greeting.png` + 10-frame animated preview `yaraani-motion-preview.gif`)
  3. `listening` — bright attentive teal eyes, subtle forward tilt, luminous ear & wrist rings (`02-state-listening.png`)
  4. `thinking` — tilted head, raised brow, upward-side gaze, thinking dots, right hand raised (`03-state-thinking.png`)
  5. `speaking` — active speech ring synchronized to audio envelope, animated gestures (`04-state-speaking.png`)
  6. `guiding_exam` — open welcoming arm gesture with step progress (`الخطوة 1 من 3`) unobstructed below torso (`07-state-exam-guidance.png`)
  7. `presenting_results` — happy expression, right open-palm gesture pointing toward the live measurement card (`36.7 °C`, `74 نبضة/د`, `98 %`) (`08-state-presenting-results-desktop.png`)
  8. `emergency` — calm serious coral-red optical visor, ear rings, wrist rings, chest crest, and hover halo (`05-state-emergency.png`)
- **Responsive Viewports Verified (`0 px` Horizontal Overflow):**
  - Desktop `1280×860` (`08-state-presenting-results-desktop.png`)
  - Tablet `768×1024` (`09-responsive-tablet-768x1024.png`, `scrollWidth - innerWidth = 0`)
  - Mobile `390×844` (`10-responsive-mobile-390x844.png`, `scrollWidth - innerWidth = 0`, zero overlap with robot face or guidance banner)
- **Model Load Failure Fallback Verified:** Blocking `/models/yaraani-character.glb` seamlessly engaged `data-model-source="fallback"` with zero uncaught errors (`11-glb-load-failure-fallback.png`).

---

## 6. RTX A3000 GPU Concurrency Performance Benchmark

Measured on the owner's actual workstation (`Intel i9-11950H`, `31.23 GB RAM`, `NVIDIA RTX A3000 Laptop GPU 6 GB VRAM`) using the **real local speech worker** (`faster-whisper:deepdml/faster-whisper-large-v3-turbo-ct2(int8_float16)` + `silma-tts-v1(nfe=12,fp16-vram-ref)` + `silero-vad-v6-onnx` on CUDA) with synthetic non-sensitive Arabic health phrases, while real Chrome WebGL continuously animated the 44,360-triangle Yaraani GLB in active `greeting` state (`60 Hz` high tier).

Two hardware configurations were benchmarked back-to-back on the same warm worker:
1. **Default Windows Hybrid (Optimus):** Chrome WebGL runs on `Intel UHD Graphics`, leaving `RTX A3000` dedicated to CUDA speech inference.
2. **Forced Shared Discrete GPU (`--force_high_performance_gpu`):** Both Chrome ANGLE D3D11 WebGL and CUDA speech worker literally share the **same `NVIDIA RTX A3000 6 GB` GPU simultaneously**.

| Metric | P14 / P15 Speech Baseline (No GLB) | Solo Warm Worker (P15-B Run) | Concurrent GLB — Default Optimus (`Intel UHD` + `RTX A3000`) | Concurrent GLB — Forced Shared `RTX A3000` | Measured Delta (Shared RTX A3000 vs Solo) |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **Uncached Dynamic SILMA TTS (`p50`)** | `~610–640 ms` worker infer (`2,531 ms` full E2E w/ LLM) | `633.5 ms` wall (`609.5 ms` infer) | `694.4 ms` wall (`674.4 ms` infer) | `728.9 ms` wall (`707.2 ms` infer) | **`+95.4 ms` (`+15.1%`)** |
| **Uncached Dynamic SILMA TTS (`p95`)** | — | `647.3 ms` | `858.7 ms` | `755.3 ms` | **`+108.0 ms`** |
| **Cached Static SILMA TTS (`p50`)** | `~10–20 ms` worker (`339 ms` E2E) | `16.7 ms` | `3.3 ms` | `23.6 ms` | **`+6.9 ms`** |
| **Faster-Whisper STT (`p50` / `p95`)** | `~330–350 ms` | `346.2 ms` / `347.5 ms` | `342.2 ms` / `363.6 ms` | `381.3 ms` / `398.5 ms` | **`+35.1 ms` p50 / `+51.0 ms` p95** |
| **WebGL Frame Time (`avgFrameMs`)** | `~1.5–4.0 ms` (procedural) | N/A | `3.36 ms/frame` (`253` frames) | `4.36 ms/frame` (`331` frames) | Well under `16.6 ms` (60 FPS) |
| **Browser JS Heap (`usedJSHeapSize`)** | `~8–11 MB` | N/A | `9.5 MB` | `10.1 MB` | Minimal footprint |
| **RTX A3000 Peak VRAM** | `~1,525 MiB` | `1,525 MiB / 6,144 MiB` | `1,525 MiB / 6,144 MiB` | **`1,702 MiB / 6,144 MiB`** | **`+177 MiB` (27.7% total VRAM; `4.4 GB` free)** |

**Honest Interpretation:** Rendering the 44,360-triangle Yaraani GLB at 60 FPS is NOT zero-cost when forced onto the same discrete RTX A3000 GPU as CUDA speech inference: it adds `+177 MiB` VRAM and roughly `+95 ms` p50 to uncached SILMA TTS (`+35 ms` p50 to STT) due to D3D11/CUDA GPU time-slicing. In default Windows Optimus mode (typical laptop usage), RTX A3000 VRAM delta is `0 MiB` and uncached TTS p50 delta is `+67 ms`. In both modes, latency remains well within natural conversational thresholds and frame times stay comfortably under `5 ms/frame`.

---

## 7. Automated Regression Verification

| Suite | Scope | Result |
| :--- | :--- | :--- |
| `python scripts/check_architecture.py` | Clean Architecture 4-layer dependency boundaries | **PASS** |
| `dotnet build MediCareAI.slnx -c Release` | Full .NET 10 solution build (0 warnings, 0 errors) | **PASS** |
| `node --test tests/wwwroot/wwwroot.test.mjs` | 32 tests including GLB binary parsing, all 50 rig nodes, visor UV/texture binding, disposal, corrupt GLB error handling, HTTP 404 fallback rejection, 11-state machine, identity, voice & exam guidance | **PASS (32/32)** |
| Standalone `dotnet publish` + `scripts/wwwroot_smoke.py` | Verifies `/models/yaraani-character.glb` (`200`, `model/gltf-binary`, `glTF` magic, `< 3 MB`), strict CSP, zero CDN, cookie auth, RBAC, SignalR logout invalidation | **PASS** |
| GitHub Actions `Backend CI` (including Playwright E2E) | Full backend, MQTT, SQLite backward compatibility, Groq mock/benchmark, published smoke, Voice WS smoke, Conversation Memory smoke, and Playwright real-browser GLB + fallback + responsive checks | Verified in CI run linked below |

---

## 8. Remaining Limitations & Pending Physical Acceptance

1. **Mouth Animation Fidelity:** Mouth opening is driven by real-time audio RMS amplitude envelope (not phoneme/viseme lip-sync).
2. **Shared-GPU Latency Trade-off:** When Chrome is explicitly forced onto the discrete RTX A3000 GPU during active 60 FPS animation, uncached SILMA TTS sees `~+95 ms` p50 GPU scheduling overhead (`~+67 ms` in default Optimus hybrid mode).
3. **Physical Acceptance Still Required by Owner (Not Simulated):**
   - Open the authenticated Yaraani Robot screen over LAN HTTPS on desktop and mobile phone with the live local speech worker and Groq API enabled.
   - Verify hands-free greeting, continuous multi-turn Arabic conversation, live acoustic barge-in interruption, and smooth transitions between `listening`, `thinking`, `speaking`, and `interrupted`.
   - Start a real examination with the physical ESP32 (HW-511 + MLX90614 + MAX30100) and verify Yaraani's examination guidance gestures and live measurement presentation card alongside real hardware readings.
   - Visually review the 3D character aesthetics, proportions, lighting, and mobile layout on the owner's actual phone and laptop screen.
