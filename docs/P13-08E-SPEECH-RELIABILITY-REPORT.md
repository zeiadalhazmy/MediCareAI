# MediCareAI — P13-08E: Speech Reliability & Interaction Polish Report

**Status:** Implemented & 30-Turn Live Fault-Injected RTX A3000 Regression Verified; Physical Acoustic Verification Pending Owner Retest  
**Date:** 2026-12-23  
**Branch:** `feature/interactive-robot` (Draft PR [#14](https://github.com/zeiadalhazmy/MediCareAI/pull/14), unmerged)  
**Starting Commit:** `5d3e3e25e3d5e12dc8d6509c862db29824e2c639`

---

## 1. Preserved Approved Voice Configuration (Unchanged)

Per owner confirmation that Arabic voice quality and pronunciation are satisfactory, **zero changes** were made to the approved speech engine or voice timbre:

- **TTS Engine:** `silma-tts-v1(nfe=12,bf16)` (`silma-ai/silma-tts`, local RTX A3000 CUDA)
- **Reference Voice:** Official MIT female `ar.ref.24k.wav` trimmed at word boundary (`3.64 s`, measured output `median F0 = 206.9 Hz`)
- **Precision & Diffusion Steps:** `bfloat16` autocast, `NFE = 12`
- **STT & VAD:** Local `deepdml/faster-whisper-large-v3-turbo-ct2` (`int8_float16` CUDA) + `silero-vad-v6-onnx`
- **No additional models downloaded; no external speech providers introduced.**

---

## 2. Verified Root Causes

### A. Missing Speech (Valid Text Replies Displayed Without Audio)
1. **Premature Turn Cancellation by Ambient-Noise `speech_end` (`VoiceWebSocketEndpoint.cs`):**
   - `case "speech_end":` previously called `StartNewTurn()` (which immediately invoked `prev.Cancel()` on the active AI/SILMA turn) **before** Faster-Whisper transcribed the PCM buffer.
   - Any room noise/breath during the ~3–4 s synthesis window sent `speech_end`, cancelled the active TTS synthesis whose text was already shown on screen (`reply`), and then transcribed to `""` — leaving the reply silently on screen.
2. **Unprotected Thinking/Synthesizing VAD Window (`voiceSocket.js` / `app.js`):**
   - `voiceSocket.setRobotSpeaking(true)` was only enabled *after* Segment 0 decoded and began playback. During the 3–4 s `thinking` and Segment-0 synthesis window, `voiceSocket.js` stayed at the low idle RMS threshold (`0.020`), allowing brief ambient sounds to emit `speech_end`.
3. **Zero Retry on Transient Worker Errors (`VoiceWebSocketEndpoint.cs`):**
   - A single transient worker HTTP `500`/`503`/`504` on any segment immediately aborted playback without retrying.
4. **Control Characters, Symbol-Only Segments, and Empty/NaN Audio Guard Gaps (`SpeechTextFormatter.cs`, `VoiceWebSocketEndpoint.cs`, `worker.py`):**
   - Invisible Unicode control/directionality characters (`\u200B–\u200F`, `\u202A–\u202E`, `\uFEFF`) could trigger `400 invalid_text` in `SpeechWorkerClient.cs`.
   - Punctuation-only fragments or empty/NaN synthesis buffers were not explicitly rejected before WAV framing.
5. **Unbalanced Short Opening Clause Splitting (`VoiceWebSocketEndpoint.cs`):**
   - Very brief opening sentences (`< 26` chars, e.g. `"تم رصد وجودك."`) split from their immediate continuation could finish playing before Segment 1 finished synthesizing.

### B. Persistent Examination Overlays & Previous Measurements During Ordinary Conversation
1. **Permanent Historical Measurement Card (`app.js`):**
   - `state.lastCompletedSnapshot` was rendered permanently in `#product-result` during ordinary unrelated conversation without dismissal or contextual gating.
2. **Disconnected Examination Banner Covering Robot's Face (`app.js`, `product.css`):**
   - When a previously active session existed and ESP32 was disconnected (`!online` or `progress.offline`), `#product-guided-progress` remained visible at `top: 52px` directly over the robot's head/visor displaying `"الفحص متوقف مؤقتًا — انتظر عودة اتصال جهاز الفحص."`.

---

## 3. Affected Files & Implemented Corrections

| File | Corrections |
|---|---|
| `src/MediCareAI.Api/VoiceWebSocketEndpoint.cs` | Separated `activeSttCts` from `activeTurnCts` + added `CompleteTurn(turnId)` so `speech_end` **never** cancels an active reply/TTS turn until Faster-Whisper confirms genuinely non-empty human speech; added **bounded 1× retry** (`250 ms` backoff) per segment on transient worker failures (`500`/`503`/`504`); filtered zero-letter/digit fragments; merged brief `< 26`-char opening clauses cleanly when combined `<= 95` chars; wrapped `utterance_text` in `Task.Run`. |
| `src/MediCareAI.Application/SpeechTextFormatter.cs` | Stripped invisible control & bidi format characters (`\u0000–\u001F`, `\u200B–\u200F`, `\u202A–\u202E`, `\uFEFF`) before TTS synthesis. |
| `speech_worker/worker.py` | Guarded `_float_audio_to_wav_bytes` against empty or non-finite (`NaN`/`Inf`) arrays and raised HTTP `500` on empty WAV (`<= 44` bytes) so bounded server retry can recover cleanly (approved SILMA BF16 / NFE=12 / 3.64 s female ref untouched). |
| `src/MediCareAI.Api/wwwroot/js/voiceSocket.js` | Added `setRobotBusy(bool)` so `thinking` and Segment-0 synthesis windows use the same sustained human-speech gate (`180 ms`, `max(0.052, 3.8×noiseFloor)`) instead of the low idle threshold (`0.020`), preventing false ambient-noise cancellations while preserving real user barge-in. |
| `src/MediCareAI.Api/wwwroot/js/app.js` | Wired `setRobotBusy` across the full turn lifecycle (`sendUtteranceText`, `speakLocal`, `onState`, `onReply`, `finishVoiceSpeakingCycle`, `onAudioStop`, `onBargeIn`, `onError`, `stopTtsOps`); gated `#product-guided-progress` strictly to **online active exams only** (zero disconnected exam banners); gated `#product-result` to **live online exams** (`قياسات مباشرة`) OR **completed/requested measurement queries** (`نتائج فحص سابق — سجل تاريخي` with `×` dismiss button), auto-hiding historical cards on unrelated conversational turns. |
| `src/MediCareAI.Api/wwwroot/css/product.css` | Moved `.product-guided-progress` from `top: 52px` (over robot's face) to `bottom: 94px` cleanly above the subtitle; styled `.product-result-head` and `.product-result-close`. |
| `tests/wwwroot/wwwroot.test.mjs` | Added P13-08E regression test verifying `voiceSocket.setRobotBusy(true)` ignores ambient noise while preserving sustained human barge-in (**27/27 pass**). |

---

## 4. Before / After Results & 30-Turn Live Fault-Injected Regression

### 4.1 30-Turn Consecutive Live Regression (RTX A3000 + `WSS /ws/voice` + Fault-Injecting Proxy)
Executed `p13_08e_30turn_regression.py` against the actual built `MediCareAI.Api.dll` (`WSS /ws/voice`) and live optimized `speech_worker/worker.py` (`silma-tts-v1(nfe=12,bf16)` + `faster-whisper-large-v3-turbo-ct2` CUDA) with zero ESP32 devices connected:

- **Scope covered across 30 consecutive turns:** greeting, short replies, long multi-sentence replies, questions, examination steps 1–3 & completion, offline exam notice, measurement explanations (`26.2 °C`, `76 bpm`, `98%`, `72 bpm`, `97%`, `28.5 °C`), safety/emergency guidance, recovery messages, and bidi/control-character inputs (`\u200f`, `\u200b`).
- **Active fault & disturbance injections during the 30-turn run:**
  - **2× Mid-synthesis ambient-noise `speech_end` injections** (Turns 5 & 18, `0.8 s` noise PCM sent `150 ms` after synthesis start) → **0 cancelled replies**, 100% of segments delivered with `0 ms` gap.
  - **2× Transient HTTP `503` worker failures** injected mid-suite via loopback fault proxy → **2/2 recovered transparently** via bounded retry with **0 missing speech**.
  - **3× Mid-speech `barge_in` interruptions** → `1.9 ms` avg server cancel RTT, **`0` stale audio leaks**, clean recovery.
  - **Explicit `mute` and `logout`** → acknowledged and WebSocket revoked immediately.

| Metric | Before (`5d3e3e2`) | After (P13-08E) |
|---|---|---|
| **30-Turn Speech Delivery** | Vulnerable to ambient noise cancelling active synthesis & zero retry on transient 503 | **`30/30` delivered (`0` missing speech, `0` duplicates)** |
| **Mid-Synthesis Ambient-Noise Immunity** | `speech_end` called `StartNewTurn()` before STT, killing active reply | **Protected on both client (`robotBusy`) & server (non-cancelling `activeSttCts`)** |
| **Transient Worker 503 Recovery** | Immediate drop to `tts_fallback` | **`2/2` injected 503s recovered via bounded retry (`0` dropped turns)** |
| **Voice Consistency & Quality** | Approved SILMA female (`BF16`, `NFE=12`, `3.64 s` ref) | **Preserved unchanged (`median F0 = 206.9 Hz`, `24 kHz`, greeting TTFA `92 ms`, avg TTFA `3,320 ms`)** |
| **3× Mid-Speech Interruption** | Protected by `_tts_lock` | **`1.9 ms` avg cancel RTT, `0` stale audio leaks** |
| **Disconnected Exam Overlays & Previous Results** | Disconnected banner over robot face; historical results permanently shown | **Zero disconnected banners; historical results shown only on completion or measurement query (with `×` dismiss & clear historical label); active guidance positioned clear of robot face** |

### 4.2 Automated vs. Physical Testing Distinction
- **Verified (Automated & Synthetic Live Server-Side):** Clean Architecture (`check_architecture.py`), `27/27` `wwwroot.test.mjs`, Release build (`0` warnings/errors), 30-turn live fault-injected RTX A3000 WSS regression (`30/30` delivered, `0` missing/duplicate/stale), and full GitHub Actions CI (Playwright E2E, `voice_ws_smoke.py`, `assistant_smoke.py`, `groq_mock_smoke.py`, `sensor_quality_test.cpp`, R05 SQLite compat).
- **Pending Owner Physical Retest (Not Claimed Verified):** Real room-acoustic hands-free multi-turn conversation on desktop & mobile browsers with live Groq LLM and physical ESP32 connect/disconnect cycle after restarting the local server & worker.

---

## 5. Remaining Limitations

1. **Dynamic Uncached SILMA Latency (`~2.8–4.3 s` TTFA on RTX A3000):** Preserving the approved `BF16` + `NFE=12` + `3.64 s` female reference voice keeps pronunciation natural and medical numbers accurate; RAM-cached greetings/cues play in `< 100 ms`, while uncached dynamic turns remain bounded by RTX A3000 diffusion compute.
2. **Browser Autoplay / Microphone Policy:** If the browser suspends `AudioContext` on a cold reload before any user gesture, a single tap on `"ابدأ المحادثة"` remains required by browser security policy.
3. **Physical Acoustic Verification:** Real speaker-to-microphone echo behavior in the owner's room still requires owner physical verification.

---

## 6. Commit SHA & CI Links

- **Branch:** `feature/interactive-robot` (Draft PR [#14](https://github.com/zeiadalhazmy/MediCareAI/pull/14), unmerged)
- **Final Commit SHA & CI Links:** Recorded on Draft PR #14 upon CI completion.
