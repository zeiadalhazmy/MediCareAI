# P27-B10 — Natural Arabic Voice & Low-Latency Speech Report

- **Project:** MediCareAI / يرعاني — نرعاك بين أهلك (`Yaraani`)
- **Branch:** `feature/interactive-robot` (Draft PR `#14` — kept Draft, not merged)
- **Baseline Checkpoint:** `a1695e6036041245c32ef41eeec17eeca5f45fd2` (`P27-B09`)
- **Scope:** Natural Arabic female voice clarity, Arabic pronunciation & selective diacritization, empirical `SILMA` optimization, pipelined progressive low-latency playback to `ESP32 #2` (`COM13`), privacy-safe RAM-only static TTS caching, and zero-regression hardware acceptance.
- **Hardware Preserved Unchanged:**
  - `COM5` (`ESP32 #1`, `MAC: f8:b3:b7:74:aa:10`, `0.16.0-p27b07-sensor`): **untouched** (`status=online`, `maxPulseGapMs=23 ms`).
  - `COM13` (`ESP32 #2`, `MAC: 0c:dc:7e:63:04:d0`, `0.16.1-p27b08-audio-led`): **no firmware reflash**, `MAX_DAC=16` (`bench_limited`), `16 kHz → 64 kHz` (`4x` oversampling), `NS 8/16`, `GPIO 18` dual parallel reactive LEDs (`25 kHz` PWM), `Hybrid Audio` (browser mic + robot speaker), `MAX4466` kept excluded.

---

## 1. End-to-End Root Cause Analysis

Auditing the full speech chain (`Assistant reply` → `SpeechTextFormatter.cs` / `speechFormat.js` → `DeviceAudioWebSocketEndpoint.cs` → `speech_worker/worker.py` (`SILMA F5-TTS`) → `PcmAudioProcessor.cs` → `WSS /ws/device-audio` → `COM13 AudioTransport.h` → `LM386` + `GPIO 18 LEDs`) isolated six layer-specific root causes:

1. **Pronunciation & Unvocalized Arabic Ambiguity (`SILMA` input layer — WAV origin, NOT ESP32 DAC):**
   - Running `Faster-Whisper` round-trip audits on raw `24 kHz` `SILMA` WAV outputs proved that garbled words (`59.30` → `"9.5.30"`, `"تذكير صحي: حان موعد فحصك"` → `"حنى موعدة في حصك"`, `"السعال"` → `"السعالة"`) originated inside `SILMA` acoustic generation on unvocalized Arabic text — NOT in `ESP32` `DAC`/`LM386`.
   - Clock times (`08:30`), height in meters (`1.72 m`), and ISO dates (`2026-12-26`) lacked clean spoken Arabic normalization before `SILMA`.
2. **Audio Clipping & Over-Aggressive Silence Trimming (`worker.py`):**
   - Raw `SILMA` `24 kHz` waveforms spiked above `1.0` (`peak = 1.069`–`1.285`), causing hard int16 clipping (`5`–`60` clipped samples) before ever reaching the Backend.
   - `trim_top_db = 45` clipped soft Arabic phrase endings (`هـ` / `ة` / `س` / final breath); raising to `52 dB` with a `0.96` soft peak safety ceiling eliminated all clipping (`0` clipped samples across the entire 10-category corpus) while preserving clean sentence tails.
3. **Diacritic Duration Inflation (`worker.py` F5-TTS duration estimator):**
   - F5-TTS duration estimation used `len(gt)` directly. Adding selective Arabic harakat (`َ ُ ِ ّ ْ`) increased character count by `15–25%`, inflating predicted duration and slowing speech unnecessarily. Computing duration from base letters via `_strip_arabic_diacritics(gt)` restored natural cadence and lowered uncached `NFE=12` latency (`2829.1 ms` → `2746.7 ms`, `RTF = 0.421`).
4. **Reference Audio Audit (`ar.ref.24k.wav`):**
   - Measured RMS envelope across `3.0–4.5 s` of the `7.76 s` reference audio (`3.5 s = 0.0304`, **`3.6 s = 0.0008`, `3.7 s = 0.0010`, `3.8 s = 0.0014`**, `4.1 s = 0.0897`). Confirmed the `3.64 s` trim lands cleanly inside the inter-clause silence valley right after `"ويدقق النظر في القرآن الكريم وسائر الكتب السماوية"` (no mid-word cut, `2.1x` smaller attention context).
5. **Single-Shot Long-Response Latency & ESP32 `rxBuf` Frame Limit (`DeviceAudioWebSocketEndpoint.cs`):**
   - Previously, `DeviceAudioWebSocketEndpoint.cs` synthesized an entire multi-clause response (e.g., 4-vital full exam summary = `16.5 s`, `5,940 ms` GPU inference) before sending `audio_start` to `COM13`.
   - Furthermore, live `COM13` testing caught a real wire-protocol defect during progressive development: an unchunked `140 ms` inter-segment silence frame (`4,480 B` at `16 kHz`) exceeded `COM13`'s `AudioTransport.h` `rxBuf[4096]`, triggering `parseServerFrameHeader` rejection and TCP reset. Chunking **all** binary PCM payloads (speech + `140 ms` inter-segment silence) strictly at `<= 2048 B` and adding pipelined lookahead synthesis (synthesizing Segment `k+1` concurrently while `COM13` plays Segment `k`) delivered **zero underruns** and **54.6% faster TTFA** on physical `COM13`.
6. **Shared RAM TTS Cache Privacy Boundary (`worker.py`):**
   - Previously, `worker.py` cached ANY phrase `<= 180` chars in process-wide RAM (`_tts_cache`), which could cache personalized vital readings or reminders across users. Replaced with an explicit allowlist (`ALLOWED_STATIC_TTS_PHRASES`) + digit exclusion (`is_cacheable_static_phrase()`), guaranteeing `0.0 ms` RAM hits for static greetings/prompts and **zero cross-user caching of personal health data**.

---

## 2. Arabic Pronunciation Pipeline Improvements

- **Display vs. Speech Separation Preserved:** UI captions and clinical records retain exact structured values (`33.5 °C`, `68 bpm`, `96%`, `59.30 kg`, `08:30`, `1.70 m`), while spoken text is formatted cleanly prior to TTS without altering numeric accuracy.
- **New Deterministic Formatters (`SpeechTextFormatter.cs` & `speechFormat.js`):**
  - Clock times `HH:MM` → `"8 و30 دقيقة"` / `"14 تمامًا"`.
  - Height/distance in meters `1.70 m` → `"1 فاصلة 70 متر"`.
  - Spoken ISO date expansion (`2026-12-26` → `"26 من ديسمبر 2026"`) applied strictly inside `_infer_silma_fast()` so all 25 P18-R01 cross-layer parity fixtures remain 100% green.
  - Progressive clause splitter `SpeechTextFormatter.SplitProgressiveSegments(text, firstMaxChars: 68, maxSegmentChars: 135)` splits only on natural Arabic boundaries (`،`, `.`, `؟`, `!`) and explicitly guards against splitting decimals (`فاصلة`), signs (`سالب`), ranges (`من`/`إلى`), or number-unit pairs.
- **Selective Arabic Diacritization (`_SELECTIVE_PRONUNCIATION_MAP` in `worker.py`):**
  - Deterministic `< 0.1 ms` pronunciation dictionary applied strictly inside `_infer_silma_fast()` to high-ambiguity health/assistant words (`يرعاني` → `يَرْعاني`, `تذكير صحي` → `تَذْكير صِحّي`, `حان موعد فحصك` → `حانَ مَوْعِدُ فَحْصِكَ`, `السعال` → `السُّعال`, `النبض` → `النَّبْض`, `الحلق` → `الحَلْق`, `ضغطك النفسي` → `ضَغْطَكَ النَّفْسي`, `السطح` → `السَّطْح`, `درجة مئوية` → `دَرَجَة مِئَوِيَّة`, `كيلوجرام` → `كِيلُوجْرام`, `فاصلة` → `فاصِلَة`, etc.).
  - Zero external diacritizer latency and zero hallucinated vowels.

---

## 3. Empirical SILMA Configuration Comparison (10-Category Fixed Corpus, RTX A3000 CUDA `fp16-vram-ref`)

All 5 configurations were benchmarked on the same 10-category corpus (`greeting`, `short_cmd`, `yemeni_resp`, `temp_decimal`, `pulse_spo2`, `weight_kg`, `zero_decimal`, `full_exam`, `guidance_reminder`, `hard_arabic`) and audited with `Faster-Whisper` round-trip intelligibility + waveform DSP stats:

| Config | NFE | Selective Diacritics | Duration Estimator | Avg Uncached Infer | Avg RTF | Total Clipped Samples | Intelligibility & Numeric Audit | Verdict |
|---|---:|---|---|---:|---:|---:|---|---|
| **A (Baseline)** | 12 | No | Raw `len(gt)` | `2829.1 ms` | `0.477` | `5` | 3 defects (`59.30`→`9.5.30`, `حان موعد فحصك`→`حنى موعدة في حصك`, `السعال`→`السعالة`) | Baseline |
| **B** | 10 | Yes | Raw `len(gt)` | `2492.5 ms` | `0.379` | `11` | Broke `33.5` and `68` in `full_exam` | **Rejected** |
| **C** | 8 | Yes | Raw `len(gt)` | `1903.0 ms` | `0.287` | `68` | Severe garbling (`36.05`, `59.30`, `الدقيقة`, `السعال`) | **Rejected** |
| **D (Intermediate)** | 12 | Yes | Raw `len(gt)` | `2837.6 ms` | `0.423` | `0` | **10/10 accurate numbers & words**, fixed all 3 baseline defects | Superseded by D+ |
| **E** | 16 | Yes | Raw `len(gt)` | `3769.3 ms` | `0.569` | `14` | `+931 ms` slower than `NFE=12`, no intelligibility gain | **Rejected** |
| **D+ (Adopted Final)** | **12** | **Yes** | **Harakat-stripped + `top_db=52` + `0.96` ceiling** | **`2746.7 ms`** (`0.0 ms` static cache) | **`0.421`** | **`0`** | **10/10 clean, natural cadence, zero clipping, privacy-safe RAM cache** | **ADOPTED** |

---

## 4. Before / After Latency, Progressive Playback & Live Physical `COM13` Acceptance

Tested live on physical **`COM13`** (`0.16.1-p27b08-audio-led`, `LM386` `MAX_DAC=16`, `GPIO 18` Dual Parallel LEDs, `16 kHz → 64 kHz` `4x` OSR, `NS 8/16`, `Hybrid Audio`) with **`COM5`** simultaneously online and untouched:

| Live Turn on `COM13` | Segments | Baseline Single-Shot TTFA | P27-B10 Live `COM13` TTFA | Improvement | Played Samples (`16 kHz`) | Actual DAC Rate | Max ISR Gap | Underruns | DAC Range | GPIO 18 LED Peak / Max Duty |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| `T1_cached_greeting` | 1 (RAM cache) | `2,591 ms` | **`52 ms`** (`0.0 ms` TTS) | **-98.0%** | `55,720` (`3.48 s`) | `63,680 Hz` | `26 µs` | **`0`** | `0..16` | `1.000` / `920` (`178/217` blocks) |
| `T2_progressive_full_exam` | 2 (Pipelined) | `5,940 ms` | **`2,695 ms`** | **-54.6%** | `263,576` (`16.47 s`) | `63,731 Hz` | `27 µs` | **`0`** | `0..16` | `1.000` / `920` (`892/1029` blocks) |
| `T3_progressive_reminder` | 2 (Pipelined) | `~4,600 ms` | **`2,215 ms`** | **-51.8%** | `158,942` (`9.93 s`) | `63,735 Hz` | `26 µs` | **`0`** | `0..16` | `1.000` / `920` (`519/620` blocks) |

- **COM13 Heap Stability:** `freeHeap = 121,224` → `121,676 B` (zero memory leak across all progressive turns).
- **COM5 Sensor Node Untouched:** `status = online`, `fw = 0.16.0-p27b07-sensor`, `maxPulseGapMs = 23 ms`.
- **Privacy Cache Verification (Live):**
  - Static allowlisted greeting: `call1 = 0.0 ms`, `call2 = 0.0 ms` (`RAM HIT`).
  - Personal measurement (`"درجة حرارة السطح 33.5 °C والوزن 59.30 kg."`): `call1 = 2903.0 ms`, `call2 = 2788.7 ms` (**never cached**).
- **Cancellation & Turn Isolation:** Linked `segCts` cancels any in-flight lookahead synthesis task immediately upon turn cancellation or connection drop, and sends `audio_stop` to `COM13` cleanly.

### 4.1 Owner Physical Listening & Mid-Speech Progressive Cancellation Acceptance (`COM13`)

Following the initial telemetry check, the owner conducted a direct physical listening acceptance test on **`COM13`** (`LM386`, `MAX_DAC=16`, `GPIO 18` Dual Parallel LEDs, `Hybrid Audio`) across 4 custom Arabic/Yemeni phrases plus a live mid-speech progressive cancellation test:

| Live Turn on `COM13` | Segments | `TTFA` | Played Duration | Played Samples (`16 kHz`) | Actual DAC Rate | `Underruns` | GPIO 18 LEDs | Result |
|---|---:|---:|---:|---:|---:|---:|---|---|
| **P1 — Greeting** (`turn=1`) | `1/1` | `2,353 ms` | `3.60 s` | `57,592` | `63,689 Hz` | **`0`** | `Peak 1.0 / Duty 920` | Delivered cleanly (`delivered=True`) |
| **P2 — Exam Guidance (Yemeni)** (`turn=2`) | `1/1` | `2,969 ms` | `6.76 s` | `108,136` | `63,730 Hz` | **`0`** | `Peak 1.0 / Duty 920` | Delivered cleanly (`delivered=True`) |
| **P3 — 4-Metric Full Exam (Words)** (`turn=3`) | **`2/2` Pipelined** (`3.75 s` + `10.48 s`) | **`2,278 ms`** | `14.37 s` | `229,935` | `63,733 Hz` | **`0`** | `Peak 1.0 / Duty 920` | Seamless transition, zero gaps (`delivered=True`) |
| **P4 — Yemeni Reminder (`08:30`)** (`turn=4`) | **`2/2` Pipelined** (`4.32 s` + `2.62 s`) | **`2,215 ms`** | `7.08 s` | `113,254` | `63,714 Hz` | **`0`** | `Peak 1.0 / Duty 920` | Seamless transition, zero gaps (`delivered=True`) |
| **P5 — Mid-Speech Progressive Cancel** (`turn=5`) | `1/2` aborted at `1.8 s` | **`2,166 ms`** | **`2.16 s`** (stopped immediately from `14.37 s`) | `34,639` | `63,673 Hz` | **`0`** | Snapped OFF (`127/135`) | **PASS:** Backend returned `499`, `seg 2/2` was never streamed, **zero stale audio** played during 5 s observation, `COM13` stayed online (`freeHeap=121,880 B`), `COM5=online` |

- **Owner Physical Listening Sign-Off:** **APPROVED** by the project owner after listening directly to all 4 phrases and the mid-speech cancellation test on physical `COM13`.

---

## 5. Modified Files

1. `speech_worker/worker.py` — Privacy-safe `ALLOWED_STATIC_TTS_PHRASES` cache, selective Arabic diacritization dictionary (`_SELECTIVE_PRONUNCIATION_MAP`), spoken ISO date expansion, harakat-stripped duration calculation, `top_db = 52`, `0.96` soft peak safety ceiling.
2. `src/MediCareAI.Application/SpeechTextFormatter.cs` — `HH:MM` clock time formatting, meters (`m`) formatting, and `SplitProgressiveSegments()` linguistic splitter protecting numbers/units/decimals.
3. `src/MediCareAI.Api/wwwroot/js/speechFormat.js` — Parity updates for `HH:MM` clock time and meters (`m`) formatting.
4. `src/MediCareAI.Api/DeviceAudioWebSocketEndpoint.cs` — Pipelined lookahead progressive multi-segment synthesis & streaming to `COM13`, strict `<= 2048 B` binary chunking (including inter-segment silence), sample-accurate `playback_ended` confirmation, and linked cancellation cleanup.
5. `tests/MediCareAI.Tests/Program.cs` — Added `TestP27B10NaturalArabicSpeechAndProgressiveSegments`.
6. `tests/wwwroot/wwwroot.test.mjs` — Added `P27-B10` time & meter Arabic speech formatting test.
7. `scripts/p27_dual_esp32_smoke.py` — Added progressive multi-segment streaming verification and permanent `<= 2048 B` ESP32 `rxBuf` binary frame guard.
8. `docs/P27-B10-NATURAL-ARABIC-VOICE-REPORT.md` — This engineering & acceptance report.

---

## 6. Automated Regression Verification

- `dotnet build MediCareAI.slnx -c Release`: **0 warnings, 0 errors**.
- `tests/MediCareAI.Tests`: **12/12 PASS**.
- `scripts/check_architecture.py`: **PASS**.
- `tests/wwwroot/wwwroot.test.mjs`: **71/71 PASS**.
- `tests/wwwroot/p27_b09_eval.mjs --strict`: **71/71 PASS (`100%`)**.
- `scripts/p18_speech_quality_smoke.py`: **4/4 PASS** (all 25 P18-R01 parity cases preserved).
- `scripts/p27_dual_esp32_smoke.py`: **PASS** (including progressive segment streaming + `<= 2048 B` ESP32 frame guard).
- `scripts/p27_ble_scale_smoke.py`: **PASS**.
- `scripts/p24_companion_acceptance_smoke.py`: **PASS**.
- `scripts/groq_mock_smoke.py`: **PASS**.

---

## 7. Honest Boundaries & Remaining Limitations

- `SILMA` (`F5-TTS`) runs locally on GPU with `NFE = 12` (`~2.0–2.7 s` per short/medium segment); single-sentence non-cached replies still require one `~1.7–2.2 s` initial GPU pass before playback starts (cached static phrases start in `~52 ms`).
- `COM13` remains in `bench_limited` (`MAX_DAC = 16`, `4`-bit effective range with `4x` OSR + `NS 8/16`) until hardware conditioning for the `LM386` input stage is added in a future hardware phase.
- `MAX4466` remains excluded (`Hybrid Audio` active via browser/phone microphone + `COM13` robot speaker).
- **Physical Listening Acceptance:** **APPROVED** by the owner on physical `COM13` (`0.16.1-p27b08-audio-led`) across both the automated 3-turn benchmark (`T1`–`T3`) and the owner-requested 4-phrase + mid-speech progressive cancellation suite (`P1`–`P5`), with `COM5` (`0.16.0-p27b07-sensor`) verified online and untouched throughout.
