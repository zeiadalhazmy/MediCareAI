# Yaraani (يرعاني / MediCareAI) — P14 Product Development & Quality Refinement Report

## 1. Starting & Final Repository State

- **Repository:** `zeiadalhazmy/MediCareAI`
- **Branch:** `feature/interactive-robot` (Draft PR `#14` — kept open, not merged)
- **Starting Checkpoint:** `6b1e4f91c29b302878e1d76949e433ea2ad13ee4` (P13-09)
- **Local Untouched Files Preserved:** `firmware/esp32/MediCareAI/MediCareAI.ino` (`BuzzerEnabled = true`), `DeviceSecrets.h`, TLS certificates, SQLite data, and `src/MediCareAI.Api/Properties/`.
- **Speech Environment:** Preserved on `D:\IoT Project\MediCareAI-Speech` (`faster-whisper:deepdml/faster-whisper-large-v3-turbo-ct2(int8_float16)`, `silma-tts-v1(nfe=12)`, `silero-vad-v6-onnx`, official MIT female reference `ar.ref.24k.wav` `3.64 s`) — zero extra model downloads, zero paid services added.

---

## 2. Centralized Product Identity (`يرعاني` — `نرعاك بين أهلك`)

Public-facing identity is now centralized in two authoritative modules while keeping `MediCareAI` strictly for internal repository/namespace/API identifiers:

- **Backend:** `src/MediCareAI.Domain/ProductIdentity.cs` (`PublicNameAr = "يرعاني"`, `PublicNameEn = "Yaraani"`, `SloganAr = "نرعاك بين أهلك"`, `SelfIntroductionAr = "أنا يرعاني، رفيقك الصحي الذكي. نرعاك بين أهلك."`, `WelcomeGreetingAr`, `InternalName = "MediCareAI"`). Exposed via `GET /api/v1/capabilities` (`productName`, `productNameEn`, `productSlogan`).
- **Frontend:** `src/MediCareAI.Api/wwwroot/js/identity.js` imported by `productExperience.js` and `app.js`, aligned with `wwwroot/index.html` (`<title>يرعاني — نرعاك بين أهلك</title>`, `<meta name="application-name" content="يرعاني" />`, `<meta name="description" ... />`).
- **Applied Consistently Across:**
  - Application HTML title & metadata (`index.html`)
  - Login screen & top header brand lockup (`يرعاني` + `نرعاك بين أهلك`)
  - Home screen hero & About screen (`عن يرعاني`)
  - Robot welcome greeting & Arabic/Yemeni identity Q&A (`من أنت`, `مين انت`, `ايش اسمك`, `وش اسمك`, `عرفني بنفسك` → `"أنا يرعاني، رفيقك الصحي الذكي. نرعاك بين أهلك."`, without repeating the slogan unnecessarily in normal replies)
  - AI system instructions (`GroqAiProvider.cs`, `SimulationAiProviders.cs`)
  - Privacy/settings notices and speech worker startup pre-cached greetings (`speech_worker/worker.py`).
- **Strict Honesty:** No invented developer names, university/hospital affiliations, clinical certifications, or unverified capabilities.

---

## 3. Personality & Conversational Intelligence Improvements

- **`src/MediCareAI.Infrastructure/Ai/GroqAiProvider.cs`:** Refined `BuildSystemPrompt` for a warm, calm, human, non-robotic Arabic companion personality for **يرعاني**:
  - Explicitly understands common Yemeni Arabic expressions (`ايش`, `مالي`, `راسي يوجعني`, `دايخ`, `سخونة`, `بردة`, `بطني تمغصني`, `حلقي يحرقني`, `فيني تعب`, `شلّيت قياس`) and responds naturally in clear Arabic.
  - Answers directly in sentence 1 (never repeats/paraphrases the user's question), keeps replies concise (1–3 natural sentences), asks at most one relevant follow-up question, avoids repetitive disclaimers, preserves genuine medical caution and emergency escalation, and strictly distinguishes current live readings from completed/historical exam snapshots and prior summaries.
- **`src/MediCareAI.Application/ConversationMemoryUseCases.cs`:** Expanded symptom extraction with Yemeni Arabic triggers (`مصدع`, `راسي`, `سخانة`, `مغص`, `تمغصني`, `حرقة`, `تعبان`, `هلكان`, `زكمه`) so structured summaries reflect user-reported Yemeni phrasing accurately without fabricating diagnoses.
- **`speech_worker/worker.py`:** Added non-private Arabic/Yemeni medical domain conditioning (`ARABIC_STT_INITIAL_PROMPT`) to Faster-Whisper so `"يرعاني"`, `"راسي يوجعني"`, `"ايش"`, and measurement terms transcribe cleanly (verified 100% accurate in round-trip ASR below).

---

## 4. Comprehensive Product Quality Audit — Verified Defects & Root Causes

| Severity | Area | Verified Defect & Root Cause | Fix Implemented |
|---|---|---|---|
| **Critical** | Local TTS Latency (`worker.py`) | `silma.infer()` reloaded `ref_file` from disk, ran MD5 + `torchaudio.load` + RMS + CPU→GPU transfer + `mel_spec(cond)` STFT on *every* utterance, copied an unused spectrogram GPU→CPU, **and** wrapped FP16-loaded `ema_model` weights in `torch.amp.autocast("cuda", dtype=torch.bfloat16)`, adding `~1,640 ms` of mixed-precision cast & preprocessing overhead per segment. | Precompute & pin `ref_mel` ONCE in VRAM at startup (`_prepare_silma_fast_reference`); invoke `ema_model.sample(cond=ref_mel)` + `vocoder.decode()` directly in native checkpoint precision (`float16`) with `allow_tf32=True` & `cudnn.benchmark=True`; drop unused spectrogram copy. **Result: `-41%` to `-45%` faster (`4.14 s → 2.53 s` dynamic first audio) with identical/cleaner pronunciation.** |
| **Critical** | Arabic Number Pronunciation (`worker.py`) | Because `enable_normalizer=False` (NeMo/pynini unavailable on Windows), raw ASCII digits (`36.4`, `74`, `98`) were fed directly to SILMA's Arabic phonetic vocab, producing unintelligible speech (`سيسك ستسافة` for `36.4`). | Implemented deterministic zero-dependency `normalize_numbers_for_arabic_tts()` converting ASCII and Eastern Arabic-Indic numbers/decimals into spoken Arabic words right before SILMA inference. **Result: `36.4`, `74`, and `98%` verified 100% exact via Faster-Whisper round-trip.** |
| **Critical** | Conversation Memory Deletion (`SqliteSimulationStore.ConversationMemory.cs`) | Deleting a summary (`DELETE /api/v1/conversations/summaries/{id}`) while a WebSocket session remained open or a background checkpoint `Task.Run` was queued allowed `UpsertConversationSummary` (`INSERT ... ON CONFLICT`) to **resurrect** the deleted summary. | Added additive R05-compatible `deleted_conversation_summaries` tombstone table written atomically inside `DeleteConversationSummary`; `UpsertConversationSummary` refuses to resurrect tombstoned IDs. Verified with live open-WS anti-resurrection test. |
| **High** | Streaming First-Segment Latency (`VoiceWebSocketEndpoint.cs`) | `IncrementalSpeechSegmenter` used a uniform `95`-char ceiling even on Segment 0, delaying first SILMA synthesis on long opening sentences. | Added `firstMaxSegmentChars = 64` for Segment 0 while keeping `95` chars for subsequent segments, starting audio playback earlier without cutting mid-word or mid-number. |
| **Medium** | Continuation Context Loss (`VoiceWebSocketEndpoint.cs`) | `continueSummaryId` was cleared *before* `PrepareVoiceStream` succeeded, so a transient error or `consent_required` dropped the user's conversation continuation link. | Clear `continueSummaryId` only after a successful reply turn completes. |
| **Medium** | Search Storm & Timer Leak (`wwwroot/js/app.js`) | Typing in `#summary-search-input` fired an un-debounced HTTP request on every keystroke with no cleanup on logout/`destroy()`. | Added `180 ms` debounce timer cleaned up in `clearSignedInState()` and `destroy()`. |
| **Medium** | Accessibility & Keyboard (`productExperience.js`, `app.js`) | `#product-consent-sheet` modal had no `Escape` key dismissal, and `#product-avatar` lacked `role="img"`. | Added `Escape` key handler (cleaned up on `destroy()`), `role="img"` on `#product-avatar`, and explicit `aria-label` on caption toggle. |
| **Low** | Testability / Host Isolation (`wwwroot/js/voice.js`) | Bare `setTimeout` / `clearTimeout` calls bypassed injected `host` timers. | Routed timers through `host.setTimeout ?? setTimeout` / `host.clearTimeout ?? clearTimeout`. |

---

## 5. Before / After Real Performance Measurements (RTX A3000 6 GB)

### A. Sub-Stage SILMA TTS Profiling (5 Arabic Phrases, `NFE=12`, Official `3.64 s` Female Ref)

| Configuration | Median Latency | Mean Latency | Pronunciation (Whisper Round-Trip) |
|---|---:|---:|---|
| P13-09 Baseline (`silma.infer` + `autocast(bf16)` + per-call reload/STFT) | `4,026.4 ms` | `3,906.1 ms` | Clear words, **garbled numbers** (`36.4` → gibberish) |
| Direct VRAM `ref_mel` + Native BF16 weights (`1.0 s` pad) | `2,320.4 ms` | `2,217.9 ms` | Slight slurring from 7-bit BF16 mantissa |
| Direct VRAM `ref_mel` + Native FP16 weights + `0.20 s` tight pad | `2,120.8 ms` | `1,930.5 ms` | Faster rate clipped final syllables (`أهلك` → `أهل`) — **rejected** |
| **P14 Adopted: Direct VRAM `ref_mel` + Native FP16 weights (`1.0 s` official pad) + Arabic Number Normalizer** | **`2,203.4 ms`** | **`2,131.1 ms`** | **100% exact words AND 100% exact numbers (`36.4 °C`, `74 bpm`, `98%`)** |

*Note on Vocoder & Memory:* Vocos `vocoder.decode()` takes only `8–20 ms` (`< 1%` of TTS time); `> 99%` of remaining TTS time (`~2.15 s`) is the 12-step DiT transformer ODE loop on RTX A3000. Peak worker GPU VRAM delta is `+1,525 MB` (`1,537 MB → 3,062 MB` out of `6,144 MB`).

### B. Integrated End-to-End Pipeline (Real `worker.py` + Real `MediCareAI.Api` WSS, 30 Turns + 10 STT Clips)

| Stage / Metric | P13-09 Before | P14 After | Notes |
|---|---:|---:|---|
| **Uncached dynamic first playable audio** (`p50` / `p95`, 10 unique turns) | `4,144.0 ms` / `4,959.7 ms` | **`2,531.4 ms` / `2,783.0 ms`** | **`-39%` p50 (`-1.61 s`), `-44%` p95 (`-2.18 s`)** |
| **Uncached SILMA TTS Segment 0 inference** (`p50` / `p95`) | `~3,850 ms` / `4,165.0 ms` | **`2,184.8 ms` / `2,436.3 ms`** | Precomputed VRAM `ref_mel` + native FP16 |
| **Cached responses (greetings, intro, exam cues)** (`p50` / `p95`, 15 turns) | `360.3 ms` / — | **`339.4 ms` / `381.6 ms`** | RAM cache expanded to 64 items, Yaraani greetings pre-warmed |
| **STT inference** (`faster-whisper-large-v3-turbo` CUDA, 10 Arabic/Yemeni clips) | `1,135.2 ms` / `1,270.3 ms` | **`1,195.3 ms` / `1,227.4 ms`** | `vad_filter=True` vs `False` diff is only `15 ms`; kept `True` for hallucination safety |
| **STT / TTS Python lock queue wait (`p50`)** | `0.0 ms` / `0.0 ms` | **`0.0 ms` / `0.0 ms`** | Zero lock contention |
| **LLM streaming TTFT / total** (realistic SSE mock @ 180 ms TTFT) | `183.9 ms` / `463.6 ms` | **`183.6 ms` / `464.4 ms`** | Live Groq cloud streaming not run here (`GROQ_API_KEY` not set in non-interactive shell) |
| **Server-side barge-in cancellation (`audio_stop` ack)** | `1.3 ms` / `3.7 ms` | **`1.2 ms` / `3.9 ms`** | `5/5` clean cancels, `0` stale audio |
| **Reliability (`25` full turns + `5` barge-ins)** | `30/30` | **`30/30` (`0` missing, `0` dup, `0` stale)** | Verified with live GPU worker |

### C. Verified Arabic, Yemeni & Numerical Round-Trip Pronunciation (SILMA → Whisper)
- `أهلاً يا يرعاني، راسي يوجعني من الصباح` → `أهلا يا يرعاني، راسي يوجعني من الصباح.`
- `ايش نتيجة حرارة السطح والنبض؟` → `ايش نتيجة حرارة السطح والنبض.`
- `حرارة السطح المسجلة هي 36.4 درجة مئوية.` → `حرارة السطح المسجلة هي 36.4 درجة مئوية.`
- `معدل النبض مستقر عند 74 نبضة في الدقيقة.` → `معدل النبض مستقر عند 74 نبضة في الدقيقة.`
- `تقدير تشبع الأكسجين هو 98 بالمئة.` → `تقدير تشبع الأكسجين هو 98%`

---

## 6. Regression, Security & Privacy Verification

- **Clean Architecture:** `python scripts/check_architecture.py` — **PASS**.
- **.NET 10 Release Build:** `dotnet build MediCareAI.slnx -c Release` — **0 warnings, 0 errors**.
- **Vanilla Web UI Unit & Security Tests:** `node --test tests/wwwroot/wwwroot.test.mjs` — **30/30 PASS** (includes P14 centralized `يرعاني` identity & Arabic/Yemeni self-intro pattern tests, CSP, XSS, synced captions, adaptive VAD, anti-echo).
- **Groq Mock & Benchmark:** `scripts/groq_mock_smoke.py` & `scripts/groq_benchmark.py --mode mock` — **PASS**.
- **Conversation Memory & Anti-Resurrection:** `scripts/conversation_memory_smoke.py` — **PASS** (SSE streaming, decimal protection, consent enforcement, idempotent checkpoints, cross-user isolation `404`, selective untrusted historical context, restart persistence, **and live open-WS tombstone verification preventing deleted summary resurrection**).
- **MQTT, Idempotency & ESP32 Tests:** `mqtt_smoke.py`, `idempotency_smoke.py`, C++ `mqtt5_packet_test`, `sensor_quality_test`, `indicators_test`, `tls_verify_test` — **PASS**.
- **R05 SQLite Backward Compatibility:** Real R01 (`0558fa9b`) DB upgraded cleanly with additive `user_preferences`, `voice_conversation_summaries`, and `deleted_conversation_summaries` tables — **PASS**.
- **HTTPS/WSS/MQTT TLS/RBAC & Playwright Desktop/Mobile E2E:** `security_smoke.py`, `wwwroot_smoke.py` (including `/js/identity.js`), `tests/wwwroot/e2e_playwright.py` (verifying `يرعاني`, `نرعاك بين أهلك`, zero-scroll layouts, zero CSP errors, zero external requests, persistent preferences, and summaries UI) — **PASS**.

---

## 7. Remaining Limitations (Honest Assessment)

1. **Physical Acoustic Verification Pending:** Automated & synthetic benchmarks do not replace physical room-acoustic testing (real laptop/phone microphone AEC, genuine human barge-in latency `< 300 ms`, natural Yemeni/Arabic conversational pauses, and live Groq `GROQ_API_KEY` cloud latency).
2. **STT Hardware Floor (`~1.19 s`):** `faster-whisper-large-v3-turbo` (`809M` params) on RTX A3000 runs at `~1.19 s` per short clip. Faster models (`small` / `medium`) would cut STT to `~450 ms` but risk reducing Yemeni Arabic accuracy — we preserved `large-v3-turbo` per P14 instructions.
3. **Uncached Dynamic TTS Floor (`~2.18 s` inference / `~2.53 s` TTFA):** After eliminating all `~1.64 s` of redundant preprocessing and FP16↔BF16 cast overhead, the remaining `~2.18 s` is pure 12-step DiT transformer math on the RTX A3000 GPU. Further reduction would require either `NFE < 12` (risks pronunciation quality) or a faster GPU / different model architecture (requires owner approval).

---

## 8. Visual Design Direction & Implementation Proposal for Yaraani (`يرعاني`)

*(Proposal only — no unapproved asset purchases or disconnected prototypes created.)*

### Evaluation of Current 3D Avatar (`wwwroot/js/robotScene.js`)
- **Strengths:** Offline zero-CDN local Three.js WebGL, lightweight (~18 KB), zero-scroll responsive viewport, audio-driven mouth amplitude, state-colored visor, blinking, and step-specific gestures.
- **Limitations:** Composed of geometric primitives (capsule torso, spheres, cylinders) with a flat 2D canvas visor face; limited silhouette distinction, no true skeletal blendshapes for subtle emotional micro-expressions (empathy, concern, warm reassurance), and stiff limb articulation compared to a rigged character.

### Proposed Yaraani Character Concept (For Owner Approval)
1. **Visual Identity & Palette:** Warm, trustworthy Arab-home healthcare companion aesthetic — pearl-white ceramic shell, calm deep-teal (`#087a7a`) & soft mint (`#3ef2c6`) accents, subtle warm-amber glow during attentive listening, soft rounded friendly silhouette (inspired by high-craft clinical companion robots like Baymax/Moxie — approachable for elderly family members at home, embodying **"نرعاك بين أهلك"**).
2. **Rigged 3D Character Approach (Recommended):**
   - Commission or author a single lightweight, self-hosted **GLB** character (`<= 3 MB` Draco-compressed, CC0 / owned commercial license, zero external CDN) loaded via local `GLTFLoader` inside the existing `IRobotAvatar` contract (`wwwroot/js/robotScene.js`).
   - **Required Rig & Blendshapes:**
     - Skeletal bones: `Head`, `Neck`, `Spine`, `Left/Right Shoulder → Elbow → Wrist → Fingers` (for gentle open-palm greeting, finger-placement pointing toward MAX30100, holding-still palm gesture, and celebratory completion nod).
     - Facial morph targets / high-DPI expressive shader visor: `Blink`, `SmileWarm`, `EmpathySoft`, `ListeningFocus`, `ThinkingLookUp`, `JawOpen` / viseme-envelope mouth driven smoothly by Web Audio RMS + band energy.
   - **Fallback Safety:** Keep the existing procedural Three.js avatar + SVG fallback automatically if WebGL or GLB loading fails, preserving `prefers-reduced-motion` support and zero-scroll `100dvh` framing.

---

## 9. Recommended Remaining Development Roadmap

1. **P14-B (Upon Owner Approval): Rigged GLB Yaraani Character Integration** — Drop a licensed/custom GLB directly behind the existing `IRobotAvatar` interface without changing any backend or voice code.
2. **P15: Physical Field Acceptance & Live Groq Calibration** — Conduct full physical test with ESP32 sensors + live `GROQ_API_KEY`, tuning Yemeni dialect prompts and verifying real room acoustic barge-in on laptop & mobile.
3. **P16: Hardware Enclosure, Sensor Calibration & Production Hardening** — Validate MAX30100 optical shielding, MLX90614 emissivity/distance guidance, and finalize branch merge readiness once Draft PR `#14` passes full owner physical acceptance.

---

## 10. Physical Acceptance Checklist (Owner)

1. Restart **both** local terminals (`speech_worker/worker.py` and `MediCareAI.Api` on `192.168.8.111:5443` with `GROQ_API_KEY` set).
2. Open the authenticated web app and verify **يرعاني — نرعاك بين أهلك** consistently across title, login, header, home, about, robot, results, and settings.
3. Ask the robot *"من أنت؟"* or *"ايش اسمك؟"* and confirm it answers naturally: *"أنا يرعاني، رفيقك الصحي الذكي. نرعاك بين أهلك."*
4. Speak natural Yemeni/Arabic health questions (e.g., *"راسي يوجعني من الصباح"*), interrupt mid-speech, and verify noticeable latency improvement (`~2.5 s` dynamic first audio vs `~4.1 s` previously) plus crystal-clear Arabic pronunciation of numbers (`36.4 °C`, `74 bpm`, `98%`).
5. Enable summary saving, complete a short voice conversation, open `النتائج` → `ملخصات المحادثات`, verify details/continuation, delete a summary while the robot screen is active, and verify it stays deleted.
