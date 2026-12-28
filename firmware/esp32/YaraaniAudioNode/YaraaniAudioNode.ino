#include <Arduino.h>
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
AudioDsp::SafeDacMapper localDacMapper(YARAANI_LM386_CONDITIONING_VERIFIED != 0);

bool playbackStartedNotified = false;
uint32_t lastDiagAt = 0;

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
  if (fromLevel == toLevel) {
    dacWrite(AudioPins::SpeakerDac, toLevel);
    return;
  }
  const int step = toLevel > fromLevel ? 1 : -1;
  uint8_t cur = fromLevel;
  while (cur != toLevel) {
    cur = static_cast<uint8_t>(static_cast<int>(cur) + step);
    dacWrite(AudioPins::SpeakerDac, cur);
    delayMicroseconds(250);
  }
}

void setup() {
  dacWrite(AudioPins::SpeakerDac, localDacMapper.idleLevel());
  Serial.begin(115200);
  analogReadResolution(12);
  analogSetPinAttenuation(AudioPins::MicAdc, ADC_11db);

  micProcessor.reset();
  vad.reset();
  halfDuplex.reset();
  clearPreRoll();

  Serial.printf("Yaraani Audio Node (yaraani-audio-01) rate=%uHz frame=%u safety=%s maxDac=%u\n",
                (unsigned)SampleRateHz,
                (unsigned)FrameSamples,
                localDacMapper.safetyModeName(),
                (unsigned)localDacMapper.maxLevel());

#ifdef YARAANI_AUDIO_LAN_ENABLED
  AudioLan::begin(SampleRateHz, YARAANI_LM386_CONDITIONING_VERIFIED != 0);
#else
  Serial.println("AudioSecrets.h not found: running in local bench-safe diagnostic mode (no Wi-Fi).");
#endif
}

void runPlaybackStep() {
#ifdef YARAANI_AUDIO_LAN_ENABLED
  if (!AudioLan::isPlaybackActive()) return;

  // Wait briefly for initial jitter buffer (~160 ms) unless stream already ended
  const size_t minPrebuffer = (SampleRateHz / 6);
  if (!playbackStartedNotified) {
    if (AudioLan::playbackBufferedBytes() < minPrebuffer && !AudioLan::isPlaybackStreamEnded()) {
      delay(5);
      return;
    }
    halfDuplex.setPlaying(true, millis());
    vad.resetTurnPreserveNoise();
    clearPreRoll();
    rampDacTo(localDacMapper.idleLevel(), localDacMapper.activeMidpoint());

    AudioLan::UplinkMessage ev{};
    ev.kind = AudioLan::MicEventKind::PlaybackStarted;
    ev.turnId = AudioLan::currentTurnId();
    AudioLan::enqueueUplink(ev);
    playbackStartedNotified = true;
  }

  // Deterministic paced DAC playback (strictly Half-Duplex: zero mic sampling while playing!)
  uint8_t lastDac = localDacMapper.activeMidpoint();
  uint32_t nextUs = micros();
  uint8_t sample = lastDac;
  while (AudioLan::isPlaybackActive()) {
    if (!AudioLan::popPlaybackSample(sample)) {
      if (AudioLan::isPlaybackStreamEnded()) break;
      // Hold midpoint smoothly during brief network jitter instead of clicking to 0
      dacWrite(AudioPins::SpeakerDac, localDacMapper.activeMidpoint());
      delay(2);
      nextUs = micros();
      continue;
    }
    while (int32_t(micros() - nextUs) < 0) {}
    // Defense-in-depth clamp before DAC hardware write
    if (sample > localDacMapper.maxLevel()) sample = localDacMapper.maxLevel();
    dacWrite(AudioPins::SpeakerDac, sample);
    lastDac = sample;
    nextUs += SamplePeriodUs;
  }

  rampDacTo(lastDac, localDacMapper.idleLevel());
  const uint32_t finishedTurn = AudioLan::currentTurnId();
  AudioLan::clearPlaybackBuffer();
  halfDuplex.setPlaying(false, millis());
  playbackStartedNotified = false;

  AudioLan::UplinkMessage doneEv{};
  doneEv.kind = AudioLan::MicEventKind::PlaybackEnded;
  doneEv.turnId = finishedTurn;
  AudioLan::enqueueUplink(doneEv);
#endif
}

void runMicCaptureFrame() {
  const uint32_t nowMs = millis();
#ifdef YARAANI_AUDIO_LAN_ENABLED
  halfDuplex.setServerSuspended(AudioLan::isServerMicSuspended());
#endif

  if (!halfDuplex.canCaptureMic(nowMs)) {
    vad.resetTurnPreserveNoise();
    clearPreRoll();
    delay(10);
    return;
  }

  // Deterministic paced 12-bit ADC capture on GPIO 34 (matches proven AudioBench.ino timing).
  uint32_t nextUs = micros();
  for (size_t i = 0; i < FrameSamples; ++i) {
    while (int32_t(micros() - nextUs) < 0) {}
    rawAdcFrame[i] = analogRead(AudioPins::MicAdc);
    nextUs += SamplePeriodUs;
  }

  const float rms = micProcessor.processFrame(rawAdcFrame, pcmFrame, FrameSamples);
  const auto action = vad.observeFrame(rms);

#ifdef YARAANI_AUDIO_LAN_ENABLED
  if (AudioLan::isWsConnected()) {
    if (action == AudioDsp::VadAction::SpeechStarted) {
      AudioLan::UplinkMessage startMsg{};
      startMsg.kind = AudioLan::MicEventKind::SpeechStart;
      AudioLan::enqueueUplink(startMsg);

      // Flush buffered pre-roll frames first so utterance onset is never clipped!
      const size_t oldest = (preRollHead + PreRollFrames - preRollCount) % PreRollFrames;
      for (size_t k = 0; k < preRollCount; ++k) {
        const size_t idx = (oldest + k) % PreRollFrames;
        AudioLan::UplinkMessage pr{};
        pr.kind = AudioLan::MicEventKind::PcmFrame;
        pr.sampleCount = FrameSamples;
        memcpy(pr.samples, preRollRing[idx], FrameSamples * sizeof(int16_t));
        AudioLan::enqueueUplink(pr);
      }
      clearPreRoll();

      AudioLan::UplinkMessage cur{};
      cur.kind = AudioLan::MicEventKind::PcmFrame;
      cur.sampleCount = FrameSamples;
      memcpy(cur.samples, pcmFrame, FrameSamples * sizeof(int16_t));
      AudioLan::enqueueUplink(cur);
    } else if (action == AudioDsp::VadAction::SpeechContinue) {
      AudioLan::UplinkMessage cur{};
      cur.kind = AudioLan::MicEventKind::PcmFrame;
      cur.sampleCount = FrameSamples;
      memcpy(cur.samples, pcmFrame, FrameSamples * sizeof(int16_t));
      AudioLan::enqueueUplink(cur);
    } else if (action == AudioDsp::VadAction::SpeechEnded) {
      AudioLan::UplinkMessage endMsg{};
      endMsg.kind = AudioLan::MicEventKind::SpeechEnd;
      AudioLan::enqueueUplink(endMsg);
      clearPreRoll();
    } else {
      pushPreRoll(pcmFrame);
    }
  } else {
    pushPreRoll(pcmFrame);
  }
#else
  pushPreRoll(pcmFrame);
#endif

  if (AudioDsp::elapsedMs(nowMs, lastDiagAt, 5000)) {
    lastDiagAt = nowMs;
    Serial.printf("{\"node\":\"audio\",\"rateHz\":%u,\"rms\":%.1f,\"noiseFloor\":%.1f,\"inSpeech\":%s,\"safety\":\"%s\",\"freeHeap\":%u}\n",
                  (unsigned)SampleRateHz,
                  rms,
                  vad.noiseFloorRms(),
                  vad.inSpeech() ? "true" : "false",
                  localDacMapper.safetyModeName(),
                  ESP.getFreeHeap());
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
