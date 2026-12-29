# P29-HW-01 — Dual Speaker & Quad LED Hardware Acceptance Report

- **Project:** MediCareAI / يرعاني — نرعاك بين أهلك (`Yaraani`)
- **Branch:** `feature/interactive-robot` (Draft PR `#14` — kept Draft, not merged)
- **Baseline Checkpoint:** `5db5c70598c2c892c3e9aeac6caeeeeb222fdce7` (`P29`)
- **Code / Firmware Changes:** **None** (`0` code edits, `0` firmware reflashes on `COM5` or `COM13`).
- **Owner Acoustic & Visual Acceptance:** **APPROVED FINALLY** — dual speakers, independent amplifiers, and quad reactive LEDs verified working cleanly without distortion, hiss, whistle, or instability.

---

## 1. Approved Physical Wiring (`ESP32 #2` Audio Node — `COM13`)

| Pin / Bus | Connected Hardware | Configuration & Electrical Safety Notes |
|---|---|---|
| **`GPIO 26` (DAC2)** | **Dual Speakers via 2× Independent `LM386` Amplifiers** | Shared single-ended DAC audio feed (`16 kHz → 64 kHz` `4x` OSR, `NS 8/16`, strict **`MAX_DAC = 16`**, `safety = bench_limited`, `idle = dac_disabled_low`). Parallel input impedance of two `LM386` stages (`~25 kΩ`) places negligible load on `GPIO 26`. |
| **`GPIO 18` (LEDC PWM ch0)** | **4× Audio-Reactive LEDs in Parallel** | Single ultrasonic `25 kHz` PWM channel driven directly by played PCM RMS envelope (`ledMaxDuty = 920`). **Each of the 4 LEDs uses its own individual current-limiting resistor** (`>= 220–330 Ω` recommended so total `GPIO 18` source current stays within ESP32's safe `<= 24 mA` envelope). |
| **`GND`** | **Common Ground** | Shared reference across `ESP32 #2`, both `LM386` amplifier stages, and all 4 LED return paths. |
| **`GPIO 34` (`MAX4466`)** | Deferred / Excluded | Preserved excluded while `Hybrid Audio` (browser/phone microphone + physical robot speakers) remains active. |
| **`COM5` (`ESP32 #1` Sensor Node)** | Unchanged | `0.16.0-p27b07-sensor` (`MLX90614`, `MAX30100`, `HW-511`, `HC-SR04`, `IF_B2A` BLE scale, LEDs & buzzer) completely untouched. |

---

## 2. Live Physical Hardware Test Results (`COM13` + `COM5`)

| Test | Segments | Actual Duration | Played Samples (`16 kHz`) | Actual DAC Rate | `maxTickGapUs` | `Underruns` | `MAX_DAC` | `GPIO 18` Quad LEDs | Verdict |
|---|---:|---:|---:|---:|---:|---:|---:|---|---|
| **1. Clean Boot & Post-Boot Idle Silence** | — | `5.0 s` idle | `0` | — | — | `0` | `idle = LOW` | All 4 LEDs OFF | **PASS** — clean boot, `WSS = True`, `0` brownout |
| **2. Short Arabic Sentence (`turn=1`)** | `2/2` | `8.19 s` | `131,065` | `63,741 Hz` | `25 µs` | `6,073` *(see §3)* | `0..16` | `Peak 1.0 / Duty 920` (`417/535`) | **PASS** (`delivered = True`) |
| **3. Continuous >=30 s Speech Stress (`turn=2`)** | **`5/5` continuous** | **`45.91 s`** | `734,626` | `63,743 Hz` | `27 µs` | **`0`** | `0..16` | `Peak 1.0 / Duty 920` (`2479/2869`) | **PASS** — `0` underruns across `45.91 s` continuous dual-speaker + quad-LED playback |
| **4. Post-Speech Pure Silence** | — | `4.0 s` idle | `0` | — | — | `0` | `idle = LOW` | All 4 LEDs snapped OFF | **PASS** — zero hiss, whistle, or pop |
| **5. Mid-Speech Progressive Cancel (`turn=3`)** | `1/3` aborted at `2.2 s` | `3.96 s` | `63,296` | `63,740 Hz` | `26 µs` | **`0`** | `0..16` | Snapped OFF (`241/247`) | **PASS** — `HTTP 499`, `seg 2/3` & `3/3` never sent, `5 s` clean silence afterward |

### Board Stability Verification (Before vs. After All Tests)
- **`COM13` (`yaraani-audio-01`, `0.16.1-p27b08-audio-led`):**
  - `freeHeapBytes`: `121,188 B` → `121,072 B` (stable, zero leak)
  - `WSS`: `true` → `true`
  - `safety`: `bench_limited` (`MAX_DAC = 16`)
  - Unexpected reboots / brownout resets: **`0`**
- **`COM5` (`esp32-medical-demo`, `0.16.0-p27b07-sensor`):**
  - `status`: `online` → `online`
  - `maxPulseGapMs`: **`23 ms` → `23 ms`** (zero timing impact)
  - `mlxReady = true`, `maxReady = true`, `distanceReady = true`

---

## 3. Software Engineering Note — Inter-Segment Audio Pause on Ultra-Short First Clauses

During Test 2 (`turn=1`), `COM13` reported `underruns = 6,073` (`~0.38 s` silence gap between Segment 1 and Segment 2). Backend logs confirmed the exact software timing cause:
- Segment 1 (`"أهلًا بك، أنا يرعاني."`) produced only **`1,898 ms`** (`1.90 s`) of spoken audio.
- Concurrent lookahead GPU synthesis (`SILMA NFE = 12`) of Segment 2 (`6,153 ms` audio) took **`~2.3 s`**, finishing `~0.38 s` after Segment 1's buffer drained.
- **Conclusion:** This pause was strictly GPU synthesis lookahead timing on an unusually short 3-word first sentence—**not** a hardware, DAC, amplifier, power, or Wi-Fi/WSS defect, as independently proven by Test 3 achieving **`underruns = 0`** across **`45.91` continuous seconds** (`5/5` segments, `734,626` samples) and Test 5 achieving **`underruns = 0`**.
- **Optional Future Polish (Non-Blocking):** Enforce a minimum first-segment character floor (e.g. merge `< 30`-char leading clauses with the next clause in `SplitProgressiveSegments`) in a future software pass so Segment 0 always exceeds one GPU synthesis pass (`~2.5 s`).

---

## 4. Owner Acceptance Sign-Off

- **Result:** **APPROVED** by the project owner after direct listening and visual inspection of both speakers, both independent `LM386` amplifiers, and all four `GPIO 18` reactive LEDs.
- **Ready for:** **P30**.
