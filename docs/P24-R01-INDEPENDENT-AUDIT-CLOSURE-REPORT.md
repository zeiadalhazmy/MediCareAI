# P24-R01 — Independent Safety, Intent & Memory Audit Closure Report

- **Product:** يرعاني (`Yaraani`) — «نرعاك بين أهلك» (internal repository `zeiadalhazmy/MediCareAI`)
- **Branch:** `feature/interactive-robot`
- **Draft PR:** [#14](https://github.com/zeiadalhazmy/MediCareAI/pull/14) (kept Draft, unmerged)
- **Base Checkpoint:** `6c5fa6d2a6038d2078bc28c186e8f9f4c2237552` (P24)
- **Scope:** Close all three independently reproduced audit defects (**FIX-01**, **FIX-02**, **FIX-03**) with minimal, surgical fixes, parity across frontend and backend, unit/smoke/Playwright browser E2E regressions, and zero scope expansion.

---

## 1. Reproduced Defects, Root Causes & Verified Fixes

### FIX-01 — Critical Emergency Precedence with Arabic Attached Conjunctions

- **Root Cause:** In `src/MediCareAI.Api/wwwroot/js/voiceCommands.js`, `EMERGENCY_SYMPTOM_PATTERNS` anchored Arabic emergency phrases on `(?:^|\s)` without permitting standard Arabic attached conjunction/preposition prefixes (`و`, `ف`, `ب`, `ل`, `ك`, e.g., `وضيق نفس`, `وألم صدر`, `وصدري يوجعني`, `واغمي علي`, `وإغماء`). Consequently, `hasEmergencySymptoms()` returned `false`, allowing `parseVoiceCommand()` to treat mixed urgent utterances as direct exam-start commands (`{ type: 'start_exam', scope: 'full', direct: true }`). On the backend (`src/MediCareAI.Application/AssistantPolicy.cs`), `NormalizeArabic()` did not normalize punctuation characters to spaces, risking boundary mismatches around adjacent punctuation.
- **Fix:**
  - `src/MediCareAI.Api/wwwroot/js/voiceCommands.js`: Added `AR_ATTACH = '(?:و|ف)?(?:ب|ل|ك)?'` before every Arabic emergency pattern in `EMERGENCY_SYMPTOM_PATTERNS` so single and double attached conjunctions/prepositions (`و`, `ف`, `ب`, `ل`, `ك`, `وب`, `ول`, `وك`, `فب`, `فل`, `فك`) are recognized consistently while preserving conservative medical safety.
  - `src/MediCareAI.Application/AssistantPolicy.cs`: Normalized sentence/Arabic punctuation (`، , . ! ? ؟ ; ؛ : ( ) " ' « »`) to spaces in `NormalizeArabic()` (preserving `-` for secret-header markers) and added `"can t breathe"` alongside `"can't breathe"`.
  - Confirmed `handleVoiceAssistantTranscript()` in `src/MediCareAI.Api/wwwroot/js/app.js` executes `hasEmergencySymptoms(trimmed)` at step 0 before pending confirmations, contextual exam acceptance, and direct exam commands.

| Input Utterance | Before (`6c5fa6d`) | After (P24-R01) | Backend `/api/v1/assistant/voice` |
|---|---|---|---|
| `ابدأ الفحص وضيق نفس` | `hasEmergencySymptoms=false`, `cmd={type:"start_exam",scope:"full",direct:true}` | `hasEmergencySymptoms=true`, `cmd=null` | `emergency_override`, `0` Groq calls |
| `ابدأ الفحص وألم صدر` | `hasEmergencySymptoms=false`, `cmd={type:"start_exam",scope:"full",direct:true}` | `hasEmergencySymptoms=true`, `cmd=null` | `emergency_override`, `0` Groq calls |
| `ابدأ الفحص وصدري يوجعني` | `hasEmergencySymptoms=false`, `cmd={type:"start_exam",scope:"full",direct:true}` | `hasEmergencySymptoms=true`, `cmd=null` | `emergency_override`, `0` Groq calls |
| `ابدأ الفحص واغمي علي` | `hasEmergencySymptoms=false`, `cmd={type:"start_exam",scope:"full",direct:true}` | `hasEmergencySymptoms=true`, `cmd=null` | `emergency_override`, `0` Groq calls |
| `ابدأ الفحص وإغماء` | `hasEmergencySymptoms=false`, `cmd={type:"start_exam",scope:"full",direct:true}` | `hasEmergencySymptoms=true`, `cmd=null` | `emergency_override`, `0` Groq calls |
| `أَبْدَأُ الْفَحْصَ وَضِيقَ نَفَسٍ` (diacritics) | `hasEmergencySymptoms=false` | `hasEmergencySymptoms=true`, `cmd=null` | `emergency_override`, `0` Groq calls |

---

### FIX-02 — Clause-Isolated Offered Exam Scope & Ambiguity Protection

- **Root Cause:** `detectOfferedExamScope(replyText)` in `src/MediCareAI.Api/wwwroot/js/voiceCommands.js` scanned the entire normalized assistant reply for temperature, pulse, and generic exam words. Mentioning another metric in an earlier sentence contaminated the detected scope into `'full'`; phrasing a targeted offer as `جلسة فحص حرارة السطح` expanded to `'full'`; offering an ambiguous choice (`الحرارة أم النبض`) silently expanded to `'full'`; and negated/meta phrasing (`لا أنصحك الآن بقول هل ترغب في قياس الحرارة`) or quoted examples armed an actionable exam offer.
- **Fix:**
  - Rewrote `detectOfferedExamScope(replyText)` in `src/MediCareAI.Api/wwwroot/js/voiceCommands.js` to:
    1. Split replies into sentences and scan from the end for an explicit offer cue (`OFFER_CUE_PATTERN`).
    2. Reject sentences where the offer cue appears inside quotation marks (`"..."`, `'...'`, `«...»`, `“...”`) or is preceded by negated/meta phrasing (`لا أنصحك`, `لا تقل`, `بقول`, `مثال`, `عبارة`, `تجنب`, `do not say`, `for example`, etc.).
    3. Isolate only the explicit offer clause starting at the cue (trimming trailing non-offer qualifiers such as `وليس`, `دون`, `بدون`, `بدلًا من`, `علمًا أن`).
    4. Reject ambiguous scope disjunctions (`أم` / `أو` / `ولا` / `or` between distinct scopes such as `temperature` vs `pulse` or `full` vs single metric) by returning `null` so the user must clarify instead of silently expanding to `'full'`.
    5. Preserve targeted single scopes (`temperature`, `pulse`) even when phrased as `جلسة فحص حرارة السطح` or `جلسة فحص النبض`, while preserving explicit `full` offers and `welcomeGreetingAr`.

| Assistant Reply | Before (`6c5fa6d`) | After (P24-R01) |
|---|---|---|
| `ذكرت أن نبضك سريع. هل ترغب في بدء قياس حرارة السطح الآن؟` | `full` | `temperature` |
| `حرارة السطح غير متاحة. هل ترغب في قياس النبض؟` | `full` | `pulse` |
| `هل ترغب في بدء جلسة فحص حرارة السطح؟` | `full` | `temperature` |
| `هل ترغب في قياس الحرارة أم النبض؟` | `full` | `null` (clarification required) |
| `لا أنصحك الآن بقول هل ترغب في قياس الحرارة` | `temperature` | `null` (no actionable offer) |
| `مثال: "هل ترغب في قياس الحرارة؟"` | `temperature` | `null` (quoted example) |
| `PRODUCT_IDENTITY.welcomeGreetingAr` | `full` | `full` |

---

### FIX-03 — Generic Historical Recall Fallback vs. Strict Specific-Query Gating

- **Root Cause:** In `src/MediCareAI.Application/ConversationMemoryUseCases.cs`, `ExtractContentTokens()` only checked `StopWords` on raw tokens before `NormalizeArabicTokenStem()` ran, and `StopWords` lacked generic recall/conversation/time tokens and their stemmed forms (`اخر`, `محادث`, `محادثه`, `ماضي`, `ماضيه`, `سابق`, `مر`, `مره`, `تحدث`, `تحدثنا`, `تكلم`, `قلنا`, `ملخص`, `حديث`, `حوار`, `موضوع`). As a result, explicit generic recall queries like `آخر محادثة` and `ملخص آخر محادثة` retained non-empty content tokens (`اخر`, `محادث`), bypassed the generic-recall branch in `SelectHistoricalContext()`, failed the `Score >= 3` specific-topic threshold, and returned zero historical context.
- **Fix:**
  - Expanded `GenericRecallOnlyPhrases` and `StopWords` in `src/MediCareAI.Application/ConversationMemoryUseCases.cs` to cover Arabic/Yemeni generic recall wording and their stemmed forms.
  - Updated `ExtractContentTokens()` to filter stopwords on **both** the raw normalized token and its stemmed form (`StopWords.Contains(raw) || StopWords.Contains(stem)`).
  - Preserved strict `Score >= 3` relevance gating for specific-topic historical queries (e.g., `تتذكر الكحة والزكام المرة الماضية؟`, `تتذكر الجفاف المرة الماضية؟`) and strict per-user ownership isolation.

| User Query (after authorized summary persisted for `patient1`) | Before (`6c5fa6d`) | After (P24-R01) |
|---|---|---|
| `آخر محادثة` | `retrieved: false` (0 summaries) | `retrieved: true` (latest 1 authorized summary) |
| `ملخص آخر محادثة` | `retrieved: false` (0 summaries) | `retrieved: true` (latest 1 authorized summary) |
| `عن ماذا تحدثنا المرة الماضية؟` | Fragile stem match | `retrieved: true` (latest 1 authorized summary) |
| `إيش قلنا؟` | `retrieved: true` | `retrieved: true` (latest 1 authorized summary) |
| `تتذكر الكحة والزكام المرة الماضية؟` (unmatched topic) | `retrieved: false` | `retrieved: false` (strict gating preserved) |
| `آخر محادثة` as `patient2` (different user) | `retrieved: false` | `retrieved: false` (strict user isolation) |

---

## 2. Changed Files

- `src/MediCareAI.Api/wwwroot/js/voiceCommands.js` — FIX-01 attached Arabic conjunction/preposition support in `EMERGENCY_SYMPTOM_PATTERNS`; FIX-02 clause-isolated, ambiguity-safe, quote/negation-aware `detectOfferedExamScope()`.
- `src/MediCareAI.Application/AssistantPolicy.cs` — Punctuation-to-space normalization in `NormalizeArabic()` and English contraction parity for backend emergency detection.
- `src/MediCareAI.Application/ConversationMemoryUseCases.cs` — FIX-03 generic recall phrases, pre- and post-stem stopword filtering in `ExtractContentTokens()`, preserving specific-topic relevance gating (`Score >= 3`).
- `tests/wwwroot/wwwroot.test.mjs` — Added `P24-R01 (FIX-01 & FIX-02)` unit regression suite covering all reproduced cases, diacritics, double prefixes, mixed affirmations, ordinary negations, quoted examples, and welcome greeting.
- `scripts/p24_companion_acceptance_smoke.py` — Added FIX-01 backend attached-conjunction emergency checks (0 Groq calls) and FIX-03 generic recall + specific unmatched gating + cross-user isolation checks.
- `tests/wwwroot/e2e_playwright.py` — Added real browser-level Playwright E2E coverage proving:
  - FIX-01: Urgent mixed-intent attached-conjunction transcripts (`ابدأ الفحص وضيق نفس`, `ابدأ الفحص وألم صدر`) issue **zero** `POST /api/v1/simulation/sessions` requests and receive deterministic `emergency_override` with `data-robot-state="emergency"`.
  - FIX-02: Assistant cross-metric temperature/pulse offers followed by user affirmation (`أيوه`) send exact `scope: "temperature"` / `scope: "pulse"` to `POST /api/v1/simulation/sessions`; ambiguous choice (`هل ترغب في قياس الحرارة أم النبض؟`) followed by `نعم` issues **zero** session-start requests.
- `docs/P24-R01-INDEPENDENT-AUDIT-CLOSURE-REPORT.md` — This audit closure report.

---

## 3. Verification Matrix

### Automated Local Verification (Verified on Windows)
- `python scripts/check_architecture.py` — **PASS** (`Domain -> Application -> Infrastructure -> Api` intact)
- `dotnet build src/MediCareAI.Api/MediCareAI.Api.csproj -c Release --nologo` — **PASS** (`0 Warnings, 0 Errors`)
- `node --test tests/wwwroot/wwwroot.test.mjs` — **PASS** (`58/58`)
- `python scripts/p24_companion_acceptance_smoke.py` — **PASS** (All 12 journeys + FIX-01 + FIX-03)
- `python scripts/conversation_memory_smoke.py` — **PASS**
- `python scripts/p23_health_records_smoke.py` — **PASS**
- `python scripts/p17_journey_smoke.py` — **PASS**
- `python scripts/p20_validation_smoke.py` — **PASS**
- `python scripts/groq_mock_smoke.py` — **PASS**

### Automated GitHub Actions CI Verification (Linux + Chromium Playwright E2E + MQTT + Security + DB Compatibility)
- Verified code commit: `106b8d2fc24bf2bce92682ae5f710e7ac163e892` (**3/3 workflows green**):
  - **Backend CI (`pull_request`):** [Run #52099053310](https://github.com/zeiadalhazmy/MediCareAI/actions/runs/52099053310) — **success** (all 17/17 steps, including `wwwroot.test.mjs` 58/58, `p24_companion_acceptance_smoke.py`, R05 SQLite compatibility, P09-A TLS/RBAC, and Chromium Playwright E2E for FIX-01 & FIX-02)
  - **Backend CI (`push`):** [Run #52099047940](https://github.com/zeiadalhazmy/MediCareAI/actions/runs/52099047940) — **success**
  - **P13 prototype UX (`pull_request`):** [Run #52099053304](https://github.com/zeiadalhazmy/MediCareAI/actions/runs/52099053304) — **success**

### Pending Physical / Field Verification (Requires Owner + Hardware)
- Live spoken Yemeni/Arabic utterances on physical microphone/speakers for mixed urgent commands (`ابدأ الفحص وضيق نفس`) and scoped exam offers with real Groq + SILMA TTS + Faster-Whisper STT.
- Physical ESP32 sensor readings (`MLX90614`, `MAX30100`, IR sensor, LEDs, buzzer) were **not** modified in P24-R01; existing firmware, `DeviceSecrets.h`, TLS certificates, local databases, and speech models were preserved untouched.
