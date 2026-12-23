# MediCareAI — P13-08B: Voice Architecture Decision & Product Correction Plan

**Status:** Architecture Decision & Verification Complete (No code modified, no large models downloaded, no branches merged)  
**Date:** 2026-12-23  
**Base Checkpoint:** `feature/interactive-robot` @ `6978cb281454ca6ebbc1e486efa5c331c52cc2a6` (Draft PR #14)  
**Prior Report Reviewed:** `docs/P13-08-ROOT-CAUSE-REPORT.md`

---

## 1. Actual Server Hardware, Runtime, Voice & Cache Inventory

Collected directly from the live Windows 11 server host on 2026-12-23 (no secrets read or exposed):

| Category | Verified Actual Measurement |
|---|---|
| **Operating System** | Microsoft Windows 11 Pro, Version `10.0.26300` (Build `26300`, 64-bit) |
| **CPU** | 11th Gen Intel Core `i9-11950H` @ 2.60 GHz — **8 physical cores / 16 logical threads** |
| **System RAM** | **31.23 GB total** / **18.76 GB available** at inspection time |
| **Discrete GPU** | **NVIDIA RTX A3000 Laptop GPU** (Ampere) — **6,144 MiB (6 GB) GDDR6 VRAM** (`5,989 MiB` free; `0 MiB` active compute usage), Driver `595.95`, **CUDA 13.2 driver support** |
| **Integrated GPU** | Intel UHD Graphics (Driver `32.0.101.7085`) |
| **Disk Space (CRITICAL)** | **`C:` 237.5 GB total / ONLY `9.6 GB` free**; **`D:` 476.9 GB total / `93.8 GB` free**; `E:` 13.2 GB free; `G:` 17.3 GB free; `I:` 9.3 GB free |
| **Installed Runtimes** | `.NET SDK 10.0.400`, `Python 3.12.4`, `Node.js v24.22.3` |
| **Missing Build/Media Tools** | `ffmpeg`: not installed; `cmake`: not installed; `nvcc` (CUDA Toolkit): not installed (NVIDIA driver supports CUDA 13.2 runtime via PyTorch/CTranslate2 bundled CUDA wheels) |
| **Installed Python Packages (Speech/ML)** | `onnxruntime 1.32.0` (`['AzureExecutionProvider', 'CPUExecutionProvider']`), `fastapi 0.127.0`, `uvicorn 0.40.0`, `websockets 15.0.1`, `numpy 2.5.5`, `scipy 1.18.1`. **Not installed:** `torch`, `faster-whisper`, `ctranslate2`, `silero-vad`, `piper-tts`, `aiortc`, `transformers` |
| **Installed Windows SAPI5 Voices** | **1 voice total:** `Microsoft Zira Desktop` (`en-US`, Female) — **ZERO Arabic SAPI5 voices** |
| **Installed Windows OneCore Voices** | **1 Arabic voice total:** `Microsoft Naayf - Arabic (Saudi)` (`Lang=401`, **Male**) — **ZERO local Arabic female system voices** |
| **Existing Local Model Caches** | `C:\Users\zeiad\.cache\huggingface`: `5,926.48 MB` (`BAAI/bge-m3`, `BAAI/bge-reranker-v2-m3`, `cross-encoder/mmarco-mMiniLMv2-L12-H384-v1`, `intfloat/multilingual-e5-base` — text embedding/reranking models only, **no speech models**); `C:\Users\zeiad\.ollama\models`: `2,381.6 MB`; `~/.cache/whisper` & `~/.cache/torch`: not present |
| **Server Env Flags (Names Only)** | `GROQ_API_KEY`, `MEDICARE_AI_PROVIDER`, `MEDICARE_GROQ_MODEL`, `MEDICARE_GROQ_SPEECH_ENABLED` are all `False` (unset) in Process/User/Machine persisted scope — the operator sets them per PowerShell session when launching `start_lan_demo.ps1`. |

### Key Hardware Implications
1. **Local GPU Speech Inference Is Highly Viable:** An `i9-11950H` (8C/16T) + `31 GB RAM` + **`NVIDIA RTX A3000 6 GB VRAM`** can run **Silero VAD (CPU, <1 ms)** + **Faster-Whisper `large-v3-turbo` (`int8` on CUDA, ~1.2–1.6 GB VRAM)** + **local Arabic female neural TTS (`silma-ai/silma-tts`, ~1.5–2.0 GB VRAM)** concurrently inside ~3.0–3.6 GB VRAM with generous headroom.
2. **`C:` Storage Guardrail (Mandatory):** Because `C:` has only **9.6 GB free**, any Python speech virtual environment (`D:\IoT Project\MediCareAI-Speech\.venv`) and model cache (`HF_HOME=D:\IoT Project\MediCareAI-Speech\models`, `TORCH_HOME=...`) **MUST be placed on `D:` (93.8 GB free)** — never on `C:`.
3. **Zero Local Arabic Female OS Voice:** The complete absence of any Arabic female system voice on this Windows 11 host proves that relying on browser `speechSynthesis` fallback on Chrome/Windows **guarantees** a robotic male voice (`Microsoft Naayf`).

---

## 2. Verification of P13-08 Root Causes & Corrections to Previous Report

Every root cause in `docs/P13-08-ROOT-CAUSE-REPORT.md` was re-verified directly against source code at `6978cb28`. All 12 defect root causes are **confirmed**, with **5 critical refinements/corrections** discovered during P13-08B:

| Area | Verification Status | Exact Code / Evidence Reference | Refinement / Correction vs. P13-08 |
|---|---|---|---|
| **AudioContext resume race** | **Confirmed defect** | `app.js:825, 836`; `cloudSpeech.js:12, 34` | Verified: `cloudSpeech.prepare()` does not `await context.resume()`, causing immediate fallback on greeting (`repro1`: `fellBackImmediately = true`). |
| **Silent TTS fallback & Groq Orpheus quotas** | **Confirmed defect + External quota limit** | `GroqSpeechProvider.cs:12, 50, 54, 61`; `cloudSpeech.js:40-41, 64-68`; `Program.cs:76, 365-371` | **NEW FINDING (Correction):** Official Groq Free Tier caps `canopylabs/orpheus-arabic-saudi` at **10 RPM / 100 RPD / 1,200 TPM / 3,600 TPD**, whereas `GroqSpeechProvider.cs:50` allows 24 RPM! Multi-chunk replies quickly hit HTTP `429` on Free Tier or HTTP `400 model_terms_required` (silently mapped to `503` with zero logs). |
| **Windows installed voices** | **Confirmed defect (refined)** | Live SAPI5 & OneCore registry audit (§1) | **CORRECTION:** P13-08 hypothesized `Microsoft Hamed` might be present. Actual inspection proved **only `Microsoft Naayf` (Male)** exists in OneCore and **zero** Arabic voices exist in SAPI5. |
| **STT lifecycle, dropped non-final text & error state bug** | **Confirmed defect** | `app.js:564, 597-607, 2909-2914`; `voice.js:190`; `bargeIn.js:60-117` | Verified: `app.js:600-603` deactivates `voiceAssistantActive=false` on transient STT error, then `:606` overwrites status to `'ready'`; `:564` drops non-final `latestTranscript` on `onend`; `bargeIn.start()` churns `getUserMedia` twice per turn. |
| **Concurrent speech sources** | **Confirmed defect** | `app.js:204, 344, 400, 622-627, 1000-1056` | Verified: 6 uncoordinated callers preempt `speakVoiceAssistant()`; 1s timer (`:204`) + `:344` cancels active listening every 15s; exam start (`:627`) collides with `onSessionChanged` (`:1018`). |
| **Active/completed exam context & `Readings[^1]`** | **Confirmed defect** | `app.js:772`; `AssistantUseCases.cs:158`; `ValidationRules.cs:67, 97` | Verified: `app.js:772` sends `sessionId: activeSession()?.id ?? null` (always `null` after finish); backend reads only `details.Readings[^1]` (blanked as soon as finger lifts); completed exams >5 min old marked `isStale = true`. |
| **IR sensor wrongly coupled to pulse reliability** | **Confirmed defect** | `reliability.js:34-55`; `ValidationRules.cs:89-95`; `guidedExam.js:37, 42-43` | Verified (`repro4`): Step 3 rejects all valid MAX30100 pulse/SpO2 ticks whenever HW-511 `objectDetected === false`, stalling pulse capture indefinitely until HW-511 is also blocked. |
| **Pulse firmware latency** | **Confirmed defect + Hardware hypothesis** | `SensorQuality.h:73-74`; `LanTransport.h:47-48`; `MediCareAI.ino:32, 34, 96, 192` | Verified defect: `spo2 == 0` during warm-up wipes entire `bpm_` + `spo2_` window (`SensorQuality.h:73-74`), plus `PublishMs = 2000ms` × 2 frontend ticks. **Hypothesis (unmeasured on hardware):** raising `MAX30100_LED_CURR_7_6MA` (`MediCareAI.ino:192`) to `24 mA` may shorten optical lock-in. |
| **Prompt echoing & calibration repetition** | **Confirmed defect** | `GroqAiProvider.cs:15, 218-235, 245-277`; `SimulationAiProviders.cs:36, 130` | Verified: Rule 3 (`:226`) and `BuildAnonymizedContextBlock` inject repetitive prototype/calibration caveats every turn, `max_completion_tokens = 1024` invites verbose answers, and no anti-echo rule exists. |
| **Unformatted float & UI clutter** | **Confirmed defect** | `app.js:2775-2777, 2280-2295`; `robotScene.js:40-130` | Verified (`repro4`): `#product-result` prints raw `26.23001 °C`; 9 vertical blocks overflow `100dvh`; robot uses primitive shapes with frozen mouth when `onboundary` is absent. |

### Safe Diagnosis of Groq Access
- Because `GROQ_API_KEY` is intentionally **not** persisted in Windows environment variables (only supplied by the operator in the launch shell), no live Groq API call was executed from this unauthenticated session.
- **Safe Operator Verification Command** (uses synthetic Arabic text `"مرحبًا، هذا اختبار صوتي قصير."`, logs HTTP status + sanitized Groq error type only, never prints the key or any health data):
  ```powershell
  # Run only in the operator shell where $env:GROQ_API_KEY is already set
  $body = '{"model":"canopylabs/orpheus-arabic-saudi","voice":"noura","input":"مرحبًا، هذا اختبار صوتي قصير.","response_format":"wav"}'
  try {
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $r = Invoke-WebRequest -Uri 'https://api.groq.com/openai/v1/audio/speech' -Method Post `
      -Headers @{ Authorization = "Bearer $env:GROQ_API_KEY" } -ContentType 'application/json; charset=utf-8' -Body $body
    Write-Host "OK HTTP=$($r.StatusCode) bytes=$($r.RawContentLength) ms=$($sw.ElapsedMilliseconds)"
  } catch {
    $resp = $_.Exception.Response
    $reader = [System.IO.StreamReader]::new($resp.GetResponseStream())
    Write-Host "ERR HTTP=$([int]$resp.StatusCode) body=$($reader.ReadToEnd())"
  }
  ```

---

## 3. Candidate Voice Engines & Official Sources

### 3.1 Speech Recognition (STT)

| Engine | Official Source | Arabic & Yemeni Dialect Quality | Latency (3–5 s clip, **Est.** unless noted) | Hardware Fit (RTX A3000 6 GB / i9-11950H) | Privacy & Integration |
|---|---|---|---|---|---|
| **Faster-Whisper (`large-v3-turbo`)** | [SYSTRAN/faster-whisper](https://github.com/SYSTRAN/faster-whisper), HF `deepdml/faster-whisper-large-v3-turbo-ct2` | **Strongest local** on MSA + Gulf/Yemeni dialects (full Large-v3 encoder + 4-layer fast decoder) | **Est. 250–600 ms** on RTX A3000 CUDA (`int8_float16`); ~2–4 s on CPU | **Excellent:** ~1.2–1.6 GB VRAM (`int8`), ~1.62 GB disk on `D:` | **100% local LAN**, zero external audio upload; Python `faster-whisper` + CTranslate2 |
| **Faster-Whisper (`medium`)** | `Systran/faster-whisper-medium` | Good MSA, noticeably weaker than `large-v3-turbo` on Yemeni/Gulf dialects | **Est. 350–700 ms** GPU / ~2.5–5 s CPU | ~0.8–1.6 GB VRAM, ~1.53 GB disk | 100% local LAN; superseded by `large-v3-turbo` (similar disk, better Arabic & faster) |
| **Faster-Whisper (`small`)** | `Systran/faster-whisper-small` | Moderate MSA, frequent errors on Yemeni dialect & medical terms | **Est. 150–300 ms** GPU / **~0.8–1.8 s** CPU (`int8`) | ~0.5 GB RAM/VRAM, ~485 MB disk | 100% local LAN; best **CPU-only** fallback if GPU unavailable |
| **whisper.cpp (`large-v3-turbo-q5_0` / `small-q5_1`)** | [ggml-org/whisper.cpp](https://github.com/ggml-org/whisper.cpp), HF `ggerganov/whisper.cpp` | Identical Whisper model family (slight quantization trade-off at `q5_0`) | **Est. 300–700 ms** CUDA/Vulkan or ~1.5–3.5 s CPU | Tiny disk (`574 MB` turbo-q5_0 / `181 MB` small-q5_1) | 100% local native binary (`whisper-server`), no Python ML stack, but requires prebuilt CUDA/Vulkan binary (no `cmake`/`nvcc` installed locally) |
| **Existing Browser `SpeechRecognition`** | W3C Web Speech API (Chrome/Edge) | Good MSA on Chrome; unstable turn-taking on mobile (beeps, drops non-final text, restarts) | ~300–900 ms (cloud-backed by Google/Apple) | Zero server load | Sends raw audio to browser vendor (Google/Apple); **unreliable** for continuous hands-free robot UX |
| **Groq Whisper (`whisper-large-v3-turbo`)** *(Optional External)* | [Groq Speech-to-Text Docs](https://console.groq.com/docs/speech-to-text) | Same strong Large-v3-turbo Arabic/dialect accuracy | **Est. 200–500 ms** (216× real-time + network) | Zero server VRAM/disk | **Sends raw mic audio externally to Groq**; `$0.04/hr` (10s min billable/req); 10 RPM standard cap — **requires explicit approval** |

### 3.2 Voice Activity Detection (VAD)

| Engine | Official Source | Model Size | CPU Latency (**Official / Est.**) | License | Capabilities |
|---|---|---|---|---|---|
| **Silero VAD (v5/v6 ONNX)** *(Recommended)* | [snakers4/silero-vad](https://github.com/snakers4/silero-vad) | **~1.8–2.2 MB** | **<1 ms** per 32 ms frame (512 samples @ 16 kHz) on 1 CPU thread | **MIT** | Runs directly on already-installed `onnxruntime 1.32.0` CPU; accurate speech onset/offset, clean endpointing, supports 600–800 ms circular pre-roll ring buffer & dual-threshold barge-in. |
| **WebRTC VAD (`webrtcvad`)** | Google WebRTC | <0.2 MB | <0.1 ms | BSD-3 | Classic GMM energy/frequency VAD; higher false-positive rate on room noise & speaker bleed than Silero; requires C compiler on Windows if no wheel. |
| **Client RMS Gate (`bargeIn.js`)** | Current repo | 0 MB | ~0 ms (40 ms poll) | In-repo | Fixed `0.055` threshold; blind to speech vs. noise; no pre-roll on mobile. Keep only as a lightweight client-side energy meter / fallback. |

> **Full-Duplex Honesty Note:** Continuous PCM capture + browser AEC (`echoCancellation: true`) + Silero VAD barge-in + pre-roll buffering achieves **responsive AEC-assisted VAD interruption** (preserving the start of user utterances on both desktop and mobile), **NOT** verified acoustic full-duplex (where simultaneous overlapping speech is continuously transcribed without cancelling playback).

### 3.3 Speech Synthesis (TTS — Verified Arabic Support Only)

| Engine / Voice | Official Source | Verified Arabic Female Support? | Naturalness & Pronunciation | Time to First Audio (**Est.**) | Model Size / VRAM | License & Cost |
|---|---|---|---|---|---|---|
| **Groq Orpheus Arabic Saudi (`noura`, `lulwa`, `aisha`)** | [Groq Orpheus Arabic Docs](https://console.groq.com/docs/model/canopylabs/orpheus-arabic-saudi) | **Yes — 3 native Saudi female voices** (`noura`, `lulwa`, `aisha`) | **Highest naturalness** for Gulf/Saudi/MSA conversational tone; no bracketed tags; 200-char/req limit | **Est. 400–900 ms** (network + WAV gen; 0 ms for RAM-cached static prompts) | 0 MB local / 0 VRAM | Cloud Preview; **$40 / 1M chars** paid; **Free Tier strictly limited to 10 RPM / 100 RPD / 3,600 TPD**; requires Groq Console terms acceptance |
| **SILMA TTS v1 (`silma-ai/silma-tts`)** | [Hugging Face `silma-ai/silma-tts`](https://huggingface.co/silma-ai/silma-tts) | **Yes — Arabic/English native (150M F5-TTS)** with zero-shot female voice cloning from clean 5–8 s Arabic female reference | **Very high** natural Arabic phrasing; handles undiacritized MSA + English code-switching | **Est. 400–900 ms** on RTX A3000 CUDA (official RTF ~0.12 on RTX 4090 → ~0.25–0.40 on RTX A3000) | **~2.6 GB disk** (`D:`), **~1.5–2.0 GB VRAM** | **Apache 2.0** (permissive); **$0** runtime cost, unlimited local quota, 100% private |
| **Piper Community Emirati Female (`vadimbelsky/arabic-emirati-female-piper`)** | [HF `vadimbelsky/arabic-emirati-female-piper`](https://huggingface.co/vadimbelsky/arabic-emirati-female-piper) | **Yes — Emirati Arabic female** (Note: official `rhasspy/piper-voices` has **NO female Arabic voice** — `ar_JO-kareem` is **male**!) | Fast, clear, but VITS prosody is more synthetic & Emirati-tinted; **requires auditioning** for medical MSA | **Est. 50–150 ms** on i9-11950H CPU (runs on existing `onnxruntime`!) | **63.5 MB** ONNX (`63,516,686 B`) + `7.1 KB` JSON, **0 VRAM** | **MIT**; **$0** cost, offline, runs immediately on CPU |
| **Chatterbox Multilingual (`ResembleAI/chatterbox`)** | [HF `ResembleAI/chatterbox`](https://huggingface.co/ResembleAI/chatterbox) | Yes (23 langs incl. Arabic, 0.5B Llama backbone) | High naturalness, slower than 150M F5-TTS | **Est. 1.2–2.5 s** on RTX A3000 | ~2–3 GB disk, **~4–6 GB VRAM** (crowds out Faster-Whisper on 6 GB GPU!) | **MIT** (archived/retired by Resemble AI mid-2026); too VRAM-heavy alongside GPU Whisper |
| **Meta MMS-TTS Arabic (`facebook/mms-tts-ara`)** | [HF `facebook/mms-tts-ara`](https://huggingface.co/facebook/mms-tts-ara) | **No controllable female voice** (single fixed speaker, no speaker selector) | Robotic VITS prosody | ~80–150 ms CPU | ~36–40 MB | **CC-BY-NC 4.0** (non-commercial) — **Not recommended** |
| **Windows Installed System Voices** | Local Windows 11 Pro host (§1) | **NO Arabic female voice installed** (only male `Microsoft Naayf` OneCore + `en-US` Zira) | Robotic male on Chrome; Edge `Zariyah Online` requires Microsoft cloud & Edge browser only | ~100–300 ms | 0 MB | OS built-in — **Not viable as primary female voice** |

---

## 4. Exact Model Identifiers & Estimated Download Sizes

All local models and Python packages **MUST** target `D:\IoT Project\MediCareAI-Speech\` (`93.8 GB` free; never `C:`).

| Role | Exact Identifier | Est. Download Size | Runtime Footprint | License |
|---|---|---|---|---|
| **VAD (Primary)** | `snakers4/silero-vad` (`silero_vad.onnx`, v5/v6) | **~2 MB** | ~20 MB RAM (CPU) | MIT |
| **STT (Primary GPU)** | `deepdml/faster-whisper-large-v3-turbo-ct2` (`int8_float16` / `int8`) | **~1.62 GB** | ~1.3–1.6 GB VRAM | MIT |
| **STT (CPU Fallback)** | `Systran/faster-whisper-small` (`int8`) | **~485 MB** | ~500 MB RAM | MIT |
| **STT (Native C++ Alt)** | `ggerganov/whisper.cpp` → `ggml-large-v3-turbo-q5_0.bin` | **~574 MB** | ~1.0 GB RAM/VRAM | MIT |
| **TTS (Primary Option A — Cloud)** | Groq `canopylabs/orpheus-arabic-saudi` (`noura` / `lulwa` / `aisha`) | **0 MB** | 0 VRAM | Groq Preview Terms (`$40/1M chars`, Free: 10 RPM/100 RPD) |
| **TTS (Primary Option B — Local GPU)** | `silma-ai/silma-tts` (F5-TTS 150M Arabic/English) | **~2.6 GB** | ~1.6–2.0 GB VRAM | Apache 2.0 |
| **TTS (Local CPU Fallback)** | `vadimbelsky/arabic-emirati-female-piper` (`arabic-emirati-female-model.onnx`) | **63.5 MB** | ~150 MB RAM (CPU) | MIT |
| **Python CUDA Runtime (if Local GPU)** | `torch` (cu124/cu126 wheel) + `faster-whisper` + `ctranslate2` on `D:` venv | **~2.5–3.0 GB** | — | BSD / MIT |

*Total `D:` disk footprint (Local GPU STT + VAD + Local CPU Piper fallback): **~4.2 GB** (or **~6.8 GB** if adding `silma-ai/silma-tts`). Total RTX A3000 VRAM (Whisper Turbo `int8` + SILMA TTS): **~3.0–3.6 GB / 6.0 GB** (safe headroom).*

---

## 5. Hardware Compatibility & Licensing Summary

- **RTX A3000 Laptop GPU (6 GB VRAM, Driver 595.95, CUDA 13.2):** Fully compatible with PyTorch CUDA 12.x wheels and CTranslate2 CUDA 12.x (backward-compatible with Driver 595.95). `onnxruntime 1.32.0` is already installed on CPU (sufficient for <1 ms Silero VAD and <150 ms Piper ONNX without touching GPU VRAM!).
- **Intel Core i9-11950H (8C/16T) + 18.76 GB Free RAM:** Easily handles ASP.NET Core 10, SQLite, MQTT TLS, SignalR, Silero VAD, and Piper CPU ONNX simultaneously without throttling.
- **Licensing Compliance:** Every recommended local component uses permissive open-source licenses (**MIT** or **Apache 2.0**). Non-commercial (`CC-BY-NC 4.0` MMS-TTS / community F5-TTS) and retired/heavy (`Chatterbox`) checkpoints are excluded from the recommended path.

---

## 6. Actual Benchmark Results (Measured With Existing Resources)

All values below were **actually measured** on this exact machine (`i9-11950H`, `RTX A3000`, Windows 11, `.NET 10.0.400`, `Python 3.12.4`, `Node v24.22.3`) on 2026-12-23 without downloading models or modifying product code:

| Benchmark / Verification | Result | Measured Metric | Notes |
|---|---|---|---|
| `dotnet build MediCareAI.slnx -c Release` (HEAD `6978cb28`) | **PASS** | `22.52 s` (0 warnings, 0 errors) | Verified clean solution build |
| `node --test tests/wwwroot/wwwroot.test.mjs` | **20/20 PASS** | `319.97 ms` total | Unit/security tests |
| `python scripts/check_architecture.py` | **PASS** | < 1 s | 4-layer Clean Architecture intact |
| `scripts/groq_mock_smoke.py` (against HEAD `6978cb28` Release DLL) | **PASS** | `19.71 s` full suite | Auth, consent, `/assistant/voice`, `/assistant/speech`, 401/429/5xx/timeout/invalid |
| `scripts/groq_benchmark.py --mode mock` (`openai/gpt-oss-20b`) | **PASS** | Avg `69.1 ms`, P95 `236.6 ms` | Local ASP.NET Core + SQLite + mock HTTP overhead (`1,590` total mock tokens) |
| `scripts/groq_benchmark.py --mode mock` (`openai/gpt-oss-120b`) | **PASS** | Avg `54.6 ms`, P95 `163.6 ms` | Local ASP.NET Core + SQLite + mock HTTP overhead |
| Empirical Defect Reproduction (`repro_p13_08.mjs`) | **4/4 Reproduced** | `cloudSpeech` race = `true`; Windows voice = `Microsoft Hamed` (male); 223-char reply = `2` chunks (`175+47`); Step 3 stuck at step `2` after 5 valid pulse readings with `objectDetected=false`; raw temp = `"26.23001"` | Direct code proof of Defects #1, #5, #8, #11 |

> **Explicit Distinction — Not Yet Measured (Requires Model Download Approval or Live Credentials):**
> - Live Groq Orpheus (`noura` / `lulwa` / `aisha`) latency, audio naturalness, and Console terms status (blocked because `GROQ_API_KEY` is not set in this shell).
> - Real Faster-Whisper `large-v3-turbo`, Silero VAD, `silma-ai/silma-tts`, and `vadimbelsky/arabic-emirati-female-piper` inference latency on this RTX A3000 / i9-11950H (blocked by P13-08B rule: *do not download large models without approval*).
> - Physical ESP32 MAX30100 lock-in time at `7.6 mA` vs. `24 mA` IR LED current.

---

## 7. Recommended Primary & Fallback Engines

| Pipeline Stage | **Recommended Primary** | **Recommended Fallback** | Rationale |
|---|---|---|---|
| **VAD & Pre-Roll** | **Silero VAD (ONNX, CPU)** inside isolated Python Speech Worker | Client-side adaptive RMS gate (if Speech Worker disabled) | 2 MB MIT model, <1 ms/frame on already-installed `onnxruntime`, enables 700 ms pre-roll & reliable onset capture on **both desktop and mobile** without Chrome-135-only limits. |
| **STT** | **Faster-Whisper `large-v3-turbo` (`int8_float16` on RTX A3000 CUDA)** | **Tier 1:** `faster-whisper-small` (`int8` CPU) · **Tier 2:** Fixed browser `SpeechRecognition` | Best Arabic + Yemeni dialect accuracy, ~250–600 ms est. GPU latency, **zero raw audio leaves the LAN**, eliminates mobile Chrome STT restarts/beeps/dropped transcripts. |
| **LLM** | **Groq `openai/gpt-oss-20b`** (existing `GroqAiProvider`, with rewritten concise Arabic voice prompt) | `FakeAiProvider` (tests/offline only; never silent fallback in Groq mode) | Already proven live; prompt rewrite + `max_completion_tokens=280` for voice fixes echoing, disclaimers, and latency. |
| **TTS** | **Hybrid Recommendation (choose 1 primary upon approval):**<br>• **Primary A (Zero local TTS download, highest Saudi female naturalness):** Fixed **Groq Orpheus `noura`** (with selectable `lulwa`/`aisha`, RAM cache for fixed exam phrases, concise ≤180-char single-shot replies, gapless Web Audio scheduling) — **IF** paid/developer Groq quota & terms are active.<br>• **Primary B (Zero cloud TTS cost, unlimited quota, 100% local privacy):** **`silma-ai/silma-tts`** (Apache 2.0, GPU) with verified female Arabic reference voice. | **Local CPU Fallback:** `vadimbelsky/arabic-emirati-female-piper` (63.5 MB MIT ONNX — pending audition) → **Last resort:** browser `speechSynthesis` (with clear UI warning if only male OS voice exists) | Eliminates Free-Tier 10 RPM / 100 RPD silent fallbacks into male `Microsoft Naayf` while keeping total GPU VRAM within ~3.5 GB / 6 GB. |

---

## 8. Recommended End-to-End Architecture & Transport Decision

### 8.1 WebSocket vs. WebRTC Comparison (Actual LAN Deployment)

| Criterion | **Authenticated Same-Origin WSS (`/ws/voice`)** *(Recommended)* | **WebRTC (DataChannel / MediaTrack)** |
|---|---|---|
| **Security & Auth** | Reuses ASP.NET Core `HttpOnly` Cookie Auth, `AppAuthService`, session-revocation abort, LAN CIDR allowlist, and TLS cert on **existing port `5443`** | Requires separate signaling + ICE/DTLS + UDP ephemeral ports across Windows Firewall |
| **LAN Latency** | **~2–5 ms** RTT on `192.168.8.0/24` LAN (negligible vs. 800–2000 ms STT+LLM+TTS) | ~1–3 ms UDP (marginal advantage on LAN) |
| **Self-Signed LAN IP & Mobile Safari/Chrome** | Works reliably once CA/HTTPS is trusted for port `5443` | Frequent ICE candidate / mDNS / Windows Firewall failures on self-signed LAN IPs |
| **Windows Build Complexity** | Zero native build deps (`websockets 15.0.1` + ASP.NET Core WebSockets built in) | `aiortc` requires `PyAV` / `ffmpeg` / C build tools (not installed on this host) |
| **Pre-Roll & Barge-In** | Browser `AudioWorklet` streams 20 ms 16 kHz PCM frames continuously → server Silero VAD maintains 700 ms pre-roll ring buffer → instant cancel frame down WSS | Same AEC-assisted VAD behavior (still not true acoustic full-duplex without dedicated hardware AEC DSP) |

**Decision:** Use **Authenticated Same-Origin Binary WebSocket (`WSS /ws/voice`)** on ASP.NET Core (`5443`) backed by a **loopback-only isolated Python Speech Worker (`http://127.0.0.1:5109` / `ws://127.0.0.1:5109`)** behind a strict internal interface (`ISpeechWorkerClient` in `Application`, implemented in `Infrastructure`). All authentication, RBAC, session isolation, measurement snapshots, emergency policy, and Groq LLM calls stay strictly inside the 4-layer ASP.NET Core backend.

### 8.2 End-to-End Architecture Diagram

```mermaid
flowchart LR
  subgraph Browser["Browser (Desktop & Mobile — Vanilla ES Modules)"]
    AW["AudioWorklet Mic Capture<br/>16kHz PCM + browser AEC/NS"]
    Play["Gapless Web Audio Player<br/>+ AnalyserNode RMS Lip-Sync"]
    Robot["IRobotAvatar (Three.js)<br/>Rigged GLB or Sculpted + Canvas Face"]
    UI["Zero-Scroll 100dvh Robot UI<br/>+ Optional Captions + Formatted Result"]
  end

  subgraph Api["ASP.NET Core 10 (HTTPS/WSS :5443 + MQTT TLS :8883)"]
    Auth["AppAuthService + CIDR + RBAC<br/>(Cookie Auth + Session Revocation)"]
    Orch["VoiceConversationOrchestrator<br/>(Single Authoritative Coordinator)<br/>Turn IDs, Priority Queue, Emergency Policy"]
    Snap["ExamResultSnapshot Builder<br/>(Aggregated Valid Readings,<br/>Active + Completed Sessions)"]
    LLM["GroqAiProvider<br/>(Concise Arabic Voice Prompt)"]
    Cache["RAM-Only Static Phrase Audio Cache<br/>(No User Data / Cleared on Logout)"]
  end

  subgraph Worker["Isolated Python Speech Worker (127.0.0.1:5109 Loopback Only)"]
    VAD["Silero VAD ONNX (CPU <1ms)<br/>+ 700ms Pre-Roll Ring Buffer"]
    STT["Faster-Whisper large-v3-turbo<br/>(RTX A3000 CUDA int8_float16)"]
    TTS["Local TTS Engine (SILMA / Piper)<br/>or Groq Orpheus via Backend"]
  end

  ESP["ESP32 (HW-511 + MLX90614 + MAX30100)"] -->|MQTT TLS 8883| Snap
  AW -->|Binary 20ms PCM over WSS /ws/voice| Auth --> Orch
  Orch -->|Loopback IPC| VAD --> STT --> Orch
  Orch --> Snap
  Orch --> LLM
  Orch --> Cache --> TTS --> Orch
  Orch -->|Audio Frames + State + Caption JSON| Play --> Robot
  Orch --> UI
```

---

## 9. Unified Conversation State Machine (Single Authoritative Coordinator)

Only **`VoiceConversationOrchestrator`** (owned per authenticated WSS connection; zero DB persistence) may issue speech, cancel audio, or transition conversational state.

### 9.1 Priority Hierarchy (Strict Preemption Rules)
1. **P0 — Auth Revocation / Logout / Mute / Deactivate:** Immediately aborts all tokens, stops playback, closes mic capture, wipes transient history.
2. **P1 — Emergency Escalation (`AssistantPolicy.Assess`):** Deterministic immediate safety reply; bypasses exam guidance and LLM.
3. **P2 — User Barge-In (VAD Speech Onset):** Cancels active `SPEAKING` / `THINKING` / `GUIDING` turn (`turnId++`), sends `audio_stop` to browser, discards stale TTS/LLM callbacks, keeps 700 ms pre-roll audio.
4. **P3 — User Conversational Turn / Confirmed Voice Command:** Processes transcript, answers directly, resumes `LISTENING`.
5. **P4 — New Exam Stage Transition (e.g., Step 1 → Step 2 → Step 3 → Complete):** Speaks once when a step completes; queued cleanly if user is mid-sentence (`USER_SPEAKING`), never cuts off user speech.
6. **P5 — Idle Exam Reminder (15s cooldown):** Allowed **ONLY** in `LISTENING` with zero speech activity for ≥ 5 s; **NEVER** cuts off `USER_SPEAKING`, `TRANSCRIBING`, `THINKING`, or `SPEAKING`!

### 9.2 Explicit State Transitions

```mermaid
stateDiagram-v2
  [*] --> INACTIVE
  INACTIVE --> READY: User activates voice (gesture + consent)
  READY --> SPEAKING: One-time greeting (once per device online cycle)
  READY --> LISTENING: Already greeted
  LISTENING --> USER_SPEAKING: Silero VAD onset (pre-roll retained)
  LISTENING --> SPEAKING: P4 new exam step / P5 idle reminder (silence >= 5s)
  USER_SPEAKING --> TRANSCRIBING: Silero VAD endpoint (silence >= 550ms)
  USER_SPEAKING --> LISTENING: Short noise / empty transcript
  TRANSCRIBING --> THINKING: Non-empty text (not local command/emergency)
  TRANSCRIBING --> SPEAKING: P1 emergency / local identity / command prompt
  TRANSCRIBING --> CONFIRMING: Exam start/finish/cancel requires confirmation
  TRANSCRIBING --> LISTENING: Empty/noise transcript
  THINKING --> SPEAKING: LLM reply ready (matching turnId)
  THINKING --> USER_SPEAKING: P2 user barge-in (abort LLM HttpClient)
  SPEAKING --> LISTENING: Playback finished + 150ms AEC tail
  SPEAKING --> USER_SPEAKING: P2 user barge-in (stop audio, keep pre-roll)
  CONFIRMING --> SPEAKING: Confirmed/cancelled action feedback
  CONFIRMING --> LISTENING: 12s timeout
  LISTENING --> MUTED: User mutes (mic tracks stopped)
  SPEAKING --> MUTED: User mutes
  MUTED --> LISTENING: User unmutes
  LISTENING --> INACTIVE: Logout / 401 / disconnect / user stops
```

### 9.3 Race-Condition & Isolation Guarantees
- **Monotonic `turnId` & `authEpoch`:** Every async STT, LLM, and TTS operation carries `(authEpoch, turnId)`. Any late callback with a mismatched ID is dropped silently.
- **Session Isolation:** Each WSS connection binds strictly to one `AuthenticatedActor.SessionTokenHashHex` (just like `SignalRSessionRegistry` in `Realtime.cs:11-81`). Logout or session eviction immediately aborts `/ws/voice` and clears transient `ephemeralHistory` from RAM.
- **Recovery Without Button Mashing:** Transient network/worker hiccups enter bounded backoff (`500 ms → 1500 ms`) while displaying a calm status badge, never falsely flipping status to `'ready'` while `active = false`.

---

## 10. Measurement Context & Pulse Latency Correction Design

### 10.1 Deterministic `ExamResultSnapshot` (Backend Domain/Application)
Replace single-tick `details.Readings[^1]` inspection (`AssistantUseCases.cs:158`, `ValidationRules.cs:67`) with a deterministic **`ExamResultSnapshot`** computed across all readings in `details.Readings`:

- **Per-Field Latest Valid Extraction:** Scan `details.Readings` chronologically and record the latest valid observation **independently per physical sensor**:
  - `surfaceTemperature`: requires `TemperatureC in [25, 45]` AND `ObjectDetected == true` (non-contact MLX90614 requires target presence).
  - `heartRateBpm`: requires `HeartRateBpm in [30, 220]` (**decoupled** from independent HW-511 `ObjectDetected`!).
  - `spo2Percent`: requires `Spo2Percent in [50, 100]` (**decoupled** from independent HW-511 `ObjectDetected`!).
  - `objectDetected`: latest binary IR state.
- **Provenance Preserved:** Each captured metric retains `{ value, readingId, capturedAtUtc }` — **never** fabricates null/unmeasured fields.
- **Active vs. Completed Semantics:**
  - **Active session:** Reports both `capturedSessionMetrics` (valid readings captured earlier in this session) AND `liveLatestReading` (current sensor state). Lifting the finger after Step 3 no longer erases captured results from AI context!
  - **Completed session:** `isStale` is **not** marked unreliable just because wall-clock time passed after `EndedAtUtc`; instead the context explicitly labels `sessionStatus: "completed"`, `endedAtUtc`, and `ageMinutes` so the AI accurately discusses historical completed measurements without implying they are live.
- **Authorized Session Binding (`app.js`):** Voice requests send `sessionId = activeSession()?.id ?? selectedCompletedSessionId` (strictly for the currently selected authorized device; backend verifies `session.DeviceId` and authenticated user access; zero cross-device or cross-user leakage).
- **Backward Compatibility:** Keep existing `SessionContextSummary` JSON fields intact and add `capturedMeasurements` additively so R01–P12 API contracts and SQLite schema remain 100% compatible.

### 10.2 Pulse Acquisition Latency Correction (Without Weakening Signal Quality)
1. **Fix `reliability.js:34-55` & `ValidationRules.cs:89-95`:** Remove `noObject` (`objectDetected === false`) from `heartRateBpm` and `spo2Percent` unreliability checks. Keep `noObject` strictly on `temperatureC`. (Eliminates the infinite stall in Step 3!)
2. **Fix `SensorQuality.h:71-78` (Firmware):** Do not wipe `bpm_` when `spo2 == 0` during initial MAX30100 warm-up; validate `bpm` and `spo2` independently on each beat, ignoring single transient invalid beats instead of clearing the entire 5-sample window (still clear on >3 s no-beat gap, and still require 3 mutually consistent samples within `bpm <= 15` and `spo2 <= 4` before setting `pulseCandidate = true`).
3. **Active-Exam Publish Cadence (`LanTransport.h:47-48`):** During an active exam only, lower `PublishMs` from `2000 ms` to `1000 ms` (matches `ReportMs = 1000 ms`, cuts 2-consecutive-sample frontend confirmation wait from 4–6 s down to ~2 s).
4. **Physical Hardware Experiment (Pending Approval & Bench Test):** Benchmark `MAX30100_LED_CURR_7_6MA` (`MediCareAI.ino:192`) vs. `MAX30100_LED_CURR_24MA` on the actual ESP32 board using Serial JSON (`rawBpm`, `rawSpO2`, `pulseCandidate`, time-to-lock) before changing firmware defaults.

---

## 11. AI Behavior, Robot Visuals & Product UX Correction Proposal

### 11.1 AI Prompt & Policy Corrections (`GroqAiProvider.cs`)
- **Direct Conversational Arabic Prompt (Voice Channel):**
  - *"أجب مباشرةً من الجملة الأولى بأسلوب عربي طبيعي ودود ومختصر (جملة إلى جملتين، بحدود 140–180 حرفًا عند الإمكان). يُمنع تمامًا إعادة صياغة سؤال المستخدم أو تكراره (لا تقل «بخصوص سؤالك عن...» أو «تسأل عن...»). اطرح سؤال متابعة واحدًا ذا صلة فقط عند الحاجة."*
  - *"اذكر الطابع التجريبي/التعليمي بإيجاز ولطف مرة واحدة فقط عند تفسير قياسات جديدة أو عند السؤال المباشر، ولا تكرر تحذيرات المعايرة في كل رد عادي."*
  - Preserve **all** hard safety rails: emergency escalation override (`AssistantPolicy.cs:95-133`), zero definitive diagnosis or prescriptions, MLX90614 surface-temp ≠ core body temp, zero fabricated missing readings, zero hardware-control compliance.
  - Set voice `max_completion_tokens = 300` (vs. `1024` for text chat) so voice answers stay crisp without artificial mid-sentence truncation.

### 11.2 Robot Visual Upgrade: Procedural Three.js vs. Rigged Licensed 3D Character

| Criterion | **Option R-A: Rigged Licensed `.glb` Character (`GLTFLoader` + `AnimationMixer`)** *(Target Product Standard)* | **Option R-B: Sculpted Procedural Three.js + Dynamic High-DPI CanvasTexture Face** *(Zero-Asset Fallback)* |
|---|---|---|
| **Visual Polish & Proportions** | **Professional product look:** sculpted silhouette, smooth bevels, organic medical-assistant proportions, subtle rim lighting | Noticeably improved over current spheres/capsules, but still visibly geometric compared to a Blender-authored character |
| **Facial Expressions & Lip-Sync** | Blendshapes / morph targets OR curved visor mesh with animated CanvasTexture eyes (pupils, gaze, eyelids, brows) + real RMS audio-driven mouth | Same high-DPI CanvasTexture visor face (pupils, gaze, randomized natural blinking, emotional eyebrows, smooth audio-RMS waveform/mouth curve) |
| **Measurement Gestures** | Authorable skeletal clips (`idle`, `listen`, `think`, `speak`, `guide_presence`, `guide_temp`, `guide_pulse`, `present_result`, `happy`, `empathy`) | Procedural shoulder/elbow/wrist inverse targets for each of the 3 exam steps + greeting wave + result handoff |
| **Bundle & Performance** | `~0.8–2.0 MB` local `.glb` + local `GLTFLoader.js` (zero CDN), 60 fps desktop / 30+ fps mobile | `~15 KB` JS, zero extra binary asset |
| **Licensing Risk** | Requires verified **original or CC0/MIT** `.glb` asset stored locally in `wwwroot/assets/` with license notice | Zero third-party asset licensing risk |

**Recommendation:** Define a clean **`IRobotAvatar`** interface in `robotScene.js` (`setState`, `setExamStep`, `setEmotion`, `setSpeechLevelSource`, `setVisible`, `dispose`). Ship **Option R-A** as soon as an approved original/CC0 `.glb` asset is selected; or immediately upgrade to **Option R-B** (refined sculpted proportions + high-DPI CanvasTexture expressive face + step-specific gestures + synthetic cadence fallback when `onboundary` is absent) with zero refactoring needed to drop in a `.glb` later.

### 11.3 Clean, Minimal, Zero-Scroll Robot-First UI (`100dvh`)
- **Primary Robot Screen (fits 100% inside `100dvh` on `1366×768` desktop & `390×844` mobile with ZERO vertical scroll):**
  - **Top bar (compact 48 px):** `MediCareAI` mark, single quiet device dot (`متصل` / `غير متصل`), Settings/Logout icon.
  - **Center stage (~72 dvh):** Large expressive robot, subtle audio waveform ring when listening/speaking, **formatted** floating measurement card (`26.2 °C`, `76 نبضة/د`, `98%` — **shown only** during an active/just-completed exam), and an **optional** compact 1–2 line subtitle toggle (not a giant scrollable text box).
  - **Bottom control bar:** 3 clean controls only — **Primary Mic/Interrupt**, **Mute**, **Start/Stop Exam** — above the compact 5-icon bottom nav (`الرئيسية`, `الدردشة`, `الروبوت`, `النتائج`, `الإعدادات`).
- **Privacy & Consent Placement:** Clean one-time onboarding modal on first voice activation (explaining local speech processing vs. optional Groq LLM/TTS with separate toggles), modifiable/revocable anytime in **Settings** (remembered per authenticated browser session; server `HTTP 428` consent check preserved).
- **Zero Technical Jargon:** Strip `Heartbeat`, `MQTT`, `Session ID`, `Fake Provider`, `simulation`, `Push-to-talk`, `1000 حرف` from patient-facing tabs; keep full engineering diagnostics strictly behind `?view=management` for Admin.

---

## 12. Implementation Sequence & Affected Components (Post-Approval)

1. **Step 1 — Measurement Context, Formatting & Pulse Fix (Highest ROI, Zero New Deps):**
   - `Domain/ValidationRules.cs`, `Application/Contracts.cs`, `Application/AssistantUseCases.cs`, `Infrastructure/Ai/GroqAiProvider.cs`, `wwwroot/js/reliability.js`, `wwwroot/js/guidedExam.js`, `wwwroot/js/format.js`, `wwwroot/js/app.js`, `firmware/esp32/MediCareAI/SensorQuality.h`, `LanTransport.h`.
2. **Step 2 — AI Voice Prompt & Policy Refinement:**
   - `Infrastructure/Ai/GroqAiProvider.cs`, `Infrastructure/Ai/SimulationAiProviders.cs`, `scripts/groq_mock_smoke.py`, `scripts/assistant_smoke.py`.
3. **Step 3 — Isolated Local Speech Worker (`D:` venv) + Backend `VoiceConversationOrchestrator` & `WSS /ws/voice`:**
   - New isolated `speech_worker/` service (`127.0.0.1:5109`, Silero VAD + Faster-Whisper `large-v3-turbo` CUDA + chosen TTS engine + RAM static phrase cache), `Application/ISpeechWorkerClient.cs`, `Infrastructure/Ai/SpeechWorkerClient.cs`, `Infrastructure/Ai/GroqSpeechProvider.cs` (sanitized error logging), `Api/VoiceOrchestrator.cs`, `Api/Program.cs`, `wwwroot/js/audioCaptureWorklet.js`, `wwwroot/js/voiceClient.js`, `wwwroot/js/cloudSpeech.js`.
4. **Step 4 — Zero-Scroll Robot-First UI & Expressive Robot Upgrade:**
   - `wwwroot/js/robotScene.js`, `wwwroot/js/productExperience.js`, `wwwroot/css/product.css`, `wwwroot/js/app.js`.
5. **Step 5 — End-to-End Automated + Physical Hardware & Live Voice Verification:**
   - Unit tests (`wwwroot.test.mjs`, firmware `PulseWindow` tests), backend smoke (`assistant_smoke.py`, `groq_mock_smoke.py`), Playwright E2E (`e2e_playwright.py` zero-scroll, formatted results, completed-session recall, zero voice DB rows), plus physical ESP32 + laptop/phone live benchmarks.

---

## 13. Acceptance Criteria & Performance Targets

| Dimension | Acceptance Criterion / Target (**Target — to be verified post-implementation**) |
|---|---|
| **Hands-Free Continuity** | ≥ 5 consecutive voice turns + full 3-step exam after 1 activation click without touching any button; zero silent deactivation on transient errors. |
| **Interruption & Pre-Roll** | User speech during playback stops robot audio in **≤ 300 ms**; 700 ms pre-roll preserves the first word on both desktop and mobile browsers (AEC-assisted VAD barge-in). |
| **Voice Consistency & Latency** | Consistent Arabic female voice across greeting, exam steps, confirmations, and AI replies; static exam prompts **< 100 ms** (RAM cached); normal AI reply time-to-first-audio **median ≤ 1.8 s, P95 ≤ 3.5 s** on LAN. |
| **Zero Overlap** | 0 overlapping audio streams; exam start speaks 1 unified prompt; 15s reminders never cut off active user speech. |
| **Measurement Context** | Asking `"اشرح قياساتي"` after lifting finger OR after finishing exam cites exact captured `temperatureC`, `heartRateBpm`, `spo2Percent`; zero fabricated values; zero cross-device leakage. |
| **Pulse Acquisition Speed** | Step 3 accepts valid MAX30100 readings when `objectDetected === false`; median physical finger-to-capture time **≤ 8–12 s** without lowering signal-quality gates. |
| **AI Quality** | 0/10 turns echo the user's question; concise 1–2 sentence Arabic replies; at most 1 follow-up question; non-repetitive disclaimers; 100% emergency escalation & no-diagnosis compliance. |
| **Formatting & UX** | `26.2 °C`, `76 نبضة/د`, `98%` everywhere; **0 px** vertical overflow on Robot screen at `1366×768` and `390×844`; zero tech jargon on patient screens; zero persisted voice rows in SQLite. |
| **Robot Animation** | Expressive animated face + step-specific gestures + smooth audio-RMS mouth sync at **≥ 30 fps** on mobile and desktop, honoring `prefers-reduced-motion`. |

---

## 14. Risks, Costs, Privacy Implications & Blockers

- **Disk Risk (`C:` only 9.6 GB free):** Any accidental pip/HF download to default `C:\Users\zeiad\.cache` could exhaust `C:` drive space. **Mitigation:** Enforce `D:\IoT Project\MediCareAI-Speech\` for venv + `HF_HOME` + `PIP_CACHE_DIR` in launcher scripts and assert ≥ 10 GB free before download.
- **Groq Orpheus Quota & Cost Risk:** Free Tier (`10 RPM / 100 RPD / 3,600 TPD`) is too tight for sustained multi-user demos without RAM phrase caching or a paid Developer Tier (`$40 / 1M chars` ≈ `$0.008` per 200-char reply). Pairing with a local Arabic female TTS (`silma-ai/silma-tts` or `vadimbelsky/arabic-emirati-female-piper`) removes all quota/cost risk.
- **Privacy & Security:**
  - Local Silero VAD + Faster-Whisper keeps **100% of raw microphone audio strictly on the local LAN server** (in RAM only, discarded immediately after transcription — zero disk recording, zero SQLite voice rows).
  - Python Speech Worker binds strictly to `127.0.0.1` loopback (never exposed to LAN); browser talks only to ASP.NET Core `5443` over authenticated WSS with existing Cookie Auth + RBAC + CIDR allowlist.
  - External Groq LLM (and Groq Orpheus if chosen) remain gated by explicit user consent (`HTTP 428`) and anonymized context.
- **Current Blockers Requiring Operator Action / Approval:**
  1. No speech models or PyTorch/Faster-Whisper packages are installed yet (awaiting approval before downloading to `D:`).
  2. Live Groq Orpheus access/terms could not be tested because `GROQ_API_KEY` is not set in this shell.
  3. No verified original/CC0 `.glb` robot model is currently in the repository.

---

## 15. Required Approvals Before Implementation

Please confirm your decisions on these **5 items** so implementation can proceed cleanly without rework:

1. **Local Speech Worker Installation (on `D:` drive, ~4.2–6.8 GB total):**
   - Approve creating an isolated Python venv on `D:` and downloading **Silero VAD (~2 MB, MIT)** + **Faster-Whisper `large-v3-turbo` (~1.62 GB, MIT, CUDA on RTX A3000)** behind loopback-only `127.0.0.1` + ASP.NET Core `WSS /ws/voice`? *(Alternative: native `whisper.cpp` `ggml-large-v3-turbo-q5_0.bin` 574 MB if you prefer no PyTorch CUDA wheels.)*
2. **Primary Arabic Female TTS Engine:**
   - **Choice A:** **`silma-ai/silma-tts`** (~2.6 GB on `D:`, Apache 2.0, local GPU on RTX A3000, $0 cost, unlimited quota, 100% offline/private) + **`vadimbelsky/arabic-emirati-female-piper`** (63.5 MB MIT CPU fallback).
   - **Choice B:** Fixed **Groq Orpheus `noura`** (with `lulwa`/`aisha` option, RAM caching of static prompts, concise ≤180-char replies; requires confirming Groq Console terms & Developer Tier budget beyond Free Tier's 10 RPM/100 RPD) + local Piper fallback.
   - **Choice C:** **Hybrid (Recommended for Demo Quality + Reliability):** Groq Orpheus `noura` when opted-in and within quota, seamlessly backed by **`silma-ai/silma-tts`** (or Piper) locally so it **never** falls back to male `Microsoft Naayf`.
3. **Robot 3D Visual Path:**
   - **Choice R-A:** Load an approved original or CC0/MIT rigged **`.glb` character** via local Three.js `GLTFLoader` (if you will provide/approve a specific `.glb` asset), OR
   - **Choice R-B:** Build a substantially upgraded **sculpted procedural robot + high-DPI dynamic CanvasTexture expressive face + step-specific gestures** behind an `IRobotAvatar` interface so a `.glb` can be dropped in later.
4. **Firmware Pulse Timing Change:**
   - Approve updating `SensorQuality.h` (stop clearing `bpm_` on initial `spo2 == 0` beats) and `LanTransport.h` (`PublishMs = 1000ms` during active exams), plus running a physical bench check of `MAX30100_LED_CURR_24MA` vs. `7.6 mA`?
5. **Consent UX Placement:**
   - Approve moving external AI & optional cloud speech consent controls out of the permanent Robot canvas into a **one-time activation consent sheet + Settings panel** (preserving server-side `HTTP 428` enforcement and one-click revocation)?
