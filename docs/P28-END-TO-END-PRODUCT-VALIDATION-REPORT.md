# P28 — End-to-End Product Validation & Reliability Report

- **Project:** MediCareAI / يرعاني — نرعاك بين أهلك (`Yaraani`)
- **Branch:** `feature/interactive-robot` (Draft PR `#14` — kept Draft, not merged)
- **Baseline Checkpoint:** `7c041c5a31884aff5ba33ad7be5e5cf4d125457f` (`P27-B10`)
- **Hardware Preserved Unchanged (Zero Firmware Reflash):**
  - `COM5` (`ESP32 #1 Sensor Node`, `MAC: f8:b3:b7:74:aa:10`, `0.16.0-p27b07-sensor`): `MLX90614`, `MAX30100`, `HW-511`, `HC-SR04`, `IF_B2A` BLE scale (`kg`-only), LEDs & buzzer preserved untouched.
  - `COM13` (`ESP32 #2 Audio Node`, `MAC: 0c:dc:7e:63:04:d0`, `0.16.1-p27b08-audio-led`): `LM386` speaker (`MAX_DAC = 16`, `bench_limited`, `16 kHz → 64 kHz` `4x` OSR, `NS 8/16`), `GPIO 18` dual parallel reactive LEDs (`25 kHz` PWM), `Hybrid Audio` (phone/laptop browser mic + physical robot speaker), `MAX4466` kept excluded.
- **Medical Boundary:** All measurements are experimental outputs from non-medical-grade educational prototype sensors; surface temperature is not core body temperature, and Yaraani never provides clinical diagnosis or medical guarantees.

---

## 1. End-to-End Validation Matrix (Physical Field vs. Simulated / Automated)

| Track | Scope | Validation Mode | Result | Key Evidence |
|---|---|---|---|---|
| **1. Complete System Startup** | `Launch-Yaraani.bat --check-only` & `--skip-flash`, cold start, service reuse, `Groq`, `SILMA` + `Faster-Whisper`, `MQTT TLS 8883`, `WSS`, `COM5` + `COM13` | **Physical Field** | **PASS (after P0 fix)** | Cold start completed in `41 s` (`exit = 0`); reuse run avoided duplicate processes (`exit = 0`) and verified `COM5 = online` & `COM13 WSS = True`. Fixed P0 path-with-spaces bug in `yaraani_dual_esp32_orchestrator.ps1`. |
| **2. Natural Robot Interaction** | Approach/proximity, anti-repeat greeting, multi-turn Arabic & Yemeni conversation, context, correction, emergency preemption, full E2E latency | **Physical Field** (Live `Groq openai/gpt-oss-20b`, Live `Faster-Whisper`, Live `SILMA`, Live `COM13`) + Automated Eval | **PASS (after P1 fix)** | Live Groq multi-turn (`674 ms` → `544 ms` follow-up → `658 ms` correction → `25 ms` emergency override, 0 Groq calls). E2E speech-end to first `COM13` audio: **`4.58 s`** (`STT 1382 ms + Groq 630 ms + SILMA→COM13 TTFA 2563 ms`). Fixed P1 unlinked authoritative exam recall. `p27_b09_eval.mjs --strict`: `71/71 = 100%`. |
| **3. Voice Interaction & Interruption** | Mid-speech progressive cancellation, echo guard, non-overlapping turns, quiet/fast/noisy speech STT, Hybrid Audio boundaries | **Physical Field** (`COM13` + Live `Faster-Whisper`) + Automated Browser/Unit Tests | **PASS** | Live `COM13` mid-speech cancel aborted `seg 2/3` & `3/3` cleanly and recovered on next turn (`ttfaMs = 1396 ms`). Live `Faster-Whisper` accurately transcribed normal (`1260 ms`), quiet `-18 dB` (`1207 ms`), fast `1.25x` (`1223 ms`), and `+10 dB SNR` noisy speech (`1220 ms`). |
| **4. Complete Health Examination** | Unified real 4/4 physical exam (`MLX90614`, `MAX30100`, `IF_B2A`), individual cancel, empty/missing honesty, saved report & live recall | **Physical Field** (`COM5` + `COM13`) + Isolated Automated | **PASS** | Unified session `7c946c7a`: `32.6 °C`, `66 bpm`, `94%`, **`59.55 kg`** (`0.00 kg` delta vs scale LCD!), `completionStatus = complete`, `missingFields = []`, report `HTTP 200`, spoken on `COM13`. Empty weight exam honestly returned `completionStatus = empty`, `weightKg = null`, `missingFields = ['weightKg']`. |
| **5. Intelligent BLE Scale** | Continuous background discovery, wake from idle outside exam, disconnect/reconnect, kg-only LCD match, out-of-session non-persistence | **Physical Field** (`COM5` + `IF_B2A`) | **PASS** | Auto-connected outside exam in **`3.0 s`** (`searching → connected`, `ble_scale_if_fff0`) with `examCount 15 → 15` (`outOfSessionNotSaved = true`). Reconnected across disconnect cycles during 4/4 exam and delivered exact `59.55 kg` match. |
| **6. Physical Audio & Indicators** | `GPIO 18` dual parallel LEDs sync & silence/cancel shutoff, zero stale audio, zero underruns, `MAX_DAC = 16`, buzzer false-alarm check | **Physical Field** (`COM13` + `COM5`) | **PASS** | Verified live across P27-B10 + P28 turns: `underruns = 0`, `MAX_DAC = 16`, LEDs synced to speech envelope and OFF during silence/abort, zero stale audio after cancellation, zero false buzzer triggers during idle/exam soak. |
| **7. Memory, History & Privacy** | Conversation summaries, follow-up, past exam recall, reminders CRUD, privacy opt-out (`428` vs emergency `200`), 2-user cross-account isolation | **Physical Field** (Live `demo.db`, `admin` vs `p28_patient_b`) + Isolated Automated | **PASS** | `station-01` isolation (`409`/`403`/`403`), reminder CRUD + 0 cross-user visibility, health records isolation (`15` vs `0`, direct fetch `404`), summary isolation (`29` vs `0`), consent opt-out (`428` ordinary chat / `200` deterministic emergency). |
| **8. Real User Experience** | Desktop (`1280×800`) & Mobile (`390×844`) browser, RTL layout, page refresh mid-session, mic permission denial, network drop recovery, Groq/Speech outage degradation | **Physical Field** (Headless Edge CDP against live HTTPS LAN server) + Isolated Fault-Injection Suites | **PASS** | Desktop & Mobile `overflowPx = 0`, `dir = rtl`, login & `hybrid` WSS preserved across reload, `NotAllowedError` mic denial caught cleanly, `0` page/console errors. Real live LAN blink during soak auto-recovered with 0 restarts. Isolated fault suites verified Groq `401/429/5xx/timeout` and Speech Worker outage recovery. |
| **9. Stability & Reliability** | Continuous `>= 30 min` live soak with `COM5`, `COM13`, Backend, Speech Worker, MQTT TLS, WSS, repeated chats & physical exams | **Physical Field** (`31.07 min` continuous soak) | **PASS** | `31.07 min`, `0` unexpected restarts (`Backend`/`Speech`), `0` `COM5` offline ticks, `0` `COM13` WSS down ticks, `COM5 maxPulseGapMs = 23–24 ms`, `COM13 heap` delta `-28 B`, `GPU VRAM` flat at `1525 MiB`. Auto-recovered from 1 host network blink (`WinError 10051`). |
| **10. Engineering Quality Gate** | Prioritized defects, root-cause fixes, regression tests, Clean Architecture check, full 13-suite regression + 3/3 CI | **Automated + CI** | **PASS** | Fixed 1 P0 + 1 P1 + 2 P2 issues with permanent regression tests; `Clean Architecture` pass; all 13 regression suites pass. |

---

## 2. Prioritized Issues Found & Root-Cause Fixes

| ID | Severity | Area | Root Cause | Fix Applied | Regression Test Added |
|---|---|---|---|---|---|
| **P28-01** | **P0** | System Startup (`Launch-Yaraani.bat` / `yaraani_dual_esp32_orchestrator.ps1`) | `Start-Process powershell.exe -ArgumentList @('-Command', '& "D:\IoT Project\..."')` stripped embedded double quotes on Windows PowerShell 5.1, breaking Backend launch on paths containing spaces (including the project's own `D:\IoT Project\MediCareAI`!). | Switched Backend launch to UTF-16LE Base64 `-EncodedCommand` with single-quoted escaped paths (`$encodedBackendCmd`), plus symmetric `$env:MEDICARE_ADMIN_PASSWORD` support and `YARAANI_NONINTERACTIVE` pause guard in `Launch-Yaraani.bat`. | `verify_launcher_contracts()` in `scripts/p27_dual_esp32_smoke.py` + live cold-start (`41 s`, `exit=0`) and reuse verification. |
| **P28-02** | **P1** | Historical Exam Recall (`ConversationMemoryUseCases.cs`) | When asking `"كم كان وزني في آخر فحص مسجل؟"` without passing `sessionId`, `SelectHistoricalContext()` searched only `VoiceConversationSummary` records and missed newer UI/guided completed exams (e.g. the live `59.55 kg` 4/4 exam) that had no linked voice summary, causing Groq to report no weight recorded. | Extended `SelectHistoricalContext()` with `TryBuildAuthoritativeExamSnippet()` when `asksExamHistory` is true: scans up to 15 newest owner-scoped completed exams (`includeUnownedLegacy: false`), prefers matching requested metric (`weight`/`temp`/`pulse`), marks `IsLiveCurrent = false`, and prepends only if not already linked. | `TestP28AuthoritativeExamRecallWithoutLinkedSummary()` in `tests/MediCareAI.Tests/Program.cs` (reproduces 59.55 kg recall, verifies 0 cross-user leak for Bob, and 0 injection on unrelated queries). |
| **P28-03** | **P2** | Launcher Readiness Check (`yaraani_dual_esp32_orchestrator.ps1`) | Step 11 broke out of its polling loop as soon as `ESP32 #2` sent its first HTTP heartbeat (`connectionStatus=online`), before `/ws/device-audio` WSS handshake finished (`WSS=False`). | Required BOTH `audioNodeSocketConnected` (`WSS=True`) and `online` heartbeat in Step 11 readiness polling. | `verify_launcher_contracts()` in `scripts/p27_dual_esp32_smoke.py` + live Step 11 verification (`WSS=True`). |
| **P28-04** | **P2** | Launcher Wiring Review (`yaraani_dual_esp32_orchestrator.ps1`) | Step 4 hardware safety table omitted `GPIO 18` Dual Parallel LEDs added in P27-B08. | Added `Audio LEDs: GPIO18 (25kHz PWM, dual parallel w/ individual resistors)` to Step 4 table. | `verify_launcher_contracts()` in `scripts/p27_dual_esp32_smoke.py`. |

---

## 3. Live Performance & Acoustic Measurements

### 3.1 Real End-to-End Voice Latency (`User Speech End → First Audio on COM13`)
- **Live `Faster-Whisper` STT (`cuda`, `int8_float16`):** `1,382 ms`
- **Live `Groq` LLM (`openai/gpt-oss-20b`):** `630 ms` (multi-turn range across P28: `308–731 ms`; deterministic emergency override: **`25 ms`** with 0 Groq calls)
- **Live `SILMA` TTS (`NFE = 12`, `fp16-vram-ref`) → `COM13` WSS TTFA:** `2,563 ms` (short reply TTFA: `1,396 ms`; allowlisted static RAM cache: `52 ms`)
- **Total Speech-End-to-First-Audio on Physical `COM13` Speaker:** **`4,575 ms` (`4.58 s`)**

### 3.2 Live `Faster-Whisper` Acoustic Robustness Matrix (Yemeni Utterance: `"أشتي أقيس حرارتي والوزن الآن يا يرعاني."`)
| Acoustic Condition | Wall STT Latency | Live Transcript | Assessment |
|---|---:|---|---|
| Normal (`0 dB`) | `1,259.8 ms` | `أشتي أقيس حرارتي والوزن الآن يا يرعاني.` | Exact match |
| Quiet (`-18 dB`) | `1,206.8 ms` | `أشتي أقيس حرارتي والوزن الآن يا يرعاني.` | Exact match |
| Fast (`1.25x` tempo) | `1,222.5 ms` | `أشتي أقص حرارتي والوزن الآن يا يرعاني.` | Minor verb truncation (`أقص`), intent preserved |
| Ambient Room Noise (`+10 dB SNR`) | `1,220.4 ms` | `أشتي أقيس حرارتي والوزن الآن يا يرعاني.` | Exact match |

### 3.3 Real Physical 4/4 Full Examination (`COM5` + `IF_B2A` + `COM13`)
- **Session ID:** `7c946c7a-d5ef-49b1-ae50-cf116cf6e67e` (`scope = full`, `completionStatus = complete`, `stabilityStatus = confirmed_stable`, `77` readings, `missingFields = []`)
- **Surface Temperature (`MLX90614` + `HW-511` hand detection):** `32.6 °C`
- **Heart Rate (`MAX30100`):** `66 bpm` (`maxPulseGapMs = 23–24 ms` throughout BLE scan & reconnect!)
- **Oxygen Saturation (`MAX30100`):** `94%`
- **Weight (`IF_B2A` BLE Scale, `kg`-only):** **`59.55 kg`** vs. owner-observed scale LCD **`59.55 kg`** (**`0.00 kg` discrepancy**)
- **Report & Voice Narration:** Retrieved cleanly via `GET /api/v1/health-records/exams/7c946c7a-d5ef-49b1-ae50-cf116cf6e67e/report` (`HTTP 200`), narrated live on `COM13` (`delivered = True`), and recalled accurately by live `Groq`.

---

## 4. Continuous >=30-Minute Stability Soak Telemetry (`COM5` + `COM13` + Backend + Speech Worker)

Conducted live from `2026-12-29T19:20:58Z` to `2026-12-29T19:52:02Z` (**`31.07 minutes`**, `46` telemetry samples) while actively running multi-turn `Groq` conversations, live `Faster-Whisper` + `SILMA` → `COM13` speaking, mid-speech cancellation, real Edge Desktop/Mobile browser checks, BLE scale wake/disconnect/reconnect cycles, and the full 4/4 physical examination:

| Metric | Start | Min | Max | End | Verdict |
|---|---:|---:|---:|---:|---|
| **Duration** | `19:20:58Z` | — | — | `19:52:02Z` (`31.07 min`) | **PASS (`>= 30 min`)** |
| **Backend Unexpected Restarts** | `0` | — | — | **`0`** | **PASS** |
| **Speech Worker Unexpected Restarts** | `0` | — | — | **`0`** | **PASS** |
| **`COM5` Offline Ticks** | `0` | — | — | **`0`** | **PASS** |
| **`COM13` WSS Down Ticks** | `0` | — | — | **`0`** | **PASS** |
| **Backend Working Set (`MB`)** | `101.9` | `95.5` | `153.1` | `147.4` | Bounded & plateaued (~`145–147 MB`) |
| **Speech Worker Working Set (`MB`)** | `2536.0` | `1959.8` | `2536.0` | `1966.9` | Stable (GPU VRAM flat at `1525 MiB`) |
| **`COM5` Free Heap (`B`)** | `76,360` | `62,308` | `76,460` | `74,268` | Healthy, zero leak across BLE/exam cycles |
| **`COM5` `maxPulseGapMs`** | `23 ms` | `23 ms` | `24 ms` | `24 ms` | Rock-solid `MAX30100` timing |
| **`COM13` Free Heap (`B`)** | `121,308` | `119,584` | `121,308` | `121,280` | `-28 B` net delta over 31 min — zero leak |
| **Transient Host Network Blink** | — | — | `1` (`19:29:44Z`, `WinError 10051`) | Recovered automatically | Proved live auto-recovery with `0` service restarts |

---

## 5. Honest Hybrid Audio & Product Boundaries

1. **No False Full-Duplex Claim:** Yaraani operates in verified **Hybrid Audio** half-duplex mode (phone/laptop browser microphone over WSS + physical `COM13` `LM386` robot speaker). Browser microphone listening is automatically suspended during active examination measurements and while the robot is speaking, with explicit interruption/cancel (`audio_stop`) and echo-guard protection. True hardware Full-Duplex Acoustic Echo Cancellation (AEC) on the ESP32 is **not** claimed.
2. **Excluded Hardware:** `MAX4466` on `GPIO 34` remains excluded pending hardware replacement/re-conditioning; `COM13` speaker remains capped at `MAX_DAC = 16` (`bench_limited`).
3. **Physical Sensor Placement Requirements:** Surface temperature requires the hand/palm `2–4 cm` in front of both `HW-511` and `MLX90614` (`objectDetected = true`); `IF_B2A` anti-stale protection requires a fresh step-on cycle after BLE reconnection so stale cached weights are never accepted.
4. **Educational Prototype Disclaimer:** Readings are experimental and non-diagnostic; emergency symptoms always bypass LLM inference deterministically (`25 ms`) and direct users to emergency medical services.

---

## 6. Automated Regression Verification Summary

- `dotnet build MediCareAI.slnx -c Release`: **0 warnings, 0 errors**.
- `tests/MediCareAI.Tests`: **13/13 PASS** (including new P28 authoritative exam recall & isolation test).
- `scripts/check_architecture.py`: **PASS** (Clean Architecture boundaries intact).
- `tests/wwwroot/wwwroot.test.mjs`: **71/71 PASS**.
- `tests/wwwroot/p27_b09_eval.mjs --strict`: **71/71 PASS (`100%`)**.
- Backend & Fault-Recovery Smoke Suites (**9/9 PASS**): `p18_speech_quality_smoke.py`, `p20_validation_smoke.py`, `p23_health_records_smoke.py`, `p24_companion_acceptance_smoke.py`, `p25_reminders_followup_smoke.py`, `p26_reliability_capacity_smoke.py`, `p27_ble_scale_smoke.py`, `p27_dual_esp32_smoke.py` (with P28 launcher contract guards), `groq_mock_smoke.py`.
