# P27-B09 — Intelligent Conversation & Context Understanding Report

- **Date:** 2026-12-29
- **Product:** يرعاني (`Yaraani`) — «نرعاك بين أهلك» (`zeiadalhazmy/MediCareAI`)
- **Branch:** `feature/interactive-robot`
- **Draft PR:** [#14](https://github.com/zeiadalhazmy/MediCareAI/pull/14) *(remains Draft; NOT merged)*
- **Verified Baseline Commit:** `ff9822409ebab3afc76a61a7ab3064d05e4d9a0b` (`P27-B08`, 3/3 CI green)
- **Hardware & Firmware Preservation:**
  - **`COM5` (`ESP32 #1`, `esp32-medical-demo`):** **UNTOUCHED** (`0.16.0-p27b07-sensor`, verified `online` during live Hybrid Audio acceptance, `maxPulseGapMs = 23 ms`).
  - **`COM13` (`ESP32 #2`, `yaraani-audio-01`):** **UNTOUCHED** (`0.16.1-p27b08-audio-led`, `GPIO 18` Dual Parallel LEDs, `MAX_DAC=16`, `LM386` & Hybrid Audio preserved, `MAX4466` remains excluded, `freeHeap = 121,372 B`).
  - **Speech/AI Engines:** `Faster-Whisper large-v3-turbo` (`int8_float16`), `SILMA TTS` (`nfe=12`), and `Groq` preserved (TTS speech optimization remains scoped for `P27-B10`).

---

## 1. End-to-End Pipeline Audit & Root Cause Analysis

Auditing the full committed pipeline (`voiceSocket.js` → `worker.py` → `voiceCommands.js` → `app.js` → `Program.cs` / `VoiceWebSocketEndpoint.cs` → `ConversationMemoryUseCases.cs` → `GroqAiProvider.cs`) separated defects cleanly by layer:

1. **Intent Routing & Yemeni/Arabic Dialect Gaps (`voiceCommands.js`):**
   - Plural Yemeni forms (`نشتي نفحص`, `نشتي نقيس الوزن`), attached-preposition starts (`خلينا نبدأ بالحرارة`), indirect weigh-in cues (`يلا نوزن`, `بغيت أوزن نفسي`), and deferrals (`مش الآن`, `بعدين مو الحين`) missed deterministic routing and fell through to generic LLM chat.
   - Missing first-class contextual intents: **`repeat_last`** (`أعدها`, `ما سمعت زين كررها`), **`clarify_last`** (`ايش تقصد؟`, `ما فهمت وضح أكثر`), **`correct_scope`** (`لا، أقصد النبض`, `قصدي الحرارة مو الوزن`), **`exam_status`** (`ايش باقي؟`, `كم باقي خطوات؟`), **`exam_ready_ack`** (`قدني جاهز`, `قد حطيت إصبعي`), context-sensitive stop/cancel (`خلاص وقف` → `cancel_exam` during active exam vs `stop_speaking` otherwise), and scale-unavailable skipping (`ما بش ميزان`, `الميزان مش شغال`).
2. **Historical Weight & Context Memory Gaps (`app.js`, `ConversationMemoryUseCases.cs`, `GroqAiProvider.cs`):**
   - `isMeasurementQuery()` in `app.js` omitted weight/BMI/historical recall terms (`كم وزني؟`, `كم كان وزني أول؟`, `هل تغير وزني عن المرة الماضية؟`), so `allowHistoricalLookup` remained `false`.
   - `ConversationMemoryUseCases.cs` omitted weight terms from `TopicCatalog` and Yemeni recall cues (`أول`, `كم كان`, `وزني السابق`, `الوزن السابق`, `هل تغير`) from `HistoryReferenceTriggers`, and did not pass stored profile `HeightCm` when building linked historical exam snapshots.
   - **`GroqAiProvider.cs` (`BuildAnonymizedContextBlock`) completely omitted `ex.WeightKg` and `ex.Bmi` from `HistoricalContext.LinkedExams`**, preventing Groq from ever seeing confirmed historical weights even when the summary was retrieved.
3. **Repetition, Self-Echo, & Hybrid Turn Race Conditions (`app.js`, `voiceCommands.js`):**
   - Duplicate transcript guard used a `1500 ms` window with raw `.toLowerCase()` instead of `normalizeArabic()`, letting punctuation differences (`"أشتي أفحص."` vs `"اشتي افحص"`) bypass dedup while risking suppression of intentional `repeat_last` turns.
   - `isLikelyRobotEcho()` required exact substring matches (`>= 16` chars), allowing partial acoustic echoes (`"مرحبا انا يرعاني رفيقك الصحي"`) to trigger spurious turns.
   - Deterministic replies (greetings, commands, exam status) were not recorded into `ephemeralVoiceHistory`, leaving Groq blind when the user asked `"ايش تقصد؟"`.
   - In `handleVoiceAssistantTranscript`, overlapping Hybrid Audio `/api/v1/assistant/voice` HTTP requests overwrote `voiceRequest` without aborting the previous `AbortController` or checking a monotonic `voiceTurnCounter`.
4. **STT Vocabulary & Low-Volume Floor (`speech_worker/worker.py`):**
   - `ARABIC_STT_INITIAL_PROMPT` lacked key Yemeni/exam vocabulary (`أشتي، نشتي، الوزن، وزني، الميزان، قدني جاهز، إصبعي، ما بش ميزان، مش الآن، خلاص وقف، أعدها، تخطي، ايش باقي`).
   - RMS floor (`0.004`) could drop very quiet microphone speech even when Silero VAD was active; lowered conservatively to `0.0025` while preserving `vad_filter=True` and `no_speech_threshold=0.6`.

---

## 2. Updated Conversation Architecture & Changes

- **Single Source of Truth Intent & Measurement Classifier ([voiceCommands.js](file:///D:/IoT%20Project/MediCareAI/src/MediCareAI.Api/wwwroot/js/voiceCommands.js)):**
  - Exported context-aware `parseVoiceCommand(raw, ctx)` (`lastSpokenText`, `examActive`, `currentStep`, `offerActive`, `lastOfferedScope`, `lastRequestedScope`) and `isMeasurementQuery(raw)`.
  - Preserved strict precedence: **Acoustic Echo Guard → Deterministic Emergency Override → Repeat/Clarify → Scope Correction (stripping negated exclusions like `مو الوزن`) → Active Exam Context Commands → Controls/Confirmations → Negation/Question/Non-Measurement/Ambiguity Safety Guards → Scoped Exam Commands**.
  - Added token-overlap (`>= 4` tokens & `>= 75%` overlap) partial-echo protection to `isLikelyRobotEcho()`.
- **Turn Isolation, Context Continuity, & Anti-Repetition ([app.js](file:///D:/IoT%20Project/MediCareAI/src/MediCareAI.Api/wwwroot/js/app.js)):**
  - Added monotonic `voiceTurnCounter` and pre-turn `voiceRequest?.abort()` so stale AI responses never return after cancellation or a newer turn.
  - Upgraded normalized Arabic dedup window to `3000 ms` while explicitly exempting intentional `repeat_last` and `emergency` transcripts.
  - Added deterministic handlers for `repeat_last` (replays `lastSpokenAssistantText` with `0` LLM calls), `exam_status`, `exam_ready_ack`, `correct_scope`, and `clarify_last` (syncing deterministic assistant text into bounded `ephemeralVoiceHistory`), plus `lastRequestedExamScope` session tracking.
- **Historical Weight Memory & Concise Natural Prompting ([ConversationMemoryUseCases.cs](file:///D:/IoT%20Project/MediCareAI/src/MediCareAI.Application/ConversationMemoryUseCases.cs), [GroqAiProvider.cs](file:///D:/IoT%20Project/MediCareAI/src/MediCareAI.Infrastructure/Ai/GroqAiProvider.cs)):**
  - Added weight/BMI recall terms & profile height propagation in `ResolveLinkedExams`.
  - Injected `weight` (kg exclusively) and `bmi` into `HistoricalContext.LinkedExams` in `GroqAiProvider.cs` and tightened the system prompt to prevent repeated greetings/self-introductions, repeated already-answered questions, and unnecessary repetitive disclaimers while preserving all medical safety and untrusted-data boundaries.
- **Per-Stage Latency Telemetry ([Program.cs](file:///D:/IoT%20Project/MediCareAI/src/MediCareAI.Api/Program.cs), [VoiceWebSocketEndpoint.cs](file:///D:/IoT%20Project/MediCareAI/src/MediCareAI.Api/VoiceWebSocketEndpoint.cs)):**
  - Added non-breaking `X-Context-Build-Ms` and `X-Llm-Total-Ms` headers on `/api/v1/assistant/voice` and `contextBuildMs` in `/ws/voice` `metrics` events (zero private speech content logged).
- **STT Conditioning ([worker.py](file:///D:/IoT%20Project/MediCareAI/speech_worker/worker.py)):**
  - Enriched `ARABIC_STT_INITIAL_PROMPT` with Yemeni/examination terms and tuned quiet-speech RMS floor (`0.004 → 0.0025`).

---

## 3. Independent Arabic & Yemeni Regression Evaluation (Before vs. After)

Evaluated using the independent, non-verbatim suite [p27_b09_eval.mjs](file:///D:/IoT%20Project/MediCareAI/tests/wwwroot/p27_b09_eval.mjs) against the unmodified `ff982240` baseline vs. the updated `P27-B09` implementation (plus 10 unseen held-out Yemeni & MSA generalization phrasings):

| Metric | Before (`ff982240`) | After (`P27-B09`) | Delta |
|---|---|---|---|
| **First-Turn Intent Accuracy (60 Core Cases)** | `50.0%` (`30 / 60`) | **`100.0%` (`60 / 60`)** | **`+50.0%`** |
| **Held-Out Unseen Generalization (10 Cases)** | *(added for validation)* | **`100.0%` (`10 / 10`)** | **`10 / 10`** |
| **Combined Evaluation Accuracy (70 Cases)** | — | **`100.0%` (`70 / 70`)** | — |
| **Unnecessary Clarification / Missed-Action Rate** | `50.0%` (`30 / 60`) | **`0.0%` (`0 / 70`)** | **`-50.0%`** |
| **Incorrect Action Executions** | `0` | **`0`** | Preserved (`0`) |
| **Emergency Override Accuracy** | `100.0%` (`3 / 3`) | **`100.0%` (`3 / 3`)** | Preserved |
| **Deterministic Routing Latency (avg)** | `0.44 ms` | **`0.35 ms`** | `-0.09 ms` |

Category breakdown (Before → After on core 60 cases): `clear_cmd` `4/6 → 6/6`, `indirect_cmd` `1/4 → 4/4`, `negation` `4/6 → 6/6`, `correction` `0/4 → 4/4`, `followup` `1/3 → 3/3`, `history_query` `2/5 → 5/5`, `repeat_req` `0/4 → 4/4`, `stop_cancel` `2/5 → 5/5`, `during_exam` `2/8 → 8/8`, `echo_guard` `1/2 → 2/2`, `ambiguous` `2/2 → 2/2`, `non_measure` `4/4 → 4/4`, `multi_req` `2/2 → 2/2`, `emergency` `3/3 → 3/3`, `stt_noise` `2/2 → 2/2`, plus `held_out` `10/10`.

---

## 4. Live Speech STT, Per-Stage Latency, & Physical Hybrid Audio Acceptance

Executed live on `127.0.0.1:8765` (`faster-whisper:deepdml/faster-whisper-large-v3-turbo-ct2(int8_float16)` + `silma-tts-v1(nfe=12,fp16-vram-ref)` on CUDA) + LAN Backend (`https://192.168.8.111:5443`) + physical **`COM13`** (`yaraani-audio-01`, `0.16.1-p27b08-audio-led`) with **`COM5`** (`0.16.0-p27b07-sensor`) online and untouched:

### A. Live Faster-Whisper STT Accuracy (9 Real Audio Cases incl. Yemeni & `-18 dB` Quiet Speech)
- **9 / 9 (`100.0%`) exact Arabic/Yemeni transcription**, including short commands (`أشتي أفحص`), Yemeni weight (`نشتي نقيس الوزن.`), historical recall (`كم كان وزني أول؟`), scope correction (`لا، أقصد النبض.`), active exam cues (`قد حطيت إصبعي.`, `ما بش ميزان.`), repeat (`أعدها لو سمحت.`), **low-volume `-18 dB` speech (`rms=0.0110`)** (`خلينا نبدأ بالحرارة.`), and mixed emergency (`ابدأ الفحص وضيق نفس.`).

### B. Measured Per-Stage Latency Breakdown

| Pipeline Stage | Measured Latency | Notes / Bottleneck Analysis |
|---|---|---|
| **Client VAD & Endpointing (`voiceSocket.js`)** | `430 ms` (substantive) / `560 ms` (brief) + `700 ms` pre-roll | Preserves Arabic onset & natural pauses (`P13-09` verified) |
| **Faster-Whisper STT Inference (CUDA `int8_float16`)** | **`1,118.6 – 1,415.9 ms`** (avg **`1,195.5 ms`**) | Consistent across normal & `-18 dB` quiet speech |
| **Deterministic Intent Routing (`voiceCommands.js`)** | **`0.35 ms`** | Direct commands, repeat, exam status, ready ack, corrections bypass LLM completely |
| **Backend Context Building (`X-Context-Build-Ms`)** | **`174.8 ms`** (cold first SQLite query) | Selective summary + profile + comparison (never dumps full DB) |
| **Deterministic Emergency Policy Override** | **`20.0 ms`** total HTTP round-trip | **`0` Groq calls** on `"ابدأ الفحص وضيق نفس"` |
| **Local Fake Provider / Groq TTFT** | `179.8 ms` (local cold) / Groq streaming SSE pipelined | Groq prompt trimmed of redundant boilerplate |
| **SILMA TTS Generation (CUDA `nfe=12`)** | **`2,034.7 – 3,751.8 ms`** (avg **`2,445.2 ms`**) | **Primary end-to-end latency bottleneck** (reserved for `P27-B10`) |
| **Live Hybrid Audio Delivery on Physical `COM13`** | `delivered=true`, `activeAudioOwner=hybrid`, `10.7 s` full playback round-trip | Includes full spoken utterance duration on `COM13` (`LM386` + `GPIO 18` LEDs) |

---

## 5. Hybrid Audio Interruption & Barge-In Assessment (Known Hardware Boundary)

- **Why Acoustic Full-Duplex Barge-In Is Not Claimed on Hybrid Hardware:** In `Hybrid Audio` mode, user speech is captured by the laptop/phone microphone while Yaraani speaks through the separate `ESP32 #2 (COM13) → LM386` external speaker. Because the browser's WebRTC AEC has **no electrical reference signal** for audio played out of `ESP32 #2`, keeping the laptop mic open during `COM13` playback allows `COM13` speech to bleed into the mic and self-trigger spurious turns.
- **Verified Safe Design Preserved:** `setHybridTurnPaused(true)` pauses mic capture strictly while `COM13` is speaking, partial token-overlap echo filtering blocks residual room tails, manual Stop/Cancel immediately aborts `stationSpeakRequest` (triggering WSS `audio_stop` on `COM13` and snapping LEDs to `duty=0`), and monotonic `voiceTurnCounter` + pre-turn `voiceRequest.abort()` guarantees zero stale replies.

---

## 6. Automated Regression Verification

| Suite | Result |
|---|---|
| **Clean Architecture (`scripts/check_architecture.py`)** | **PASS** |
| **Solution Release Build (`dotnet build MediCareAI.slnx -c Release`)** | **PASS (`0` warnings, `0` errors)** |
| **Frontend Unit & Security Tests (`tests/wwwroot/wwwroot.test.mjs`)** | **PASS (`70 / 70`, incl. `P27-B09`)** |
| **Independent Arabic/Yemeni Evaluation (`tests/wwwroot/p27_b09_eval.mjs --strict`)** | **PASS (`70 / 70`, `100%`)** |
| **Backend `.NET` Tests (`tests/MediCareAI.Tests`)** | **PASS (incl. `TestP27B09ConversationContextAndMemory`)** |
| **Integration Smoke Suites (`p17`, `p18`, `p23`, `p24`, `p25`, `p26`, `p27_ble_scale`, `p27_dual_esp32`, `conversation_memory`, `groq_mock`)** | **PASS (`10 / 10`)** |

---

## 7. Modified Files

- [voiceCommands.js](file:///D:/IoT%20Project/MediCareAI/src/MediCareAI.Api/wwwroot/js/voiceCommands.js)
- [app.js](file:///D:/IoT%20Project/MediCareAI/src/MediCareAI.Api/wwwroot/js/app.js)
- [ConversationMemoryUseCases.cs](file:///D:/IoT%20Project/MediCareAI/src/MediCareAI.Application/ConversationMemoryUseCases.cs)
- [GroqAiProvider.cs](file:///D:/IoT%20Project/MediCareAI/src/MediCareAI.Infrastructure/Ai/GroqAiProvider.cs)
- [Program.cs](file:///D:/IoT%20Project/MediCareAI/src/MediCareAI.Api/Program.cs)
- [VoiceWebSocketEndpoint.cs](file:///D:/IoT%20Project/MediCareAI/src/MediCareAI.Api/VoiceWebSocketEndpoint.cs)
- [worker.py](file:///D:/IoT%20Project/MediCareAI/speech_worker/worker.py)
- [p27_b09_eval.mjs](file:///D:/IoT%20Project/MediCareAI/tests/wwwroot/p27_b09_eval.mjs)
- [wwwroot.test.mjs](file:///D:/IoT%20Project/MediCareAI/tests/wwwroot/wwwroot.test.mjs)
- [Program.cs (Tests)](file:///D:/IoT%20Project/MediCareAI/tests/MediCareAI.Tests/Program.cs)
- [P27-B09-INTELLIGENT-CONVERSATION-REPORT.md](file:///D:/IoT%20Project/MediCareAI/docs/P27-B09-INTELLIGENT-CONVERSATION-REPORT.md)

---

## 8. Known Limitations

- **TTS Generation Latency (`~2.45 s` avg on SILMA `nfe=12`):** Remains the dominant contributor to perceived response latency; dedicated TTS quality & latency optimization is scoped for **P27-B10**.
- **Custom Multi-Step Exam Reordering:** Starting an individual measurement (`حرارة`, `نبض/أكسجين`, `وزن`) or the full 4-step examination (`حرارة → نبض/أكسجين → وزن`) works directly; arbitrary runtime reordering of subsets within a single session (e.g. `وزن ثم حرارة فقط`) is not implemented without expanding `ExamScopeRule` architecture.
- **Hybrid Audio Acoustic Barge-In:** Remains manual-stop + echo-protected half-duplex due to the absence of a hardware AEC reference between laptop mic and `ESP32 #2` `LM386` speaker.
