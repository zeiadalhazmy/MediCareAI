# P27-B08 — Audio Reactive Dual LED System Report

- **Date:** 2026-12-29
- **Product:** يرعاني (`Yaraani`) — «نرعاك بين أهلك» (`zeiadalhazmy/MediCareAI`)
- **Branch:** `feature/interactive-robot`
- **Draft PR:** [#14](https://github.com/zeiadalhazmy/MediCareAI/pull/14) *(remains Draft; NOT merged)*
- **Verified Baseline Commit:** `821391623dccb5c887225dc77d5dfac101ec00d8` (`P27-B07`, 3/3 CI green)
- **Target Hardware:**
  - **`ESP32 #2` Audio Node (`COM13`, `ESP32-D0WD rev v1.0`, `MAC: 0c:dc:7e:63:04:d0`, `yaraani-audio-01`):** Flashed with owner approval to **`0.16.1-p27b08-audio-led`** (`ESP32 Core 2.0.17`, `PartitionScheme=default`, **Flash `1,162,957 / 1,310,720 B` (`88%`)**, **Static DRAM `97,136 / 327,680 B` (`29%`, `230,544 B` free)**).
  - **`ESP32 #1` Sensor Node (`COM5`, `MAC: f8:b3:b7:74:aa:10`, `esp32-medical-demo`):** **UNTOUCHED** (`0.16.0-p27b07-sensor`, verified `online` throughout with `freeHeap = 73,860–74,216 B`, `maxPulseGapMs = 23–24 ms`, `distanceMm = 2627`).

---

## 1. Electrical Wiring & GPIO Selection (`COM13` Only)

Following owner wiring confirmation, both reactive LEDs are wired **in parallel on a single safe PWM output (`GPIO 18`)**, each with its own independent current-limiting series resistor to common `GND`, leaving `GPIO 19` completely unused and unconfigured.

| Component | ESP32 #2 (`COM13`) GPIO | Hardware Resource | Electrical Wiring & Safety |
|---|---|---|---|
| **Dual Reactive LEDs (LED1 & LED2 in parallel)** | **`GPIO 18`** *(configurable via `YARAANI_AUDIO_LED_PIN`)* | **LEDC Channel 0**, **`25,000 Hz` ultrasonic PWM**, **10-bit (`0..1023`)** | `GPIO 18` → independent current-limiting resistor per LED (`220–330 Ω` red/yellow/amber; `150–220 Ω` blue/white/green) → LED Anode (`+`) → LED Cathode (`-`) → common **`GND`**. **NEVER connected to `GPIO 26` or `LM386` speaker output.** |
| **`GPIO 19`** | Unused | Unattached / unconfigured | Left completely free per owner hardware layout. |
| **LM386 Audio Amplifier** | `GPIO 26` (`DAC2`) | `TIMG0` Hardware Timer 0 (`64 kHz` ISR) | **Preserved unchanged:** `MAX_DAC = 16` (`bench_limited`), `16 kHz → 64 kHz` 4x oversampling, `Noise Shaping alpha = 8/16`, `dac_disabled_low` silent idle clamp. |
| **MAX4466 Microphone** | `GPIO 34` (`ADC1_CH6`) | Excluded in Hybrid Audio | **Preserved unchanged:** Hybrid Audio mode (`browser mic + ESP32 robot speaker`) intact. |

**Why `GPIO 18` + `25 kHz` Ultrasonic LEDC PWM:**
- Avoids Flash (`6–11`), PSRAM (`16–17`), Boot Strapping (`0, 2, 5, 12, 15`), input-only (`34–39`), UART0 (`1, 3`), and DAC (`25, 26`).
- Physically located on the opposite side of the ESP32 DevKit header from `GPIO 26` (DAC2) and `GPIO 34` (ADC1), minimizing capacitive/inductive switching coupling into `LM386`.
- `25,000 Hz` PWM sits strictly above human hearing (`> 20 kHz`) and uses the dedicated ESP32 LEDC peripheral, completely independent of `hw_timer_t` Timer 0 used by the `64 kHz` DAC ISR.
- Clamped `OUTPUT LOW` and `ledcWrite(0, 0)` at the very start of `setup()` for zero boot flash.

---

## 2. Real-Time Audio Synchronization Architecture

- **True Played-PCM Tracking (`YaraaniAudioNode.ino`):**
  - Inside `onDacTimerIsr()`, whenever `isrSubStep == 0` (exact input sample rate: `16 kHz / 12 kHz / 8 kHz`), the exact currently played `isrCurPcm` sample (after scaling and fade-in/fade-out/underrun decay) is scaled (`>> 6` into `[-512..+511]`) and accumulated with pure integer operations (`sum`, `sumSq`, `min`, `max`) — **zero floating-point, zero division, zero locks, zero heap allocation inside the 64 kHz ISR**.
  - Every `~16 ms` block (`256` samples @ `16 kHz`, `192` @ `12 kHz`, `128` @ `8 kHz`), the ISR publishes the block via a wait-free seqlock (`isrPubSeq`).
  - Core 1 calls `serviceAudioReactiveLeds()` inside both `runPlaybackStep()` (live WSS SILMA playback) and `runLocalBenchClip()` (local Flash benchmark) to compute the smoothed PWM duty and update `ledcWrite(0, duty)` outside the ISR.
- **DSP Envelope & Modulation (`AudioDsp::AudioReactiveLedController` in `AudioDsp.h`):**
  - **DC-Offset Immunity:** Computes true block variance `var = meanSq - mean^2` (DC-removed RMS) and `0.5 * (max - min)` (DC-removed half peak-to-peak amplitude), blended `0.75 * rms + 0.25 * peak`. Pure constant DC PCM strictly produces `0.0` envelope and `0` duty.
  - **Noise Gate with Hysteresis:** `noiseGateOpen = 0.032`, `noiseGateClose = 0.018`, `silenceHoldMs = 35 ms` — keeps LEDs strictly OFF (`0/1023`) during silence, pauses, and background floor without fluttering across short stop consonants.
  - **Smooth Attack / Release & Perceptual Gamma:** Asymmetric 1-pole exponential smoothing (`attack = 22 ms`, `release = 125 ms`) mapped through perceptual gamma (`1.65`) onto `[minActiveDuty = 55 .. maxActiveDuty = 920] / 1023` (`~5.4%..90%`), fading cleanly down to `0` during pauses and cutting immediately to `0` via `forceReactiveLedsOff()` on playback end, `audio_stop` cancellation, abrupt WSS/TCP disconnect, boot, or browser fallback.
- **Abrupt Disconnect Safety Fix (`AudioTransport.h`):**
  - Hardened the Core 0 reconnect guard (`if (wasConnected || playbackActiveFlag.load()) clearPlaybackBuffer();`) so a sudden mid-stream TCP/TLS drop (even when `wsConnected` was already flipped to `false` inside the frame reader) immediately sets `playbackAbortRequested = true`, stops the DAC timer, clamps `GPIO 26` LOW, and turns LEDs strictly OFF.
- **Serial Diagnostic Commands on `COM13` (Non-Conflicting):**
  - `'L'`: Print LED status, topology (`dual_parallel`), GPIO/LEDC config, current duty, envelope, gate state, and last playback block metrics.
  - `'X'`: Pulse check on `GPIO 18` (`25% / 60% / 100% / OFF`, `DAC2` disabled).
  - `'P'`: PWM brightness steps (`10% / 35% / 70% / 100% / OFF`, `DAC2` disabled).
  - `'F'`: Smooth 2-cycle `0 → 100% → 0` ultrasonic `25 kHz` fade ramp (`DAC2` disabled for audible `LM386` PWM-bleed inspection).
  - `'K'` / `'A'`: Manual OFF override / restore `auto_reactive` mode.

---

## 3. Physical Hardware Field Acceptance Results (`COM13`)

All tests below were executed directly on physical **`COM13` (`MAC: 0c:dc:7e:63:04:d0`)** with the live `Faster-Whisper + SILMA` (`silma-tts-v1(nfe=12,fp16-vram-ref)` on CUDA) local speech engine and LAN TLS Backend (`https://192.168.8.111:5443`).

| Test Scenario | Measured Telemetry on Physical `COM13` | Result |
|---|---|---|
| **Boot / Idle OFF (`'L'`)** | `mode=auto_reactive`, `topology=dual_parallel`, `gpio=18(ch0)`, `pwmHz=25000`, `resBits=10`, **`duty=0/1023`**, `env=0.000`, `gate=closed` | **PASS** |
| **Pulse (`'X'`) & PWM Levels (`'P'`)** | `25/60/100/OFF` and `10/35/70/100/OFF` (`102/358/716/1023/0`) on `GPIO 18` with `DAC2` disabled | **PASS** |
| **Smooth Fade Ramp (`'F'`)** | 2 full `0 → 100% → 0` gamma ramps @ `25 kHz` with `DAC2` disabled; returned cleanly to `duty=0` | **PASS** |
| **Local 16kHz→64kHz Speech Sync (`'5'`, 2 runs)** | Run 1: `actualDacHz=63727`, `maxTickGapUs=27 µs`, `inSamples=90469`, **`underruns=0`**, `minDac=0..maxDac=16`, `ledPeakEnv=1.000`, `ledMaxDuty=920`, `ledBlocks=292/353`. Run 2: `actualDacHz=63739`, `maxTickGapUs=24 µs`, **`underruns=0`**, `ledBlocks=292/353` (100% deterministic); post-play `duty=0/1023` | **PASS** |
| **Manual OFF (`'K'`) & Auto Restore (`'A'`)** | Forced `manual_off` (`duty=0`) and cleanly restored `auto_reactive` (`duty=0` until playback) | **PASS** |
| **Live SILMA WSS Speech + Pauses (`turn=1`, `9.14 s`)** | `delivered=true`, `activeAudioOwner=hybrid`, `actualDacHz=63724`, `maxTickGapUs=26 µs`, `inSamples=146310`, `dacTicks=585240`, **`underruns=0`**, `minDac=0..maxDac=16`, `ledPeakEnv=1.000`, `ledMaxDuty=920`, **`ledBlocks=433/571`** (`138` silence/pause blocks cleanly gated OFF); post-play `duty=0/1023` | **PASS** |
| **Live SILMA WSS Long Utterance (`turn=2`, `12.71 s`)** | `actualDacHz=63732`, `maxTickGapUs=26 µs`, `inSamples=203402`, `dacTicks=813608`, **`underruns=0`**, `minDac=0..maxDac=16`, `ledBlocks=717/794`; post-play `duty=0/1023` | **PASS** |
| **Live Mid-Speech Cancellation (`audio_stop`, `turn=3`)** | Aborted mid-speech (`inSamples=170710` < full `203402`), **`underruns=0`**, `maxTickGapUs=26 µs`, `minDac=0..maxDac=16`; post-cancel **`duty=0/1023`, `gate=closed`** | **PASS** |
| **Browser Fallback (`audioOwner=web_client`)** | `/speak` returned `delivered=false, fallbackToBrowser=true, reason=audio_owner_web_client`; `COM13` switched live to `audioOwner=web_client` and remained strictly **`duty=0/1023`, `gate=closed`** | **PASS** |
| **Abrupt WSS / Server Disconnect Mid-Playback (`turn=4`, `15.99 s`)** | Backend process stopped `~1.2 s` into `15.99 s` stream while LEDs were active (`ledPeakEnv=0.996`, `ledMaxDuty=914`); `COM13` aborted immediately at `inSamples=22375` (`1.39 s`), **`underruns=0`**, `maxTickGapUs=24 µs`, and forced **`duty=0/1023`, `gate=closed`** | **PASS** |
| **Automatic WSS Reconnect & Recovery (Zero Reset)** | After Backend restart, `COM13` auto-reconnected (`audioNodeSocketConnected=true`, `freeHeap=158,348 B`), played recovery turn (`actualDacHz=63699`, `maxTickGapUs=25 µs`, `inSamples=80261`, **`underruns=0`**, `ledBlocks=265/313`, `delivered=true`), and returned cleanly to **`duty=0/1023`** | **PASS** |
| **`COM5` Coexistence Check** | `esp32-medical-demo` (`0.16.0-p27b07-sensor`) remained `online` throughout (`freeHeap=73,860–74,216 B`, `maxPulseGapMs=23–24 ms`, completely untouched) | **PASS** |

*Note on physical audible/visual inspection:* Electrical timing (`actualDacHz = 63,699–63,745 Hz`, `maxTickGapUs = 24–27 µs`, `underruns = 0`, `minDac = 0`, `maxDac = 16`, ultrasonic `25 kHz` PWM, `dac_disabled_low` during idle) confirms zero firmware audio regression; visual brightness perception and ear-level silence on the breadboard remain subject to the owner's direct visual/auditory inspection.

---

## 4. Automated Test & Build Verification

| Suite | Result | Details |
|---|---|---|
| **Native C++ Firmware Tests (`MSVC` + `xtensa-esp32-elf-g++ -std=c++11 -Wall -Wextra -Werror`)** | **PASS (`6/6`)** | `audio_dsp_test` (including 8-part `testAudioReactiveDualLedController`: boot OFF, DC offset immunity, noise gate, quiet vs loud dynamic range, monotonic attack, pause/underrun release to OFF, `forceOff`, browser fallback), `ble_scale_protocol_test`, `indicators_test`, `mqtt5_packet_test`, `sensor_quality_test`, `tls_verify_test` |
| **ESP32 Core 2.0.17 Firmware Build (`COM13`)** | **PASS (`0` errors, `0` warnings)** | `1,162,957 / 1,310,720 B` (`88%` Flash), `97,136 / 327,680 B` (`29%` DRAM, `230,544 B` free) |
| **Clean Architecture (`scripts/check_architecture.py`)** | **PASS** | 4-layer dependency boundaries preserved |
| **Backend `.NET` Tests (`tests/MediCareAI.Tests`)** | **PASS** | Full suite green |
| **Integration Smoke Suites (`p27_dual_esp32_smoke.py`, `p27_ble_scale_smoke.py`)** | **PASS (`2/2`)** | Dual-ESP32 & BLE scale regression green |
| **Frontend Unit & Security Tests (`tests/wwwroot/wwwroot.test.mjs`)** | **PASS (`69/69`)** | Zero regressions |

---

## 5. Modified Files

- [AudioDsp.h](file:///D:/IoT%20Project/MediCareAI/firmware/esp32/YaraaniAudioNode/AudioDsp.h)
- [AudioTransport.h](file:///D:/IoT%20Project/MediCareAI/firmware/esp32/YaraaniAudioNode/AudioTransport.h)
- [YaraaniAudioNode.ino](file:///D:/IoT%20Project/MediCareAI/firmware/esp32/YaraaniAudioNode/YaraaniAudioNode.ino)
- [audio_dsp_test.cpp](file:///D:/IoT%20Project/MediCareAI/firmware/esp32/tests/audio_dsp_test.cpp)
- [P27-B08-AUDIO-REACTIVE-DUAL-LED-REPORT.md](file:///D:/IoT%20Project/MediCareAI/docs/P27-B08-AUDIO-REACTIVE-DUAL-LED-REPORT.md)
