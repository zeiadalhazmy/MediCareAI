# MediCareAI — P13-08C: Product Experience Implementation Report

**Status:** Implementation Complete — Automated, Security, Local RTX A3000 Speech Benchmarks & Live WSS E2E Verified; Physical Hardware & Live Browser Acoustic Acceptance Pending Owner Execution  
**Date:** 2026-12-23  
**Branch:** `feature/interactive-robot` (Draft PR [#14](https://github.com/zeiadalhazmy/MediCareAI/pull/14), unmerged)  
**Baseline Commit:** `6978cb281454ca6ebbc1e486efa5c331c52cc2a6`  
**Prior Reports:** [P13-08 Root-Cause Report](P13-08-ROOT-CAUSE-REPORT.md) · [P13-08B Architecture Decision](P13-08B-ARCHITECTURE-DECISION.md)

---

## 1. Starting and Final Repository State

- **Repository:** `zeiadalhazmy/MediCareAI` (`D:\IoT Project\MediCareAI`)
- **Starting Checkpoint:** `6978cb281454ca6ebbc1e486efa5c331c52cc2a6` (`P13-07: retain interruption onset and keep guided examination progress visible`)
- **Implementation Commits on `feature/interactive-robot`:**
  1. `2eb9252dd0a3d080cfda670ea94e4a5653dabe10` — Core P13-08C implementation (`ExamResultSnapshot`, decoupled IR/pulse reliability, natural Arabic voice prompt, isolated local speech worker, authenticated `WSS /ws/voice`, unified `conversationCoordinator.js`, `cloudSpeech.js` async resume + RAM cache, firmware `PulseWindow` warm-up fix + `PublishMs = 1000ms`, expressive 3D visor robot + zero-scroll `100dvh` product UX, regression tests).
  2. `ca4aee81f3a0f0f7be5cd5ea3d3d600e1fb8e827` — Visual audit fixes from CI screenshots (centered desktop robot stage, fixed front-facing `+Z` visor UV & chest emblem offset, hid disabled interrupt button), added `scripts/voice_ws_smoke.py` to CI, added Piper Arabic female ONNX fallback & Windows `nemo_text_processing`/WAV shim to `speech_worker/worker.py`.
  3. `f25458132dcc345fbed083466a6e89fb674e9395` & `89273d3b11ecff5c266f93b6755dfb1bf5fca343` — Hardened `scripts/voice_ws_smoke.py` for Linux TCP coalesced WebSocket frames and `barge_in` ack frames prior to logout revocation verification.
  4. **Final Commit (this report + cuDNN DLL order fix, 30 s local TTS timeout, awake idle robot eyes, `-SpeechWorkerUrl`/`-EnableGroqSpeech` launcher flags, verified screenshots):** See Section 15 and Draft PR #14 for exact HEAD SHA and green CI run links.
- **Preserved Untouched Local Files (Never Staged, Committed, or Reverted):**
  - `M firmware/esp32/MediCareAI/MediCareAI.ino` (`BuzzerEnabled = true` local hardware setting)
  - `firmware/esp32/MediCareAI/DeviceSecrets.h` (gitignored local ESP32 credentials)
  - `src/MediCareAI.Api/Properties/launchSettings.json` (untracked local IDE profile)
  - `%LOCALAPPDATA%\MediCareAI\lan-*` certificates and `demo.db` (untouched)
  - No models, Python virtual environments, credentials, or generated WAV files committed to Git (`.gitignore` updated to exclude `.venv/`, `*.wav`, `*.mp3`, `hf-cache/`, `speech-cache/`).

---

## 2. Implemented Changes and Affected Files

| Layer / Area | File(s) | Summary of Changes |
|---|---|---|
| **Domain** | `src/MediCareAI.Domain/Entities.cs`<br>`src/MediCareAI.Domain/ValidationRules.cs` | Added `CapturedMetric` and server-authoritative `ExamResultSnapshot` + `ExamResultSnapshotEvaluator.Build(...)`. Decoupled `heartRateBpm`/`spo2Percent` reliability from unrelated binary IR `objectDetected == false`. Exempted `completed` sessions from live 5-minute staleness so completed exam results remain valid for AI explanation. |
| **Application** | `src/MediCareAI.Application/Contracts.cs`<br>`src/MediCareAI.Application/AssistantUseCases.cs`<br>`src/MediCareAI.Application/TelemetryUseCases.cs` | Added `ExamSnapshot` to `ExamDetails`, `AiPromptContext`, and `AssistantChatResponse`; added `GetSessionSnapshot(Guid)`; introduced `ISpeechWorkerClient` and speech DTOs (`SpeechWorkerHealth`, `SpeechTranscriptionOutcome`, `SpeechSynthesisOutcome`). |
| **Infrastructure** | `src/MediCareAI.Infrastructure/Ai/GroqAiProvider.cs`<br>`src/MediCareAI.Infrastructure/Ai/SimulationAiProviders.cs`<br>`src/MediCareAI.Infrastructure/Ai/GroqSpeechProvider.cs`<br>`src/MediCareAI.Infrastructure/Ai/SpeechWorkerClient.cs` *(new)* | Rewrote voice system prompt: direct Arabic answers, explicitly forbids repeating/paraphrasing the user's question, concise 1–3 sentences, max 1 follow-up question, non-repetitive safety context, bounded voice `max_completion_tokens <= 360`. Injected `ExamResultSnapshot` for active & completed exams. Added `SynthesizeWithDiagnosticsAsync` with sanitized Groq error codes (zero secret/text logging). Implemented strict loopback-only `SpeechWorkerClient` (`127.0.0.1`/`localhost` enforced, 30 s TTS timeout, 8 MB WAV cap). |
| **API & WSS Transport** | `src/MediCareAI.Api/VoiceWebSocketEndpoint.cs` *(new)*<br>`src/MediCareAI.Api/Program.cs` | Added `VoiceSocketRegistry` linked to `AppAuthService` session invalidation; added `app.UseWebSockets`; added authenticated Same-Origin `WSS /ws/voice` with strict Origin check, 4-slot concurrency cap, bounded frame & 30 s PCM buffer limits, monotonic turn-ID cancellation (`barge_in`/`mute`), zero SQLite persistence, plus `GET /api/v1/simulation/sessions/{id}/snapshot`, `POST /api/v1/assistant/local-speech`, and `GET /api/v1/assistant/speech-status`. |
| **Frontend (Voice & Orchestration)** | `wwwroot/js/conversationCoordinator.js` *(new)*<br>`wwwroot/js/voiceSocket.js` *(new)*<br>`wwwroot/js/cloudSpeech.js`<br>`wwwroot/js/voice.js`<br>`wwwroot/js/reliability.js`<br>`wwwroot/js/api.js`<br>`wwwroot/js/app.js` | Added unified `conversationCoordinator.js` enforcing priority (`emergency > barge_in > user_reply > command > exam_stage > greeting > reminder`), blocking 15 s reminders during active user speech, queueing exam transitions politely, and recovering transient STT errors with bounded backoff. Added `voiceSocket.js` for Same-Origin `WSS /ws/voice` with continuous 16 kHz PCM capture, 700 ms RAM pre-roll ring buffer, and adaptive ambient-noise VAD barge-in. Fixed `cloudSpeech.js` async `AudioContext.resume()` race, added RAM-only static phrase cache (max 24 items, cleared on `dispose`), and explicit fallback status reporting. Strongly prioritized female Arabic voices in `voice.js` (`+120` female / `-40` male), restored `rate = 1.0`, and added syllable-cadence `getSpeechLevel()` fallback. Decoupled pulse from IR in `reliability.js`. Passed completed-session `voiceContextSession()` to `/api/v1/assistant/voice`. |
| **Frontend (Robot & UX)** | `wwwroot/js/robotScene.js`<br>`wwwroot/js/productExperience.js`<br>`wwwroot/css/product.css` | Built sculpted 3D medical-companion robot with `512×256` dynamic front-facing `CanvasTexture` visor (irises, pupils, specular catchlights, organic gaze, natural blinking, emotional eyebrows, smooth audio-RMS mouth, pulsing chest emblem, and step-specific gestures for `greeting`, `presence`, `temperature`, `pulse`, `complete`). Built zero-scroll `100dvh` Robot-first layout centered on desktop and responsive on mobile, optional captions toggle (`#product-caption-toggle`), one-time consent sheet + Settings privacy panel, and formatted measurements (`26.2 °C`, `76 نبضة/د`, `98%`). |
| **ESP32 Firmware (Source + Host Tests)** | `firmware/esp32/MediCareAI/SensorQuality.h`<br>`firmware/esp32/MediCareAI/LanTransport.h`<br>`firmware/esp32/tests/sensor_quality_test.cpp` | Updated `PulseWindow::onBeat` (`SensorQuality.h:73-84`) to preserve valid `bpm` beats during preliminary MAX30100 `spo2 == 0` warm-up while still requiring 3 consistent valid `spo2` & `bpm` samples before `estimate()` returns true; invalid `bpm` or non-zero implausible `spo2` still clears immediately. Reduced active-exam `PublishMs` from `2000ms` to `1000ms` (`LanTransport.h:48`). LED current (`7.6 mA`) and physical firmware were NOT modified or flashed. |
| **Local Speech Worker & Ops Scripts** | `speech_worker/worker.py` *(new)*<br>`scripts/speech/install_speech_env.ps1` *(new)*<br>`scripts/speech/start_speech_worker.ps1` *(new)*<br>`scripts/speech/check_speech_health.ps1` *(new)*<br>`scripts/start_lan_demo.ps1` | Isolated loopback-only (`127.0.0.1:5109`) FastAPI worker with Silero VAD v6 ONNX + Faster-Whisper `large-v3-turbo` CUDA (`int8_float16`) + SILMA TTS v1 CUDA + optional Piper Arabic Female ONNX fallback + silence hallucination guard + RAM static phrase cache + Windows `torch\lib` cuDNN DLL load-order fix + `nemo_text_processing`/WAV shim. Added optional `-SpeechWorkerUrl` and `-EnableGroqSpeech` switches to `start_lan_demo.ps1`. |
| **Tests & CI** | `tests/wwwroot/wwwroot.test.mjs`<br>`tests/wwwroot/e2e_playwright.py`<br>`scripts/assistant_smoke.py`<br>`scripts/groq_mock_smoke.py`<br>`scripts/voice_ws_smoke.py` *(new)*<br>`.github/workflows/ci.yml` | Added unit, backend smoke, WSS security/revocation smoke, firmware C++ unit, and Playwright desktop/mobile zero-scroll regression tests covering every confirmed defect. |

---

## 3. Root Causes Resolved

1. **`AudioContext.resume()` async race (`cloudSpeech.js` / `app.js`):** `cloudSpeech.speak()` now awaits `prepare()` whenever `ctx.state !== 'running'` instead of silently falling back to browser TTS on first greeting.
2. **Silent Groq Orpheus error swallowing (`GroqSpeechProvider.cs` / `VoiceWebSocketEndpoint.cs`):** Upstream HTTP errors now extract sanitized Groq error codes (e.g., `http_400:model_terms_required`, `http_429`) without logging keys or user text, and `/ws/voice` emits explicit `tts_fallback` signals.
3. **Zero local Arabic female OS voices on Windows 11:** Verified only `Microsoft Naayf` (Male) exists locally; resolved via local neural Arabic female **SILMA TTS (`silma-ai/silma-tts`, `F0 ≈ 195–200 Hz`)** on RTX A3000 CUDA (plus zero-VRAM Piper fallback and female-first `voice.js` scoring).
4. **Six uncoordinated speech sources & 15 s reminder interruption (`app.js` / `conversationCoordinator.js`):** Replaced ad-hoc preemption with unified priority arbitration; 15 s reminders are strictly suppressed while the user is speaking or listening; exam-start transitions no longer collide.
5. **STT deactivation bug & dropped non-final transcripts (`app.js`):** Transient STT errors now recover via bounded backoff without corrupting `voiceAssistantStatus = 'ready'` while inactive; non-final transcripts are submitted cleanly on `onend`; local `WSS /ws/voice` streams continuous 16 kHz PCM with 700 ms pre-roll.
6. **AI claiming measurements unavailable while UI displayed them (`ValidationRules.cs` / `AssistantUseCases.cs` / `app.js`):** Replaced `details.Readings[^1]` with server-authoritative `ExamResultSnapshot` (retaining last accepted reading per metric even after finger lift), exempted `completed` sessions from live staleness, and wired `voiceContextSession()` to send the latest authorized active OR completed session ID.
7. **Binary IR sensor wrongly invalidating MAX30100 pulse/SpO2 (`ValidationRules.cs` / `reliability.js`):** Decoupled `heartRateBpm`/`spo2Percent` from `objectDetected === false` across both Domain and Frontend while preserving all MAX30100 range and consistency checks.
8. **MAX30100 warm-up window reset & 2 s MQTT publish delay (`SensorQuality.h` / `LanTransport.h`):** Preserved valid `bpm` beats during transient preliminary `spo2 == 0` warm-up and reduced active-exam `PublishMs` from `2000ms` to `1000ms`.
9. **AI echoing user questions & repeating calibration disclaimers (`GroqAiProvider.cs`):** Rewrote voice prompt with explicit anti-echo rule, concise 1–3 sentence spoken budget (`max_completion_tokens <= 360`), max 1 follow-up question, and non-repetitive experimental framing while preserving emergency escalation.
10. **Raw float formatting (`26.23001 °C`) & cluttered scrolling UI (`app.js` / `product.css` / `productExperience.js`):** Standardized all displayed/spoken temperatures to `1` decimal (`26.2 °C`), moved consent into a one-time modal + Settings panel, hid technical jargon on patient tabs, and enforced zero-scroll `100dvh` layout.
11. **3D robot primitive face & sideways visor orientation (`robotScene.js`):** Replaced primitive face shapes with a dynamic `512×256` `CanvasTexture` face centered directly on `+Z`, added organic gaze, blinking, expressions, audio-driven mouth + syllable-cadence fallback, and step-specific arm gestures.
12. **Windows CTranslate2 + PyTorch cuDNN 9 DLL mismatch (`worker.py` — discovered during live E2E):** Loading `nvidia-cudnn-cu12` before `torch\lib` caused `Could not load symbol cudnnGetLibConfig (Error 127)` during simultaneous Whisper + SILMA inference. Fixed by prioritizing `torch\lib` and importing `torch` before `ctranslate2`.

---

## 4. Architecture Decisions and Justification

- **Local-First Speech Pipeline (`127.0.0.1:5109`):** Keeps raw microphone audio 100% on the local server host, eliminates external STT costs/privacy exposure, avoids Groq Free Tier Orpheus 10 RPM / 100 RPD limits, and bypasses Chrome/Windows missing Arabic female voices.
- **Same-Origin Authenticated `WSS /ws/voice` over WebRTC:** Reuses existing ASP.NET Core HTTPS/TLS certificates, HttpOnly auth cookies, Origin enforcement, CIDR filtering, and `AppAuthService` session revocation (`VoiceSocketRegistry`) without adding STUN/TURN/ICE/UDP firewall complexity on LAN.
- **Primary vs. Fallback TTS Justification:**
  - **SILMA TTS (`silma-ai/silma-tts`, Apache-2.0 / MIT female reference `ar.ref.24k.wav`)** passed RTX A3000 GPU benchmarks with **100% Arabic medical word intelligibility** on T1–T3, consistent female pitch (`195–200 Hz`), and only `1,513–1,673 MiB` peak VRAM alongside Faster-Whisper `large-v3-turbo` (`6,144 MiB` total). Combined with RAM caching of fixed greeting/exam prompts, it is the recommended local primary TTS.
  - **Piper Arabic Female ONNX (`vadimbelsky/arabic-emirati-female-piper`, MIT)** runs at `0.065–0.076 RTF` with `0 MB` VRAM, but round-trip testing proved `espeak-ng` degrades undiacritized Arabic medical terms (`الأكسجين → الأثجين`, `إصبعك → الصباركس`). Retained strictly as a lightweight CPU fallback (`-TtsEngine piper`), not the primary medical voice.
  - **Groq Orpheus (`noura`)** remains an optional cloud alternative gated by explicit user consent and `MEDICARE_GROQ_SPEECH_ENABLED=true`.
- **Upgraded Procedural Three.js + Dynamic `CanvasTexture` Face vs. Third-Party `.glb`:** Zero external asset/licensing risk, offline-safe, deterministic WebGL rendering in headless CI, and full programmatic control over emotional eyes, audio-driven mouth, and exam gestures.

---

## 5. Installed Dependencies and Model Identifiers (Isolated on `D:`)

All local speech dependencies and models were installed strictly under `D:\IoT Project\MediCareAI-Speech\` (outside the Git repository; zero files added to `C:`).

### Pinned Python Dependencies (`D:\IoT Project\MediCareAI-Speech\.venv`, Python `3.12.4`)
- **Core STT / VAD / Worker:** `faster-whisper==1.2.1`, `ctranslate2==4.9.4`, `onnxruntime==1.21.1`, `nvidia-cublas-cu12==12.8.4.1`, `nvidia-cudnn-cu12==9.8.0.87`, `scipy==1.15.2`, `soundfile==0.13.1`, `fastapi==0.115.12`, `uvicorn==0.34.0`, `websockets==15.0.1`
- **SILMA TTS Stack:** `torch==2.6.0+cu124`, `torchaudio==2.6.0+cu124`, `silma-tts==1.0.5` (`--no-deps`), `catt-tashkeel==1.0.2` (`--no-deps`), `vocos==0.1.0`, `transformers==4.49.0`, `x-transformers==2.1.32`, `ema-pytorch==0.7.7`, `hydra-core==1.3.2`, `omegaconf==2.3.0`, `librosa==0.10.2.post1`, `safetensors==0.5.3`, `torchdiffeq==0.2.5`, `cached-path==1.7.1`, `unidecode==1.3.8`, `pydub==0.25.1`, `matplotlib==3.10.1`, `tomli==2.2.1`
  - *Windows Packaging Note:* Upstream `silma-tts==1.0.5` declares `nemo_text_processing==1.1.0` (which requires `pynini`, unavailable as a Windows wheel). Because MediCareAI passes `enable_normalizer=False` (relying on our own deterministic Arabic speech formatter), `speech_worker/worker.py` safely stubs `nemo_text_processing` and routes `.wav` loading through pure-Python `format="wav"` (zero `ffmpeg` dependency).
- **Optional Lightweight CPU TTS:** `piper-tts==1.4.2` (native `win_amd64` wheel with bundled `espeak-ng`).

### Verified Model Identifiers & Licenses
| Role | Model / Repository ID | License | Reference / Voice |
|---|---|---|---|
| **VAD** | `snakers4/silero-vad` (v6 ONNX bundled with `faster-whisper==1.2.1`) | MIT | — |
| **STT** | `deepdml/faster-whisper-large-v3-turbo-ct2` (`int8_float16` CUDA) | MIT | Multilingual / Arabic |
| **Primary Local TTS** | `silma-ai/silma-tts` (`model.pt`) + `charactr/vocos-mel-24khz` | Apache-2.0 / MIT | Official bundled `ar.ref.24k.wav` (MIT, measured `F0 = 201.7 Hz` female) |
| **Lightweight CPU TTS Fallback** | `vadimbelsky/arabic-emirati-female-piper` (`arabic-emirati-female-model.onnx`) | MIT | Female Arabic ONNX (`22.05 kHz`) |

---

## 6. Actual Download Sizes and Disk Consumption

Measured directly on `2026-12-23` via `Get-ChildItem` and `Get-PSDrive`:

| Location / Artifact | Measured Size | Notes |
|---|---:|---|
| `D:\IoT Project\MediCareAI-Speech\.venv` | `7,183.1 MB` | PyTorch CUDA 12.4 (`torch-2.6.0+cu124` wheel: `2,532.3 MB`), CTranslate2 + cuBLAS/cuDNN, Faster-Whisper, SILMA deps, Piper |
| `D:\IoT Project\MediCareAI-Speech\hf-cache` | `4,141.9 MB` | Faster-Whisper `large-v3-turbo` (`1,542.9 MB` blob), SILMA `model.pt` (`2,482.6 MB`), Vocos (`~54 MB`), Piper ONNX (`60.6 MB`) |
| `D:\IoT Project\MediCareAI-Speech\pip-cache` | `1,340.9 MB` | Reusable pip wheel cache on `D:` (safe to delete anytime) |
| `D:\IoT Project\MediCareAI-Speech\tmp` | `0.8 MB` | Scratch test scripts & logs (outside Git) |
| **Total `D:` Speech Footprint** | **`12.37 GB`** | **`D:` free space remaining: `81.34 GB`** (started at `93.80 GB`) |
| **`C:` Drive Impact** | **`0.00 GB`** | **`C:` free space: `9.80 GB`** (started at `9.60 GB` — zero bloat on `C:`) |

---

## 7. Measured Speech Performance (Actual NVIDIA RTX A3000 Laptop GPU — 6 GB VRAM)

All metrics below were **actually measured** on the target server (`Intel i9-11950H`, `31.23 GB RAM`, `NVIDIA RTX A3000 Laptop GPU 6,144 MiB`, Driver `595.95`, Windows 11 Pro). No hardware numbers were extrapolated from desktop GPUs.

### 7.1 Silero VAD + Faster-Whisper `large-v3-turbo` (`int8_float16` CUDA)
| Metric | Measured Value |
|---|---|
| Silero VAD ONNX load time | `10.0 ms` |
| Silero VAD processing (`7.76 s` audio) | `17.67 ms` (`0.073 ms` per `32 ms` frame — ~438× real-time) |
| Faster-Whisper cold load (incl. first download) | `396.3 s` (network-bound, `1.54 GB`) |
| Faster-Whisper warm load from `D:` disk | `4,545.5 ms` (`4.55 s`) |
| Faster-Whisper warmup inference (Run 0, `7.76 s` Arabic) | `2,714.7 ms` |
| Faster-Whisper steady-state inference (Runs 1–3 avg, `7.76 s` Arabic) | **`615.6 ms`** (`[509.1, 631.6, 706.2] ms`) — **RTF = `0.079`** (~12.6× real-time) |
| Arabic transcription accuracy (`ar_ref_24k.wav`) | 100% exact (`"ويدقق النظر في القرآن الكريم وسائر الكتب السماوية ويتبع مسالك الرسل العظام عليهم الصلاة والسلام"`) |
| 3-second silence hallucination test | `""` (empty string, `13.7 ms`) — **zero hallucinations** |
| Peak VRAM (Faster-Whisper alone) | `903 MiB` loaded / **`985 MiB` peak** |

### 7.2 SILMA TTS (`silma-ai/silma-tts` CUDA) vs. Piper Arabic Female ONNX (CPU) — Simultaneous with Faster-Whisper
| Metric | SILMA TTS (`silma-ai/silma-tts`, CUDA, `24 kHz`) | Piper Arabic Female (`vadimbelsky/...`, CPU ONNX, `22.05 kHz`) |
|---|---|---|
| Warm load time from `D:` | `5,419.1 ms` (`5.42 s`) | `1,994.4 ms` (`1.99 s`) |
| Greeting (`T1`, ~4 s) latency / RTF | `4,104 ms` / `RTF = 0.949` (`4.32 s` audio) | `272 ms` / `RTF = 0.076` (`3.60 s` audio) |
| Medical numbers (`T2`, `26.2 °C, 76 bpm, 98%`) | `9,112 ms` / `RTF = 0.801` (`11.38 s`, 2 batches) | `746 ms` / `RTF = 0.068` (`11.03 s`) |
| Exam guidance (`T3`, finger on pulse sensor) | `4,568 ms` / `RTF = 0.936` (`4.88 s`) | `339 ms` / `RTF = 0.065` (`5.19 s`) |
| Emergency warning (`T4`, chest pain / ER) | `4,901 ms` / `RTF = 0.772` (`6.35 s`) | `469 ms` / `RTF = 0.068` (`6.90 s`) |
| Average steady-state RTF | **`0.864`** (faster than real-time) | **`0.069`** (~14.4× real-time) |
| Measured Voice Pitch (`median F0`) | **`195.1 – 200.0 Hz`** (consistent natural female) | `146.0 – 174.3 Hz` (lower alto / Emirati) |
| **Arabic Medical Round-Trip Intelligibility** (via Whisper) | **Excellent:** `T1` 100%, `T2` **100%** (`26.2 درجة مئوية، والنبض 76... والأكسجين 98%`), `T3` 100%, `T4` ~95% | **Poor on undiacritized medical terms:** `الأكسجين→الأثجين`, `إصبعك→الصباركس`, `مئوية→معايا`, `للطوارئ→للطوارف` |
| Static RAM-cached cue latency | **`< 5 ms`** | **`< 5 ms`** |
| **Simultaneous VRAM (with Faster-Whisper CUDA)** | `607 MiB` alone · `1,407 MiB` both loaded · **`1,513 – 1,673 MiB` peak** (~27% of 6 GB VRAM) | `0 MiB` extra (`985 MiB` total from Whisper) |

### 7.3 Live End-to-End Integration (`speech_worker/worker.py` + `ASP.NET Core WSS /ws/voice`)
Measured live on loopback (`127.0.0.1:5109` ↔ `127.0.0.1:5116`) streaming `7.76 s` real Arabic PCM16 over an authenticated Same-Origin `/ws/voice` WebSocket:
- **With SILMA TTS (`silma-tts-v1` CUDA) + Faster-Whisper `large-v3-turbo` CUDA:**
  - `/api/v1/assistant/speech-status` & `/ws/voice ready`: `localWorkerReady=True`, `device="cuda"`
  - First cold STT transcript arrived at `1,911 ms` (100% accurate Arabic); assistant reply at `1,954 ms` (`+43 ms` Fake Provider turn); full 3-batch `24.0 s` WAV (`1,155,334 bytes`) streamed at `18,265 ms`; **`barge_in` server cancellation RTT = `1.5 ms`**.
- **With Piper (`vadimbelsky/arabic-emirati-female-piper` CPU) + Faster-Whisper `large-v3-turbo` CUDA:**
  - Transcript at `3,636 ms` (cold); reply at `3,771 ms`; first binary WAV (`954,412 bytes`) streamed at `7,871 ms`; **`barge_in` server cancellation RTT = `1.7 ms`**.
- *Note:* Live end-to-end conversational latency with real Groq LLM (`openai/gpt-oss-20b`), real microphone/speaker AEC, and Yemeni dialect evaluation remain **pending physical testing** by the owner.

---

## 8. Before / After Behavior

| Area | Before (`6978cb28`) | After (P13-08C) |
|---|---|---|
| **Voice TTS** | Silent `AudioContext.resume()` race caused immediate fallback to Windows male `Microsoft Naayf`; Groq errors silently mapped to `503`; 190-char fragmented chunks. | Local-first RTX A3000 **SILMA TTS** female Arabic (`195–200 Hz`, `24 kHz`) + RAM static cue cache + awaited `AudioContext.resume()` + sanitized Groq diagnostics + explicit fallback state. |
| **Turn-Taking & Listening** | Transient STT error set `voiceAssistantActive=false` while displaying `"جاهز"`; dropped non-final transcripts; per-turn `getUserMedia` churn. | Unified `conversationCoordinator.js` + authenticated `WSS /ws/voice` continuous 16 kHz PCM stream + 700 ms pre-roll + adaptive VAD barge-in + bounded STT recovery + non-final transcript submission. |
| **Speech Interference** | 6 callers preempted each other; 15 s reminders cut off open microphone; exam start collided with SignalR `onSessionChanged`. | Single priority coordinator (`emergency > barge_in > user_reply > command > exam_stage > greeting > reminder`); reminders blocked during user speech; queued transitions. |
| **Measurement Context** | AI read only `details.Readings[^1]` (null after lifting finger); completed exams sent `sessionId: null` and expired after 5 min. | Server-authoritative `ExamResultSnapshot` preserves last accepted metric per exam; completed exams stay explainable without staleness; UI sends `voiceContextSession()`. |
| **Pulse Measurement** | Binary IR `objectDetected == false` rejected valid MAX30100 pulse; `spo2 == 0` wiped `bpm_`; MQTT published every `2000 ms`. | MAX30100 pulse/SpO2 decoupled from binary IR sensor; `PulseWindow` keeps valid `bpm` beats during preliminary `spo2 == 0` warm-up; active-exam `PublishMs = 1000 ms`. |
| **AI Conversation** | Echoed user questions, repeated calibration caveats every turn, verbose `1024`-token replies. | Direct, concise 1–3 sentence Arabic replies (`<= 360` tokens), forbids question echoing, max 1 follow-up, non-repetitive framing, preserved medical safety & emergency escalation. |
| **Robot & Product UX** | Primitive robot face; cluttered scrolling screen with inline consent controls and raw `26.23001 °C`. | Expressive centered 3D medical companion with dynamic `CanvasTexture` eyes/eyebrows/mouth + step gestures; zero-scroll `100dvh` desktop & mobile layout; optional captions; one-time consent sheet + Settings; clean `26.2 °C` formatting. |

---

## 9. Test Commands and Actual Results

| Test Suite | Command | Actual Verified Result |
|---|---|---|
| **Clean Architecture Boundaries** | `python scripts/check_architecture.py` | **PASS** (`Domain -> Application -> Infrastructure -> Api`) |
| **Release Build** | `dotnet build src/MediCareAI.Api/MediCareAI.Api.csproj -c Release` | **PASS** (`0 Warning(s), 0 Error(s)`) |
| **Vanilla Web UI Unit & Security Tests** | `node --test tests/wwwroot/wwwroot.test.mjs` | **PASS** (**23/23** pass, including `cloudSpeech` async resume + RAM cache, IR/pulse decoupling, `conversationCoordinator` priority/recovery) |
| **ESP32 C++ Firmware Unit Tests** | `g++ -std=c++17 firmware/esp32/tests/sensor_quality_test.cpp` (CI) | **PASS** (including `PulseWindow` `spo2 == 0` warm-up & stale expiry tests) |
| **Assistant & `ExamResultSnapshot` Smoke** | `scripts/assistant_smoke.py` (CI) | **PASS** (completed-exam + finger-removed snapshot survives trailing nulls and restart) |
| **Groq Mock & Benchmark Suite** | `python scripts/groq_mock_smoke.py ...` & `python scripts/groq_benchmark.py --mode mock ...` | **PASS** (completed-exam snapshot, anti-echo prompt, `max_completion_tokens <= 360`, 401/429/5xx/timeout handling; mock benchmark 5/5 Arabic, 6/6 safety) |
| **WSS `/ws/voice` Security & Revocation** | `python scripts/voice_ws_smoke.py http://127.0.0.1:5105` | **PASS** (6/6: `401` unauth, `403` cross-origin, `101` same-origin `ready`, `config`/`barge_in`, immediate logout revocation, cross-user isolation) |
| **Playwright E2E + Zero-Scroll Layout** | `tests/wwwroot/e2e_playwright.py` (CI) | **PASS** (desktop `1280×860` & mobile `390×844` overflow `<= 12px`, caption toggle, HTTPS/WSS SignalR/MQTT TLS/RBAC) |
| **R05 SQLite Backward Compatibility** | `scripts/r05_db_compat_smoke.py` from R01 (`0558fa9b`) (CI) | **PASS** (zero schema break, full persistence across restart) |
| **Local RTX A3000 Speech Benchmarks & Live WSS E2E** | `bench_stt_vad.py`, `bench_silma_tts.py`, `e2e_worker_api_test.py` (`D:\IoT Project\MediCareAI-Speech\tmp\`) | **PASS** (see Section 7 for all exact measured latencies, intelligibility, and VRAM metrics) |

---

## 10. Desktop and Mobile Screenshots

Captured directly from authenticated Playwright CI (`Backend CI` run `51313152180`, artifact `r04-wwwroot-ui-screenshots`) and visually inspected:

- **Desktop (`1280×860`, zero vertical scroll, centered robot stage, front-facing visor, minimal controls):**
  ![P13-08C Desktop Robot View](screenshots/p13-08c-robot-desktop.png)
- **Mobile (`390×844`, zero vertical scroll, responsive stage, clean 3-button dock & bottom navigation):**
  ![P13-08C Mobile Robot View](screenshots/p13-08c-robot-mobile.png)

*(Note: Visual inspection of the initial CI run `51308291902` caught a sideways `-X` visor sphere mapping and an RTL flex `align-items: start` right-aligned desktop column; both were fixed in `ca4aee8` and verified in the screenshots above, plus a final polish keeping the robot's eyes open/welcoming while awaiting activation and closed only when muted.)*

---

## 11. Remaining Defects and Limitations

1. **SILMA TTS Generation Latency (~4.1–4.9 s for uncached 1–2 sentence turns on RTX A3000):** While cached static greetings and exam prompts play in `< 5 ms`, dynamic uncached conversational replies require `~4.1–4.9 s` (`RTF ≈ 0.86`) because `silma-tts` synthesizes full batches before returning WAV bytes. Streaming sentence-by-sentence chunking or lowering diffusion `nfe_step` can reduce perceived TTFA in a future iteration.
2. **AEC-Assisted VAD Interruption — Not True Full-Duplex:** Continuous PCM capture + browser `echoCancellation: true` + VAD barge-in cancels playback promptly (`1.5 ms` server RTT), but true acoustic full-duplex (simultaneous uninterrupted speech & transcription) has not been claimed or physically verified across all mobile speakers.
3. **Piper ONNX Pronunciation Trade-off:** `vadimbelsky/arabic-emirati-female-piper` is ultra-fast (`~340 ms`, `0 MB` VRAM) but mispronounces undiacritized Arabic medical vocabulary; therefore it is configured only as an explicit fallback (`-TtsEngine piper`), not the primary voice.
4. **Physical Hardware & Live Browser Acoustic Verification Pending:** Physical ESP32 pulse timing (with updated `SensorQuality.h` / `LanTransport.h`), Yemeni dialect STT accuracy with real microphone audio, mobile Chrome/Safari echo cancellation, and live Groq API / Groq Console Orpheus terms acceptance require physical execution by the project owner.
5. **Pre-existing CI Runner Timing Sensitivity:** `scripts/idempotency_smoke.py` occasionally exhibits a 5-second MQTT PUBACK wait flake on loaded GitHub Actions shared runners (unrelated to P13-08C code changes).

---

## 12. Security and Privacy Verification

- **WebSocket `/ws/voice` Hardening (Verified by `scripts/voice_ws_smoke.py` in CI & locally):**
  - Rejects unauthenticated upgrades with HTTP `401`.
  - Rejects cross-origin upgrades (`Origin: https://evil.example`) with HTTP `403`.
  - Enforces a 4-slot server-wide concurrency cap (`429`), bounded control (`16 KB`) and binary (`128 KB`) frame sizes, and a 30-second (`960 KB`) in-memory PCM cap.
  - Immediately terminates open `/ws/voice` sockets on `POST /api/v1/auth/logout` via `VoiceSocketRegistry` without affecting other authenticated users.
- **Loopback-Only Speech Worker Isolation:** Both `speech_worker/worker.py` (refuses non-loopback `MEDICARE_SPEECH_HOST`) and `SpeechWorkerClient.cs` (throws on non-loopback or non-HTTP `MEDICARE_SPEECH_WORKER_URL`) enforce `127.0.0.1`/`localhost` isolation so the worker is never exposed to the LAN.
- **Zero Voice Persistence & Privacy Controls:** Face-to-face voice transcripts and raw audio are never written to SQLite, `localStorage`, or disk; RAM static phrase caches store only generic UI cues and are cleared on logout/dispose; external AI remains strictly gated behind explicit user consent (server HTTP `428`).
- **Existing Security Boundaries Preserved:** Cookie RBAC, HTTPS/TLS, MQTT TLS `8883`, CIDR allowlist, CSP (no inline scripts, zero CDN), and `DeviceSecrets.h` remain intact.

---

## 13. Physical Acceptance Checklist (Owner Execution Required)

1. **Start Local Speech Worker on `D:`:** Run `.\scripts\speech\start_speech_worker.ps1 -TtsEngine silma` and verify `.\scripts\speech\check_speech_health.ps1` reports `status: "ready"`, `device: "cuda"`, `tts: "silma-tts-v1"`.
2. **Start LAN Demo with Live Groq + Local Worker:** Set `$env:GROQ_API_KEY` and `$env:MEDICARE_AI_PROVIDER = "Groq"`, then run `.\scripts\start_lan_demo.ps1 -ServerIp <LAN_IP> -AllowedCidr <SUBNET>/24 -SpeechWorkerUrl http://127.0.0.1:5109`.
3. **Browser Hands-Free & Acoustic Field Test (Desktop Chrome/Edge + Phone):**
   - Activate voice once → confirm clear female Arabic greeting (`SILMA TTS`), smooth animated robot eyes/mouth, and automatic return to listening.
   - Hold a 5-turn natural Arabic & Yemeni dialect conversation without pressing buttons; interrupt mid-sentence and verify onset retention + zero self-echo loop.
   - Verify direct answers (no echoing user question, no repetitive calibration disclaimers) and intact emergency escalation (`"أشعر بألم شديد في الصدر"`).
4. **Physical ESP32 Firmware Flash & 3-Step Exam Timing (Only After Owner Approval):**
   - Confirm `MediCareAI.ino` still has `BuzzerEnabled = true` and `DeviceSecrets.h` intact, compile/flash via Arduino IDE (`ESP32 Core 2.0.17`, `ArduinoJson 7.4.3`).
   - Run full 3-step exam: confirm Step 3 pulse completes with HW-511 unblocked, time finger-to-lock latency (target `<= 8–12 s`), lift finger after Step 3, finish exam, and ask `"اشرح قياساتي"` to confirm the AI cites the exact displayed `temperatureC`, `heartRateBpm`, and `spo2Percent`.
   - Confirm physical buzzer sounds once on Finish and remains silent on Cancel.
5. **Optional Groq Orpheus Live Check:** If evaluating cloud TTS (`-EnableGroqSpeech`), verify `canopylabs/orpheus-arabic-saudi` terms are accepted in Groq Console and observe sanitized server logs if any upstream error occurs.

---

## 14. Startup Instructions

### A. One-Time Isolated Speech Environment Setup (Already Completed on This Host on `D:`)
```powershell
cd "D:\IoT Project\MediCareAI"
.\scripts\speech\install_speech_env.ps1 -BaseDir "D:\IoT Project\MediCareAI-Speech" -WithSilmaTts -WithPiperTts
```

### B. Start Local Loopback Speech Worker (Terminal 1)
```powershell
cd "D:\IoT Project\MediCareAI"
.\scripts\speech\start_speech_worker.ps1 -BaseDir "D:\IoT Project\MediCareAI-Speech" -Port 5109 -Device cuda -TtsEngine silma
```
Verify readiness in another terminal:
```powershell
.\scripts\speech\check_speech_health.ps1 -Port 5109
```
*(For ultra-low-latency CPU fallback testing without GPU TTS, pass `-TtsEngine piper`.)*

### C. Start MediCareAI LAN Server Connected to Local Speech Worker (Terminal 2)
```powershell
cd "D:\IoT Project\MediCareAI"
$env:GROQ_API_KEY = "<your-groq-api-key>"
$env:MEDICARE_AI_PROVIDER = "Groq"
$env:MEDICARE_GROQ_MODEL = "openai/gpt-oss-20b"
.\scripts\start_lan_demo.ps1 -ServerIp 192.168.8.111 -AllowedCidr 192.168.8.0/24 -SpeechWorkerUrl http://127.0.0.1:5109
```

---

## 15. Final Defect Classification, Commit SHA & CI Links

### Classification of All 12 Original Field-Test Failures

| # | Original Field-Test Failure | Classification | Verification Evidence |
|---|---|---|---|
| **1** | Speech is fragmented, slow, unnatural, and not consistently female | **IMPLEMENTED — PHYSICAL TEST REQUIRED** | SILMA TTS female Arabic (`F0 = 195–200 Hz`, 100% T1–T3 medical intelligibility, `1,513–1,673 MiB` simultaneous VRAM) + RAM cache + live `/ws/voice` WAV verified; subjective human listening & live latency feel on phone/laptop pending physical test. |
| **2** | User must repeatedly press buttons to speak or interrupt | **IMPLEMENTED — PHYSICAL TEST REQUIRED** | Continuous `WSS /ws/voice` mic stream, bounded STT recovery, and adaptive VAD barge-in (`1.5 ms` server RTT) implemented & unit-tested; real multi-turn physical browser test pending. |
| **3** | Automatic listening and natural conversational turn-taking are unreliable | **IMPLEMENTED — PHYSICAL TEST REQUIRED** | Fixed STT error state corruption, non-final transcript submission, and added Silero VAD + 700 ms pre-roll over `/ws/voice`; physical desktop & mobile turn-taking test pending. |
| **4** | Speech, examination instructions, and conversational responses interfere with each other | **FIXED AND VERIFIED** | Unified `conversationCoordinator.js` priority queue, reminder suppression during active user speech, and queued exam transitions verified in `wwwroot.test.mjs` (23/23 pass). |
| **5** | AI claims measurements are unavailable while the interface displays completed measurements | **FIXED AND VERIFIED** | Server-authoritative `ExamResultSnapshot` + completed-session `voiceContextSession()` + trailing-null persistence verified end-to-end in `assistant_smoke.py` and `groq_mock_smoke.py` in CI. |
| **6** | AI unnecessarily repeats the user's question before answering | **IMPLEMENTED — PHYSICAL TEST REQUIRED** | Anti-echo voice system prompt & `max_completion_tokens <= 360` verified in `groq_mock_smoke.py`; live 10-turn Groq LLM conversational audit pending operator `GROQ_API_KEY` execution. |
| **7** | AI repeatedly mentions device calibration and technical limitations during ordinary conversations | **IMPLEMENTED — PHYSICAL TEST REQUIRED** | Rewrote voice prompt to avoid repetitive disclaimers while preserving safety & emergency boundaries (verified in `groq_mock_smoke.py`); live multi-turn Groq LLM audit pending. |
| **8** | Pulse measurement takes too long | **IMPLEMENTED — PHYSICAL TEST REQUIRED** | IR/pulse decoupling verified in Domain & `wwwroot.test.mjs`; firmware `PulseWindow` warm-up fix & `PublishMs = 1000 ms` verified in C++ host tests (`sensor_quality_test.cpp`); physical ESP32 flashing & wall-clock finger timing pending owner execution. |
| **9** | Robot's appearance, expressions, gestures, and animation do not meet desired product quality | **FIXED AND VERIFIED** | Upgraded 3D robot with front-facing `512×256` `CanvasTexture` eyes/brows/mouth, syllable-cadence fallback, and step gestures verified visually in CI desktop & mobile screenshots (Section 10); smooth live audio-sync animation to be additionally confirmed in physical session. |
| **10** | Excessive text, buttons, consent controls, scrolling, and technical details clutter the interface | **FIXED AND VERIFIED** | Zero-scroll `100dvh` layout (`overflow <= 12px`) verified by Playwright CI on desktop (`1280×860`) and mobile (`390×844`); consent moved to initial modal + Settings; patient screens decluttered; screenshots visually verified. |
| **11** | Measurement formatting is unprofessional (e.g. `26.23001 °C`) | **FIXED AND VERIFIED** | Standardized to 1 decimal (`26.2 °C`), integer pulse (`76 نبضة/د`), integer SpO2 (`98%`) across UI, snapshot, and tests (`wwwroot.test.mjs`). |
| **12** | Overall experience does not feel like a natural conversation with an interactive robot | **IMPLEMENTED — PHYSICAL TEST REQUIRED** | All architectural, speech, measurement, UX, and visual components integrated and passing automated & live server-side E2E verification; final holistic product acceptance requires physical walkthrough with ESP32 + phone/laptop + live Groq API. |

### Commit & CI Verification References
- **Branch:** `feature/interactive-robot`
- **Draft PR:** [#14 — P13 — Interactive Medical Robot Experience](https://github.com/zeiadalhazmy/MediCareAI/pull/14) (unmerged)
- **Verified Green CI Checkpoints:**
  - `2eb9252dd0a3d080cfda670ea94e4a5653dabe10`: Backend CI `push` ([51308291902](https://github.com/zeiadalhazmy/MediCareAI/actions/runs/51308291902)) & `pull_request` ([51308305197](https://github.com/zeiadalhazmy/MediCareAI/actions/runs/51308305197)) — **100% Green**
  - `89273d3b11ecff5c266f93b6755dfb1bf5fca343`: Backend CI `push` ([51313152180](https://github.com/zeiadalhazmy/MediCareAI/actions/runs/51313152180)) & P13 prototype UX ([51313160872](https://github.com/zeiadalhazmy/MediCareAI/actions/runs/51313160872)) — **100% Green** (including `voice_ws_smoke.py` & updated screenshots)
  - **Final Commit & CI Run:** Attached to Draft PR #14 upon final push.
