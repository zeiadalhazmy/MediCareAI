#include <Arduino.h>
#include <driver/dac_common.h>
#include <hal/dac_ll.h>
#include "AudioDsp.h"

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
// Oversampled DAC clock: 32000 Hz (4x from 8 kHz, 2x from 16 kHz) pushes 4-bit bench_limited
// quantization noise above 4 kHz while staying 100% within MAX_DAC=16!
constexpr uint32_t DacOversampleFactor = (SampleRateHz <= 8000) ? 4u : 2u;
constexpr uint32_t DacOutputRateHz = SampleRateHz * DacOversampleFactor;
constexpr uint32_t DacTimerClockHz = 40000000UL; // 80 MHz APB / prescaler 2 => exact integer ticks
constexpr uint32_t DacTimerTicks = DacTimerClockHz / DacOutputRateHz;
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

static hw_timer_t* dacTimer = nullptr;
static volatile bool isrPlaybackRunning = false;
static volatile bool isrPlaybackDone = false;
static volatile uint8_t isrLastDacLevel = 0;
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
}

#ifdef YARAANI_AUDIO_LAN_ENABLED
void IRAM_ATTR onDacTimerIsr() {
  if (!isrPlaybackRunning) return;

  if (AudioLan::isPlaybackAbortRequested()) {
    isrPlaybackRunning = false;
    isrPlaybackDone = true;
    return;
  }

  if (isrSubStep == 0) {
    int8_t nextS8 = 0;
    if (AudioLan::popPlaybackPcmSample(nextS8)) {
      isrPrevPcm = isrCurPcm;
      isrCurPcm = static_cast<int16_t>(nextS8) << 8;
      isrInputSamplesPlayed++;
    } else if (AudioLan::isPlaybackStreamEnded()) {
      isrPlaybackRunning = false;
      isrPlaybackDone = true;
      return;
    } else {
      // Smoothly decay toward zero during brief Wi-Fi jitter instead of clicking!
      isrPrevPcm = isrCurPcm;
      isrCurPcm = static_cast<int16_t>(isrCurPcm / 2);
      isrUnderruns++;
    }
  }

  // Linear interpolation across DacOversampleFactor sub-steps (4x @ 8kHz -> 32kHz DAC)
  const int32_t p0 = isrPrevPcm;
  const int32_t p1 = isrCurPcm;
  const int32_t step = isrSubStep + 1;
  const int16_t interp = static_cast<int16_t>(p0 + ((p1 - p0) * step) / static_cast<int32_t>(DacOversampleFactor));

  const uint8_t dacVal = dacShaper.mapPcm16(interp);
  writeDacSafe(dacVal);
  isrDacTicksPlayed++;

  isrSubStep++;
  if (isrSubStep >= DacOversampleFactor) {
    isrSubStep = 0;
  }
}
#endif

void clearPreRoll() {
  preRollHead = 0;
  preRollCount = 0;
}

void pushPreRoll(const int16_t* frame) {
  memcpy(preRollRing[preRollHead], frame, FrameSamples * sizeof(int16_t));
  preRollHead = (preRollHead + 1) % PreRollFrames;
  if (preRollCount < PreRollFrames) preRollCount++;
}

void rampDacTo(uint8_t fromLevel, uint8_t toLevel) {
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
    delayMicroseconds(300);
  }
}

void setup() {
  // Enable DAC2 ONCE at startup with idle=0 and decouple ADC1-DAC RTC sync so mic capture
  // never disturbs GPIO 26 DAC level!
  dac_output_enable(DAC_CHANNEL_2);
  dac_ll_rtc_sync_by_adc(false);
  writeDacSafe(dacShaper.idleLevel());

  Serial.begin(115200);
  analogReadResolution(12);
  analogSetPinAttenuation(AudioPins::MicAdc, ADC_11db);

  micProcessor.reset();
  vad.reset();
  halfDuplex.reset();
  clearPreRoll();

#ifdef YARAANI_AUDIO_LAN_ENABLED
  dacTimer = timerBegin(0, 2, true); // 40 MHz tick -> exact 32000.000 Hz alarm (1250 ticks)
  timerAttachInterrupt(dacTimer, &onDacTimerIsr, true);
  timerAlarmWrite(dacTimer, DacTimerTicks, true);
  timerAlarmDisable(dacTimer);
#endif

  Serial.printf("Yaraani Audio Node (yaraani-audio-01) rate=%uHz dacRate=%uHz(%ux) frame=%u gain=%.1f safety=%s maxDac=%u\n",
                (unsigned)SampleRateHz,
                (unsigned)DacOutputRateHz,
                (unsigned)DacOversampleFactor,
                (unsigned)FrameSamples,
                micProcessor.gain(),
                dacShaper.safetyModeName(),
                (unsigned)dacShaper.maxLevel());

#ifdef YARAANI_AUDIO_LAN_ENABLED
  AudioLan::begin(SampleRateHz, YARAANI_LM386_CONDITIONING_VERIFIED != 0);
#else
  Serial.println("AudioSecrets.h not found: running in local bench-safe diagnostic mode (no Wi-Fi).");
#endif
}

void runPlaybackStep() {
#ifdef YARAANI_AUDIO_LAN_ENABLED
  if (!AudioLan::isPlaybackActive()) return;

  // Wait briefly for initial jitter pre-buffer (~200 ms) unless stream already ended or aborted.
  const size_t minPrebuffer = SampleRateHz / 5;
  const uint32_t prebufWaitStart = millis();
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

  halfDuplex.setPlaying(true, millis());
  AudioLan::setMicSpeechActive(false);
  vad.resetTurnPreserveNoise();
  clearPreRoll();

  dacShaper.reset();
  isrPrevPcm = 0;
  isrCurPcm = 0;
  isrSubStep = 0;
  isrDacTicksPlayed = 0;
  isrInputSamplesPlayed = 0;
  isrUnderruns = 0;
  isrPlaybackDone = false;

  rampDacTo(dacShaper.idleLevel(), dacShaper.activeMidpoint());

  AudioLan::UplinkMessage ev{};
  ev.kind = AudioLan::MicEventKind::PlaybackStarted;
  ev.turnId = turnId;
  AudioLan::enqueueUplink(ev, 10);

  Serial.printf("[DAC] playback_start turn=%lu buffered=%u dacRate=%uHz safety=%s maxDac=%u\n",
                (unsigned long)turnId,
                (unsigned)initialBuffered,
                (unsigned)DacOutputRateHz,
                dacShaper.safetyModeName(),
                (unsigned)dacShaper.maxLevel());

  const uint32_t playStartUs = micros();
  isrPlaybackRunning = true;
  timerAlarmEnable(dacTimer);

  // Cooperative wait while hardware timer ISR clocks exact 32 kHz samples to GPIO 26!
  while (!isrPlaybackDone && AudioLan::isPlaybackActive() && !AudioLan::isPlaybackAbortRequested()) {
    delay(5);
  }

  timerAlarmDisable(dacTimer);
  isrPlaybackRunning = false;
  const uint32_t elapsedUs = micros() - playStartUs;

  rampDacTo(isrLastDacLevel, dacShaper.idleLevel());

  const uint32_t ticks = isrDacTicksPlayed;
  const uint32_t inSamples = isrInputSamplesPlayed;
  const uint32_t underruns = isrUnderruns;
  diagTotalUnderruns += underruns;
  const uint32_t actualDacHz = elapsedUs > 1000 ? static_cast<uint32_t>((uint64_t)ticks * 1000000ULL / elapsedUs) : 0;

  Serial.printf("[DAC] playback_end turn=%lu inSamples=%lu dacTicks=%lu actualDacHz=%lu underruns=%lu\n",
                (unsigned long)turnId,
                (unsigned long)inSamples,
                (unsigned long)ticks,
                (unsigned long)actualDacHz,
                (unsigned long)underruns);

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
  runMicCaptureFrame();
}
