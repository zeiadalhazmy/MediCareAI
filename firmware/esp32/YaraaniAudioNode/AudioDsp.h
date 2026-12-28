#pragma once
#include <math.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>

// Pure C++11 audio DSP, adaptive VAD, half-duplex echo guard, LM386-safe DAC mapper,
// static ring buffer, and RFC 6455 WebSocket frame helpers for Yaraani Audio Node (ESP32 #2).
// Designed for ESP32 Classic WITHOUT PSRAM and compiled/tested directly on host CI (g++ -std=c++11).
namespace AudioDsp {

inline bool elapsedMs(uint32_t nowMs, uint32_t sinceMs, uint32_t intervalMs) {
  return static_cast<uint32_t>(nowMs - sinceMs) >= intervalMs;
}

// 1st-order high-pass DC offset blocker: y[n] = x[n] - x[n-1] + R * y[n-1]
// At 8 kHz with R = 0.995, fc ~= 6.4 Hz (removes MAX4466 VCC/2 DC bias while preserving voice).
class DcBlocker {
 public:
  explicit DcBlocker(float r = 0.995f) : r_(r) {}

  void reset(float initialInput = 2048.0f) {
    prevX_ = initialInput;
    prevY_ = 0.0f;
    initialized_ = false;
  }

  float process(float x) {
    if (!initialized_) {
      prevX_ = x;
      prevY_ = 0.0f;
      initialized_ = true;
      return 0.0f;
    }
    const float y = (x - prevX_) + r_ * prevY_;
    prevX_ = x;
    prevY_ = y;
    return y;
  }

 private:
  float r_ = 0.995f;
  float prevX_ = 2048.0f;
  float prevY_ = 0.0f;
  bool initialized_ = false;
};

// Gentle microphone signal conditioning:
// - Removes DC offset from 12-bit MAX4466 ADC readings (0..4095).
// - Applies conservative gain + smooth soft-limiter (no harsh digital clipping).
// - Applies light frame-level noise floor attenuation ONLY well below speech level so
//   Arabic consonants and quiet syllables are never chopped out.
class MicSignalProcessor {
 public:
  explicit MicSignalProcessor(float gain = 8.0f, float softClipThreshold = 26000.0f)
      : gain_(gain), softClipThreshold_(softClipThreshold) {}

  void reset() {
    dc_.reset(2048.0f);
    prevSmoothed_ = 0.0f;
  }

  // Converts a frame of 12-bit ADC samples into conditioned PCM16 mono and returns frame RMS.
  float processFrame(const uint16_t* adcSamples,
                     int16_t* pcmOut,
                     size_t count,
                     float gentleNoiseGateRms = 120.0f) {
    if (!adcSamples || !pcmOut || count == 0) return 0.0f;

    double sumSq = 0.0;
    for (size_t i = 0; i < count; ++i) {
      const float centered = dc_.process(static_cast<float>(adcSamples[i]));
      // Very light 1-tap smoothing (0.85/0.15) tames ADC HF hiss without muffling speech.
      const float smooth = 0.85f * centered + 0.15f * prevSmoothed_;
      prevSmoothed_ = smooth;

      const float scaled = smooth * gain_;
      const float limited = softLimit(scaled);
      const int32_t quantized = static_cast<int32_t>(lroundf(limited));
      const int16_t sample = static_cast<int16_t>(
          quantized > 32767 ? 32767 : (quantized < -32768 ? -32768 : quantized));
      pcmOut[i] = sample;
      sumSq += static_cast<double>(sample) * static_cast<double>(sample);
    }

    const float rms = static_cast<float>(sqrt(sumSq / static_cast<double>(count)));
    // Gentle noise-floor attenuation (0.35x, never hard-muting to zero) only when clearly silent.
    if (gentleNoiseGateRms > 0.0f && rms < gentleNoiseGateRms) {
      for (size_t i = 0; i < count; ++i) {
        pcmOut[i] = static_cast<int16_t>((static_cast<int32_t>(pcmOut[i]) * 35) / 100);
      }
    }
    return rms;
  }

  float softLimit(float x) const {
    const float absX = fabsf(x);
    if (absX <= softClipThreshold_) return x;
    const float excess = absX - softClipThreshold_;
    const float headroom = 32767.0f - softClipThreshold_;
    const float compressed = softClipThreshold_ + headroom * (excess / (excess + headroom));
    return x < 0.0f ? -compressed : compressed;
  }

 private:
  DcBlocker dc_;
  float gain_ = 8.0f;
  float softClipThreshold_ = 26000.0f;
  float prevSmoothed_ = 0.0f;
};

// Adaptive energy Voice Activity Detector (VAD) with pre-roll preservation and utterance bounds.
// Frame duration: 40 ms (320 samples @ 8 kHz or 640 samples @ 16 kHz).
enum class VadAction : uint8_t {
  Idle = 0,
  SpeechStarted = 1,
  SpeechContinue = 2,
  SpeechEnded = 3
};

class AdaptiveVad {
 public:
  static constexpr uint16_t MinOnsetFrames = 3;      // 120 ms sustained speech to trigger
  static constexpr uint16_t HangoverFrames = 18;     // 720 ms silence to close utterance cleanly
  static constexpr uint16_t MaxUtteranceFrames = 300; // 12 s hard cap to protect SRAM/latency

  void reset() {
    inSpeech_ = false;
    onsetFrames_ = 0;
    silentFrames_ = 0;
    utteranceFrames_ = 0;
    noiseFloorRms_ = 220.0f;
    noiseInitialized_ = false;
  }

  // Call when Half-Duplex gate is active so room speaker playback NEVER raises noiseFloorRms_.
  void resetTurnPreserveNoise() {
    inSpeech_ = false;
    onsetFrames_ = 0;
    silentFrames_ = 0;
    utteranceFrames_ = 0;
  }

  VadAction observeFrame(float frameRms) {
    if (!isfinite(frameRms) || frameRms < 0.0f) frameRms = 0.0f;

    if (!noiseInitialized_) {
      noiseFloorRms_ = frameRms < 150.0f ? 150.0f : (frameRms > 1500.0f ? 1500.0f : frameRms);
      noiseInitialized_ = true;
    }

    const float startThreshold = fmaxf(450.0f, noiseFloorRms_ * 2.4f);
    const float continueThreshold = fmaxf(320.0f, noiseFloorRms_ * 1.75f);

    if (!inSpeech_) {
      if (frameRms >= startThreshold) {
        onsetFrames_++;
        if (onsetFrames_ >= MinOnsetFrames) {
          inSpeech_ = true;
          silentFrames_ = 0;
          utteranceFrames_ = onsetFrames_;
          onsetFrames_ = 0;
          return VadAction::SpeechStarted;
        }
        return VadAction::Idle;
      }
      onsetFrames_ = 0;
      // Slowly adapt ambient noise floor when genuinely quiet.
      noiseFloorRms_ = 0.96f * noiseFloorRms_ + 0.04f * frameRms;
      if (noiseFloorRms_ < 120.0f) noiseFloorRms_ = 120.0f;
      if (noiseFloorRms_ > 2500.0f) noiseFloorRms_ = 2500.0f;
      return VadAction::Idle;
    }

    utteranceFrames_++;
    if (frameRms >= continueThreshold) {
      silentFrames_ = 0;
    } else {
      silentFrames_++;
    }

    if (silentFrames_ >= HangoverFrames || utteranceFrames_ >= MaxUtteranceFrames) {
      inSpeech_ = false;
      silentFrames_ = 0;
      utteranceFrames_ = 0;
      return VadAction::SpeechEnded;
    }
    return VadAction::SpeechContinue;
  }

  bool inSpeech() const { return inSpeech_; }
  float noiseFloorRms() const { return noiseFloorRms_; }

 private:
  bool inSpeech_ = false;
  uint16_t onsetFrames_ = 0;
  uint16_t silentFrames_ = 0;
  uint16_t utteranceFrames_ = 0;
  float noiseFloorRms_ = 220.0f;
  bool noiseInitialized_ = false;
};

// Strict Half-Duplex Echo & Examination Suspension Gate:
// - Blocks microphone capture during active speaker playback + post-playback reverb tail (350 ms).
// - Blocks microphone capture during server-requested exam measurement suspension or user mute.
// - Never confuses half-duplex gating with acoustic echo cancellation (AEC).
class HalfDuplexGate {
 public:
  static constexpr uint32_t PostPlaybackTailGuardMs = 350;

  void reset() {
    playing_ = false;
    playbackEndedAtMs_ = 0;
    hasPlaybackEnded_ = false;
    serverSuspended_ = false;
    userMuted_ = false;
  }

  void setPlaying(bool active, uint32_t nowMs) {
    if (playing_ && !active) {
      playbackEndedAtMs_ = nowMs;
      hasPlaybackEnded_ = true;
    }
    playing_ = active;
  }

  void setServerSuspended(bool suspended) { serverSuspended_ = suspended; }
  void setUserMuted(bool muted) { userMuted_ = muted; }

  bool canCaptureMic(uint32_t nowMs) const {
    if (playing_ || serverSuspended_ || userMuted_) return false;
    if (hasPlaybackEnded_ && !elapsedMs(nowMs, playbackEndedAtMs_, PostPlaybackTailGuardMs)) {
      return false;
    }
    return true;
  }

  bool isPlaying() const { return playing_; }
  bool isServerSuspended() const { return serverSuspended_; }
  bool isUserMuted() const { return userMuted_; }

 private:
  bool playing_ = false;
  uint32_t playbackEndedAtMs_ = 0;
  bool hasPlaybackEnded_ = false;
  bool serverSuspended_ = false;
  bool userMuted_ = false;
};

// LM386 Electrical Safety DAC Mapper:
// - LM386 absolute maximum input voltage is +/-0.4 V. Driving ESP32 GPIO26 full-scale
//   (0..255 => 0..3.3 V) directly without verified AC coupling + voltage divider overloads LM386.
// - Bench-Safe Mode (default, matching AudioBench.ino MAX_DAC = 16): clamps strictly to [0..16]
//   with midpoint 8 during active playback and 0 when idle.
// - Conditioned Mode (only enabled when external AC coupling + voltage divider is physically verified):
//   maps safely to [0..maxConditioned] (default 160, hard cap 200).
class SafeDacMapper {
 public:
  static constexpr uint8_t BenchSafeMaxDac = 16;
  static constexpr uint8_t HardConditionedCapDac = 200;

  explicit SafeDacMapper(bool hardwareConditioningVerified = false,
                         uint8_t conditionedMaxDac = 160)
      : conditioningVerified_(hardwareConditioningVerified),
        maxDac_(hardwareConditioningVerified
                    ? (conditionedMaxDac > HardConditionedCapDac ? HardConditionedCapDac : conditionedMaxDac)
                    : BenchSafeMaxDac) {
    if (maxDac_ < 4) maxDac_ = 4;
  }

  uint8_t mapPcm16(int16_t sample) const {
    // Normalize [-32768..32767] -> [0..maxDac_] centered at maxDac_/2
    const int32_t shifted = static_cast<int32_t>(sample) + 32768; // 0..65535
    const int32_t scaled = (shifted * static_cast<int32_t>(maxDac_) + 32767) / 65535;
    if (scaled < 0) return 0;
    if (scaled > maxDac_) return maxDac_;
    return static_cast<uint8_t>(scaled);
  }

  uint8_t idleLevel() const { return 0; }
  uint8_t activeMidpoint() const { return static_cast<uint8_t>(maxDac_ / 2); }
  uint8_t maxLevel() const { return maxDac_; }
  bool isConditioningVerified() const { return conditioningVerified_; }
  const char* safetyModeName() const {
    return conditioningVerified_ ? "conditioned" : "bench_limited";
  }

 private:
  bool conditioningVerified_ = false;
  uint8_t maxDac_ = BenchSafeMaxDac;
};

// Fixed-size static ring buffer for zero-heap progressive DAC playback streaming.
template <size_t Capacity>
class ByteRingBuffer {
 public:
  static_assert(Capacity >= 256, "Ring buffer capacity too small");

  void clear() {
    head_ = 0;
    tail_ = 0;
    count_ = 0;
  }

  size_t size() const { return count_; }
  size_t freeSpace() const { return Capacity - count_; }
  bool empty() const { return count_ == 0; }

  size_t write(const uint8_t* data, size_t len) {
    if (!data || len == 0) return 0;
    const size_t writable = len < freeSpace() ? len : freeSpace();
    for (size_t i = 0; i < writable; ++i) {
      buf_[head_] = data[i];
      head_ = (head_ + 1) % Capacity;
    }
    count_ += writable;
    return writable;
  }

  bool pop(uint8_t& out) {
    if (count_ == 0) return false;
    out = buf_[tail_];
    tail_ = (tail_ + 1) % Capacity;
    count_--;
    return true;
  }

 private:
  uint8_t buf_[Capacity]{};
  size_t head_ = 0;
  size_t tail_ = 0;
  size_t count_ = 0;
};

// Minimal RFC 6455 WebSocket client frame encoder/decoder (zero external dependencies).
namespace WsCodec {

constexpr uint8_t OpText = 0x01;
constexpr uint8_t OpBinary = 0x02;
constexpr uint8_t OpClose = 0x08;
constexpr uint8_t OpPing = 0x09;
constexpr uint8_t OpPong = 0x0A;

// Encodes a single-fragment masked client WebSocket frame into outBuf. Returns total bytes or 0 on overflow.
inline size_t encodeClientFrame(uint8_t opcode,
                                const uint8_t* payload,
                                size_t payloadLen,
                                const uint8_t maskKey[4],
                                uint8_t* outBuf,
                                size_t outCap) {
  if (!outBuf || !maskKey) return 0;
  size_t headerLen = 2 + 4;
  if (payloadLen >= 126 && payloadLen <= 65535) headerLen += 2;
  else if (payloadLen > 65535) return 0; // bounded for ESP32 frames

  if (headerLen + payloadLen > outCap) return 0;

  size_t pos = 0;
  outBuf[pos++] = static_cast<uint8_t>(0x80u | (opcode & 0x0Fu)); // FIN=1
  if (payloadLen < 126) {
    outBuf[pos++] = static_cast<uint8_t>(0x80u | payloadLen);
  } else {
    outBuf[pos++] = static_cast<uint8_t>(0x80u | 126u);
    outBuf[pos++] = static_cast<uint8_t>((payloadLen >> 8) & 0xFFu);
    outBuf[pos++] = static_cast<uint8_t>(payloadLen & 0xFFu);
  }
  memcpy(outBuf + pos, maskKey, 4);
  pos += 4;
  for (size_t i = 0; i < payloadLen; ++i) {
    outBuf[pos + i] = static_cast<uint8_t>(payload[i] ^ maskKey[i & 3u]);
  }
  return pos + payloadLen;
}

struct ServerFrameHeader {
  bool valid = false;
  bool fin = false;
  uint8_t opcode = 0;
  bool masked = false;
  uint32_t payloadLen = 0;
  size_t headerBytes = 0;
  uint8_t maskKey[4]{};
};

// Parses a server WebSocket frame header from a byte buffer (returns valid=false if incomplete or invalid).
inline ServerFrameHeader parseServerFrameHeader(const uint8_t* buf, size_t len, uint32_t maxPayload = 16384) {
  ServerFrameHeader h{};
  if (!buf || len < 2) return h;
  h.fin = (buf[0] & 0x80u) != 0;
  h.opcode = static_cast<uint8_t>(buf[0] & 0x0Fu);
  h.masked = (buf[1] & 0x80u) != 0;
  uint8_t len7 = static_cast<uint8_t>(buf[1] & 0x7Fu);
  size_t pos = 2;

  if (len7 < 126) {
    h.payloadLen = len7;
  } else if (len7 == 126) {
    if (len < 4) return h;
    h.payloadLen = (static_cast<uint32_t>(buf[2]) << 8) | static_cast<uint32_t>(buf[3]);
    pos = 4;
  } else {
    // Reject frames > 65535 on constrained ESP32 Classic without PSRAM.
    return h;
  }
  if (h.payloadLen > maxPayload) return h;
  if (h.masked) {
    if (len < pos + 4) return h;
    memcpy(h.maskKey, buf + pos, 4);
    pos += 4;
  }
  h.headerBytes = pos;
  h.valid = true;
  return h;
}

}  // namespace WsCodec
}  // namespace AudioDsp
