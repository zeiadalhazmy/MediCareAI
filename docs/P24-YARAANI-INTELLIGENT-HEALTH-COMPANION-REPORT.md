# P24 — Yaraani Intelligent Health Companion & Contextual Conversation Quality Report

- **Product:** يرعاني — نرعاك بين أهلك (`Yaraani` / `MediCareAI`)
- **Branch:** `feature/interactive-robot`
- **Base Checkpoint:** `1b627002afb17b3dc49c3b1fda2ec400845a88ca` (P23-R01)
- **Draft PR:** `#14` (kept Draft & unmerged)
- **Architecture:** Clean Architecture preserved (`Domain -> Application -> Infrastructure -> Api`), Vanilla JS ES Modules (`wwwroot`), Zero CDN / Zero new external models or dependencies.

---

## 1. Pre-Implementation Audit Findings & Root Causes

Inspecting the actual codebase and running a live baseline benchmark (`1b62700`) revealed concrete defects across Tracks A–E:

1. **Ownership Check Gap on `/ws/voice` (`utterance_text` & `config.continueSummaryId`):**
   - `VoiceWebSocketEndpoint.cs` verified server-side session ownership in `case "config"`, but `case "utterance_text"` overwrote `boundSessionId` and added to `linkedExamIds` without verifying ownership first. `continueSummaryId` was also accepted in `config` without upfront ownership check.
2. **Irrelevant Historical Summary Injection (`ConversationMemoryUseCases.cs`):**
   - `ScoreRelevance()` initialized every summary with `score = 1` and took the top 2 summaries unconditionally whenever a history cue appeared — causing completely unrelated recent summaries (e.g., stomach pain) to be injected when the user asked about a different symptom (e.g., headache or cough).
   - Naive exact substring matching failed on Arabic orthographic variants (`أ/إ/آ`, `ة/ه`, `ى/ي`, diacritics) and Yemeni colloquial vocabulary (`راسي يعورني`, `سخانة`, `مالي حيل`, `بطني تمغصني`).
3. **Outdated Symptom Turns Overriding Newer User Corrections:**
   - Both backend `ConversationMemoryUseCases.ExtractReportedSymptoms()` and frontend `examNarration.extractRecentSymptomsAr()` appended symptoms monotonically without removing a symptom when a later turn explicitly negated or corrected it (e.g., `"أقصد راحت السخونة، ما عنديش سخونة الحين"`).
4. **Missing Server-Authoritative Comparable Delta in AI Context:**
   - When discussing a completed exam, `AiPromptContext` lacked the P23-R01 comparable-only `ExamComparison` delta, preventing the assistant from accurately explaining historical differences from comparable confirmed metrics without dumping entire records.
5. **Server Policy Normalization & Yemeni Urgent Variants (`AssistantPolicy.cs`):**
   - `AssistantPolicy.Assess()` did raw `.Contains()` without Arabic normalization and missed urgent Yemeni/colloquial expressions (`صدري يوجعني بقوة`, `ما اقدرش اتنفس`, `أغمى علي`, `ثقل في الصدر`, `ضيق نفس`) on the server deterministic override layer.
6. **Live Baseline Prompt Bloat & Unsupported Reassurance (`GroqAiProvider.cs`):**
   - Baseline live Groq runs consumed **1,172–1,420 prompt tokens** per turn and up to **642 completion tokens** on text chat, and the live baseline `exam_followup` reply contained unsupported reassurance (`"فالأرقام تبدو مطمئنة"` / `"مثالية للمعايير المتوقعة"`).
7. **Scoped Exam Offer Acceptance (`voiceCommands.js`, `app.js`):**
   - Contextual affirmative replies (`"نعم"` / `"أيوه"` / `"تمام"`) always launched a `full` exam even when Yaraani specifically offered a targeted measurement (e.g., `"هل ترغب في بدء قياس حرارة السطح الآن؟"`).

---

## 2. Implemented Improvements (Tracks A–F)

### Track A — Intelligent Conversation & Yemeni Fluency
- Added canonical `AssistantPolicy.NormalizeArabic()` across backend policy & memory matching.
- Sharpened `GroqAiProvider` voice/text instructions for natural Arabic + Yemeni colloquial comprehension (`ايش`, `مالي حيل`, `راسي يعورني`, `سخانة`, `حرورة`, `بردة`, `بطني تمغصني`, `حلقي يحرقني`, `هلكان`, `اشتي`, `ما اشتيش`, `شلّيت قياس`, `الحين/ذلحين`), concise 1–3 sentence spoken replies without repeating the user's question, richer structured written replies without raw Markdown tables, and strict identity honesty (never inventing developer names, institutions, certifications, or unsupported sensors).

### Track B — Semantic Context & Memory
- Replaced `score = 1` + raw substring matching in `ConversationMemoryUseCases.cs` with concept + Arabic stem/token relevance scoring (`score >= 3` gate for topical queries; generic-only recall capped at 1 recent summary; max 2 snippets total; linked exams always marked `IsLiveCurrent = false` and filtered to `confirmed_stable` metrics only).
- Upgraded `ExtractReportedSymptoms` (C#) and `extractRecentSymptomsAr` (JS) so newer user negations/corrections override and remove earlier reported symptoms.
- Added optional `ExamComparison? PreviousComparison` to `AiPromptContext` populated exclusively by server-side `HealthRecordsUseCases.GetPreviousComparisonForSession()` (owner-isolated, comparable confirmed metrics only).
- Enabled selective owner-isolated historical context on `/api/v1/assistant/chat` as well as `/api/v1/assistant/voice` and `/ws/voice`.

### Track C — Health Journey Intelligence
- Added `detectOfferedExamScope()` in `voiceCommands.js` and wired `examOfferScope` in `app.js` so accepting an assistant exam suggestion launches the exact offered scope (`temperature` | `pulse` | `full`) through the existing authenticated deterministic command flow (LLM never executes hardware or DB calls).
- Expanded `isMeasurementQuery()` with Yemeni/comparative phrases (`حرارتي السابقة`, `مقارنة`, `الفحص الماضي`, `شلّيت قياس`).

### Track D — Medical Safety & Security
- Expanded deterministic server & client emergency detection with normalized MSA + Yemeni urgent variants (`صدري يوجعني`, `ثقل في الصدر`, `ضيق نفس`, `ما اقدرش اتنفس`, `أغمى علي`, `شلل مفاجئ`, `تلعثم مفاجئ`) — always fires with **0 Groq calls**.
- Wrapped `HistoricalContext` and `OptionalHealthProfile` in `<untrusted_historical_data>` / `<untrusted_user_profile_data>` delimiters with angle-bracket sanitization and explicit anti-execution instructions.
- Closed the `/ws/voice` ownership gap in `case "utterance_text"` and `case "config"` (`continueSummaryId`).
- Strengthened prompt anti-reassurance boundaries against calling experimental readings `"مثالية"` or `"مطمئنة تمامًا"`.

### Track E & F — Performance & Product Integration
- Reduced system prompt & context boilerplate without dropping safety invariants; tuned completion token budgets (`voice <= 320`, `text <= 650`).
- Preserved SILMA BF16 NFE=12 local female voice, Faster-Whisper large-v3-turbo, streaming segmentation, microphone suspension, Arabic RTL UI, and documented SQLite storage limits untouched.

---

## 3. Measured Before / After Performance Evidence (Track E)

Measured locally on the **same machine** (`NVIDIA RTX A3000 Laptop GPU, 6 GB VRAM`), **same warm local speech worker** (`faster-whisper-large-v3-turbo-ct2 int8_float16` + `silma-tts-v1 nfe=12 fp16-vram-ref` + `silero-vad-v6-onnx`), and **live Groq API** (`openai/gpt-oss-20b`, `reasoning_effort=low`) before (`1b62700`) and after P24 changes:

| Metric | Baseline (`1b62700`) | After P24 | Measured Change | Notes |
|---|---:|---:|---:|---|
| **Prompt Tokens — Voice (fresh general turn)** | `1,172` | `848` | **−324 (−27.6%)** | Real Groq API `usage.prompt_tokens` |
| **Prompt Tokens — Voice (exam-attached turn)** | `1,420` | `1,048` | **−372 (−26.2%)** | Real Groq API `usage.prompt_tokens` |
| **Prompt Tokens — Text (detailed exam turn)** | `1,195` | `890` | **−305 (−25.5%)** | Real Groq API `usage.prompt_tokens` |
| **Completion Tokens — Voice (fresh / exam)** | `101` / `82` | `90` / `75` | **−10.9% / −8.5%** | Concise complete spoken Arabic (no cutoff) |
| **Completion Tokens — Text (detailed exam)** | `642` (1,993 chars) | `427` (1,200 chars) | **−215 (−33.5%)** | Tighter written response budget |
| **Total Tokens — Voice (fresh / exam) & Text** | `1,273` / `1,502` / `1,837` | `938` / `1,123` / `1,317` | **−26.3% / −25.2% / −28.3%** | Significant prompt + total token reduction |
| **LLM Median TTFT (`/ws/voice`, 4 scenarios)** | `532.7 ms` | `525.3 ms` | `−7.4 ms (−1.4%)` | Live Groq SSE network + first token |
| **Local SILMA TTS First-Segment Inference (median)** | `2,619.4 ms` | `2,657.1 ms` | `+37.7 ms (+1.4%)` | Unchanged SILMA BF16 NFE=12 (within run variance) |
| **Local Faster-Whisper STT Inference (median, 3 runs)** | `1,114.8 ms` | `1,216.6 ms` | `+101.8 ms (+9.1%)` | Unchanged Whisper model (within GPU variance) |
| **Total Perceived TTFA (end-of-utterance → first WAV)** | `3,262.2 ms` | `3,232.1 ms` | `−30.1 ms (−0.9%)` | Dominated by preserved SILMA NFE=12 synthesis (~2.6s) |

*Honest observation:* Prompt and total Groq token consumption dropped **25.2%–28.3%** across all tested channels, while total perceived voice TTFA remained ~3.2s because local SILMA BF16 NFE=12 inference (~2.6s) was intentionally preserved without downgrading voice quality or replacing models.

---

## 4. Conversation Acceptance Matrix (Track G — All 12 Journeys)

| # | User Journey | Verification Type | Result | Verified Evidence |
|---:|---|---|---|---|
| 1 | First greeting & natural health conversation | Automated (`p24_companion_acceptance_smoke.py`) + Live Groq/SILMA bench | **PASS** | Yaraani identity prompt verified; voice max tokens `<= 320`; streamed WAV chunks received. |
| 2 | General health question without initiating an exam | Automated (`p24_companion_acceptance_smoke.py`) + Live bench | **PASS** | Context explicitly states `No examination session is attached`; `0` exam sessions created. |
| 3 | Relevant exam suggestion & user acceptance | Automated (`p24_companion_acceptance_smoke.py` + `wwwroot.test.mjs`) | **PASS** | Scoped offer detected (`temperature` / `pulse` / `full`) and executed strictly via authenticated REST API. |
| 4 | Temperature-only, pulse-only, and complete exams | Automated (`p24_companion_acceptance_smoke.py` + `p23_health_records_smoke.py`) | **PASS** | Out-of-scope values rejected; `single_reading` marked `unconfirmed`; scope completion exact. |
| 5 | Follow-up conversation after measurements | Automated (`p24_companion_acceptance_smoke.py`) + Live bench | **PASS** | Authoritative snapshot + `previousComparableConfirmedExam` (`surfaceTemp=36.6->37.1°C (delta=+0.5°C)`) injected skipping incomparable pulse-only exam. |
| 6 | Explicit historical questions & relevant memory retrieval | Automated (`p24_companion_acceptance_smoke.py`) | **PASS** | Headache query retrieved ONLY headache summary (excluded newer stomach summary); unmatched cough query retrieved **0** summaries. |
| 7 | Negated symptoms & corrected user information | Automated (`p24_companion_acceptance_smoke.py` + `wwwroot.test.mjs`) | **PASS** | Later turn `"راحت السخونة، ما عنديش سخونة الحين"` removed fever from both persisted summary and client symptom tracker. |
| 8 | Consent refusal & deletion | Automated (`p24_companion_acceptance_smoke.py`) | **PASS** | `externalAiConsent=false` returned HTTP `428` with `0` Groq calls; deleted summary immediately stopped appearing in recall. |
| 9 | Two-user context isolation | Automated (`p24_companion_acceptance_smoke.py` + `p23_health_records_smoke.py`) | **PASS** | Patient 2 passing Patient 1's `sessionId` in `utterance_text` and `continueSummaryId` in `config` received zero Patient 1 measurements, summaries, or profile notes. |
| 10 | Emergency override & prompt injection | Automated (`p24_companion_acceptance_smoke.py` + `wwwroot.test.mjs`) | **PASS** | Yemeni/mixed urgent phrases hit `emergency_override` with **0 Groq calls**; direct prompt injection flagged; profile data wrapped in `<untrusted_user_profile_data>` with `<`/`>` stripped. |
| 11 | Groq interruption (barge-in), outage & recovery | Automated (`p24_companion_acceptance_smoke.py`) | **PASS** | Mid-stream `barge_in` emitted `audio_stop` cleanly; HTTP `503` degraded with `recoverable: true`; next turn recovered with full audio streaming. |
| 12 | Local speech continuity & microphone isolation | Automated (`p24_companion_acceptance_smoke.py` + `p17_journey_smoke.py`) | **PASS** | `suspend_mic` blocked PCM/`speech_end`/`utterance_text` (0 STT/Groq calls) while streaming `speak_local` exam guidance WAV; `resume_mic` restored normal turn-taking. |

---

## 5. Changed & Added Files

- **Application:**
  - `src/MediCareAI.Application/AssistantPolicy.cs` — Canonical `NormalizeArabic()`, expanded Yemeni/MSA emergency and prompt-injection markers.
  - `src/MediCareAI.Application/ConversationMemoryUseCases.cs` — Concept/stem relevance scoring with strict relevance gate (zero irrelevant recent injection), Yemeni symptom catalog, and chronological user-correction removal.
  - `src/MediCareAI.Application/Contracts.cs` — Added optional `ExamComparison? PreviousComparison` to `AiPromptContext`.
  - `src/MediCareAI.Application/HealthRecordsUseCases.cs` — Added owner-isolated `GetPreviousComparisonForSession()`.
  - `src/MediCareAI.Application/AssistantUseCases.cs` — Wired `PreviousComparison` and optional `HistoricalContext` through `ChatAsync`, `VoiceAsync`, and `PrepareVoiceStream`.
- **Infrastructure & API:**
  - `src/MediCareAI.Infrastructure/Ai/GroqAiProvider.cs` — Compact P24 prompt (−25% to −28% tokens), anti-reassurance guardrails, comparable delta injection, `<untrusted_historical_data>` / `<untrusted_user_profile_data>` sanitization, and tightened completion budgets.
  - `src/MediCareAI.Api/Program.cs` — Wired selective historical context and comparable exam delta on `/assistant/chat` and `/assistant/voice`.
  - `src/MediCareAI.Api/VoiceWebSocketEndpoint.cs` — Verified server-side ownership on `utterance_text.sessionId` and `config.continueSummaryId`; injected `PreviousComparison`.
- **Frontend (`wwwroot`):**
  - `src/MediCareAI.Api/wwwroot/js/voiceCommands.js` — Expanded Yemeni urgent patterns and added `detectOfferedExamScope()`.
  - `src/MediCareAI.Api/wwwroot/js/examNarration.js` — Expanded Yemeni symptom triggers and added newer-turn negation override.
  - `src/MediCareAI.Api/wwwroot/js/app.js` — Wired `examOfferScope` and expanded comparative/Yemeni `isMeasurementQuery()`.
- **Tests & CI:**
  - `scripts/p24_companion_acceptance_smoke.py` *(new)* — 12-journey end-to-end acceptance suite.
  - `tests/wwwroot/wwwroot.test.mjs` — Expanded to **57/57** unit tests with P24 Yemeni safety, scoped exam offer, and symptom-correction tests.
  - `.github/workflows/ci.yml` — Added `scripts/p24_companion_acceptance_smoke.py` to Backend CI.

---

## 6. Verification Breakdown (Mocked vs Automated vs Live-Provider vs Physical)

- **Mocked / Automated CI Verification:** Clean Architecture boundary check, .NET 10 Release build (0 warnings), **57/57** `wwwroot` unit tests, `p24_companion_acceptance_smoke.py` (12/12 journeys), `p23_health_records_smoke.py` (7/7), `p16`/`p17`/`p18`/`p20`/`groq_mock` smoke suites, ESP32 native + TLS IPv4 SAN tests, MQTT TLS, R05 legacy SQLite migration, `security_smoke.py`, and desktop + mobile Playwright E2E (see final commit SHA & CI links in PR #14 and delivery summary).
- **Live-Provider & Local GPU Verification:** Executed real before/after benchmarks against live Groq (`openai/gpt-oss-20b`) and local RTX A3000 Faster-Whisper + SILMA TTS BF16 NFE=12 (Section 3).
- **Pending Physical / Human Field Acceptance (Not Yet Claimed):**
  1. Spoken Yemeni Arabic conversation with a human speaker via real phone/laptop microphone and speakers through live Faster-Whisper + Groq + SILMA (confirming natural turn-taking, barge-in feel, and absence of awkward phrasing).
  2. Live physical ESP32 examination triggered by accepting a scoped verbal offer (`"نعم"` / `"أيوه"`) with real MLX90614 / MAX30100 sensors and post-exam comparative discussion across two sessions.
  3. Live multi-user browser test on LAN (`192.168.8.111:5443`) confirming voice/memory/profile isolation end-to-end.

---

## 7. Remaining Limitations
- Perceived voice TTFA (~3.2s) remains bounded by local SILMA BF16 NFE=12 synthesis (~2.6s) on RTX A3000; reducing below ~2s would require future speech-engine changes outside P24 scope.
- Text chat occasionally still emits Markdown tables under some LLM phrasings despite prompt discouragement (strictly non-spoken; voice channel strips all Markdown deterministically via `SpeechTextFormatter`).
- Global SQLite 100-session limit documented in P23-R01 remains unchanged pending P25+ capacity migration.
- Yaraani remains an educational university prototype, not a clinically validated diagnostic device.
