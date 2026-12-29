#include <assert.h>
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include "../YaraaniAudioNode/AudioDsp.h"

namespace {

void testDcOffsetRemovalAndAntiClipping() {
  AudioDsp::MicSignalProcessor proc(14.0f, 26000.0f);
  proc.reset();

  // Pure DC bias at 1849 (actual measured MAX4466 VCC/2 silence) must settle near 0 with zero clipping.
  uint16_t dcSilent[320];
  int16_t pcm[320];
  for (size_t i = 0; i < 320; ++i) dcSilent[i] = 1849;
  auto silentMetrics = proc.processFrameDetailed(dcSilent, pcm, 320);
  assert(silentMetrics.rms < 5.0f);
  assert(fabsf(silentMetrics.dcOffsetAdc - 1849.0f) < 1.0f);
  assert(silentMetrics.clippedAdcSamples == 0);
  assert(silentMetrics.biasHealth == AudioDsp::MicBiasHealth::Ok);

  // Abnormal rail-high bias (3970 observed on COM13) must be flagged as SaturatedHigh
  assert(AudioDsp::classifyMicBias(3970.0f) == AudioDsp::MicBiasHealth::SaturatedHigh);
  assert(AudioDsp::classifyMicBias(300.0f) == AudioDsp::MicBiasHealth::SaturatedLow);
  assert(AudioDsp::classifyMicBias(1848.6f) == AudioDsp::MicBiasHealth::Ok);

  // Bounded Speech AGC: adapts upward on soft active speech, downward on hot speech, stays within [6..22]
  AudioDsp::MicSignalProcessor agcProc;
  agcProc.reset();
  const float g0 = agcProc.gain();
  agcProc.adaptGainOnActiveSpeech(150.0f, 0); // too quiet -> ignored (never boosts room silence!)
  assert(fabsf(agcProc.gain() - g0) < 0.01f);
  for (int k = 0; k < 30; ++k) agcProc.adaptGainOnActiveSpeech(1200.0f, 0);
  assert(agcProc.gain() > g0 && agcProc.gain() <= AudioDsp::MicSignalProcessor::MaxAgcGain);
  for (int k = 0; k < 40; ++k) agcProc.adaptGainOnActiveSpeech(12000.0f, 20);
  assert(agcProc.gain() < g0 && agcProc.gain() >= AudioDsp::MicSignalProcessor::MinAgcGain);

  // Realistic human voice sine wave (~300 Hz at 8 kHz, amplitude 500 counts around 1849)
  uint16_t voiceFrame[320];
  for (size_t i = 0; i < 320; ++i) {
    const float s = 1849.0f + 500.0f * sinf(2.0f * 3.1415926f * 300.0f * static_cast<float>(i) / 8000.0f);
    voiceFrame[i] = static_cast<uint16_t>(s);
  }
  const auto voiceMetrics = proc.processFrameDetailed(voiceFrame, pcm, 320);
  assert(voiceMetrics.rms > 2500.0f && voiceMetrics.rms < 24000.0f); // voice preserved cleanly!
  assert(voiceMetrics.peakPcm > 4000);
  assert(voiceMetrics.clippedAdcSamples == 0);

  // Extreme full-rail ADC spike (0 / 4095) must be counted and soft-limited without integer wraparound!
  uint16_t loudFrame[320];
  for (size_t i = 0; i < 320; ++i) loudFrame[i] = (i % 2 == 0) ? 4095 : 0;
  const auto loudMetrics = proc.processFrameDetailed(loudFrame, pcm, 320);
  assert(loudMetrics.clippedAdcSamples == 320);
  for (size_t i = 0; i < 320; ++i) {
    assert(pcm[i] >= -32767 && pcm[i] <= 32767);
  }
}

void testAdaptiveVadOnsetHangoverAndCap() {
  AudioDsp::AdaptiveVad vad;
  vad.reset();

  // First 12 frames (480 ms) calibrate ambient quiet floor (~306 RMS @ gain=14, matching COM13 field 175@8x)
  assert(!vad.isCalibrated());
  for (int i = 0; i < AudioDsp::AdaptiveVad::CalibrationFrames; ++i) {
    assert(vad.observeFrame(306.0f) == AudioDsp::VadAction::Idle);
  }
  assert(vad.isCalibrated());
  assert(!vad.inSpeech());
  assert(fabsf(vad.noiseFloorRms() - 306.0f) < 5.0f);

  // Ambient quiet room fluctuations (~280..360 RMS) stay idle
  for (int i = 0; i < 10; ++i) {
    assert(vad.observeFrame(i % 2 == 0 ? 310.0f : 340.0f) == AudioDsp::VadAction::Idle);
  }
  assert(!vad.inSpeech());

  // Single 40 ms click spike must NOT trigger speech onset (MinOnsetFrames = 2)
  assert(vad.observeFrame(2200.0f) == AudioDsp::VadAction::Idle);
  assert(vad.observeFrame(305.0f) == AudioDsp::VadAction::Idle);
  assert(!vad.inSpeech());

  // Field-observed speech level (466@8x = 815@14x) sustained for 2 frames (80 ms) triggers SpeechStarted!
  assert(vad.observeFrame(815.0f) == AudioDsp::VadAction::Idle);
  assert(vad.observeFrame(815.0f) == AudioDsp::VadAction::SpeechStarted);
  assert(vad.inSpeech());

  // Brief pause inside sentence (< 18 frames) stays in speech
  for (int i = 0; i < 5; ++i) {
    assert(vad.observeFrame(295.0f) == AudioDsp::VadAction::SpeechContinue);
  }
  assert(vad.observeFrame(950.0f) == AudioDsp::VadAction::SpeechContinue);

  // 18 consecutive silent frames close utterance cleanly with SpeechEnded
  for (int i = 0; i < 17; ++i) {
    assert(vad.observeFrame(300.0f) == AudioDsp::VadAction::SpeechContinue);
  }
  assert(vad.observeFrame(300.0f) == AudioDsp::VadAction::SpeechEnded);
  assert(!vad.inSpeech());
}

void testHalfDuplexGateAndExamSuspension() {
  AudioDsp::HalfDuplexGate gate;
  gate.reset();
  assert(gate.canCaptureMic(1000));

  // Playback blocks mic immediately and enforces 350 ms post-playback reverb tail guard
  gate.setPlaying(true, 2000);
  assert(!gate.canCaptureMic(2100));
  gate.setPlaying(false, 3000);
  assert(!gate.canCaptureMic(3200)); // within 350 ms tail guard
  assert(!gate.canCaptureMic(3349));
  assert(gate.canCaptureMic(3350));  // tail guard expired

  // Server exam_measurement suspension blocks mic independently of playback
  gate.setServerSuspended(true);
  assert(!gate.canCaptureMic(4000));
  gate.setServerSuspended(false);
  assert(gate.canCaptureMic(4100));

  // User mute persists even when server resumes mic
  gate.setUserMuted(true);
  assert(!gate.canCaptureMic(4200));
  gate.setUserMuted(false);
  assert(gate.canCaptureMic(4300));
}

void testSafeDacMapperElectricalSafetyAndRingBuffer() {
  // Default Bench-Safe Mode: MUST NEVER exceed MAX_DAC = 16 (protects unconditioned LM386!)
  AudioDsp::SafeDacMapper safe(false);
  assert(!safe.isConditioningVerified());
  assert(strcmp(safe.safetyModeName(), "bench_limited") == 0);
  assert(safe.idleLevel() == 0);
  assert(safe.maxLevel() == 16);
  assert(safe.mapPcm16(-32768) == 0);
  assert(safe.mapPcm16(0) == 8);
  assert(safe.mapPcm16(32767) == 16);

  // Conditioned Mode (only when external AC coupling + voltage divider verified): capped <= 200
  AudioDsp::SafeDacMapper cond(true, 255);
  assert(cond.isConditioningVerified());
  assert(strcmp(cond.safetyModeName(), "conditioned") == 0);
  assert(cond.maxLevel() == 200);
  assert(cond.mapPcm16(32767) == 200);

  // Ring buffer FIFO integrity
  AudioDsp::ByteRingBuffer<256> ring;
  uint8_t in[10] = {1, 2, 3, 4, 5, 6, 7, 8, 9, 10};
  assert(ring.write(in, 10) == 10 && ring.size() == 10);
  for (uint8_t expected = 1; expected <= 10; ++expected) {
    uint8_t v = 0;
    assert(ring.pop(v) && v == expected);
  }
  assert(ring.empty());

  // R05 DAC idle mode labels & smooth 128-sample onset fade-in envelope
  assert(strcmp(AudioDsp::dacIdleModeName(AudioDsp::DacIdleMode::DisabledLow), "dac_disabled_low") == 0);
  assert(strcmp(AudioDsp::dacIdleModeName(AudioDsp::DacIdleMode::DacZero), "dac_zero") == 0);
  assert(strcmp(AudioDsp::dacIdleModeName(AudioDsp::DacIdleMode::DacMidpoint), "dac_mid8") == 0);
  assert(AudioDsp::applyFadeIn128(16000, 0) == 0);
  assert(AudioDsp::applyFadeIn128(16000, 64) == 8000);
  assert(AudioDsp::applyFadeIn128(16000, 128) == 16000);
  assert(AudioDsp::applyFadeIn128(-16000, 64) == -8000);

  // Symmetric PCM16 -> int8 quantization must have ZERO negative zero-crossing bias!
  assert(AudioDsp::quantizePcm16ToInt8(0) == 0);
  assert(AudioDsp::quantizePcm16ToInt8(127) == 0);
  assert(AudioDsp::quantizePcm16ToInt8(128) == 1);
  assert(AudioDsp::quantizePcm16ToInt8(-128) == 0);
  assert(AudioDsp::quantizePcm16ToInt8(-129) == -1);
  assert(AudioDsp::quantizePcm16ToInt8(-256) == -1);
  assert(AudioDsp::quantizePcm16ToInt8(32767) == 127);
  assert(AudioDsp::quantizePcm16ToInt8(-32768) == -128);

  // NoiseShapedDacMapper MUST strictly clamp to MAX_DAC=16 in bench_limited and hold dead-silent midpoint=8 on 0
  AudioDsp::NoiseShapedDacMapper shaper(false);
  assert(shaper.maxLevel() == 16);
  assert(shaper.idleLevel() == 0);
  assert(shaper.activeMidpoint() == 8);
  assert(shaper.alphaNum() == 8);
  for (int i = 0; i < 200; ++i) {
    assert(shaper.mapPcm16(0) == 8);
  }
  // Runtime alpha switching (0 = control, 8 = R05b field-verified 16k->64k, 12 = R04, 15 = R03) stays bounded & safe
  shaper.setAlphaNum(0);
  assert(shaper.alphaNum() == 0);
  shaper.setAlphaNum(99);
  assert(shaper.alphaNum() == 15);
  shaper.setAlphaNum(8);
  // Full-scale sweep must never exceed [0..16]
  for (int s = -32768; s <= 32767; s += 257) {
    const uint8_t d = shaper.mapPcm16(static_cast<int16_t>(s));
    assert(d <= 16);
  }
  // Quiet 400 Hz tone @ 32 kHz (amplitude 2500 PCM16 — where plain SafeDacMapper produces flat 8s!)
  // must produce non-flat pulse-density modulated output around 8 within [0..16].
  shaper.reset();
  int nonMidCount = 0;
  for (int i = 0; i < 320; ++i) {
    const int16_t s = static_cast<int16_t>(2500.0f * sinf(2.0f * 3.1415926f * 400.0f * static_cast<float>(i) / 32000.0f));
    const uint8_t d = shaper.mapPcm16(s);
    assert(d <= 16);
    if (d != 8) nonMidCount++;
  }
  assert(nonMidCount > 40);

  // Wait-free SPSC int8 ring buffer wrap-around integrity
  AudioDsp::SpscInt8RingBuffer<256> spsc;
  int8_t block[100];
  for (int i = 0; i < 100; ++i) block[i] = static_cast<int8_t>(i - 50);
  for (int round = 0; round < 5; ++round) {
    assert(spsc.write(block, 100) == 100);
    assert(spsc.size() == 100);
    for (int i = 0; i < 100; ++i) {
      int8_t out = 0;
      assert(spsc.pop(out) && out == static_cast<int8_t>(i - 50));
    }
    assert(spsc.empty());
  }
}

void testWsFrameCodecRoundTrip() {
  const char* msg = "{\"type\":\"speech_start\"}";
  const uint8_t mask[4] = {0x37, 0xFA, 0x21, 0x3D};
  uint8_t wire[128]{};
  const size_t n = AudioDsp::WsCodec::encodeClientFrame(
      AudioDsp::WsCodec::OpText,
      reinterpret_cast<const uint8_t*>(msg),
      strlen(msg),
      mask,
      wire,
      sizeof(wire));
  assert(n == 6 + strlen(msg));
  const auto hdr = AudioDsp::WsCodec::parseServerFrameHeader(wire, n, 1024);
  assert(hdr.valid && hdr.fin && hdr.masked && hdr.opcode == AudioDsp::WsCodec::OpText);
  assert(hdr.payloadLen == strlen(msg));
  for (size_t i = 0; i < hdr.payloadLen; ++i) {
    const char decoded = static_cast<char>(wire[hdr.headerBytes + i] ^ hdr.maskKey[i & 3u]);
    assert(decoded == msg[i]);
  }
}

void testAudioReactiveDualLedController() {
  AudioDsp::AudioReactiveLedController ctrl;
  const auto& cfg = ctrl.config();

  // 1. Boot / initial state must be strictly OFF (duty = 0).
  assert(ctrl.lastOutput().pwmDuty == 0);
  assert(!ctrl.lastOutput().gateOpen);

  // 2. Pure constant non-zero DC offset PCM (+12000) must produce 0 envelope and 0 duty.
  int16_t dcBlock[256];
  for (size_t i = 0; i < 256; ++i) dcBlock[i] = 12000;
  const auto dcEnv = AudioDsp::AudioReactiveLedController::computeEnvelopeFromPcm16(dcBlock, 256);
  assert(dcEnv.rmsNorm < 0.001f);
  assert(dcEnv.peakNorm < 0.001f);
  const auto dcOut = ctrl.update(dcEnv, true, 16.0f);
  assert(dcOut.pwmDuty == 0 && !dcOut.gateOpen);

  // 3. Low-level silence / quantization noise below noise gate stays strictly OFF.
  int16_t quietNoise[256];
  for (size_t i = 0; i < 256; ++i) {
    quietNoise[i] = static_cast<int16_t>((i & 1u) ? 256 : -256);
  }
  const auto noiseEnv = AudioDsp::AudioReactiveLedController::computeEnvelopeFromPcm16(quietNoise, 256);
  assert(noiseEnv.blendedNorm < cfg.noiseGateOpen);
  for (int f = 0; f < 10; ++f) {
    const auto out = ctrl.update(noiseEnv, true, 16.0f);
    assert(out.pwmDuty == 0 && !out.gateOpen);
  }

  // 4. Quiet speech (amplitude 4500 PCM16 + DC offset +3000) must open gate, rise smoothly
  //    (monotonic attack), and stay within [min..max] on the single GPIO18 PWM channel.
  int16_t quietSpeech[256];
  for (size_t i = 0; i < 256; ++i) {
    quietSpeech[i] = static_cast<int16_t>(3000.0f + 4500.0f * sinf(2.0f * 3.1415926f * 350.0f * static_cast<float>(i) / 16000.0f));
  }
  const auto quietEnv = AudioDsp::AudioReactiveLedController::computeEnvelopeFromPcm16(quietSpeech, 256);
  assert(quietEnv.blendedNorm > cfg.noiseGateOpen);
  uint16_t prevDuty = 0;
  AudioDsp::ReactiveLedOutput quietSettled{};
  for (int f = 0; f < 10; ++f) {
    quietSettled = ctrl.update(quietEnv, true, 16.0f);
    assert(quietSettled.gateOpen);
    assert(quietSettled.pwmDuty >= cfg.minActiveDuty);
    assert(quietSettled.pwmDuty <= cfg.maxActiveDuty);
    assert(quietSettled.pwmDuty >= prevDuty);
    prevDuty = quietSettled.pwmDuty;
  }

  // 5. Loud speech (amplitude 18000 PCM16) must drive strictly higher duty than quiet speech,
  //    still capped at maxActiveDuty.
  int16_t loudSpeech[256];
  for (size_t i = 0; i < 256; ++i) {
    loudSpeech[i] = static_cast<int16_t>(18000.0f * sinf(2.0f * 3.1415926f * 500.0f * static_cast<float>(i) / 16000.0f));
  }
  const auto loudEnv = AudioDsp::AudioReactiveLedController::computeEnvelopeFromPcm16(loudSpeech, 256);
  AudioDsp::ReactiveLedOutput loudSettled{};
  for (int f = 0; f < 12; ++f) {
    loudSettled = ctrl.update(loudEnv, true, 16.0f);
    assert(loudSettled.pwmDuty <= cfg.maxActiveDuty);
  }
  assert(loudSettled.pwmDuty > quietSettled.pwmDuty + 150);

  // 6. Speech pause / buffer underrun silence must release smoothly and turn completely OFF.
  const AudioDsp::AudioEnvelopeSample silenceSample{};
  uint16_t decayPrev = loudSettled.pwmDuty;
  AudioDsp::ReactiveLedOutput afterPause{};
  for (int f = 0; f < 40; ++f) { // 640 ms pause
    afterPause = ctrl.update(silenceSample, true, 16.0f);
    assert(afterPause.pwmDuty <= decayPrev);
    decayPrev = afterPause.pwmDuty;
  }
  assert(afterPause.pwmDuty == 0 && !afterPause.gateOpen);

  // 7. Immediate shutdown on playback end / cancel / WSS disconnect / browser fallback.
  for (int f = 0; f < 6; ++f) {
    ctrl.update(loudEnv, true, 16.0f);
  }
  assert(ctrl.lastOutput().pwmDuty > 200);
  const auto stopped = ctrl.forceOff();
  assert(stopped.pwmDuty == 0 && !stopped.gateOpen);

  // 8. Browser fallback / idle (playbackActive = false) keeps LEDs strictly OFF even if non-zero sample passed.
  const auto fallbackOut = ctrl.update(loudEnv, false, 16.0f);
  assert(fallbackOut.pwmDuty == 0 && !fallbackOut.gateOpen);
}

}  // namespace

int main() {
  testDcOffsetRemovalAndAntiClipping();
  testAdaptiveVadOnsetHangoverAndCap();
  testHalfDuplexGateAndExamSuspension();
  testSafeDacMapperElectricalSafetyAndRingBuffer();
  testWsFrameCodecRoundTrip();
  testAudioReactiveDualLedController();
  printf("audio_dsp_test: ALL PASS (P27-B08 ESP32 #2 Audio Node + Dual Reactive LEDs)\n");
  return 0;
}
