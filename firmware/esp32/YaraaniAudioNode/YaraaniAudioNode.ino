#include <Arduino.h>
#include <driver/adc.h>
#include <driver/dac_common.h>
#include <driver/rtc_io.h>
#include <hal/dac_ll.h>
#include "AudioDsp.h"
#include "LocalSpeechClip.h"

// Yaraani ESP32 #2 — Audio Node Firmware (Device ID: yaraani-audio-01, Expected Port: COM13)
// Hardware verified on AudioBench.ino + P27-B08 Dual Parallel Reactive LEDs:
//   - MAX4466 Microphone OUT -> GPIO 34 (ADC1_CH6, input-only, Wi-Fi safe, 3.3V VCC)
//   - LM386 Amplifier Audio IN -> GPIO 26 (DAC2)
//   - Dual Reactive LEDs (parallel, independent series resistor per LED, common GND)
//       -> GPIO 18 (single LEDC ch0, 25 kHz 10-bit ultrasonic PWM); GPIO 19 left unused.
//   NEVER connect LEDs directly to GPIO 26 or LM386 speaker output!
//
// CRITICAL ELECTRICAL SAFETY:
//   Keep YARAANI_LM386_CONDITIONING_VERIFIED = 0 (bench_limited: MAX_DAC = 16) until physical
//   AC coupling capacitor (1..10 uF) + voltage divider (e.g. 10k + 1k ohm keeping <= 0.30 Vpp)
//   is verified on the breadboard/PCB. NEVER drive full-scale DAC directly into LM386!
#ifndef YARAANI_LM386_CONDITIONING_VERIFIED
#define YARAANI_LM386_CONDITIONING_VERIFIED 0
#endif

// Verified microphone ADC sample rate on ESP32 Classic GPIO 34: 8000 Hz (99.99% timing).
// Speaker DAC playback rate is independently configurable (8000 / 12000 / 16000 Hz) so Arabic
// sibilants (3.4-5.5 kHz) are preserved while keeping MAX4466 ADC capture rock-solid at 8 kHz!
#ifndef YARAANI_AUDIO_SAMPLE_RATE
#define YARAANI_AUDIO_SAMPLE_RATE 8000
#endif

#ifndef YARAANI_PLAYBACK_SAMPLE_RATE
#define YARAANI_PLAYBACK_SAMPLE_RATE 16000
#endif

#ifndef YARAANI_AUDIO_LED_PIN
#define YARAANI_AUDIO_LED_PIN 18
#endif

#if __has_include("AudioSecrets.h")
#include "AudioTransport.h"
#define YARAANI_AUDIO_LAN_ENABLED 1
#endif

namespace AudioPins {
constexpr uint8_t MicAdc = 34;     // MAX4466 OUT (ADC1_CH6, Wi-Fi safe)
constexpr adc1_channel_t MicAdcChannel = ADC1_CHANNEL_6;
constexpr uint8_t SpeakerDac = 26; // LM386 Audio IN (DAC2)
constexpr uint8_t ReactiveLed = YARAANI_AUDIO_LED_PIN; // Single safe PWM GPIO driving both parallel LEDs (GPIO19 unused)
}

namespace AudioLedPwm {
constexpr uint8_t Channel = 0;          // Single LEDC channel for dual parallel LEDs on GPIO18
constexpr uint32_t FrequencyHz = 25000; // 25 kHz ultrasonic PWM: above human hearing, zero LM386 audible whine!
constexpr uint8_t ResolutionBits = 10;  // 0..1023 smooth gamma-corrected fades
constexpr uint16_t MaxDuty = (1u << ResolutionBits) - 1u;
}

constexpr uint32_t SampleRateHz = YARAANI_AUDIO_SAMPLE_RATE;
constexpr uint32_t SamplePeriodUs = 1000000UL / SampleRateHz;
constexpr uint32_t DefaultPlaybackRateHz = YARAANI_PLAYBACK_SAMPLE_RATE;
constexpr uint32_t DacTimerClockHz = 40000000UL; // 80 MHz APB / prescaler 2 => exact integer ticks
constexpr size_t FrameSamples = SampleRateHz / 25; // 40 ms frame (320 @ 8kHz, 640 @ 16kHz)
constexpr size_t PreRollFrames = 6;                // 240 ms pre-roll preserves start of utterance

static uint8_t wssPreferredOsrShift = 2u; // 4x @ 12k (48kHz) or 16k (64kHz); auto-3 (8x=64kHz) @ 8k
static int32_t wssPreferredAlphaNum = AudioDsp::NoiseShapedDacMapper::DefaultAlphaNum;
static int16_t wssPreferredScaleNum = 16; // 16 = 100% of 0..16, 12 = 75% gentle LM386 drive

inline uint8_t resolveOsrShiftForRate(uint32_t rateHz) {
  if (rateHz <= 8000) return 3u;  // 8x => 64,000 Hz
  if (rateHz == 12000) return wssPreferredOsrShift >= 3u ? 3u : 2u; // 4x => 48kHz or 8x => 96kHz
  return 2u; // 16kHz * 4x => 64,000 Hz
}

inline uint32_t resolveTimerTicks(uint32_t inputRateHz, uint8_t osrShift) {
  const uint32_t dacHz = inputRateHz * (1u << osrShift);
  return (DacTimerClockHz + (dacHz / 2u)) / dacHz;
}

static uint16_t rawAdcFrame[FrameSamples]{};
static int16_t pcmFrame[FrameSamples]{};
static int16_t preRollRing[PreRollFrames][FrameSamples]{};
static size_t preRollHead = 0;
static size_t preRollCount = 0;

AudioDsp::MicSignalProcessor micProcessor;
AudioDsp::AdaptiveVad vad;
AudioDsp::HalfDuplexGate halfDuplex;
AudioDsp::NoiseShapedDacMapper dacShaper(YARAANI_LM386_CONDITIONING_VERIFIED != 0);
AudioDsp::AudioReactiveLedController reactiveLedController;
// Dedicated wait-free RAM ring for local PROGMEM A/B clips so ISR stays 100% IRAM-only (zero flash reads).
static AudioDsp::SpscInt8RingBuffer<4096> localBenchRing;

enum class LedMode : uint8_t {
  Auto = 0,
  ManualOff = 1
};
static LedMode activeLedMode = LedMode::Auto;
static uint16_t currentLedDuty = 0;
static uint32_t lastLedServiceMs = 0;
static uint32_t lastConsumedEnvSeq = 0;
static float diagLastPlaybackPeakEnv = 0.0f;
static uint16_t diagLastPlaybackMaxDuty = 0;
static uint32_t diagLastPlaybackEnvBlocks = 0;
static uint32_t diagLastPlaybackActiveBlocks = 0;

// Wait-free ISR -> Core 1 envelope block accumulators (exact 16 ms blocks of played PCM samples).
// Updated ONLY when isrSubStep == 0 (input sample rate) with pure integer ops (zero float/div/lock!).
static volatile uint16_t isrEnvBlockTarget = 256; // 256 @ 16kHz, 192 @ 12kHz, 128 @ 8kHz (~16 ms)
static volatile int32_t isrEnvSum = 0;
static volatile uint32_t isrEnvSumSq = 0;
static volatile int32_t isrEnvMin = 512;
static volatile int32_t isrEnvMax = -512;
static volatile uint16_t isrEnvCount = 0;
static volatile int32_t isrPubSum = 0;
static volatile uint32_t isrPubSumSq = 0;
static volatile int32_t isrPubMin = 512;
static volatile int32_t isrPubMax = -512;
static volatile uint16_t isrPubCount = 0;
static volatile uint32_t isrPubSeq = 0;

static hw_timer_t* dacTimer = nullptr;
static bool dacHardwareEnabled = false;
static AudioDsp::DacIdleMode activeIdleMode = AudioDsp::DacIdleMode::DisabledLow;
static volatile bool isrUseLocalRing = false;
static volatile bool isrLocalFeedEnded = true;
static volatile bool isrPlaybackRunning = false;
static volatile bool isrPlaybackDone = false;
static volatile uint8_t isrFadeOutRemaining = 0;
static volatile uint8_t isrOsrShift = 2u;
static volatile uint8_t isrOsrFactor = 4u;
static volatile int16_t isrScaleNum = 16; // 16 = 100%, 11 = ~-3 dB gentle LM386 headroom test
static volatile uint8_t isrLastDacLevel = 0;
static volatile uint8_t isrMinDacObserved = 255;
static volatile uint8_t isrMaxDacObserved = 0;
static volatile uint32_t isrLastTickUs = 0;
static volatile uint32_t isrMaxTickGapUs = 0;
static volatile uint32_t isrDacTicksPlayed = 0;
static volatile uint32_t isrInputSamplesPlayed = 0;
static volatile uint32_t isrUnderruns = 0;
static volatile int16_t isrPrevPcm = 0;
static volatile int16_t isrCurPcm = 0;
static volatile uint8_t isrSubStep = 0;

// Cumulative field diagnostics
static uint32_t diagSpeechStarts = 0;
static uint32_t diagSpeechEnds = 0;
static uint32_t diagTotalUnderruns = 0;
static uint32_t diagTotalAdcLate = 0;
static uint32_t diagLastActualRateHz = SampleRateHz;
static uint32_t diagWindowAdcClipped = 0;
static uint32_t curUtteranceFrames = 0;
static uint32_t curUtteranceSamples = 0;
static uint32_t curUtteranceDropStart = 0;
static uint32_t curUtteranceStartedMs = 0;
static uint32_t lastDiagAt = 0;

static void IRAM_ATTR writeDacSafe(uint8_t level) {
  const uint8_t maxAllowed = dacShaper.maxLevel();
  if (level > maxAllowed) level = maxAllowed;
  dac_ll_update_output_value(DAC_CHANNEL_2, level);
  isrLastDacLevel = level;
  if (level < isrMinDacObserved) isrMinDacObserved = level;
  if (level > isrMaxDacObserved) isrMaxDacObserved = level;
}

void IRAM_ATTR onDacTimerIsr() {
  if (!isrPlaybackRunning) return;

  const uint32_t nowUs = micros();
  if (isrDacTicksPlayed > 0) {
    const uint32_t gapUs = nowUs - isrLastTickUs;
    if (gapUs > isrMaxTickGapUs) isrMaxTickGapUs = gapUs;
  }
  isrLastTickUs = nowUs;

  if (!isrUseLocalRing) {
#ifdef YARAANI_AUDIO_LAN_ENABLED
    if (AudioLan::isPlaybackAbortRequested()) {
      isrPlaybackRunning = false;
      isrPlaybackDone = true;
      return;
    }
#endif
  }

  if (isrSubStep == 0) {
    int8_t nextS8 = 0;
    bool gotSample = false;
    bool streamEnded = true;
    if (isrUseLocalRing) {
      gotSample = localBenchRing.pop(nextS8);
      streamEnded = isrLocalFeedEnded;
    } else {
#ifdef YARAANI_AUDIO_LAN_ENABLED
      gotSample = AudioLan::popPlaybackPcmSample(nextS8);
      streamEnded = AudioLan::isPlaybackStreamEnded();
#endif
    }

    if (gotSample) {
      isrPrevPcm = isrCurPcm;
      int32_t pcm = static_cast<int32_t>(nextS8) << 8;
      if (isrScaleNum != 16) {
        pcm = (pcm * isrScaleNum) >> 4;
      }
      // Smooth 16 ms (128-sample) onset fade-in prevents edge pop at first speech sample.
      isrCurPcm = AudioDsp::applyFadeIn128(static_cast<int16_t>(pcm), isrInputSamplesPlayed);
      isrInputSamplesPlayed++;
      isrFadeOutRemaining = 64; // 8 ms smooth fade-out tail ready when stream finishes
    } else if (streamEnded) {
      if (isrFadeOutRemaining > 0 && isrCurPcm != 0) {
        isrPrevPcm = isrCurPcm;
        isrCurPcm = static_cast<int16_t>((static_cast<int32_t>(isrCurPcm) * 3) / 4);
        isrFadeOutRemaining--;
      } else {
        isrPlaybackRunning = false;
        isrPlaybackDone = true;
        return;
      }
    } else {
      // Smoothly decay toward zero during brief Wi-Fi jitter instead of clicking!
      isrPrevPcm = isrCurPcm;
      isrCurPcm = static_cast<int16_t>(isrCurPcm / 2);
      isrUnderruns++;
    }

    // Track exact played PCM sample (scaled >> 6 into [-512..+511]) for real-time audio-reactive LEDs.
    const int32_t s10 = static_cast<int32_t>(isrCurPcm) >> 6;
    isrEnvSum += s10;
    isrEnvSumSq += static_cast<uint32_t>(s10 * s10);
    if (s10 < isrEnvMin) isrEnvMin = s10;
    if (s10 > isrEnvMax) isrEnvMax = s10;
    isrEnvCount++;
    if (isrEnvCount >= isrEnvBlockTarget) {
      isrPubSum = isrEnvSum;
      isrPubSumSq = isrEnvSumSq;
      isrPubMin = isrEnvMin;
      isrPubMax = isrEnvMax;
      isrPubCount = isrEnvCount;
      isrPubSeq = isrPubSeq + 1;
      isrEnvSum = 0;
      isrEnvSumSq = 0;
      isrEnvMin = 512;
      isrEnvMax = -512;
      isrEnvCount = 0;
    }
  }

  // Exact power-of-2 bit-shift linear interpolation (zero division inside ISR!)
  const int32_t p0 = isrPrevPcm;
  const int32_t p1 = isrCurPcm;
  const int32_t step = isrSubStep + 1;
  const int16_t interp = static_cast<int16_t>(p0 + (((p1 - p0) * step) >> isrOsrShift));

  const uint8_t dacVal = dacShaper.mapPcm16(interp);
  writeDacSafe(dacVal);
  isrDacTicksPlayed++;

  isrSubStep++;
  if (isrSubStep >= isrOsrFactor) {
    isrSubStep = 0;
  }
}

void clearPreRoll() {
  preRollHead = 0;
  preRollCount = 0;
}

void pushPreRoll(const int16_t* frame) {
  memcpy(preRollRing[preRollHead], frame, FrameSamples * sizeof(int16_t));
  preRollHead = (preRollHead + 1) % PreRollFrames;
  if (preRollCount < PreRollFrames) preRollCount++;
}

// Smooth, pop-free DAC bias transition (~1.5 ms per step => ~12 ms for 0 <-> 8).
void rampDacTo(uint8_t fromLevel, uint8_t toLevel, uint16_t stepDelayUs = 1500) {
  const uint8_t maxAllowed = dacShaper.maxLevel();
  if (fromLevel > maxAllowed) fromLevel = maxAllowed;
  if (toLevel > maxAllowed) toLevel = maxAllowed;
  if (fromLevel == toLevel) {
    writeDacSafe(toLevel);
    return;
  }
  const int step = toLevel > fromLevel ? 1 : -1;
  uint8_t cur = fromLevel;
  while (cur != toLevel) {
    cur = static_cast<uint8_t>(static_cast<int>(cur) + step);
    writeDacSafe(cur);
    delayMicroseconds(stepDelayUs);
  }
}

// Powers ON DAC2 strictly at 0 V (matching GPIO26 LOW) then smoothly ramps to midpoint (8)
// without audible thump or pop. DAC timer remains stopped until caller enables it.
void beginDacOutputForPlayback() {
  if (!dacHardwareEnabled) {
    digitalWrite(AudioPins::SpeakerDac, LOW);
    pinMode(AudioPins::SpeakerDac, INPUT);
    dac_ll_update_output_value(DAC_CHANNEL_2, 0);
    dac_output_enable(DAC_CHANNEL_2);
    dac_ll_rtc_sync_by_adc(false);
    dacHardwareEnabled = true;
    isrLastDacLevel = 0;
    delayMicroseconds(500);
  }
  rampDacTo(isrLastDacLevel, dacShaper.activeMidpoint(), 1500);
}

// Applies the selected idle electrical state on GPIO 26 (always with DAC timer stopped):
// - DisabledLow (production default): ramps smoothly to 0, powers OFF RTC DAC2 buffer, and
//   clamps GPIO26 digital OUTPUT LOW (~25 ohm to GND) to silence LM386 completely!
// - DacZero / DacMidpoint: diagnostic A/B modes holding DAC2 enabled at 0 or 8.
void applyDacIdleMode(AudioDsp::DacIdleMode mode, bool announce = false) {
  if (dacTimer) timerAlarmDisable(dacTimer);
  isrPlaybackRunning = false;

  if (mode == AudioDsp::DacIdleMode::DisabledLow) {
    if (dacHardwareEnabled) {
      rampDacTo(isrLastDacLevel, 0, 1500);
      dac_ll_update_output_value(DAC_CHANNEL_2, 0);
      dac_output_disable(DAC_CHANNEL_2);
      dacHardwareEnabled = false;
    }
    rtc_gpio_deinit(static_cast<gpio_num_t>(AudioPins::SpeakerDac));
    pinMode(AudioPins::SpeakerDac, OUTPUT);
    digitalWrite(AudioPins::SpeakerDac, LOW);
    isrLastDacLevel = 0;
  } else {
    const uint8_t target = (mode == AudioDsp::DacIdleMode::DacMidpoint)
                               ? dacShaper.activeMidpoint()
                               : dacShaper.idleLevel();
    if (!dacHardwareEnabled) {
      digitalWrite(AudioPins::SpeakerDac, LOW);
      pinMode(AudioPins::SpeakerDac, INPUT);
      dac_ll_update_output_value(DAC_CHANNEL_2, 0);
      dac_output_enable(DAC_CHANNEL_2);
      dac_ll_rtc_sync_by_adc(false);
      dacHardwareEnabled = true;
      isrLastDacLevel = 0;
      delayMicroseconds(500);
    }
    rampDacTo(isrLastDacLevel, target, 1500);
  }

  activeIdleMode = mode;
  if (announce) {
    Serial.printf("[DAC] idle_mode=%s dacEnabled=%s gpio26=%s timerRunning=false maxDac=%u\n",
                  AudioDsp::dacIdleModeName(mode),
                  dacHardwareEnabled ? "true" : "false",
                  dacHardwareEnabled ? "dac" : "OUTPUT_LOW",
                  (unsigned)dacShaper.maxLevel());
  }
}

void runIdleNoiseAbTest() {
  halfDuplex.setPlaying(true, millis());
#ifdef YARAANI_AUDIO_LAN_ENABLED
  AudioLan::setMicSpeechActive(false);
#endif
  vad.resetTurnPreserveNoise();
  clearPreRoll();

  Serial.println("[IDLE-AB] START: Comparing 3 idle states (4.0s each, DAC timer OFF, MAX_DAC=16)...");
  Serial.println("[IDLE-AB] STEP 1/3: DAC ENABLED, idle=8 (midpoint) — listen for hiss...");
  applyDacIdleMode(AudioDsp::DacIdleMode::DacMidpoint, true);
  delay(4000);

  Serial.println("[IDLE-AB] STEP 2/3: DAC ENABLED, idle=0 (zero code, DAC powered) — listen for hiss...");
  applyDacIdleMode(AudioDsp::DacIdleMode::DacZero, true);
  delay(4000);

  Serial.println("[IDLE-AB] STEP 3/3: DAC DISABLED + GPIO26=OUTPUT LOW (GND clamp) — listen for silence...");
  applyDacIdleMode(AudioDsp::DacIdleMode::DisabledLow, true);
  delay(4000);

  Serial.println("[IDLE-AB] DONE: Staying in production default (dac_disabled_low).");
  halfDuplex.setPlaying(false, millis());
}

void writeReactiveLedDuty(uint16_t duty) {
  if (duty > AudioLedPwm::MaxDuty) duty = AudioLedPwm::MaxDuty;
  if (duty != currentLedDuty) {
    ledcWrite(AudioLedPwm::Channel, duty);
    currentLedDuty = duty;
  }
}

void initReactiveLedsOff() {
  // Clamp GPIO18 LOW before attaching LEDC so there is zero boot glitch or flash (GPIO19 untouched).
  digitalWrite(AudioPins::ReactiveLed, LOW);
  pinMode(AudioPins::ReactiveLed, OUTPUT);
  ledcSetup(AudioLedPwm::Channel, AudioLedPwm::FrequencyHz, AudioLedPwm::ResolutionBits);
  ledcAttachPin(AudioPins::ReactiveLed, AudioLedPwm::Channel);
  ledcWrite(AudioLedPwm::Channel, 0);
  currentLedDuty = 0;
  reactiveLedController.forceOff();
}

void forceReactiveLedsOff() {
  reactiveLedController.forceOff();
  writeReactiveLedDuty(0);
}

void resetLedPlaybackTracking(uint32_t inputRateHz) {
  // ~16 ms block size at all supported playback rates (256 @ 16kHz, 192 @ 12kHz, 128 @ 8kHz).
  uint16_t target = static_cast<uint16_t>((inputRateHz * 16u) / 1000u);
  if (target < 64) target = 64;
  if (target > 256) target = 256;
  isrEnvBlockTarget = target;
  isrEnvSum = 0;
  isrEnvSumSq = 0;
  isrEnvMin = 512;
  isrEnvMax = -512;
  isrEnvCount = 0;
  isrPubSum = 0;
  isrPubSumSq = 0;
  isrPubMin = 512;
  isrPubMax = -512;
  isrPubCount = 0;
  lastConsumedEnvSeq = isrPubSeq;
  lastLedServiceMs = millis();
  diagLastPlaybackPeakEnv = 0.0f;
  diagLastPlaybackMaxDuty = 0;
  diagLastPlaybackEnvBlocks = 0;
  diagLastPlaybackActiveBlocks = 0;
  forceReactiveLedsOff();
}

// Called periodically (~4..16 ms) on Core 1 during active playback — NEVER inside ISR!
void serviceAudioReactiveLeds(bool playbackActive) {
  if (activeLedMode == LedMode::ManualOff || !playbackActive || !isrPlaybackRunning) {
    forceReactiveLedsOff();
    return;
  }

  // Wait-free seqlock snapshot of the latest completed 16 ms played-PCM block.
  const uint32_t seq1 = isrPubSeq;
  if (seq1 == lastConsumedEnvSeq) {
    // No new block yet; if stalled > 40 ms without fresh audio samples, decay smoothly to OFF.
    const uint32_t nowMs = millis();
    const uint32_t dtMs = nowMs - lastLedServiceMs;
    if (dtMs >= 40) {
      lastLedServiceMs = nowMs;
      const AudioDsp::AudioEnvelopeSample zeroSample{};
      const auto out = reactiveLedController.update(zeroSample, false, static_cast<float>(dtMs));
      writeReactiveLedDuty(out.pwmDuty);
    }
    return;
  }

  int32_t sum = isrPubSum;
  uint32_t sumSq = isrPubSumSq;
  int32_t minS = isrPubMin;
  int32_t maxS = isrPubMax;
  uint16_t cnt = isrPubCount;
  const uint32_t seq2 = isrPubSeq;
  if (seq1 != seq2) {
    // ISR updated concurrently; next loop iteration (~2..4 ms) reads the clean snapshot.
    return;
  }
  lastConsumedEnvSeq = seq2;

  const uint32_t nowMs = millis();
  uint32_t dtMs = nowMs - lastLedServiceMs;
  if (dtMs == 0) dtMs = 16;
  lastLedServiceMs = nowMs;

  const auto envSample = AudioDsp::AudioReactiveLedController::computeEnvelopeFromAccumulators(
      sum, sumSq, minS, maxS, cnt, 512.0f);
  const auto out = reactiveLedController.update(envSample, true, static_cast<float>(dtMs));
  writeReactiveLedDuty(out.pwmDuty);

  diagLastPlaybackEnvBlocks++;
  if (out.gateOpen) diagLastPlaybackActiveBlocks++;
  if (out.envelope > diagLastPlaybackPeakEnv) diagLastPlaybackPeakEnv = out.envelope;
  if (out.pwmDuty > diagLastPlaybackMaxDuty) diagLastPlaybackMaxDuty = out.pwmDuty;
}

void printLedDiagnostics() {
  const auto lastOut = reactiveLedController.lastOutput();
  const auto& cfg = reactiveLedController.config();
  Serial.printf("[LED] mode=%s topology=dual_parallel gpio=%u(ch%u) pwmHz=%lu resBits=%u duty=%u/%u env=%.3f gate=%s lastPlayPeakEnv=%.3f lastPlayMaxDuty=%u blocks=%lu activeBlocks=%lu noiseGate=%.3f/%.3f\n",
                activeLedMode == LedMode::Auto ? "auto_reactive" : "manual_off",
                (unsigned)AudioPins::ReactiveLed,
                (unsigned)AudioLedPwm::Channel,
                (unsigned long)AudioLedPwm::FrequencyHz,
                (unsigned)AudioLedPwm::ResolutionBits,
                (unsigned)currentLedDuty,
                (unsigned)AudioLedPwm::MaxDuty,
                lastOut.envelope,
                lastOut.gateOpen ? "open" : "closed",
                diagLastPlaybackPeakEnv,
                (unsigned)diagLastPlaybackMaxDuty,
                (unsigned long)diagLastPlaybackEnvBlocks,
                (unsigned long)diagLastPlaybackActiveBlocks,
                cfg.noiseGateOpen,
                cfg.noiseGateClose);
}

void runLedPulseTest() {
  const uint16_t steps[4] = {256, 614, 1023, 0};
  const char* labels[4] = {"25%", "60%", "100%", "OFF"};
  Serial.printf("[LED-TEST] Dual parallel LEDs on GPIO%u (ch%u) pulse check (DAC2 disabled)...\n",
                (unsigned)AudioPins::ReactiveLed,
                (unsigned)AudioLedPwm::Channel);
  applyDacIdleMode(AudioDsp::DacIdleMode::DisabledLow, false);
  forceReactiveLedsOff();
  for (int i = 0; i < 4; ++i) {
    writeReactiveLedDuty(steps[i]);
    Serial.printf("[LED-TEST] GPIO%u level=%s duty=%u/%u\n",
                  (unsigned)AudioPins::ReactiveLed,
                  labels[i],
                  (unsigned)steps[i],
                  (unsigned)AudioLedPwm::MaxDuty);
    if (i < 3) delay(550);
  }
  Serial.println("[LED-TEST] Pulse test DONE (LEDs OFF).");
}

void runLedPwmLevelsTest() {
  const uint16_t steps[5] = {102, 358, 716, 1023, 0};
  const char* labels[5] = {"10%", "35%", "70%", "100%", "OFF"};
  Serial.printf("[LED-TEST] Dual parallel PWM levels on GPIO%u (DAC2 disabled — verify zero LM386 PWM noise)...\n",
                (unsigned)AudioPins::ReactiveLed);
  applyDacIdleMode(AudioDsp::DacIdleMode::DisabledLow, false);
  for (int i = 0; i < 5; ++i) {
    writeReactiveLedDuty(steps[i]);
    Serial.printf("[LED-TEST] GPIO%u level=%s duty=%u/%u\n",
                  (unsigned)AudioPins::ReactiveLed,
                  labels[i],
                  (unsigned)steps[i],
                  (unsigned)AudioLedPwm::MaxDuty);
    if (i < 4) delay(650);
  }
  Serial.println("[LED-TEST] PWM levels test DONE (LEDs OFF).");
}

void runLedSmoothFadeTest() {
  Serial.printf("[LED-TEST] Smooth 25 kHz PWM fade ramp on GPIO%u (2 cycles 0->100%%->0, DAC2 disabled for LM386 noise check)...\n",
                (unsigned)AudioPins::ReactiveLed);
  applyDacIdleMode(AudioDsp::DacIdleMode::DisabledLow, false);
  forceReactiveLedsOff();

  for (int cycle = 1; cycle <= 2; ++cycle) {
    Serial.printf("[LED-TEST] Fade cycle %d/2 (0 -> 100%% -> 0)...\n", cycle);
    for (int step = 0; step <= 64; ++step) {
      const float x = static_cast<float>(step) / 64.0f;
      const uint16_t d = static_cast<uint16_t>(powf(x, 1.8f) * AudioLedPwm::MaxDuty + 0.5f);
      writeReactiveLedDuty(d);
      delay(15);
    }
    for (int step = 64; step >= 0; --step) {
      const float x = static_cast<float>(step) / 64.0f;
      const uint16_t d = static_cast<uint16_t>(powf(x, 1.8f) * AudioLedPwm::MaxDuty + 0.5f);
      writeReactiveLedDuty(d);
      delay(15);
    }
    writeReactiveLedDuty(0);
    delay(200);
  }

  forceReactiveLedsOff();
  Serial.println("[LED-TEST] Smooth fade ramp DONE (LEDs OFF).");
}

void resetIsrTelemetry(bool useLocal, uint8_t osrShift, int32_t alphaNum, int16_t scaleNum) {
  dacShaper.setAlphaNum(alphaNum);
  dacShaper.reset();
  isrUseLocalRing = useLocal;
  isrLocalFeedEnded = !useLocal;
  isrOsrShift = osrShift;
  isrOsrFactor = static_cast<uint8_t>(1u << osrShift);
  isrScaleNum = scaleNum;
  isrFadeOutRemaining = 0;
  isrPrevPcm = 0;
  isrCurPcm = 0;
  isrSubStep = 0;
  isrMinDacObserved = 255;
  isrMaxDacObserved = 0;
  isrLastTickUs = 0;
  isrMaxTickGapUs = 0;
  isrDacTicksPlayed = 0;
  isrInputSamplesPlayed = 0;
  isrUnderruns = 0;
  isrPlaybackDone = false;
}

// Local direct-from-Flash Arabic speech benchmark (zero Wi-Fi/WSS, strictly MAX_DAC=16) for
// objective 8 / 12 / 16 kHz, Noise Shaping, and Direct vs WSS A/B/C listening on LM386.
void runLocalBenchClip(const char* modeName,
                       const int8_t* progmemClip,
                       size_t clipLen,
                       uint32_t clipRateHz,
                       uint8_t osrShift,
                       int32_t alphaNum,
                       int16_t scaleNum) {
  const uint32_t targetDacHz = clipRateHz * (1u << osrShift);
  const uint32_t ticksPerSample = resolveTimerTicks(clipRateHz, osrShift);

  halfDuplex.setPlaying(true, millis());
#ifdef YARAANI_AUDIO_LAN_ENABLED
  AudioLan::setMicSpeechActive(false);
#endif
  vad.resetTurnPreserveNoise();
  clearPreRoll();

  localBenchRing.clear();
  resetIsrTelemetry(true, osrShift, alphaNum, scaleNum);
  resetLedPlaybackTracking(clipRateHz);

  // Pre-fill 2048 samples from PROGMEM into RAM ring before starting hardware timer
  size_t fed = 0;
  int8_t stage[256];
  while (fed < clipLen && localBenchRing.freeSpace() >= sizeof(stage)) {
    const size_t n = (clipLen - fed) < sizeof(stage) ? (clipLen - fed) : sizeof(stage);
    for (size_t i = 0; i < n; ++i) stage[i] = static_cast<int8_t>(pgm_read_byte(progmemClip + fed + i));
    fed += localBenchRing.write(stage, n);
  }
  if (fed >= clipLen) isrLocalFeedEnded = true;

  beginDacOutputForPlayback();
  Serial.printf("[DAC] playback_start src=%s inRateHz=%lu targetDacHz=%lu osr=%ux nsAlpha=%d/16 scale=%d/16 safety=%s maxDac=%u\n",
                modeName,
                (unsigned long)clipRateHz,
                (unsigned long)targetDacHz,
                (unsigned)(1u << osrShift),
                (int)alphaNum,
                (int)scaleNum,
                dacShaper.safetyModeName(),
                (unsigned)dacShaper.maxLevel());

  timerAlarmWrite(dacTimer, ticksPerSample, true);
  const uint32_t playStartUs = micros();
  isrPlaybackRunning = true;
  timerAlarmEnable(dacTimer);

  while (!isrPlaybackDone) {
    serviceAudioReactiveLeds(true);
    if (fed < clipLen && localBenchRing.freeSpace() >= 128) {
      const size_t n = (clipLen - fed) < sizeof(stage) ? (clipLen - fed) : sizeof(stage);
      for (size_t i = 0; i < n; ++i) stage[i] = static_cast<int8_t>(pgm_read_byte(progmemClip + fed + i));
      fed += localBenchRing.write(stage, n);
      if (fed >= clipLen) isrLocalFeedEnded = true;
    } else {
      delay(2);
    }
  }

  timerAlarmDisable(dacTimer);
  isrPlaybackRunning = false;
  forceReactiveLedsOff();
  const uint32_t elapsedUs = micros() - playStartUs;
  // Pop-free ramp down + disable DAC2 + clamp GPIO26 OUTPUT LOW (or active diagnostic idle mode)
  applyDacIdleMode(activeIdleMode, false);

  dacShaper.setAlphaNum(wssPreferredAlphaNum);

  const uint32_t ticks = isrDacTicksPlayed;
  const uint32_t actualDacHz = elapsedUs > 1000 ? static_cast<uint32_t>((uint64_t)ticks * 1000000ULL / elapsedUs) : 0;
  Serial.printf("[DAC] playback_end src=%s inRateHz=%lu targetDacHz=%lu actualDacHz=%lu maxTickGapUs=%lu inSamples=%lu dacTicks=%lu underruns=%lu minDac=%u maxDac=%u ledPeakEnv=%.3f ledMaxDuty=%u ledBlocks=%lu/%lu\n",
                modeName,
                (unsigned long)clipRateHz,
                (unsigned long)targetDacHz,
                (unsigned long)actualDacHz,
                (unsigned long)isrMaxTickGapUs,
                (unsigned long)isrInputSamplesPlayed,
                (unsigned long)ticks,
                (unsigned long)isrUnderruns,
                (unsigned)isrMinDacObserved,
                (unsigned)isrMaxDacObserved,
                diagLastPlaybackPeakEnv,
                (unsigned)diagLastPlaybackMaxDuty,
                (unsigned long)diagLastPlaybackActiveBlocks,
                (unsigned long)diagLastPlaybackEnvBlocks);

  halfDuplex.setPlaying(false, millis());
}

static bool micWasSuspendedOrPlaying = false;

static uint32_t calcCrc32(const uint8_t* data, size_t n) {
  uint32_t crc = 0xFFFFFFFFu;
  for (size_t i = 0; i < n; ++i) {
    crc ^= data[i];
    for (int b = 0; b < 8; ++b) {
      crc = (crc >> 1) ^ (0xEDB88320u & (0u - (crc & 1u)));
    }
  }
  return ~crc;
}

static void initMicAdcDirect() {
  analogReadResolution(12);
  analogSetPinAttenuation(AudioPins::MicAdc, ADC_11db);
  adc1_config_width(ADC_WIDTH_BIT_12);
  adc1_config_channel_atten(AudioPins::MicAdcChannel, ADC_ATTEN_DB_12);
}

static void measureAdcBlock(const char* label, size_t samples = 1600) {
  uint32_t minV = 4095, maxV = 0, clipped = 0;
  double sum = 0.0, sumSq = 0.0;
  uint32_t nextUs = micros();
  for (size_t i = 0; i < samples; ++i) {
    while (int32_t(micros() - nextUs) < 0) {}
    const uint16_t v = static_cast<uint16_t>(adc1_get_raw(AudioPins::MicAdcChannel));
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
    if (v <= 4 || v >= 4091) clipped++;
    sum += v;
    sumSq += static_cast<double>(v) * v;
    nextUs += SamplePeriodUs;
  }
  const double mean = sum / samples;
  const double var = (sumSq / samples) - (mean * mean);
  const double sd = var > 0.0 ? sqrt(var) : 0.0;
  const uint32_t mv = analogReadMilliVolts(AudioPins::MicAdc);
  // Restore direct ADC1 config after analogReadMilliVolts
  initMicAdcDirect();
  Serial.printf("[MIC-DIAG] %s: meanAdc=%.1f mV=%lu min=%lu max=%lu stdAdc=%.2f clipped=%lu/%u bias=%s\n",
                label,
                mean,
                (unsigned long)mv,
                (unsigned long)minV,
                (unsigned long)maxV,
                sd,
                (unsigned long)clipped,
                (unsigned)samples,
                AudioDsp::micBiasHealthName(AudioDsp::classifyMicBias(static_cast<float>(mean))));
}

// Root-cause isolation test ('D'): compares GPIO34 ADC across Current vs AudioBench-DAC vs WiFi-OFF
// to prove whether high dcAdc (~3970) is software/DAC/Wi-Fi or external electrical voltage on GPIO34.
void runMicAdcIsolationDiag() {
  halfDuplex.setPlaying(true, millis());
#ifdef YARAANI_AUDIO_LAN_ENABLED
  AudioLan::setMicSpeechActive(false);
#endif
  Serial.println("=== [MIC-DIAG] GPIO34 ADC Isolation Test (AudioBench vs Production) ===");
  measureAdcBlock("A_current_wifiON_dacOffLow_sync0");

  // B: AudioBench-identical DAC state (DAC2 enabled @ 0, rtc_sync=true), Wi-Fi still ON
  dac_ll_rtc_sync_by_adc(true);
  applyDacIdleMode(AudioDsp::DacIdleMode::DacZero, false);
  delay(80);
  measureAdcBlock("B_audiobenchDAC_wifiON_dac0_sync1");

#ifdef YARAANI_AUDIO_LAN_ENABLED
  // C: AudioBench-exact state (Wi-Fi OFF, DAC2 @ 0, rtc_sync=true)
  AudioLan::setWorkerPaused(true);
  delay(40);
  WiFi.disconnect(false);
  WiFi.mode(WIFI_OFF);
  delay(150);
  initMicAdcDirect();
  measureAdcBlock("C_audiobenchExact_wifiOFF_dac0_sync1");

  // Restore Wi-Fi STA and production silent DAC clamp cleanly
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  AudioLan::setWorkerPaused(false);
#endif
  dac_ll_rtc_sync_by_adc(false);
  applyDacIdleMode(AudioDsp::DacIdleMode::DisabledLow, false);
  initMicAdcDirect();
  micProcessor.resetDcOnly();
  Serial.println("=== [MIC-DIAG] DONE (restored Wi-Fi STA + DAC-OFF GPIO26=LOW) ===");
  halfDuplex.setPlaying(false, millis());
}

// Raw unfiltered 3-second ADC capture ('R'): captures 24,000 raw 12-bit samples @ 8 kHz BEFORE
// any filter or gain, reports actualRate/late/mean/mV/std/clip, and streams u16le + CRC32 over Serial.
void runRawMicCapture3s() {
  constexpr size_t RawSamples = 8000 * 3; // 3.0 s @ 8 kHz = 48 KB temporary heap allocation
  halfDuplex.setPlaying(true, millis());
#ifdef YARAANI_AUDIO_LAN_ENABLED
  AudioLan::setMicSpeechActive(false);
#endif
  applyDacIdleMode(AudioDsp::DacIdleMode::DisabledLow, false);

  uint16_t* buf = static_cast<uint16_t*>(malloc(RawSamples * sizeof(uint16_t)));
  if (!buf) {
    Serial.println("[RAW-MIC] ERROR alloc failed");
    halfDuplex.setPlaying(false, millis());
    return;
  }

  Serial.println("[RAW-MIC] RECORDING 3.0s @ 8000Hz (unfiltered GPIO34)...");
  Serial.flush();
  const uint32_t startUs = micros();
  uint32_t nextUs = startUs;
  uint32_t late = 0;
  uint32_t minV = 4095, maxV = 0, clipped = 0;
  double sum = 0.0, sumSq = 0.0;
  for (size_t i = 0; i < RawSamples; ++i) {
    while (int32_t(micros() - nextUs) < 0) {}
    const uint16_t v = static_cast<uint16_t>(adc1_get_raw(AudioPins::MicAdcChannel));
    buf[i] = v;
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
    if (v <= 4 || v >= 4091) clipped++;
    sum += v;
    sumSq += static_cast<double>(v) * v;
    nextUs += SamplePeriodUs;
    if (int32_t(micros() - nextUs) > 0) late++;
  }
  const uint32_t elapsedUs = micros() - startUs;
  const uint32_t actualRate = elapsedUs > 0 ? static_cast<uint32_t>((uint64_t)RawSamples * 1000000ULL / elapsedUs) : 0;
  const double mean = sum / RawSamples;
  const double var = (sumSq / RawSamples) - (mean * mean);
  const double sd = var > 0.0 ? sqrt(var) : 0.0;
  const uint32_t mv = analogReadMilliVolts(AudioPins::MicAdc);
  initMicAdcDirect();
  const uint8_t* rawBytes = reinterpret_cast<const uint8_t*>(buf);
  const uint32_t crc = calcCrc32(rawBytes, RawSamples * sizeof(uint16_t));

#ifdef YARAANI_AUDIO_LAN_ENABLED
  AudioLan::setWorkerPaused(true);
  delay(40);
#endif
  Serial.printf("RAW_MIC %lu %u %lu %lu %.2f %lu %lu %lu %.2f %lu\n",
                (unsigned long)actualRate,
                (unsigned)RawSamples,
                (unsigned long)late,
                (unsigned long)crc,
                mean,
                (unsigned long)mv,
                (unsigned long)minV,
                (unsigned long)maxV,
                sd,
                (unsigned long)clipped);
  Serial.flush();
  Serial.write(rawBytes, RawSamples * sizeof(uint16_t));
  Serial.flush();
#ifdef YARAANI_AUDIO_LAN_ENABLED
  AudioLan::setWorkerPaused(false);
#endif
  free(buf);
  micProcessor.resetDcOnly();
  halfDuplex.setPlaying(false, millis());
}

// Measures acoustic speaker-to-mic bleed during LM386 playback ('B') to objectively evaluate
// whether acoustic barge-in is feasible without false self-interruption on this breadboard.
void runBleedFeasibilityTest() {
  halfDuplex.setPlaying(true, millis());
#ifdef YARAANI_AUDIO_LAN_ENABLED
  AudioLan::setMicSpeechActive(false);
#endif
  vad.resetTurnPreserveNoise();
  clearPreRoll();

  // 1. Measure quiet ambient mic RMS first (400 ms)
  float idleRmsSum = 0.0f;
  for (int f = 0; f < 10; ++f) {
    uint32_t nextUs = micros();
    for (size_t i = 0; i < FrameSamples; ++i) {
      while (int32_t(micros() - nextUs) < 0) {}
      rawAdcFrame[i] = static_cast<uint16_t>(adc1_get_raw(AudioPins::MicAdcChannel));
      nextUs += SamplePeriodUs;
    }
    idleRmsSum += micProcessor.processFrameDetailed(rawAdcFrame, pcmFrame, FrameSamples).rms;
  }
  const float idleRms = idleRmsSum / 10.0f;

  // 2. Play 1.6s of local 16kHz Arabic speech on LM386 while sampling MAX4466 for bleed ONLY
  const size_t clipLen = 16000 + 9600; // 1.6 s
  localBenchRing.clear();
  resetIsrTelemetry(true, 2, 8, 16);
  size_t fed = 0;
  int8_t stage[256];
  while (fed < clipLen && localBenchRing.freeSpace() >= sizeof(stage)) {
    const size_t n = (clipLen - fed) < sizeof(stage) ? (clipLen - fed) : sizeof(stage);
    for (size_t i = 0; i < n; ++i) stage[i] = static_cast<int8_t>(pgm_read_byte(LocalClip16k + fed + i));
    fed += localBenchRing.write(stage, n);
  }
  beginDacOutputForPlayback();
  timerAlarmWrite(dacTimer, resolveTimerTicks(16000, 2), true);
  isrPlaybackRunning = true;
  timerAlarmEnable(dacTimer);

  float bleedMaxRms = 0.0f;
  float bleedSumRms = 0.0f;
  int bleedFrames = 0;
  while (!isrPlaybackDone) {
    if (fed < clipLen && localBenchRing.freeSpace() >= 256) {
      const size_t n = (clipLen - fed) < sizeof(stage) ? (clipLen - fed) : sizeof(stage);
      for (size_t i = 0; i < n; ++i) stage[i] = static_cast<int8_t>(pgm_read_byte(LocalClip16k + fed + i));
      fed += localBenchRing.write(stage, n);
      if (fed >= clipLen) isrLocalFeedEnded = true;
    }
    // Sample 10 ms (80 samples) quickly to measure bleed without starving ring feed
    uint32_t nextUs = micros();
    for (size_t i = 0; i < 80; ++i) {
      while (int32_t(micros() - nextUs) < 0) {}
      rawAdcFrame[i] = static_cast<uint16_t>(adc1_get_raw(AudioPins::MicAdcChannel));
      nextUs += SamplePeriodUs;
    }
    const float r = micProcessor.processFrameDetailed(rawAdcFrame, pcmFrame, 80).rms;
    if (r > bleedMaxRms) bleedMaxRms = r;
    bleedSumRms += r;
    bleedFrames++;
  }
  timerAlarmDisable(dacTimer);
  isrPlaybackRunning = false;
  applyDacIdleMode(activeIdleMode, false);
  const float bleedAvgRms = bleedFrames > 0 ? (bleedSumRms / bleedFrames) : 0.0f;
  const float ratio = idleRms > 1.0f ? (bleedMaxRms / idleRms) : 0.0f;
  Serial.printf("[BLEED-TEST] idleRms=%.1f speakerBleedAvg=%.1f speakerBleedMax=%.1f bleedToIdleRatio=%.2fx recommendation=%s\n",
                idleRms,
                bleedAvgRms,
                bleedMaxRms,
                ratio,
                ratio > 1.8f ? "keep_half_duplex_echo_gate" : "barge_in_candidate");
  micProcessor.resetDcOnly();
  halfDuplex.setPlaying(false, millis());
}

void printBenchMenu() {
  Serial.println("=== Yaraani P27-B08 Audio Node (16kHz->64kHz NS8, MAX_DAC=16, Dual Parallel LEDs GPIO18) ===");
  Serial.println("  'L': LED status & envelope | 'X': Pulse Test GPIO18 | 'F': Smooth PWM Fade Ramp");
  Serial.println("  'P': PWM Steps (10/35/70/100/OFF) | 'K': LEDs OFF | 'A': Auto Reactive");
  Serial.println("  'D': GPIO34 ADC Isolation Diag | 'R': Raw 3s Mic Capture | 'B': Bleed Test");
  Serial.println("  '1'..'7': Local Speaker Benchmarks (5 = default 16kHz->64kHz NS=8/16)");
  Serial.println("  'e'/'t'/'s': WSS Rate 8k/12k/16k | 'n'/'m'/'o': NS 12/8/0 | 'I': Idle A/B/C | '?': Menu");
}

void pollSerialBenchCommands() {
  if (!Serial.available()) return;
#ifdef YARAANI_AUDIO_LAN_ENABLED
  if (AudioLan::isPlaybackActive()) return;
#endif
  const int ch = Serial.read();
  if (ch == 'D' || ch == 'd') {
    runMicAdcIsolationDiag();
  } else if (ch == 'R' || ch == 'r') {
    runRawMicCapture3s();
  } else if (ch == 'B' || ch == 'b') {
    runBleedFeasibilityTest();
  } else if (ch == 'I' || ch == 'i') {
    runIdleNoiseAbTest();
  } else if (ch == '8') {
    applyDacIdleMode(AudioDsp::DacIdleMode::DacMidpoint, true);
  } else if (ch == '0') {
    applyDacIdleMode(AudioDsp::DacIdleMode::DacZero, true);
  } else if (ch == 'G' || ch == 'g') {
    applyDacIdleMode(AudioDsp::DacIdleMode::DisabledLow, true);
  } else if (ch == '1') {
    runLocalBenchClip("local_8k_64k_ns12", LocalClip8k, LocalClip8kSamples, 8000, 3, 12, 16);
  } else if (ch == '2') {
    runLocalBenchClip("local_12k_48k_ns12", LocalClip12k, LocalClip12kSamples, 12000, 2, 12, 16);
  } else if (ch == '3') {
    runLocalBenchClip("local_12k_96k_ns12", LocalClip12k, LocalClip12kSamples, 12000, 3, 12, 16);
  } else if (ch == '4') {
    runLocalBenchClip("local_16k_64k_ns12", LocalClip16k, LocalClip16kSamples, 16000, 2, 12, 16);
  } else if (ch == '5') {
    runLocalBenchClip("local_16k_64k_ns8", LocalClip16k, LocalClip16kSamples, 16000, 2, 8, 16);
  } else if (ch == '6') {
    runLocalBenchClip("local_16k_64k_ns0", LocalClip16k, LocalClip16kSamples, 16000, 2, 0, 16);
  } else if (ch == '7') {
    runLocalBenchClip("local_16k_64k_gentle", LocalClip16k, LocalClip16kSamples, 16000, 2, 12, 12);
  } else if (ch == 'e' || ch == 'E') {
#ifdef YARAANI_AUDIO_LAN_ENABLED
    AudioLan::setPlaybackRateHz(8000);
#endif
    Serial.println("[WSS-CFG] Playback rate set to 8000 Hz (64 kHz 8x DAC)");
  } else if (ch == 't' || ch == 'T') {
#ifdef YARAANI_AUDIO_LAN_ENABLED
    AudioLan::setPlaybackRateHz(12000);
#endif
    Serial.println("[WSS-CFG] Playback rate set to 12000 Hz (48 kHz 4x DAC)");
  } else if (ch == 's' || ch == 'S') {
#ifdef YARAANI_AUDIO_LAN_ENABLED
    AudioLan::setPlaybackRateHz(16000);
#endif
    Serial.println("[WSS-CFG] Playback rate set to 16000 Hz (64 kHz 4x DAC)");
  } else if (ch == 'n' || ch == 'N') {
    wssPreferredAlphaNum = 12;
    Serial.println("[WSS-CFG] Noise shaping alpha set to 12/16");
  } else if (ch == 'm' || ch == 'M') {
    wssPreferredAlphaNum = 8;
    Serial.println("[WSS-CFG] Noise shaping alpha set to 8/16");
  } else if (ch == 'o' || ch == 'O') {
    wssPreferredAlphaNum = 0;
    Serial.println("[WSS-CFG] Noise shaping disabled (0/16)");
  } else if (ch == 'L' || ch == 'l') {
    printLedDiagnostics();
  } else if (ch == 'X' || ch == 'x') {
    runLedPulseTest();
  } else if (ch == 'F' || ch == 'f') {
    runLedSmoothFadeTest();
  } else if (ch == 'P' || ch == 'p') {
    runLedPwmLevelsTest();
  } else if (ch == 'K' || ch == 'k') {
    activeLedMode = LedMode::ManualOff;
    forceReactiveLedsOff();
    Serial.println("[LED] Forced OFF (manual_off). Send 'A' to re-enable auto audio-reactive mode.");
  } else if (ch == 'A' || ch == 'a') {
    activeLedMode = LedMode::Auto;
    forceReactiveLedsOff();
    Serial.println("[LED] Mode set to auto_reactive (LEDs remain OFF until playback starts).");
  } else if (ch == '?') {
    printBenchMenu();
  }
}

void setup() {
  // Initialize dual reactive LEDs strictly OFF before anything else so boot has zero flash.
  initReactiveLedsOff();

  // Start immediately in silent hardware ground-clamp idle (DAC2 OFF + GPIO26 OUTPUT LOW)
  // so LM386 sees zero RTC DAC rail hiss at boot and between utterances!
  dac_output_disable(DAC_CHANNEL_2);
  dacHardwareEnabled = false;
  applyDacIdleMode(AudioDsp::DacIdleMode::DisabledLow, false);

  Serial.begin(115200);
  initMicAdcDirect();

  micProcessor.reset();
  vad.reset();
  halfDuplex.reset();
  clearPreRoll();

  const uint8_t initShift = resolveOsrShiftForRate(DefaultPlaybackRateHz);
  dacTimer = timerBegin(0, 2, true); // 40 MHz tick
  timerAttachInterrupt(dacTimer, &onDacTimerIsr, true);
  timerAlarmWrite(dacTimer, resolveTimerTicks(DefaultPlaybackRateHz, initShift), true);
  timerAlarmDisable(dacTimer);

  Serial.printf("Yaraani Audio Node (yaraani-audio-01) ver=0.16.1-p27b08-audio-led mic=%uHz play=%uHz dacRate=%uHz(%ux) nsAlpha=%d/16 idle=%s frame=%u gain=%.1f safety=%s maxDac=%u led=GPIO%u(dual_parallel,ch%u) ledPwm=%luHz\n",
                (unsigned)SampleRateHz,
                (unsigned)DefaultPlaybackRateHz,
                (unsigned)(DefaultPlaybackRateHz * (1u << initShift)),
                (unsigned)(1u << initShift),
                (int)wssPreferredAlphaNum,
                AudioDsp::dacIdleModeName(activeIdleMode),
                (unsigned)FrameSamples,
                micProcessor.gain(),
                dacShaper.safetyModeName(),
                (unsigned)dacShaper.maxLevel(),
                (unsigned)AudioPins::ReactiveLed,
                (unsigned)AudioLedPwm::Channel,
                (unsigned long)AudioLedPwm::FrequencyHz);
  printBenchMenu();

#ifdef YARAANI_AUDIO_LAN_ENABLED
  AudioLan::begin(SampleRateHz, YARAANI_LM386_CONDITIONING_VERIFIED != 0, DefaultPlaybackRateHz);
#else
  Serial.println("AudioSecrets.h not found: running in local bench-safe diagnostic mode (no Wi-Fi).");
#endif
}

void runPlaybackStep() {
#ifdef YARAANI_AUDIO_LAN_ENABLED
  if (!AudioLan::isPlaybackActive()) return;

  const uint32_t streamRateHz = AudioLan::currentPlaybackRateHz();
  const uint8_t osrShift = resolveOsrShiftForRate(streamRateHz);
  const uint32_t targetDacHz = streamRateHz * (1u << osrShift);
  const uint32_t ticksPerSample = resolveTimerTicks(streamRateHz, osrShift);

  // Smart pre-buffer: wait up to 450 ms OR until stream ends OR >= 1.5 s buffered.
  const size_t deepPrebuffer = (streamRateHz * 3u) / 2u;
  const uint32_t prebufWaitStart = millis();
  while (AudioLan::isPlaybackActive() &&
         !AudioLan::isPlaybackAbortRequested() &&
         AudioLan::playbackBufferedSamples() < deepPrebuffer &&
         !AudioLan::isPlaybackStreamEnded() &&
         !AudioDsp::elapsedMs(millis(), prebufWaitStart, 450)) {
    delay(5);
  }
  const size_t minPrebuffer = streamRateHz / 5u;
  while (AudioLan::isPlaybackActive() &&
         !AudioLan::isPlaybackAbortRequested() &&
         AudioLan::playbackBufferedSamples() < minPrebuffer &&
         !AudioLan::isPlaybackStreamEnded() &&
         !AudioDsp::elapsedMs(millis(), prebufWaitStart, 1500)) {
    delay(5);
  }

  if (!AudioLan::isPlaybackActive() || AudioLan::isPlaybackAbortRequested()) {
    const uint32_t abortedTurn = AudioLan::currentTurnId();
    forceReactiveLedsOff();
    AudioLan::finishPlaybackTurn(abortedTurn);
    return;
  }

  const uint32_t turnId = AudioLan::currentTurnId();
  const size_t initialBuffered = AudioLan::playbackBufferedSamples();
  const bool fullyBufferedBeforeStart = AudioLan::isPlaybackStreamEnded();

  halfDuplex.setPlaying(true, millis());
  AudioLan::setMicSpeechActive(false);
  vad.resetTurnPreserveNoise();
  clearPreRoll();

  resetIsrTelemetry(false, osrShift, wssPreferredAlphaNum, wssPreferredScaleNum);
  resetLedPlaybackTracking(streamRateHz);
  timerAlarmWrite(dacTimer, ticksPerSample, true);

  beginDacOutputForPlayback();

  AudioLan::UplinkMessage ev{};
  ev.kind = AudioLan::MicEventKind::PlaybackStarted;
  ev.turnId = turnId;
  AudioLan::enqueueUplink(ev, 10);

  Serial.printf("[DAC] playback_start src=wss turn=%lu inRateHz=%lu buffered=%u fullBuf=%s targetDacHz=%lu osr=%ux nsAlpha=%d/16 scale=%d/16 safety=%s maxDac=%u\n",
                (unsigned long)turnId,
                (unsigned long)streamRateHz,
                (unsigned)initialBuffered,
                fullyBufferedBeforeStart ? "true" : "false",
                (unsigned long)targetDacHz,
                (unsigned)(1u << osrShift),
                (int)wssPreferredAlphaNum,
                (int)wssPreferredScaleNum,
                dacShaper.safetyModeName(),
                (unsigned)dacShaper.maxLevel());

  const uint32_t playStartUs = micros();
  isrPlaybackRunning = true;
  timerAlarmEnable(dacTimer);

  while (!isrPlaybackDone && AudioLan::isPlaybackActive() && !AudioLan::isPlaybackAbortRequested()) {
    serviceAudioReactiveLeds(true);
    delay(4);
  }

  timerAlarmDisable(dacTimer);
  isrPlaybackRunning = false;
  forceReactiveLedsOff();
  const uint32_t elapsedUs = micros() - playStartUs;

  const bool playbackCompleted = isrPlaybackDone && !AudioLan::isPlaybackAbortRequested() && AudioLan::isPlaybackStreamEnded();
  // Pop-free smooth ramp down to 0, power OFF DAC2, and clamp GPIO26 OUTPUT LOW (GND)!
  applyDacIdleMode(activeIdleMode, false);

  const uint32_t ticks = isrDacTicksPlayed;
  const uint32_t inSamples = isrInputSamplesPlayed;
  const uint32_t underruns = isrUnderruns;
  diagTotalUnderruns += underruns;
  const uint32_t actualDacHz = elapsedUs > 1000 ? static_cast<uint32_t>((uint64_t)ticks * 1000000ULL / elapsedUs) : 0;

  Serial.printf("[DAC] playback_end src=wss turn=%lu inRateHz=%lu targetDacHz=%lu actualDacHz=%lu maxTickGapUs=%lu inSamples=%lu dacTicks=%lu underruns=%lu minDac=%u maxDac=%u ledPeakEnv=%.3f ledMaxDuty=%u ledBlocks=%lu/%lu\n",
                (unsigned long)turnId,
                (unsigned long)streamRateHz,
                (unsigned long)targetDacHz,
                (unsigned long)actualDacHz,
                (unsigned long)isrMaxTickGapUs,
                (unsigned long)inSamples,
                (unsigned long)ticks,
                (unsigned long)underruns,
                (unsigned)isrMinDacObserved,
                (unsigned)isrMaxDacObserved,
                diagLastPlaybackPeakEnv,
                (unsigned)diagLastPlaybackMaxDuty,
                (unsigned long)diagLastPlaybackActiveBlocks,
                (unsigned long)diagLastPlaybackEnvBlocks);

  AudioLan::finishPlaybackTurn(turnId);
  halfDuplex.setPlaying(false, millis());

  AudioLan::UplinkMessage doneEv{};
  doneEv.kind = AudioLan::MicEventKind::PlaybackEnded;
  doneEv.turnId = turnId;
  doneEv.playedSamples = inSamples;
  doneEv.playbackCompleted = playbackCompleted;
  AudioLan::enqueueUplink(doneEv, 10);
#endif
}

void runMicCaptureFrame() {
  const uint32_t nowMs = millis();
#ifdef YARAANI_AUDIO_LAN_ENABLED
  halfDuplex.setServerSuspended(AudioLan::isServerMicSuspended());
#endif

  if (!halfDuplex.canCaptureMic(nowMs)) {
#ifdef YARAANI_AUDIO_LAN_ENABLED
    AudioLan::setMicSpeechActive(false);
#endif
    vad.resetTurnPreserveNoise();
    clearPreRoll();
    micWasSuspendedOrPlaying = true;
    delay(10);
    return;
  }

  if (micWasSuspendedOrPlaying) {
    micWasSuspendedOrPlaying = false;
    micProcessor.resetDcOnly();
  }

  // Deterministic paced 12-bit direct ADC1 capture on GPIO 34 (no per-sample pinMode overhead!).
  const uint32_t capStartUs = micros();
  uint32_t nextUs = capStartUs;
  uint32_t lateSamples = 0;
  for (size_t i = 0; i < FrameSamples; ++i) {
    while (int32_t(micros() - nextUs) < 0) {}
    rawAdcFrame[i] = static_cast<uint16_t>(adc1_get_raw(AudioPins::MicAdcChannel));
    nextUs += SamplePeriodUs;
    if (int32_t(micros() - nextUs) > 0) lateSamples++;
  }
  const uint32_t capElapsedUs = micros() - capStartUs;
  if (capElapsedUs > 0) {
    diagLastActualRateHz = static_cast<uint32_t>((uint64_t)FrameSamples * 1000000ULL / capElapsedUs);
  }
  diagTotalAdcLate += lateSamples;

  const auto metrics = micProcessor.processFrameDetailed(rawAdcFrame, pcmFrame, FrameSamples);
  diagWindowAdcClipped += metrics.clippedAdcSamples;
  const auto action = vad.observeFrame(metrics.rms);
  if (action == AudioDsp::VadAction::SpeechStarted || action == AudioDsp::VadAction::SpeechContinue) {
    micProcessor.adaptGainOnActiveSpeech(metrics.rms, metrics.softLimitedSamples);
  }

#ifdef YARAANI_AUDIO_LAN_ENABLED
  AudioLan::setMicSpeechActive(vad.inSpeech());
  if (AudioLan::isWsConnected()) {
    if (action == AudioDsp::VadAction::SpeechStarted) {
      diagSpeechStarts++;
      curUtteranceFrames = 0;
      curUtteranceSamples = 0;
      curUtteranceDropStart = AudioLan::uplinkFramesDropped();
      curUtteranceStartedMs = nowMs;

      AudioLan::UplinkMessage startMsg{};
      startMsg.kind = AudioLan::MicEventKind::SpeechStart;
      AudioLan::enqueueUplink(startMsg, 10);

      const size_t flushedPreRoll = preRollCount;
      // Flush buffered pre-roll frames first so utterance onset is never clipped!
      const size_t oldest = (preRollHead + PreRollFrames - preRollCount) % PreRollFrames;
      for (size_t k = 0; k < preRollCount; ++k) {
        const size_t idx = (oldest + k) % PreRollFrames;
        AudioLan::UplinkMessage pr{};
        pr.kind = AudioLan::MicEventKind::PcmFrame;
        pr.sampleCount = FrameSamples;
        memcpy(pr.samples, preRollRing[idx], FrameSamples * sizeof(int16_t));
        if (AudioLan::enqueueUplink(pr, 2)) {
          curUtteranceFrames++;
          curUtteranceSamples += FrameSamples;
        }
      }
      clearPreRoll();

      AudioLan::UplinkMessage cur{};
      cur.kind = AudioLan::MicEventKind::PcmFrame;
      cur.sampleCount = FrameSamples;
      memcpy(cur.samples, pcmFrame, FrameSamples * sizeof(int16_t));
      if (AudioLan::enqueueUplink(cur, 2)) {
        curUtteranceFrames++;
        curUtteranceSamples += FrameSamples;
      }

      Serial.printf("[VAD] speech_start rms=%.1f peak=%d nf=%.1f thr=%.1f preRoll=%u\n",
                    metrics.rms,
                    (int)metrics.peakPcm,
                    vad.noiseFloorRms(),
                    vad.startThreshold(),
                    (unsigned)flushedPreRoll);
    } else if (action == AudioDsp::VadAction::SpeechContinue) {
      AudioLan::UplinkMessage cur{};
      cur.kind = AudioLan::MicEventKind::PcmFrame;
      cur.sampleCount = FrameSamples;
      memcpy(cur.samples, pcmFrame, FrameSamples * sizeof(int16_t));
      if (AudioLan::enqueueUplink(cur, 0)) {
        curUtteranceFrames++;
        curUtteranceSamples += FrameSamples;
      }
    } else if (action == AudioDsp::VadAction::SpeechEnded) {
      diagSpeechEnds++;
      AudioLan::UplinkMessage endMsg{};
      endMsg.kind = AudioLan::MicEventKind::SpeechEnd;
      AudioLan::enqueueUplink(endMsg, 15);
      clearPreRoll();

      const uint32_t droppedInUtt = AudioLan::uplinkFramesDropped() - curUtteranceDropStart;
      Serial.printf("[VAD] speech_end frames=%lu samples=%lu dropped=%lu durMs=%lu\n",
                    (unsigned long)curUtteranceFrames,
                    (unsigned long)curUtteranceSamples,
                    (unsigned long)droppedInUtt,
                    (unsigned long)(nowMs - curUtteranceStartedMs));
    } else {
      pushPreRoll(pcmFrame);
    }
  } else {
    pushPreRoll(pcmFrame);
  }
#else
  pushPreRoll(pcmFrame);
#endif

  if (AudioDsp::elapsedMs(nowMs, lastDiagAt, 2000)) {
    lastDiagAt = nowMs;
#ifdef YARAANI_AUDIO_LAN_ENABLED
    const uint32_t pcmSent = AudioLan::uplinkPcmFramesSent();
    const uint32_t pcmDrop = AudioLan::uplinkFramesDropped();
#else
    const uint32_t pcmSent = 0;
    const uint32_t pcmDrop = 0;
#endif
    Serial.printf("{\"node\":\"audio\",\"rateHz\":%u,\"actualRateHz\":%lu,\"lateAdc\":%lu,\"dcAdc\":%.1f,\"bias\":\"%s\",\"gain\":%.1f,\"rms\":%.1f,\"peak\":%d,\"clippedAdc\":%lu,\"noiseFloor\":%.1f,\"startThr\":%.1f,\"cal\":%s,\"inSpeech\":%s,\"starts\":%lu,\"ends\":%lu,\"pcmSent\":%lu,\"pcmDrop\":%lu,\"underruns\":%lu,\"safety\":\"%s\",\"maxDac\":%u,\"freeHeap\":%u}\n",
                  (unsigned)SampleRateHz,
                  (unsigned long)diagLastActualRateHz,
                  (unsigned long)diagTotalAdcLate,
                  metrics.dcOffsetAdc,
                  AudioDsp::micBiasHealthName(metrics.biasHealth),
                  micProcessor.gain(),
                  metrics.rms,
                  (int)metrics.peakPcm,
                  (unsigned long)diagWindowAdcClipped,
                  vad.noiseFloorRms(),
                  vad.startThreshold(),
                  vad.isCalibrated() ? "true" : "false",
                  vad.inSpeech() ? "true" : "false",
                  (unsigned long)diagSpeechStarts,
                  (unsigned long)diagSpeechEnds,
                  (unsigned long)pcmSent,
                  (unsigned long)pcmDrop,
                  (unsigned long)diagTotalUnderruns,
                  dacShaper.safetyModeName(),
                  (unsigned)dacShaper.maxLevel(),
                  ESP.getFreeHeap());
    diagWindowAdcClipped = 0;
  }
}

void loop() {
#ifdef YARAANI_AUDIO_LAN_ENABLED
  if (AudioLan::isPlaybackActive()) {
    runPlaybackStep();
    return;
  }
#endif
  // Guarantee LEDs stay strictly OFF whenever no audio playback is active on COM13
  // (covers standby, browser fallback audio, disconnect recovery, and mic listening).
  if (currentLedDuty != 0) {
    forceReactiveLedsOff();
  }
  pollSerialBenchCommands();
  runMicCaptureFrame();
}
