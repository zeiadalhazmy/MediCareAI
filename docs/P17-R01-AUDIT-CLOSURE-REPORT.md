# P17-R01 — Independent Audit Closure Report

- **Product Identity:** **يرعاني** (`Yaraani`) — **نرعاك بين أهلك** (internal repository & technical identifiers preserved as `MediCareAI`)
- **Repository:** `zeiadalhazmy/MediCareAI`
- **Branch:** `feature/interactive-robot` (Draft PR `#14` — **kept unmerged**)
- **Base Commit:** `ae6d370e85f75ddbaf79738192b26c530cf14d66` (P17 baseline)
- **Preserved Local Assets (Untouched):** `firmware/esp32/MediCareAI/DeviceSecrets.h`, TLS certificates, `BuzzerEnabled = true`, ESP32 firmware, local speech models on `D:\IoT Project\MediCareAI-Speech`, user SQLite databases (`GROQ_API_KEY` environment presence confirmed without printing value)

---

## 1. Independent Audit Findings & Root-Cause Closures

| # | Audit Finding | Confirmed Root Cause | Implemented Fix |
|---|---|---|---|
| **1** | Treatment/explanation/Yemeni-negation phrases started temperature exams (`«أريد علاج السخونة»`, `«أريد أعرف لماذا عندي حرارة»`, `«أريد أن أخفض الحرارة»`, `«ما أريدش أقيس الحرارة»`), and mixed urgent phrases (`«عندي ألم شديد في الصدر ابدأ الفحص»`, `«عندي ضيق تنفس ابدأ الفحص»`, `«لا أستطيع التنفس اشتي أفحص»`) bypassed emergency policy. | `METRIC_ACTION_LEAD` matched bare desire verbs (`أريد`) with `حرارة`/`سخونة`; `NEGATION_PATTERN` lacked Yemeni `-ش` suffix negations (`ما أريدش`); `parseVoiceCommand` and `handleVoiceAssistantTranscript` ran before deterministic emergency checks; `trigger-emergency-help` did not freeze `processExamOrchestration()`. | Updated `voiceCommands.js` with `hasEmergencySymptoms()` mirroring `AssistantPolicy.EmergencyMarkers` + Yemeni urgent variants (checked FIRST in `parseVoiceCommand` and `handleVoiceAssistantTranscript`), strict `EXPLICIT_MEASURE_VERB` requirement, `NON_MEASUREMENT_INTENT_PATTERN`, and Yemeni/Arabic `-ش` negation coverage. Tightened contextual exam offer window to 45s and cleared on tab/device switch or emergency. Added strict `voiceEmergencyActive` freeze in `processExamOrchestration()` with explicit safe exit (`إنهاء حالة الطوارئ` / `clear-emergency-state`). |
| **2** | Readings captured during TTS (`T+3000ms`, `T+4000ms`) arriving after instruction ended (`T+5000ms`) completed the step. | `guidedExam.js` blocked readings *arriving* while `instructionSpeaking === true` but had no lower timestamp bound (`acquisitionFloorTsMs`) for delayed readings captured *before* TTS finished. | Added explicit `acquisitionFloorTsMs` in `guidedExam.js` anchored at step start, step transition, `retryStep(nowMs)`, and `setInstructionSpeaking(false, nowMs)`. Any reading with `receivedAtUtc < acquisitionFloorTsMs` is rejected and marked seen without corrupting `lastReadingTsMs` or advancing steps. |
| **3** | Arriving readings after `timed_out` advanced the step without explicit `retryStep()`, and failed `finishSession()` reset the exam from step 0. | `guidedExam.js` set `timedOut = true` but allowed subsequent `evaluate()` calls to fall through into sample acceptance; `completeExamAndNarrateResults()` `catch` called `examGuidance.reset()`. | Made `timedOut === true` strictly sticky in `guidedExam.js` (`if (timedOut) return null;`) until explicit `retryStep(nowMs)`, partial finish, or cancel. In `app.js`, failed server `finishSession()` preserves accepted measurements, sets `examFinishFailedSessionId`, halts auto-finish retry loops, releases mic suspension, and surfaces an explicit `إعادة محاولة إنهاء الفحص` (`retry-finish-exam`) control. |
| **4** | `extractRecentSymptomsAr()` extracted negated symptoms (`«ما عندي صداع ولا دوخة»` → `الصداع، الدوخة`), and `ConversationMemoryUseCases.ExtractReportedSymptoms()` lacked negation filtering. | Regex/substring matching ran across full utterances without clause splitting, Arabic negation scope, or pure-question filtering. | Implemented clause-aware negation and general-question filtering in both `examNarration.js` (`extractRecentSymptomsAr`) and `ConversationMemoryUseCases.cs` (`ExtractReportedSymptoms`), supporting MSA + Yemeni coordinated negations (`ما عندي X ولا Y`), contrastive clauses (`ما عندي صداع، لكن عندي سخونة وتعب`), and Arabic attached prefixes (`بـ`, `و`, `ال`). |
| **5** | `buildAuthoritativeResultNarration()` narrated all snapshot metrics even when `scope = 'temperature'`, and result card could diverge from narration or show unconfirmed `single_reading` values. | Narration checked `if (hrOk)`/`if (spo2Ok)` outside `scopeRequiredMetrics(scope)`; `updateProductRobot()` read raw `histSnap` values directly without checking `provenance === 'confirmed_stable'` or `lastCompletedExamScope`. | Created shared `extractAuthoritativeScopedMetrics(snapshot, scope)` in `examNarration.js` used by BOTH `buildAuthoritativeResultNarration()` and `updateProductRobot()`. Strictly enforces `provenance === 'confirmed_stable'` within requested scope, distinguishes missing required vs unrequested metrics, removes unjustified reassurance, and keeps displayed card and spoken results 1-to-1 consistent. |
| **6** | Stale/cancelled speech callbacks could consume a newer `activeExamSpeakRole`, and TTS errors/WSS stalls could leave `instructionSpeaking` or `exam_measurement` mic suspension stuck indefinitely. | `activeExamSpeakRole` was an untagged global string; `finishVoiceSpeakingCycle` did not check `modeSeq`/`speakToken`; WSS `speak_local` had no watchdog or failure recovery on `onError`/`onAudioStop`/`onClose`. | Replaced untagged role with monotonic `speakCycleSeq` + `activeExamSpeak = { token, role, sessionId, resumeAfter }`, strict `modeSeq`/`expectedSpeakToken` guards in `finishVoiceSpeakingCycle`, bounded 25s WSS watchdog (`armExamSpeakWatchdog`), and unified `recoverActiveExamSpeakOnFailure()` wired into `callbacks.onError`, WSS `onAudioStart.onError`, `onAudioStop`, `onTtsFallback.onError`, `onError`, and `onClose`. Preserved local female SILMA TTS untouched. |
| **7** | P17 report launch commands referenced unsupported `speech_worker.server:app` and `MEDICARE_LOCAL_SPEECH_URL`. | Documentation did not mirror actual `scripts/speech/start_speech_worker.ps1` and `scripts/start_lan_demo.ps1`. | Corrected launch commands in `docs/P17-YARAANI-INTELLIGENT-HEALTH-JOURNEY-REPORT.md` and below using the verified repository PowerShell scripts and safe `GROQ_API_KEY` check. |

---

## 2. Modified Files

- `src/MediCareAI.Api/wwwroot/js/voiceCommands.js`
- `src/MediCareAI.Api/wwwroot/js/examNarration.js`
- `src/MediCareAI.Api/wwwroot/js/guidedExam.js`
- `src/MediCareAI.Api/wwwroot/js/app.js`
- `src/MediCareAI.Application/ConversationMemoryUseCases.cs`
- `tests/wwwroot/wwwroot.test.mjs`
- `scripts/p17_journey_smoke.py`
- `tests/wwwroot/e2e_playwright.py`
- `docs/P17-YARAANI-INTELLIGENT-HEALTH-JOURNEY-REPORT.md`
- `docs/P17-R01-AUDIT-CLOSURE-REPORT.md` *(new)*

---

## 3. Verification Results (Distinguishing Simulated, Integration & Physical Tests)

| Test Category | What Was Executed | Result |
|---|---|---|
| **JavaScript Unit & Static Invariant Suite** (`node --test tests/wwwroot/wwwroot.test.mjs`) | **44/44 tests**, including 5 new `P17-R01` suites covering all 4 false-positive treatment/explanation/Yemeni-negation queries, 5 mixed emergency+exam utterances, exact `T+3000ms`/`T+4000ms` delayed readings after `T+5000ms` TTS end, sticky `timed_out` until `retryStep()`, `«ما عندي صداع ولا دوخة»` + mixed clauses + pure questions, targeted `temperature`/`pulse` scope isolation, `single_reading` rejection, and `modeSeq`/`speakToken`/recovery/finish-failure guards. | **PASS (44/44, 0.41s)** |
| **Live Backend + `/ws/voice` + Groq-Mock + SQLite Integration** | Real compiled `MediCareAI.Api.dll` against isolated temp SQLite DBs: `groq_mock_smoke.py`, `p16_exam_smoke.py`, `p17_journey_smoke.py` (8 checks incl. negated symptom exclusion in persisted summary + mixed emergency `emergency_override` with 0 Groq calls), `conversation_memory_smoke.py`, `voice_ws_smoke.py`, `wwwroot_smoke.py`. | **PASS (all suites)** |
| **Real-Browser Chromium WebGL E2E + Full Backend CI** | `tests/wwwroot/e2e_playwright.py` (simulated `FakeSpeechRecognition` / `FakeSpeechSynthesis` over real HTTPS/WSS + SignalR + WebGL GLB): verifies treatment query & mixed emergency rejection, emergency button freezing exam progression even when fresh readings arrive, explicit `إنهاء حالة الطوارئ` exit, full P17 journey, desktop/tablet/mobile layouts, plus all 17 CI gates (Clean Architecture, Release build/publish, ESP32 C++/TLS, MQTT TLS 8883, RBAC/HTTPS/WSS, R05 SQLite compatibility). | **Verified via Backend CI** (linked in final PR update) |
| **Physical Hardware & Real-Room Acoustic Testing** | Live ESP32 sensors (MLX90614 + MAX30100 + HW-511 + LEDs/Buzzer) + real laptop/phone microphone & speaker + RTX A3000 Faster-Whisper/SILMA TTS worker + live Groq API. | **PENDING OWNER PHYSICAL TEST** (clearly separate from automated/mocked runs) |

---

## 4. Verified Local Launch Commands

### Terminal 1 — Local Speech Worker (Faster-Whisper + SILMA Female TTS on RTX A3000)
```powershell
cd "D:\IoT Project\MediCareAI"
.\scripts\speech\start_speech_worker.ps1 -BaseDir "D:\IoT Project\MediCareAI-Speech" -Port 5109 -Device cuda -TtsEngine silma
```

### Terminal 2 — MediCareAI LAN Demo Server (Groq + Local Speech Worker)
```powershell
cd "D:\IoT Project\MediCareAI"
if ([string]::IsNullOrWhiteSpace($env:GROQ_API_KEY)) {
    throw "GROQ_API_KEY is not set in this shell."
}
$env:MEDICARE_AI_PROVIDER = "Groq"
$env:MEDICARE_GROQ_MODEL = "openai/gpt-oss-20b"
$env:MEDICARE_GROQ_SPEECH_ENABLED = "false"
.\scripts\start_lan_demo.ps1 -ServerIp 192.168.8.111 -AllowedCidr 192.168.8.0/24 -SpeechWorkerUrl http://127.0.0.1:5109
```
