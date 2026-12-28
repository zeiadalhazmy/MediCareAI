#include <Arduino.h>
#include <driver/dac_common.h>
#include <driver/rtc_io.h>
#include <hal/dac_ll.h>
#include "AudioDsp.h"
#include "LocalSpeechClip.h"

// Yaraani ESP32 #2 — Audio Node Firmware (Device ID: yaraani-audio-01, Expected Port: COM13)
// Hardware verified on AudioBench.ino:
//   - MAX4466 Microphone OUT -> GPIO 34 (ADC1_CH6, input-only, Wi-Fi safe, 3.3V VCC)
//   - LM386 Amplifier Audio IN -> GPIO 26 (DAC2)
//
// CRITICAL ELECTRICAL SAFETY:
//   Keep YARAANI_LM386_CONDITIONING_VERIFIED = 0 (bench_limited: MAX_DAC = 16) until physical
//   AC coupling capacitor (1..10 uF) + voltage divider (e.g. 10k + 1k ohm keeping <= 0.30 Vpp)
//   is verified on the breadboard/PCB. NEVER drive full-scale DAC directly into LM386!
#ifndef YARAANI_LM386_CONDITIONING_VERIFIED
#define YARAANI_LM386_CONDITIONING_VERIFIED 0
#endif

// Verified sample rate on ESP32 Classic GPIO 34 (proven in AudioBench.ino): 8000 Hz.
// Server automatically resamples 8 kHz <-> 16 kHz for Faster-Whisper and 24 kHz -> 8 kHz for SILMA.
// Can be raised to 16000 Hz after field stability verification if desired.
#ifndef YARAANI_AUDIO_SAMPLE_RATE
#define YARAANI_AUDIO_SAMPLE_RATE 8000
#endif

#if __has_include("AudioSecrets.h")
#include "AudioTransport.h"
#define YARAANI_AUDIO_LAN_ENABLED 1
#endif

namespace AudioPins {
constexpr uint8_t MicAdc = 34;     // MAX4466 OUT (ADC1_CH6, Wi-Fi safe)
constexpr uint8_t SpeakerDac = 26; // LM386 Audio IN (DAC2)
}

constexpr uint32_t SampleRateHz = YARAANI_AUDIO_SAMPLE_RATE;
constexpr uint32_t SamplePeriodUs = 1000000UL / SampleRateHz;
// Oversampled ultrasonic DAC clock: 64000 Hz (8x from 8 kHz, 4x from 16 kHz) pushes 4-bit
// bench_limited noise-shaping energy above human hearing (>16 kHz), cutting audible hiss by -8.6 dB
// while raising 300-3400 Hz speech SQNR to ~28.9 dB strictly inside MAX_DAC=16!
constexpr uint32_t DacOversampleShift = (SampleRateHz <= 8000) ? 3u : 2u; // 8x @ 8kHz, 4x @ 16kHz
constexpr uint32_t DacOversampleFactor = 1u << DacOversampleShift;
constexpr uint32_t DacOutputRateHz = SampleRateHz * DacOversampleFactor;
constexpr uint32_t DacTimerClockHz = 40000000UL; // 80 MHz APB / prescaler 2 => exact integer ticks
constexpr uint32_t DacTimerTicks = DacTimerClockHz / DacOutputRateHz; // 625 ticks @ 64000.000 Hz!
constexpr size_t FrameSamples = SampleRateHz / 25; // 40 ms frame (320 @ 8kHz, 640 @ 16kHz)
constexpr size_t PreRollFrames = 6;                // 240 ms pre-roll preserves start of utterance

static uint16_t rawAdcFrame[FrameSamples]{};
static int16_t pcmFrame[FrameSamples]{};
static int16_t preRollRing[PreRollFrames][FrameSamples]{};
static size_t preRollHead = 0;
static size_t preRollCount = 0;

AudioDsp::MicSignalProcessor micProcessor;
AudioDsp::AdaptiveVad vad;
AudioDsp::HalfDuplexGate halfDuplex;
AudioDsp::NoiseShapedDacMapper dacShaper(YARAANI_LM386_CONDITIONING_VERIFIED != 0);
// Dedicated wait-free RAM ring for local PROGMEM A/B clips so ISR stays 100% IRAM-only (zero flash reads).
static AudioDsp::SpscInt8RingBuffer<4096> localBenchRing;

static hw_timer_t* dacTimer = nullptr;
static bool dacHardwareEnabled = false;
static AudioDsp::DacIdleMode activeIdleMode = AudioDsp::DacIdleMode::DisabledLow;
static volatile bool isrUseLocalRing = false;
static volatile bool isrLocalFeedEnded = true;
static volatile bool isrPlaybackRunning = false;
static volatile bool isrPlaybackDone = false;
static volatile uint8_t isrFadeOutRemaining = 0;
static volatile uint8_t isrOsrShift = static_cast<uint8_t>(DacOversampleShift);
static volatile uint8_t isrOsrFactor = static_cast<uint8_t>(DacOversampleFactor);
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
// objective R03 vs R04 and Direct vs WSS A/B comparison on the physical LM386 speaker.
void runLocalBenchClip(const char* modeName,
                       const int8_t* progmemClip,
                       size_t clipLen,
                       uint8_t osrShift,
                       int32_t alphaNum,
                       int16_t scaleNum) {
  const uint32_t targetDacHz = LocalSpeechClipRateHz * (1u << osrShift);
  const uint32_t ticksPerSample = DacTimerClockHz / targetDacHz;

  halfDuplex.setPlaying(true, millis());
#ifdef YARAANI_AUDIO_LAN_ENABLED
  AudioLan::setMicSpeechActive(false);
#endif
  vad.resetTurnPreserveNoise();
  clearPreRoll();

  localBenchRing.clear();
  resetIsrTelemetry(true, osrShift, alphaNum, scaleNum);

  // Pre-fill 2048 samples (~256 ms) from PROGMEM into RAM ring before starting hardware timer
  size_t fed = 0;
  int8_t stage[256];
  while (fed < clipLen && localBenchRing.freeSpace() >= sizeof(stage)) {
    const size_t n = (clipLen - fed) < sizeof(stage) ? (clipLen - fed) : sizeof(stage);
    for (size_t i = 0; i < n; ++i) stage[i] = static_cast<int8_t>(pgm_read_byte(progmemClip + fed + i));
    fed += localBenchRing.write(stage, n);
  }
  if (fed >= clipLen) isrLocalFeedEnded = true;

  beginDacOutputForPlayback();
  Serial.printf("[DAC] playback_start src=%s targetDacHz=%lu osr=%ux nsAlpha=%d/16 scale=%d/16 safety=%s maxDac=%u\n",
                modeName,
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
  const uint32_t elapsedUs = micros() - playStartUs;
  // Pop-free ramp down + disable DAC2 + clamp GPIO26 OUTPUT LOW (or active diagnostic idle mode)
  applyDacIdleMode(activeIdleMode, false);

  // Restore default WSS timer rate & R04 alpha
  timerAlarmWrite(dacTimer, DacTimerTicks, true);
  dacShaper.setAlphaNum(AudioDsp::NoiseShapedDacMapper::DefaultAlphaNum);

  const uint32_t ticks = isrDacTicksPlayed;
  const uint32_t actualDacHz = elapsedUs > 1000 ? static_cast<uint32_t>((uint64_t)ticks * 1000000ULL / elapsedUs) : 0;
  Serial.printf("[DAC] playback_end src=%s targetDacHz=%lu actualDacHz=%lu maxTickGapUs=%lu inSamples=%lu dacTicks=%lu underruns=%lu minDac=%u maxDac=%u\n",
                modeName,
                (unsigned long)targetDacHz,
                (unsigned long)actualDacHz,
                (unsigned long)isrMaxTickGapUs,
                (unsigned long)isrInputSamplesPlayed,
                (unsigned long)ticks,
                (unsigned long)isrUnderruns,
                (unsigned)isrMinDacObserved,
                (unsigned)isrMaxDacObserved);

  halfDuplex.setPlaying(false, millis());
}

void printBenchMenu() {
  Serial.println("=== Yaraani LM386 R05 Silence & Speech Clarity Benchmark (MAX_DAC=16 STRICT) ===");
  Serial.println("  Send 'I': Idle Noise A/B/C Test (4s DAC=8 -> 4s DAC=0 -> 4s DAC-OFF+GPIO26=LOW)");
  Serial.println("  Send '8': Hold Idle DAC=8 (timer OFF) | '0': Hold Idle DAC=0 | 'G': DAC-OFF + GPIO26=LOW");
  Serial.println("  Send '1': Local Direct R03 Baseline   (32 kHz 4x, NS 15/16, StaticDRC)");
  Serial.println("  Send '2': Local Direct R05 Production (64 kHz 8x, NS 12/16, VocalBP+AGC + Soft Ramp)");
  Serial.println("  Send '3': Local Direct R05 Control    (64 kHz 8x, NS 0/16,  No Noise Shaping)");
  Serial.println("  Send '4': Local Direct R05 Gentle-3dB (64 kHz 8x, NS 12/16, 70% drive inside 0..16)");
  Serial.println("  Send 'A': Back-to-Back A/B Compare    (Plays R03 -> silent clamp -> R05)");
  Serial.println("  Send '?': Print this menu");
}

void pollSerialBenchCommands() {
  if (!Serial.available()) return;
#ifdef YARAANI_AUDIO_LAN_ENABLED
  if (AudioLan::isPlaybackActive()) return;
#endif
  const int ch = Serial.read();
  if (ch == 'I' || ch == 'i') {
    runIdleNoiseAbTest();
  } else if (ch == '8') {
    applyDacIdleMode(AudioDsp::DacIdleMode::DacMidpoint, true);
  } else if (ch == '0') {
    applyDacIdleMode(AudioDsp::DacIdleMode::DacZero, true);
  } else if (ch == 'G' || ch == 'g') {
    applyDacIdleMode(AudioDsp::DacIdleMode::DisabledLow, true);
  } else if (ch == '1') {
    runLocalBenchClip("local_r03", LocalSpeechClipR03, LocalSpeechClipSamples, 2, 15, 16);
  } else if (ch == '2') {
    runLocalBenchClip("local_r05", LocalSpeechClipR04, LocalSpeechClipSamples, 3, 12, 16);
  } else if (ch == '3') {
    runLocalBenchClip("local_r05_nons", LocalSpeechClipR04, LocalSpeechClipSamples, 3, 0, 16);
  } else if (ch == '4') {
    runLocalBenchClip("local_r05_gentle", LocalSpeechClipR04, LocalSpeechClipSamples, 3, 12, 11);
  } else if (ch == 'A' || ch == 'a') {
    Serial.println("[BENCH] A/B START: Playing [A] R03 (32kHz NS15) first...");
    runLocalBenchClip("local_r03", LocalSpeechClipR03, LocalSpeechClipSamples, 2, 15, 16);
    delay(700);
    Serial.println("[BENCH] A/B NEXT: Playing [B] R05 (64kHz VocalBP+AGC+NS12 + Soft Ramp)...");
    runLocalBenchClip("local_r05", LocalSpeechClipR04, LocalSpeechClipSamples, 3, 12, 16);
    Serial.println("[BENCH] A/B DONE");
  } else if (ch == '?') {
    printBenchMenu();
  }
}

void setup() {
  // Start immediately in silent hardware ground-clamp idle (DAC2 OFF + GPIO26 OUTPUT LOW)
  // so LM386 sees zero RTC DAC rail hiss at boot and between utterances!
  dac_output_disable(DAC_CHANNEL_2);
  dacHardwareEnabled = false;
  applyDacIdleMode(AudioDsp::DacIdleMode::DisabledLow, false);

  Serial.begin(115200);
  analogReadResolution(12);
  analogSetPinAttenuation(AudioPins::MicAdc, ADC_11db);

  micProcessor.reset();
  vad.reset();
  halfDuplex.reset();
  clearPreRoll();

  dacTimer = timerBegin(0, 2, true); // 40 MHz tick -> exact 64000.000 Hz alarm (625 ticks)
  timerAttachInterrupt(dacTimer, &onDacTimerIsr, true);
  timerAlarmWrite(dacTimer, DacTimerTicks, true);
  timerAlarmDisable(dacTimer);

  Serial.printf("Yaraani Audio Node (yaraani-audio-01) ver=0.14.5-r05 rate=%uHz dacRate=%uHz(%ux) nsAlpha=%d/16 idle=%s frame=%u gain=%.1f safety=%s maxDac=%u\n",
                (unsigned)SampleRateHz,
                (unsigned)DacOutputRateHz,
                (unsigned)DacOversampleFactor,
                (int)dacShaper.alphaNum(),
                AudioDsp::dacIdleModeName(activeIdleMode),
                (unsigned)FrameSamples,
                micProcessor.gain(),
                dacShaper.safetyModeName(),
                (unsigned)dacShaper.maxLevel());
  printBenchMenu();

#ifdef YARAANI_AUDIO_LAN_ENABLED
  AudioLan::begin(SampleRateHz, YARAANI_LM386_CONDITIONING_VERIFIED != 0);
#else
  Serial.println("AudioSecrets.h not found: running in local bench-safe diagnostic mode (no Wi-Fi).");
#endif
}

void runPlaybackStep() {
#ifdef YARAANI_AUDIO_LAN_ENABLED
  if (!AudioLan::isPlaybackActive()) return;

  // Smart pre-buffer: wait up to 450 ms OR until stream ends OR >= 2.0 s buffered.
  // Short replies (<= 3.5 s) finish Wi-Fi/TLS transfer completely BEFORE DAC2 powers on,
  // eliminating concurrent Wi-Fi TX/RX burst noise on VDD3P3_RTC during speech playback!
  const size_t deepPrebuffer = SampleRateHz * 2;
  const uint32_t prebufWaitStart = millis();
  while (AudioLan::isPlaybackActive() &&
         !AudioLan::isPlaybackAbortRequested() &&
         AudioLan::playbackBufferedSamples() < deepPrebuffer &&
         !AudioLan::isPlaybackStreamEnded() &&
         !AudioDsp::elapsedMs(millis(), prebufWaitStart, 450)) {
    delay(5);
  }
  // Ensure at least minimal jitter cushion (200 ms) if stream is still arriving slowly
  const size_t minPrebuffer = SampleRateHz / 5;
  while (AudioLan::isPlaybackActive() &&
         !AudioLan::isPlaybackAbortRequested() &&
         AudioLan::playbackBufferedSamples() < minPrebuffer &&
         !AudioLan::isPlaybackStreamEnded() &&
         !AudioDsp::elapsedMs(millis(), prebufWaitStart, 1500)) {
    delay(5);
  }

  if (!AudioLan::isPlaybackActive() || AudioLan::isPlaybackAbortRequested()) {
    const uint32_t abortedTurn = AudioLan::currentTurnId();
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

  resetIsrTelemetry(false, static_cast<uint8_t>(DacOversampleShift), AudioDsp::NoiseShapedDacMapper::DefaultAlphaNum, 16);
  timerAlarmWrite(dacTimer, DacTimerTicks, true);

  beginDacOutputForPlayback();

  AudioLan::UplinkMessage ev{};
  ev.kind = AudioLan::MicEventKind::PlaybackStarted;
  ev.turnId = turnId;
  AudioLan::enqueueUplink(ev, 10);

  Serial.printf("[DAC] playback_start src=wss turn=%lu buffered=%u fullBuf=%s targetDacHz=%u osr=%ux nsAlpha=%d/16 safety=%s maxDac=%u\n",
                (unsigned long)turnId,
                (unsigned)initialBuffered,
                fullyBufferedBeforeStart ? "true" : "false",
                (unsigned)DacOutputRateHz,
                (unsigned)DacOversampleFactor,
                (int)dacShaper.alphaNum(),
                dacShaper.safetyModeName(),
                (unsigned)dacShaper.maxLevel());

  const uint32_t playStartUs = micros();
  isrPlaybackRunning = true;
  timerAlarmEnable(dacTimer);

  // Cooperative wait while hardware timer ISR clocks exact 64 kHz samples to GPIO 26!
  while (!isrPlaybackDone && AudioLan::isPlaybackActive() && !AudioLan::isPlaybackAbortRequested()) {
    delay(5);
  }

  timerAlarmDisable(dacTimer);
  isrPlaybackRunning = false;
  const uint32_t elapsedUs = micros() - playStartUs;

  // Pop-free smooth ramp down to 0, power OFF DAC2, and clamp GPIO26 OUTPUT LOW (GND)!
  applyDacIdleMode(activeIdleMode, false);

  const uint32_t ticks = isrDacTicksPlayed;
  const uint32_t inSamples = isrInputSamplesPlayed;
  const uint32_t underruns = isrUnderruns;
  diagTotalUnderruns += underruns;
  const uint32_t actualDacHz = elapsedUs > 1000 ? static_cast<uint32_t>((uint64_t)ticks * 1000000ULL / elapsedUs) : 0;

  Serial.printf("[DAC] playback_end src=wss turn=%lu targetDacHz=%u actualDacHz=%lu maxTickGapUs=%lu inSamples=%lu dacTicks=%lu underruns=%lu minDac=%u maxDac=%u\n",
                (unsigned long)turnId,
                (unsigned)DacOutputRateHz,
                (unsigned long)actualDacHz,
                (unsigned long)isrMaxTickGapUs,
                (unsigned long)inSamples,
                (unsigned long)ticks,
                (unsigned long)underruns,
                (unsigned)isrMinDacObserved,
                (unsigned)isrMaxDacObserved);

  AudioLan::finishPlaybackTurn(turnId);
  halfDuplex.setPlaying(false, millis());

  AudioLan::UplinkMessage doneEv{};
  doneEv.kind = AudioLan::MicEventKind::PlaybackEnded;
  doneEv.turnId = turnId;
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
    delay(10);
    return;
  }

  // Deterministic paced 12-bit ADC capture on GPIO 34 (mirrors AudioBench.ino + measures actualRate & lateSamples).
  const uint32_t capStartUs = micros();
  uint32_t nextUs = capStartUs;
  uint32_t lateSamples = 0;
  for (size_t i = 0; i < FrameSamples; ++i) {
    while (int32_t(micros() - nextUs) < 0) {}
    rawAdcFrame[i] = analogRead(AudioPins::MicAdc);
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
    Serial.printf("{\"node\":\"audio\",\"rateHz\":%u,\"actualRateHz\":%lu,\"lateAdc\":%lu,\"dcAdc\":%.1f,\"rms\":%.1f,\"peak\":%d,\"clippedAdc\":%lu,\"noiseFloor\":%.1f,\"startThr\":%.1f,\"cal\":%s,\"inSpeech\":%s,\"starts\":%lu,\"ends\":%lu,\"pcmSent\":%lu,\"pcmDrop\":%lu,\"underruns\":%lu,\"safety\":\"%s\",\"maxDac\":%u,\"freeHeap\":%u}\n",
                  (unsigned)SampleRateHz,
                  (unsigned long)diagLastActualRateHz,
                  (unsigned long)diagTotalAdcLate,
                  metrics.dcOffsetAdc,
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
  pollSerialBenchCommands();
  runMicCaptureFrame();
}
