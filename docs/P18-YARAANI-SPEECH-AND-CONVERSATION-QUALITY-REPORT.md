# P18 — Yaraani Professional Arabic Speech & Conversation Quality Report

- **Product Identity:** **يرعاني** (`Yaraani`) — **نرعاك بين أهلك** (internal technical repository & identifiers preserved as `MediCareAI`)
- **Repository:** `zeiadalhazmy/MediCareAI`
- **Branch:** `feature/interactive-robot` (Draft PR `#14` — **kept unmerged**)
- **Base Checkpoint:** `bce245eb2d3f9ce47fe11d1ec1c6857892ef8919` (P17-R01 verified baseline)
- **Preserved Assets (Untouched):** ESP32 firmware, `DeviceSecrets.h`, TLS certificates, `BuzzerEnabled = true`, existing local speech models (`Faster-Whisper large-v3-turbo-ct2` + `SILMA TTS v1` + `Silero VAD`), user SQLite databases, and all external system processes (zero Ollama or other-project processes touched)

---

## 1. End-to-End Speech Pipeline Audit & Root Causes Fixed

Tracing the complete pipeline (**Groq SSE → `SpeechTextFormatter.cs` / `IncrementalSpeechSegmenter` → `VoiceWebSocketEndpoint.cs` → `speech_worker/worker.py` (SILMA TTS) → `voiceSocket.js` / `cloudSpeech.js` / `speechFormat.js` / `app.js`**) uncovered 6 confirmed quality defects, all resolved without replacing SILMA, altering architecture, or adding new providers:

| # | Pipeline Stage | Root Cause Identified | Implemented Fix |
|---|---|---|---|
| **1** | `SpeechTextFormatter.cs`, `speechFormat.js`, `worker.py` | Medical abbreviations (`SpO2`, `HR`, `BPM`, `ECG`, `MLX90614`, `MAX30100`, `°F`, `نبضة/د`) and numeric ranges (`60-100 bpm`) were not normalized into natural Arabic speech; furthermore, `worker.py` converted digits inside `SpO2` into `SpOاثنان`, and Unicode `\b` failed to match Arabic conjunctions attached to Latin tokens (`وHR`, `وSpO2`). | Normalized medical abbreviations & sensor identifiers BEFORE numeral conversion using explicit ASCII lookarounds (`(?<![A-Za-z])...(?![A-Za-z0-9])`) across C#, JS, and Python, turning `SpO2` → `نسبة الأكسجين`, `HR` → `معدل النبض`, `BPM` → `نبضة في الدقيقة`, `ECG` → `تخطيط القلب`, `MLX90614` → `حساس الحرارة`, `MAX30100` → `حساس النبض والأكسجين`, and ranges `60-100` → `من 60 إلى 100`. |
| **2** | `SpeechTextFormatter.cs`, `speechFormat.js`, `worker.py` | `worker.py` stripped fractional zeros via `rstrip("0")` and cast `int("05")` directly to `5` (`36.05` became `ستة وثلاثون فاصلة خمسة` — corrupting `36.05` into `36.5`!), and `SpeechTextFormatter.cs`/`speechFormat.js` lacked Arabic-Indic digit (`٠-٩`, `۰-۹`, `٫`, `٪`) normalization. | Added unified numeral/separator normalization (`٠-٩`, `۰-۹`, `٫`, `٪`, `₂`) and exact significant-zero preservation across C#, JS, and Python: `36.05` → `36 فاصلة صفر 5` / `ستة وثلاثون فاصلة صفر خمسة`, `36.005` → `... فاصلة صفر صفر خمسة`, `36.0` → `... فاصلة صفر`, `36.50` → `... فاصلة خمسون`. |
| **3** | `VoiceWebSocketEndpoint.cs` | (a) `IncrementalSpeechSegmenter` could split streamed SSE tokens mid-abbreviation (`SpO` / `2`) or mid-Arabic-Indic decimal (`٣٦٫` / `٠٥`). (b) Mid-stream TTS worker failure after `audioStarted=true` broke out of the loop and silently dropped all remaining sentences. (c) `speak_local` rejected texts > 700 chars even when full exam narrations approached that cap. | Hardened `IncrementalSpeechSegmenter` against Arabic-Indic digits/separators and partial Latin abbreviations; raised `MaxSpokenCharacters` / `speak_local` / `MAX_TTS_CHARS` consistently to `1000`; collected unplayed remainder on mid-stream TTS failure and delivered it cleanly in `audio_end.unsentText` (`partial: true`) so `app.js` plays/displays the remainder after buffered audio finishes without overlap or silent loss. |
| **4** | `speech_worker/worker.py` | (a) `fast_trim(..., dont_trim_end=is_last)` clipped quiet ending Arabic consonants on intermediate batches and lacked a safety mel-frame tail margin. (b) Warmup pre-cached the older P14 greeting instead of the approved P17 greeting & exam-start phrase. (c) Adding `. ` to intermediate chunks caused an artificial mid-phrase pause when `chunk_text` split a long clause. | Preserved ending consonants (`dont_trim_end=True`, `top_db=45`), added `+6` mel-frame safety margin + `80 ms` inter-batch pause, restricted sentence-ending `. ` strictly to `is_last` (`max_chars=150`), and updated RAM warmup pre-cache to the approved P17 greeting & exam-start phrases. |
| **5** | `app.js` | (a) `completeExamAndNarrateResults()` wrote `state.voiceCaption = narration.spokenText` BEFORE playback started, displaying the reply as spoken prematurely. (b) `onReply` arriving after a short turn's audio finished could flip `voiceSocket.setRobotBusy(true)` and `coordinator.setState('speaking')` back on. | Updated `completeExamAndNarrateResults()` to show `'جارٍ تجهيز النتائج...'` until `onSegmentStart` synchronizes each spoken segment; tracked `lastFinishedWsTurnId` so late `onReply` frames never revert completed turns to `speaking`/`robotBusy=true`; handled `audio_end.unsentText` sequentially after buffered Web Audio ends. |
| **6** | `GroqAiProvider.cs` | Voice system prompt allowed occasional Latin medical abbreviations and filler phrasing. | Tightened voice style rules in `BuildSystemPrompt(isVoice: true)` to forbid Latin abbreviations/raw unit symbols (`SpO2`, `HR`, `BPM`, `ECG`, `°C`, `%`) in Arabic voice replies, reinforce natural concise 1–3 sentence tone without repetition or rambling, and preserve Yaraani's identity (`يرعاني — نرعاك بين أهلك`) and educational medical safety boundaries (never diagnosing, prescribing, or guaranteeing wellness). |

---

## 2. Modified & Added Files

- `src/MediCareAI.Application/SpeechTextFormatter.cs`
- `src/MediCareAI.Api/VoiceWebSocketEndpoint.cs`
- `src/MediCareAI.Infrastructure/Ai/GroqAiProvider.cs`
- `src/MediCareAI.Api/wwwroot/js/speechFormat.js`
- `src/MediCareAI.Api/wwwroot/js/app.js`
- `speech_worker/worker.py`
- `tests/wwwroot/wwwroot.test.mjs`
- `scripts/p18_speech_quality_smoke.py` *(new)*
- `.github/workflows/ci.yml`
- `docs/P18-YARAANI-SPEECH-AND-CONVERSATION-QUALITY-REPORT.md` *(new)*

---

## 3. Live Latency Benchmark & GPU Contention Analysis (RTX A3000)

Measured directly on the target Windows workstation (`NVIDIA RTX A3000 Laptop GPU`, `6144 MiB VRAM`) using `D:\IoT Project\MediCareAI-Speech\.venv\Scripts\python.exe` against the real `speech_worker/worker.py` (`Faster-Whisper large-v3-turbo-ct2 int8_float16` + `SILMA TTS v1 nfe=12 fp16-vram-ref` + `Silero VAD`) and live `Groq` SSE (`openai/gpt-oss-20b`, `reasoning_effort=low`).

### GPU Contention Separation (Yaraani vs Ollama)
- **Measured Baseline Before Starting Worker:** `0 MiB` VRAM used, `5989 MiB` free, `0%` GPU utilization, **0 running `ollama` processes**.
- **Yaraani Speech Worker Alone:** `1439 MiB` VRAM after load (`4551 MiB` free), peaking at **`1519 MiB` VRAM** and `93–100%` GPU compute utilization during SILMA diffusion. Cold startup (STT + SILMA + 4 warmup phrases): **`38.6 s`**.
- **Effect of External Ollama Contention (Diagnostic Separation):** Because Yaraani's speech worker requires ~`1.5 GB` VRAM and bursts to ~`90–100%` compute during SILMA diffusion on a `6 GB` GPU, running an external `Ollama` model concurrently (typically holding `3.5–5.5 GB` VRAM) causes CUDA compute queuing and/or Windows shared-memory VRAM paging, inflating STT/TTS latencies dramatically. That slowdown originates from external GPU contention rather than Yaraani's pipeline. No external processes were stopped or altered during testing.

### Measured Component Latencies & Objective Audio Sample Verification (Clean GPU)

| Sample / Stage | Input / Scenario | TTS Infer / Wall | Audio Stats (24 kHz) | Round-Trip Faster-Whisper STT (Time & Transcript) |
|---|---|---|---|---|
| **01 — Cached Greeting** | `مرحبًا بك، أنا يرعاني، رفيقك الصحي الذكي.` | **`0.0 ms` infer / `4.5 ms` wall** (RAM hit) | `3.47 s`, RMS `0.0908`, `0.0%` clip | `1336.3 ms` → `مرحبا بك، أنا يرعاني، رفيقك الصحي الذكي.` (**exact match**) |
| **01b — First Segment TTFA** | `أتمنى لك العافية، منذ متى بدأ هذا الصداع؟` | **`2178.4 ms`** (`RTF = 0.654`) | `3.33 s`, RMS `0.1121`, `0.0%` clip | `1198.0 ms` → `أتمنى لك العافية منذ متى بدأ هذا الصداع؟` (**exact match**) |
| **02 — Medical Abbrev + Zero** | `تظهر القراءات أن SpO2 تساوي 98% وHR يساوي 76 BPM وحرارة السطح 36.05°C.` | **`5855.0 ms`** (`RTF = 0.439`, 13.35 s audio) | `13.35 s`, RMS `0.1116`, `0.003%` clip | `1630.9 ms` → Verified `نسبة الأكسجين` & `معدل النبض` spoken cleanly; earlier run transcribed `36.05 درجة مئوية` verbatim while second run showed slight stochastic F5-TTS slurring on a long 170-char combined string (in live `/ws/voice`, segments are capped at 64–95 chars). |
| **03 — Arabic-Indic Numerals** | `حرارة السطح ٣٦٫٧°C ونسبة الأكسجين ٩٨٪ ومعدل النبض ٧٤ نبضة في الدقيقة.` | **`3757.6 ms`** (`RTF = 0.352`) | `10.68 s`, RMS `0.1004`, `0.003%` clip | `1435.5 ms` → `حرارة السطح 36.7 درجة مئوية، ونسبة الأكسجين 98%، ومعدل النبض 74 نبضة في الدقيقة.` (**exact match**) |
| **04 — Multi-Sentence (3 sentences)** | `أتمنى لك العافية. تبدو هذه القراءات مستقرة هندسيًا للتوعية الأولية، لكنها لا تغني عن استشارة الطبيب. هل ما زال الصداع مستمرًا الآن؟` | **`3955.2 ms`** (`RTF = 0.354`) | `11.16 s`, RMS `0.1208`, `0.0%` clip | `1609.0 ms` → All 3 sentences preserved with zero dropped clauses. |

### Measured Live Groq SSE Latency (`openai/gpt-oss-20b`, `reasoning_effort=low`)
- **Symptom query:** TTFT **`361.0 ms`**, total **`382.4 ms`** (0 Markdown, 0 Latin medical abbreviations).
- **Readings query:** TTFT **`617.3 ms`**, total **`650.0 ms`** (0 Markdown, 0 Latin medical abbreviations).
- **Identity query:** TTFT **`674.2 ms`**, total **`697.0 ms`**.

### End-to-End Clean-GPU First-Audio Budget
- **Cached greeting / exam prompts:** ~`4.5 ms` TTS (immediate playback).
- **Dynamic conversational turn:** Endpoint silence (`430 ms`) + Faster-Whisper STT (`~1200–1340 ms`) + Groq SSE TTFT (`~360–675 ms`) + SILMA Segment-0 (`~2180 ms` for a ~40-char segment) ≈ **`4.2–4.6 s`** end-of-speech to first audible speech on clean RTX A3000 (without Ollama GPU contention).

---

## 4. Verification Matrix (Honest Distinction)

| Layer | Suite | Result |
|---|---|---|
| **JavaScript Unit & Static Invariants** | `node --test tests/wwwroot/wwwroot.test.mjs` — **45/45 tests** incl. `P18` suite (`SpO2`, `HR`, `BPM`, `MLX90614`, Arabic-Indic digits, `36.05`/`36.005`/`36.0`/`36.50`/`0.05%`, multi-sentence zero-word-loss chunking, `lastFinishedWsTurnId` & `pendingWsUnsentText` invariants). | **PASS (45/45)** |
| **Python Normalizer + Live `/ws/voice` Streaming Integration** | `scripts/p18_speech_quality_smoke.py` against compiled `MediCareAI.Api.dll` + loopback Mock Groq SSE + Mock Speech Worker (token splits mid-`SpO2` & mid-`36.05°C`, Arabic-Indic, mid-stream TTS failure preserving `unsentText`). | **PASS (3/3)** |
| **Live RTX A3000 GPU Audio & Groq SSE Benchmark** | Generated real 24 kHz SILMA WAV files + objective RMS/clipping + round-trip Faster-Whisper STT + live Groq SSE TTFT/total timing (subjective human listening acceptance remains with the owner). | **PASS (objective metrics verified)** |
| **Full Regression & Backend CI** | Clean Architecture, `.NET 10 Release` build/publish, ESP32 C++/TLS, MQTT TLS, RBAC/HTTPS/WSS, R05 SQLite compatibility, `groq_mock_smoke.py`, `p16_exam_smoke.py`, `p17_journey_smoke.py`, `p18_speech_quality_smoke.py`, `conversation_memory_smoke.py`, `voice_ws_smoke.py`, and Chromium WebGL Playwright E2E. | **Verified in Backend CI** |
| **Subjective Human Listening & Physical Room/Sensor Field Test** | Real-ear evaluation of SILMA Arabic prosody & pronunciation over laptop/phone speakers alongside live ESP32 sensors. | **PENDING OWNER FIELD TEST** |

---

## 5. Remaining Limitations (Disclosed Honestly)

1. **Stochastic Diffusion Variance on Long Single Calls:** F5-TTS (SILMA, `nfe=12`) is a non-autoregressive diffusion model; very dense long strings (`>140` Arabic characters in one call) can occasionally exhibit minor consonant slurring. Real-time `/ws/voice` streaming mitigates this by segmenting at `64–95` chars per synthesis call, and further human ear verification is recommended during owner field testing.
2. **GPU Contention on 6 GB VRAM:** Running `Ollama` concurrently with `worker.py` on the `6144 MiB` RTX A3000 will increase STT/TTS latency due to shared VRAM/compute contention; run Yaraani's speech worker on an idle GPU for optimal latency.
3. **Subjective Audio Quality Not Self-Certified:** Objective WAV energy, non-clipping, and round-trip Faster-Whisper transcription were verified, but subjective naturalness and prosody require human listening confirmation by the owner.

---

## 6. P18-R01 — Final Speech Numeric Integrity Closure

An independent audit against `010ef6775aa56c618c651e3ced986b9afbce435c` identified 4 numeric/semantic edge cases across the speech pipeline. All 4 were resolved uniformly across **C# (`SpeechTextFormatter.cs`)**, **JavaScript (`speechFormat.js`)**, **Python (`speech_worker/worker.py`)**, and **streaming segmentation (`VoiceWebSocketEndpoint.cs`)**:

1. **Leading & Inline Signed Negative Numbers (`-2.05°C`, `-2,05°C`, `−2.05°C`, `-5`, `-10--2°C`):**
   - Converted unary negative signs (`-` and Unicode `−`) into explicit spoken `سالب` (Arabic) / `minus` (English) **before** unit normalization and leading-punctuation cleanup so leading negative signs are never dropped, while preserving ISO dates (`2026-12-26`), hyphenated codes (`COVID-19`), and signed ranges (`-5-10°C` → `من سالب 5 إلى 10 درجة مئوية`).
2. **Comma Decimal Separator vs Thousands & List Punctuation (`36,05°C`, `36,005°C`, `0,005%` vs `1,000`, `1,250,000`, `1,250.05`, `36, 37`):**
   - Added unified `NormalizeCommaDecimalsAndThousands` logic across C#, JS, and Python (plus Arabic thousands separator `٬`) that converts comma decimals while preserving significant zeros, strips thousands grouping commas into clean integers (`1,000` → `1000` / `ألف`), and leaves spaced list/punctuation commas (`36, 37`) untouched. Hardened `IncrementalSpeechSegmenter` against splitting on comma-decimals or minus signs.
3. **Semantic Distinction Between `SpO2` and `O2`:**
   - Separated `SpO2`/`SpO₂` → **`تشبع الأكسجين`** (`oxygen saturation`) from `O2`/`O₂` → **`الأكسجين`** (`oxygen`) using ASCII alphanumeric boundaries (`(?<![A-Za-z0-9])...(?![A-Za-z0-9])`) so attached Arabic conjunctions (`وSpO2`, `وO2`) match cleanly while chemical formulas (`CO2`, `H2O2`) remain untouched.
4. **Long Fractional Parts & Large Integers (`36.12345°C`, `36,12345°C`, `36.01234°C`, `1,250,000`):**
   - Removed the artificial `{1,4}` digit cap in `worker.py`, extended `_int_to_arabic_words` cleanly through millions with digit-by-digit fallback so zero raw ASCII digits ever survive in Arabic TTS, and unified 4+ digit fractions to exact digit-by-digit readout (`36.12345°C` → C#/JS: `36 فاصلة 1 2 3 4 5 درجة مئوية`, Python: `ستة وثلاثون فاصلة واحد اثنان ثلاثة أربعة خمسة درجة مئوية`).

### Cross-Language Shared Parity Verification
- Added shared fixture `tests/speech/speech_normalization_cases.json` (**23 canonical cases** covering signed numbers, signed/positive ranges, comma decimals vs thousands/lists, `SpO2` vs `O2` vs `CO2`/`H2O2`, significant zeros, long fractions, ISO dates, and English parity).
- Verified **100% exact equivalence** (`C# == JS` and `Python(input) == Python(C#/JS(input))`) in both `tests/wwwroot/wwwroot.test.mjs` (**46/46 PASS**) and `scripts/p18_speech_quality_smoke.py` (**4/4 PASS**, executing the real compiled `MediCareAI.Application.dll` + Python `worker.py` + live `/ws/voice` SSE streaming).
