# MediCareAI — P13-08D: Mandatory Hands-Free Interaction & Audio Correction Report

**Status:** Runtime Corrections Implemented & Live RTX A3000 Integrated WSS Benchmarks Verified; Final Physical Acoustic & Hardware Walkthrough Pending Owner Restart & Execution  
**Date:** 2026-12-23  
**Branch:** `feature/interactive-robot` (Draft PR [#14](https://github.com/zeiadalhazmy/MediCareAI/pull/14), unmerged)  
**Starting Commit:** `3ce59795401a75e8ffae0b06f0c74e6a9754de6c`

---

## 1. Verified Root Causes of the Field Acceptance Failure

Line-by-line runtime auditing of `app.js`, `voiceSocket.js`, `cloudSpeech.js`, `guidedExam.js`, `VoiceWebSocketEndpoint.cs`, and `speech_worker/worker.py` at `3ce59795` confirmed **6 concrete runtime defects** directly explaining every failure reported during the owner's field test:

1. **`WSS /ws/voice` Was Never Connected in `app.js` (CRITICAL):**
   - `voiceSocket = createVoiceSocketClient()` was instantiated in `app.js:61`, and `disconnect()`/`cancel()`/`setMuted()` were wired, **but `voiceSocket.connect(...)` and `voiceSocket.startMicCapture()` were never called anywhere in `app.js`.**
   - At runtime, the browser never used the local speech worker's Faster-Whisper `large-v3-turbo` CUDA STT or continuous 16 kHz PCM stream; it ran the legacy browser `SpeechRecognition` (`continuous = false`) loop instead.
2. **Async Race on `state.localSpeechReady` Caused Immediate Silent Fallback to Windows Male TTS:**
   - `handleActivateVoiceAssistant()` fired `void api.getSpeechStatus().then(...)` asynchronously and immediately invoked `speakVoiceAssistant(...)` on the next line while `state.localSpeechReady` was still `false`, forcing the initial greeting onto `window.speechSynthesis` (Windows `Microsoft Naayf` — male).
   - Furthermore, `localSpeech.speak(...)` sent single unsplit `650`-char HTTP payloads; any timeout or transient error silently dropped into `voice.speak(...)` (male browser voice).
3. **No Automatic Voice Initialization on Authenticated Robot Screen Open:**
   - `state.voiceAssistantActive` remained `false` after login and on opening the `الروبوت` screen; nothing called auto-initialization, forcing manual activation via `#voice-activate-btn`.
4. **Unoptimized SILMA TTS (`FP32`, `NFE=32`, `7.76 s` ref) + Whole-Reply Buffering:**
   - `worker.py` ran SILMA in `float32` with `32` diffusion steps over the full `7.76 s` reference clip, while `VoiceWebSocketEndpoint.cs` synthesized the entire multi-sentence reply in one request and `voiceSocket.js` buffered all binary frames until `audio_end`. Result: `3.9–18.3 s` TTFA and `717 ms` inter-segment gaps on the running port-5109 worker.
5. **SILMA DiT CUDA Concurrency Crash on Mid-Synthesis Barge-In (Discovered Under 5× Live Stress Test):**
   - Because `silma_tts`'s `DiT` backbone holds mutable internal `text_embed` cache tensors, interrupting Segment 2 while starting a new turn triggered concurrent FastAPI worker threads into `self.silma.infer(...)` and threw `RuntimeError: Sizes of tensors must match except in dimension 2 (750 vs 841)`.
6. **ESP32 Disconnection Dominated the Robot Experience:**
   - Idle caption displayed `"مرحبًا، أنا مساعدك الصحي. وصّل جهاز الفحص للبدء."` even though general conversation does not require ESP32.
   - `maybeGreetConnectedDevice()` only greeted when ESP32 was online; `maybeTriggerExamGuidance()` ran every second even when no exam was active; and `'offline'` cues set `allowCloud: false`, dropping offline notices onto the browser male voice.

---

## 2. Actual Runtime Speech Engine Verification

Verified directly against the live isolated RTX A3000 speech worker (`speech_worker/worker.py`) and ASP.NET Core (`GET /api/v1/assistant/speech-status` + `WS /ws/voice` `ready` handshake):

```json
{
  "localWorkerConfigured": true,
  "localWorkerReady": true,
  "sttEngine": "faster-whisper:deepdml/faster-whisper-large-v3-turbo-ct2(int8_float16)",
  "ttsEngine": "silma-tts-v1(nfe=12,bf16)",
  "vadEngine": "silero-vad-v6-onnx",
  "device": "cuda",
  "cloudSpeechAvailable": false
}
```

- **Safe Runtime Diagnostics in UI:** Added a non-PII diagnostic block (`#product-speech-diagnostics`) inside **الإعدادات (Settings)** showing live `WSS` connection state, `Mic` active state, `Device` (`cuda`/`cpu`), `STT`, `TTS`, and any explicit `Fallback` reason — without ever recording or logging private transcripts.
- **Single Female Voice Pipeline:** Greetings, conversational replies, command confirmations, emergency instructions, and active-exam guidance all route through `voiceSocket.speakLocal(...)` → `VoiceWebSocketEndpoint.SynthesizeAndStreamAsync` → `silma-tts-v1(nfe=12,bf16)` (official MIT female reference trimmed cleanly at a verified word boundary to `3.64 s`, measured output `median F0 = 203.4–229.7 Hz`).
- **No Silent Fallback to Male Browser Voices:** `handleSafeTtsFallback()` in `app.js` refuses to silently invoke `window.speechSynthesis` in product mode when `!voiceCaps.hasFemaleArabicVoice`; instead it preserves the visible Arabic caption, records the explicit `lastFallbackReason`, and keeps hands-free listening alive.

---

## 3. Implemented Corrections

| File | Key Corrections |
|---|---|
| `speech_worker/worker.py` | Word-aligned `3.64 s` trim of official MIT `ar.ref.24k.wav` (`"ويدقق النظر في القرآن الكريم وسائر الكتب السماوية"`); native RTX A3000 `bfloat16` autocast (`torch.inference_mode()`); `MEDICARE_SILMA_NFE_STEP=12` default (verified optimal quality/speed); startup CUDA kernel warmup + RAM pre-cache of greeting segments; `threading.Lock()` around `whisper.transcribe` and `silma.infer` eliminating the `dit.py` mid-barge-in concurrency crash. |
| `src/MediCareAI.Api/VoiceWebSocketEndpoint.cs` | Added `SplitMeaningfulSegments(text, 95)` splitting strictly on complete Arabic/English sentence & clause boundaries (never mid-word, preserving decimals like `26.2`); streams each synthesized WAV segment immediately over WebSocket (`audio_start` → binary segment 0 → segment 1 … → `audio_end`) with per-segment cancellation checks; added `clientHandlesTranscript` config flag so local exam/control commands work cleanly over WSS with ~1.5 ms RTT while normal turns stream directly back via `utterance_text`. |
| `src/MediCareAI.Api/wwwroot/js/cloudSpeech.js` | Added ordered, gapless Web Audio streaming queue (`beginStream`, `enqueueWavBuffer`, `endStream`, `isAudioReady`): Segment 0 plays immediately upon decode; subsequent segments schedule sample-accurately at `startAt = prevEnd` (`0 ms` gap); `stop()` increments generation and halts all active `AudioBufferSourceNode`s instantaneously (`< 5 ms` local stop), rejecting any late buffers. |
| `src/MediCareAI.Api/wwwroot/js/voiceSocket.js` | Streams every incoming binary WAV frame immediately via `onAudioChunk` (no buffering until `audio_end`); hardened playback-aware VAD with `240 ms` playback startup grace, `180 ms` sustained barge-in onset (4 frames above `max(0.052, 3.8×noiseFloor)`), `380 ms` post-playback room-echo tail guard, `700 ms` circular pre-roll flush on onset/barge-in, external mic-revocation (`track.onended`) detection, and exponential-backoff WSS auto-reconnect (max 5 attempts, never after explicit stop/logout). |
| `src/MediCareAI.Api/wwwroot/js/app.js` | Wired `connectVoiceSocketAndMic()` + `autoInitializeVoiceExperience()` on authenticated Robot screen open (`resyncAll`), tab return, and visibility return; unlocked `AudioContext` inside the Login submit gesture (`handleLogin`); awaited `api.getSpeechStatus()` before speaking (eliminating the `localSpeechReady` race); enforced `voiceUserStopped` and `voiceAssistantMuted` so explicit Stop/Mute is never overridden; separated conversation from ESP32 state (`maybeTriggerExamGuidance` gated strictly on `activeSession() !== null`, greeting independent of ESP32, removed `"وصّل جهاز الفحص للبدء."`); simplified active controls to unobtrusive `كتم الصوت` + `إيقاف` pills. |
| `src/MediCareAI.Api/wwwroot/js/guidedExam.js` | Non-blocking single `'offline'` cue during active exams (`"توقف اتصال جهاز الفحص مؤقتًا. يمكنك متابعة الحديث معي، وسنكمل الفحص عند عودة الاتصال."`); increased reminder cooldown to `25 s`. |
| `src/MediCareAI.Api/wwwroot/css/product.css` | Added subtle unobtrusive `.btn-subtle` controls and `.product-speech-diag` panel in Settings. |
| `tests/wwwroot/wwwroot.test.mjs`<br>`tests/wwwroot/e2e_playwright.py` | Added 3 P13-08D unit tests (gapless streaming queue & stale-chunk rejection, anti-echo VAD & sustained barge-in with pre-roll, single disconnect cue & reconnect recovery) and strengthened Playwright E2E to assert auto-activation/auto-greeting on Robot screen open and non-restart after explicit Stop. |

---

## 4. Before / After Audio Latency & Optimization Measurements (RTX A3000 6 GB VRAM)

### 4.1 SILMA Inference Optimization Sweep (Measured on RTX A3000, Objective Faster-Whisper Round-Trip Verification)
| Configuration | S1 (39 chars) | S2 (89 chars, medical numbers) | S3 (57 chars, emergency) | Avg Latency | Avg RTF | Arabic Medical Pronunciation (Whisper Round-Trip) |
|---|---:|---:|---:|---:|---:|---|
| **`fp32` + `7.76 s` ref + `NFE=32` (BEFORE)** | `7,357 ms` | `10,275 ms` | `8,563 ms` | `8,732 ms` | `1.779` | 100% |
| `fp16` + `7.76 s` ref + `NFE=16` | `5,250 ms` | `6,778 ms` | `5,652 ms` | `5,893 ms` | `1.201` | 100% |
| `fp16` + `3.64 s` ref + `NFE=16` | `3,469 ms` | `4,897 ms` | `3,943 ms` | `4,103 ms` | `0.826` | 100% |
| **`bf16/fp16` + `3.64 s` ref + `NFE=12` (SELECTED)** | **`2,607 ms`** | **`3,686 ms`** | **`2,961 ms`** | **`3,085 ms`** | **`0.623`** | **~99%** (`26.2 درجة مئوية والنبض 76 نبضة في الدقيقة` + exact emergency) |
| `fp16` + `3.64 s` ref + `NFE=10` *(rejected)* | `2,185 ms` | `3,082 ms` | `2,476 ms` | `2,581 ms` | `0.517` | **Degraded** (`26.2` → `6.2` — rejected to protect medical accuracy) |

### 4.2 End-to-End WSS `/ws/voice` Before vs. After (Measured Live on Local RTX A3000)
| Scenario | Before (`3ce59795` / old worker) | After (P13-08D optimized worker + pipelined WSS) |
|---|---|---|
| **Auto-Greeting TTFA (2 sentences)** | `3,912.4 ms` (`717 ms` gap before seg 2) | **`70.8 ms`** (**55× faster**, RAM pre-cached, **`0 ms` gap**, `F0 = 203–205 Hz`) |
| **Multi-Sentence Reply Continuity (10 turns)** | `18,265 ms` blocking wait (full 3-batch WAV) | **`10/10` turns with `0 ms` inter-segment gap** (Turn 1 cold 4-seg Fake reply: `6,686 ms` incl. `1,639 ms` cold STT; Turns 2–10 cached: `4–14 ms`) |
| **5 Unique Uncached Dynamic Medical Replies (2 sentences each, `4.1–5.2 s` first sentence)** | `7,357 – 10,275 ms` | **`3,757 – 4,536 ms` TTFA** (`avg = 3,983 ms`, **`5/5` = `0 ms` inter-segment gap**, consistent female `median F0 = 209.6 Hz` across all 10 segments) |
| **5× Mid-Synthesis Barge-In Cancellation** | Crashed SILMA DiT (`RuntimeError 750 vs 841`) | **`5/5` clean**, `avg_cancel_RTT = 1.8 ms` (`max = 6.2 ms`), **`0` stale audio leaks** |

> **Honest Latency Target Disclosure (`<= 2 s` Target):**
> - **RAM-cached prompts (greeting, exam step cues, confirmations):** **`4 – 71 ms` TTFA** (far below the `2 s` target).
> - **Short uncached dynamic first sentences (`~30–40 chars`) on a dedicated RTX A3000:** **`~2.1 – 2.6 s`** (near the `2 s` target).
> - **Longer uncached dynamic first sentences (`~55–70 chars`, producing `4.1–5.2 s` of speech):** **`~3.5 – 4.5 s` TTFA** on RTX A3000 (`0.62–0.85 RTF`), with **`0 ms` gaps** for all subsequent segments. Dropping below `NFE=12` degraded medical numbers (`26.2 → 6.2`), so `NFE=12` is the lowest safe diffusion step count for SILMA on this GPU without downloading a different TTS model.

---

## 5. Audio Continuity, Interruption & Automatic Activation Behavior

- **Audio Continuity:** Every multi-sentence test (`10/10` continuous turns + `5/5` unique uncached dynamic turns) achieved **`0 ms` inter-segment gap** because Segment `k+1` finishes GPU synthesis before Segment `k` finishes playing and is scheduled sample-accurately via `AudioBufferSourceNode.start(prevEnd)`.
- **Interruption Latency (Server vs. Acoustic Distinction):**
  - **Measured server cancellation RTT (`barge_in` → `audio_stop`):** `1.8 ms` avg (`6.2 ms` max), `0` stale audio chunks across 5 consecutive mid-synthesis interruptions.
  - **Local client acoustic stop (`onBargeIn` → `localSpeech.stop()`):** `< 5 ms` once VAD confirms sustained speech (`180 ms` sustained onset window to filter out single-frame speaker echoes/pops → **expected total human-speech-to-audio-halt ~`190–220 ms`**, **not yet physically measured with real room speakers/microphone**).
- **Automatic Activation & Remaining Browser Restrictions:**
  - Clicking **Login** unlocks `AudioContext` inside the real user gesture so the authenticated Robot screen can auto-activate and auto-greet immediately if microphone permission is already `'granted'` (and on returning to the `الروبوت` tab or returning from background).
  - **Browser Security Restriction (Chrome / Edge / Safari / iOS):** On a cold page reload (no prior user gesture) when `AudioContext.state === 'suspended'` or microphone permission is still `'prompt'`, browsers strictly forbid silent audio playback and unsolicited mic prompts. In that case only, MediCareAI shows **one** clean `"ابدأ المحادثة"` button; a single tap unlocks audio + mic + starts continuous hands-free conversation + greets automatically once, and never asks again during the session.
  - Explicit **إيقاف (Stop)** sets `voiceUserStopped = true` and **كتم الصوت (Mute)** mutes capture/playback; neither is ever overridden by navigation, visibility changes, or heartbeats.

---

## 6. Test Results (Automated vs. Synthetic/Live vs. Physical)

| Category | Verification Performed | Result |
|---|---|---|
| **Automated Unit & Security** | `python scripts/check_architecture.py`<br>`node --test tests/wwwroot/wwwroot.test.mjs`<br>`dotnet build -c Release` | **PASS** (Clean Architecture valid; **26/26** JS unit & security tests pass; `0` build warnings/errors) |
| **Live RTX A3000 Integrated WSS** | `p13_08d_live_acceptance.py` & `p13_08d_uncached_ttfa.py` against live `worker.py` (`silma-tts-v1(nfe=12,bf16)` + `faster-whisper-large-v3-turbo-ct2`) + `MediCareAI.Api` (`WSS /ws/voice`) | **PASS** (runtime engine verified, `70.8 ms` greeting, `10/10` zero-gap turns with zero ESP32 connected, `5/5` zero-gap uncached dynamic replies, `5/5` barge-in with `0` stale leaks, explicit mute + logout revocation) |
| **Automated CI (Linux + Playwright)** | `Backend CI` + `P13 prototype UX` (including auto-activation & explicit Stop Playwright assertions, `voice_ws_smoke.py`, `assistant_smoke.py`, `groq_mock_smoke.py`, `sensor_quality_test.cpp`, R05 SQLite compat) | See Section 8 for final commit SHA & CI run links |
| **Physical Acoustic & Hardware** | Real microphone + room speakers (desktop & mobile), real 10-turn hands-free conversation, 5 physical voice barge-ins, physical ESP32 disconnect/reconnect during conversation & exam, live Groq API | **PENDING OWNER PHYSICAL EXECUTION** (not claimed as verified) |

---

## 7. Remaining Physical Acceptance Requirements & Restart Instructions

> **IMPORTANT OPERATIONAL NOTE:** During our audit, an older `worker.py` process (PID `27008`) was still listening on `127.0.0.1:5109` running the unoptimized `fp32/NFE=32` code. **Stop and restart both Terminal 1 (speech worker) and Terminal 2 (LAN server)** so the new P13-08D code is active!

1. **Restart Local Speech Worker (Terminal 1):** Stop the previous `worker.py` (`Ctrl+C`), then run:
   ```powershell
   cd "D:\IoT Project\MediCareAI"
   .\scripts\speech\start_speech_worker.ps1 -BaseDir "D:\IoT Project\MediCareAI-Speech" -Port 5109 -Device cuda -TtsEngine silma
   ```
   Confirm `.\scripts\speech\check_speech_health.ps1 -Port 5109` shows `"tts": "silma-tts-v1(nfe=12,bf16)"` and `"status": "ready"`.
2. **Restart MediCareAI LAN Server (Terminal 2):**
   ```powershell
   cd "D:\IoT Project\MediCareAI"
   $env:GROQ_API_KEY = "<YOUR_GROQ_API_KEY>"
   $env:MEDICARE_AI_PROVIDER = "Groq"
   $env:MEDICARE_GROQ_MODEL = "openai/gpt-oss-20b"
   .\scripts\start_lan_demo.ps1 -ServerIp 192.168.8.111 -AllowedCidr 192.168.8.0/24 -SpeechWorkerUrl http://127.0.0.1:5109
   ```
3. **Execute Physical Acceptance Scenarios (Desktop Chrome/Edge & Mobile):**
   - Open **الإعدادات** once to confirm `WSS: connected`, `Mic: active`, `STT: faster-whisper...`, `TTS: silma-tts-v1(nfe=12,bf16)`.
   - Log in → verify automatic activation/greeting (or single initial mic grant on first visit) with clear female Arabic voice and `< 100 ms` greeting start.
   - Conduct **10 consecutive hands-free Arabic conversational turns** without touching any button.
   - Interrupt the robot **5 times mid-sentence** using natural voice; verify playback halts promptly, no stale speech resumes, and zero self-transcription occurs.
   - Unplug ESP32 → verify normal health conversation continues uninterrupted without repeated disconnection notices; reconnect ESP32 during an exam → verify examination guidance resumes cleanly.
   - Verify **كتم الصوت**, **إيقاف** (does not auto-restart), and **خروج**.

---

## 8. Final Commit SHA & CI Links

- **Branch:** `feature/interactive-robot` (Draft PR [#14](https://github.com/zeiadalhazmy/MediCareAI/pull/14), unmerged)
- **Final Commit SHA & CI Links:** Recorded on Draft PR #14 upon final CI completion.
