#pragma once
#include <atomic>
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

// 1st-order high-pass DC offset & 50 Hz hum blocker: y[n] = x[n] - x[n-1] + R * y[n-1]
// At 8 kHz with R = 0.92, fc ~= 106 Hz: settles in ~1.5 ms (16x faster post-playback recovery),
// rejects 50 Hz mains hum by ~5 dB, and removes MAX4466 DC bias while preserving Arabic voice.
class DcBlocker {
 public:
  explicit DcBlocker(float r = 0.92f) : r_(r) {}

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
  float r_ = 0.92f;
  float prevX_ = 2048.0f;
  float prevY_ = 0.0f;
  bool initialized_ = false;
};

enum class MicBiasHealth : uint8_t {
  Ok = 0,
  SaturatedLow = 1,
  SaturatedHigh = 2
};

inline MicBiasHealth classifyMicBias(float dcOffsetAdc) {
  if (dcOffsetAdc < 900.0f) return MicBiasHealth::SaturatedLow;
  if (dcOffsetAdc > 3100.0f) return MicBiasHealth::SaturatedHigh;
  return MicBiasHealth::Ok;
}

inline const char* micBiasHealthName(MicBiasHealth h) {
  switch (h) {
    case MicBiasHealth::SaturatedLow: return "saturated_low";
    case MicBiasHealth::SaturatedHigh: return "saturated_high";
    default: return "ok";
  }
}

// Per-frame diagnostic telemetry returned by MicSignalProcessor for live field calibration.
struct MicFrameMetrics {
  float rms = 0.0f;
  int16_t peakPcm = 0;
  float dcOffsetAdc = 2048.0f;
  uint16_t minAdc = 4095;
  uint16_t maxAdc = 0;
  uint16_t clippedAdcSamples = 0;
  uint16_t softLimitedSamples = 0;
  MicBiasHealth biasHealth = MicBiasHealth::Ok;
};

// Gentle microphone signal conditioning calibrated on physical MAX4466 (GPIO 34, 3.3V, 12-bit ADC_11db):
// - Removes DC offset + 50 Hz hum via fast-settling high-pass blocker (r=0.92, fc~=106 Hz @ 8 kHz).
// - Applies bounded automatic speech gain (6.0..22.0, default 14.0) that ONLY adapts during confirmed
//   active speech (never amplifying room silence), protected by smooth soft-limiter above 26000 PCM16.
// - Preserves natural ambient floor (no hard gating that chops Arabic consonants or confuses Silero VAD).
class MicSignalProcessor {
 public:
  static constexpr float DefaultGain = 14.0f;
  static constexpr float MinAgcGain = 6.0f;
  static constexpr float MaxAgcGain = 22.0f;
  static constexpr float TargetSpeechRms = 3800.0f;
  static constexpr float DefaultSoftClipThreshold = 26000.0f;

  explicit MicSignalProcessor(float gain = DefaultGain,
                              float softClipThreshold = DefaultSoftClipThreshold)
      : initialGain_(gain), gain_(gain), softClipThreshold_(softClipThreshold) {}

  void reset() {
    dc_.reset(2048.0f);
    prevSmoothed_ = 0.0f;
    gain_ = initialGain_;
  }

  // Re-seeds DC blocker after playback/pause without resetting learned speech AGC gain.
  void resetDcOnly() {
    dc_.reset(2048.0f);
    prevSmoothed_ = 0.0f;
  }

  // Bounded slow-tracking speech AGC: call ONLY when VAD confirms active speech so ambient silence
  // is never amplified into false triggers.
  void adaptGainOnActiveSpeech(float frameRms, uint16_t softLimitedSamples) {
    if (!isfinite(frameRms) || frameRms < 300.0f) return;
    if (softLimitedSamples > 12 || frameRms > 9000.0f) {
      gain_ *= 0.92f;
    } else if (frameRms < TargetSpeechRms * 0.65f) {
      gain_ *= 1.04f;
    } else if (frameRms > TargetSpeechRms * 1.45f) {
      gain_ *= 0.96f;
    }
    if (gain_ < MinAgcGain) gain_ = MinAgcGain;
    if (gain_ > MaxAgcGain) gain_ = MaxAgcGain;
  }

  // Converts a frame of 12-bit ADC samples into conditioned PCM16 mono and populates detailed metrics.
  MicFrameMetrics processFrameDetailed(const uint16_t* adcSamples,
                                       int16_t* pcmOut,
                                       size_t count,
                                       float gentleNoiseGateRms = 0.0f) {
    MicFrameMetrics m{};
    if (!adcSamples || !pcmOut || count == 0) {
      m.minAdc = 0;
      return m;
    }

    double sumAdc = 0.0;
    double sumSq = 0.0;
    int32_t peakAbs = 0;
    for (size_t i = 0; i < count; ++i) {
      const uint16_t raw = adcSamples[i];
      sumAdc += static_cast<double>(raw);
      if (raw < m.minAdc) m.minAdc = raw;
      if (raw > m.maxAdc) m.maxAdc = raw;
      if (raw <= 4 || raw >= 4091) m.clippedAdcSamples++;

      const float centered = dc_.process(static_cast<float>(raw));
      // Very light 1-tap smoothing (0.85/0.15) tames ADC HF hiss without muffling speech.
      const float smooth = 0.85f * centered + 0.15f * prevSmoothed_;
      prevSmoothed_ = smooth;

      const float scaled = smooth * gain_;
      if (fabsf(scaled) > softClipThreshold_) m.softLimitedSamples++;
      const float limited = softLimit(scaled);
      const int32_t quantized = static_cast<int32_t>(lroundf(limited));
      const int16_t sample = static_cast<int16_t>(
          quantized > 32767 ? 32767 : (quantized < -32768 ? -32768 : quantized));
      pcmOut[i] = sample;
      const int32_t absVal = sample < 0 ? -static_cast<int32_t>(sample) : static_cast<int32_t>(sample);
      if (absVal > peakAbs) peakAbs = absVal;
      sumSq += static_cast<double>(sample) * static_cast<double>(sample);
    }

    m.dcOffsetAdc = static_cast<float>(sumAdc / static_cast<double>(count));
    m.biasHealth = classifyMicBias(m.dcOffsetAdc);
    m.peakPcm = static_cast<int16_t>(peakAbs > 32767 ? 32767 : peakAbs);
    m.rms = static_cast<float>(sqrt(sumSq / static_cast<double>(count)));

    if (gentleNoiseGateRms > 0.0f && m.rms < gentleNoiseGateRms) {
      for (size_t i = 0; i < count; ++i) {
        pcmOut[i] = static_cast<int16_t>((static_cast<int32_t>(pcmOut[i]) * 35) / 100);
      }
    }
    return m;
  }

  // Backward-compatible wrapper returning frame RMS.
  float processFrame(const uint16_t* adcSamples,
                     int16_t* pcmOut,
                     size_t count,
                     float gentleNoiseGateRms = 0.0f) {
    return processFrameDetailed(adcSamples, pcmOut, count, gentleNoiseGateRms).rms;
  }

  float softLimit(float x) const {
    const float absX = fabsf(x);
    if (absX <= softClipThreshold_) return x;
    const float excess = absX - softClipThreshold_;
    const float headroom = 32767.0f - softClipThreshold_;
    const float compressed = softClipThreshold_ + headroom * (excess / (excess + headroom));
    return x < 0.0f ? -compressed : compressed;
  }

  float gain() const { return gain_; }

 private:
  DcBlocker dc_;
  float initialGain_ = DefaultGain;
  float gain_ = DefaultGain;
  float softClipThreshold_ = DefaultSoftClipThreshold;
  float prevSmoothed_ = 0.0f;
};

// Adaptive energy Voice Activity Detector (VAD) calibrated on physical MAX4466 recordings:
// - 12-frame (480 ms) median/60th-percentile ambient noise calibration at startup prevents
//   single-frame low-RMS under-calibration and false triggers in quiet rooms.
// - Asymmetric floor adaptation (fast down, slow up) tracks room noise without chasing speech.
// - 2-frame (80 ms) onset rejects 40 ms clicks/pops while reliably triggering on normal-distance
//   Arabic speech (verified down to 0.18x close-mic level, including field-observed 466@8x = 815@14x).
enum class VadAction : uint8_t {
  Idle = 0,
  SpeechStarted = 1,
  SpeechContinue = 2,
  SpeechEnded = 3
};

class AdaptiveVad {
 public:
  static constexpr uint16_t CalibrationFrames = 12;   // 480 ms robust ambient floor calibration
  static constexpr uint16_t MinOnsetFrames = 2;       // 80 ms sustained speech (rejects 40 ms clicks)
  static constexpr uint16_t HangoverFrames = 18;      // 720 ms silence to close utterance cleanly
  static constexpr uint16_t MaxUtteranceFrames = 300; // 12 s hard cap to protect SRAM/latency

  void reset() {
    inSpeech_ = false;
    onsetFrames_ = 0;
    silentFrames_ = 0;
    utteranceFrames_ = 0;
    noiseFloorRms_ = 250.0f;
    calibrated_ = false;
    calibCount_ = 0;
  }

  // Call when Half-Duplex gate is active so room speaker playback NEVER raises noiseFloorRms_.
  void resetTurnPreserveNoise() {
    inSpeech_ = false;
    onsetFrames_ = 0;
    silentFrames_ = 0;
    utteranceFrames_ = 0;
  }

  float startThreshold() const {
    const float byMult = noiseFloorRms_ * 2.15f;
    const float byMargin = noiseFloorRms_ + 200.0f;
    float thr = byMult > byMargin ? byMult : byMargin;
    return thr < 340.0f ? 340.0f : thr;
  }

  float continueThreshold() const {
    const float byMult = noiseFloorRms_ * 1.45f;
    const float byMargin = noiseFloorRms_ + 90.0f;
    float thr = byMult > byMargin ? byMult : byMargin;
    return thr < 230.0f ? 230.0f : thr;
  }

  VadAction observeFrame(float frameRms) {
    if (!isfinite(frameRms) || frameRms < 0.0f) frameRms = 0.0f;

    if (!calibrated_) {
      calibBuf_[calibCount_++] = frameRms;
      if (calibCount_ >= CalibrationFrames) {
        // Simple insertion sort on 12 floats; take 60th percentile as robust quiet baseline.
        for (uint16_t i = 1; i < CalibrationFrames; ++i) {
          const float key = calibBuf_[i];
          int j = static_cast<int>(i) - 1;
          while (j >= 0 && calibBuf_[j] > key) {
            calibBuf_[j + 1] = calibBuf_[j];
            --j;
          }
          calibBuf_[j + 1] = key;
        }
        float nf = calibBuf_[(CalibrationFrames * 60) / 100];
        if (nf < 80.0f) nf = 80.0f;
        if (nf > 2000.0f) nf = 2000.0f;
        noiseFloorRms_ = nf;
        calibrated_ = true;
      }
      return VadAction::Idle;
    }

    const float st = startThreshold();
    const float ct = continueThreshold();

    if (!inSpeech_) {
      if (frameRms >= st) {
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
      // Asymmetric ambient noise floor adaptation: settle downward quickly, drift upward slowly.
      const float alpha = frameRms < noiseFloorRms_ ? 0.10f : 0.03f;
      noiseFloorRms_ = (1.0f - alpha) * noiseFloorRms_ + alpha * frameRms;
      if (noiseFloorRms_ < 80.0f) noiseFloorRms_ = 80.0f;
      if (noiseFloorRms_ > 2000.0f) noiseFloorRms_ = 2000.0f;
      return VadAction::Idle;
    }

    utteranceFrames_++;
    if (frameRms >= ct) {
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
  bool isCalibrated() const { return calibrated_; }
  float noiseFloorRms() const { return noiseFloorRms_; }

 private:
  bool inSpeech_ = false;
  uint16_t onsetFrames_ = 0;
  uint16_t silentFrames_ = 0;
  uint16_t utteranceFrames_ = 0;
  float noiseFloorRms_ = 250.0f;
  bool calibrated_ = false;
  uint16_t calibCount_ = 0;
  float calibBuf_[CalibrationFrames]{};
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

#if defined(__GNUC__) || defined(__clang__)
#define YARAANI_ALWAYS_INLINE inline __attribute__((always_inline))
#else
#define YARAANI_ALWAYS_INLINE inline
#endif

// DAC idle electrical clamp modes for physical LM386 noise A/B diagnostics & production silencing.
// Production default is DisabledLow: powers down ESP32 RTC DAC2 op-amp buffer (eliminating
// VDD3P3_RTC Wi-Fi/switching hiss on GPIO26) and drives GPIO26 OUTPUT LOW (~25 ohm GND clamp).
enum class DacIdleMode : uint8_t {
  DisabledLow = 0, // DAC2 disabled + GPIO26 digital OUTPUT LOW (production default)
  DacZero = 1,     // DAC2 enabled holding code 0 (diagnostic A/B comparison)
  DacMidpoint = 2  // DAC2 enabled holding code 8 (diagnostic A/B comparison)
};

inline const char* dacIdleModeName(DacIdleMode mode) {
  switch (mode) {
    case DacIdleMode::DacZero: return "dac_zero";
    case DacIdleMode::DacMidpoint: return "dac_mid8";
    default: return "dac_disabled_low";
  }
}

// Smooth 16 ms (128-sample @ 8 kHz) linear fade-in envelope scaler to eliminate playback onset clicks.
YARAANI_ALWAYS_INLINE int16_t applyFadeIn128(int16_t pcm, uint32_t sampleIndex) {
  if (sampleIndex >= 128u) return pcm;
  return static_cast<int16_t>((static_cast<int32_t>(pcm) * static_cast<int32_t>(sampleIndex)) >> 7);
}

// Symmetric rounding conversion from signed PCM16 [-32768..32767] to signed PCM8 [-128..127].
// Uses +128 with arithmetic floor shift (>> 8) for BOTH positive and negative samples so zero-crossing
// has zero asymmetric -1 LSB bias.
YARAANI_ALWAYS_INLINE int8_t quantizePcm16ToInt8(int16_t sample) {
  int32_t q = (static_cast<int32_t>(sample) + 128) >> 8;
  if (q > 127) q = 127;
  else if (q < -128) q = -128;
  return static_cast<int8_t>(q);
}

// Pure-integer Q12 1st-order error-diffusion noise shaper for LM386-safe oversampled DAC output.
// Strictly preserves MAX_DAC=16 (bench_limited) while pushing 4-bit quantization noise above
// human hearing (>16 kHz) when driven at 64 kHz (8x oversampling from 8 kHz PCM) with default
// alpha=12/16 (0.75): empirically measured 28.87 dB in-band SQNR and -20.49 dB audible hiss
// (-8.6 dB quieter than 32 kHz R03) with zero floating-point ops and dead-silent midpoint=8.
class NoiseShapedDacMapper {
 public:
  static constexpr int32_t DefaultAlphaNum = 8; // 8/16 = 0.50 (field-verified clearest @ 16kHz -> 64kHz on LM386)

  explicit NoiseShapedDacMapper(bool hardwareConditioningVerified = false,
                                uint8_t conditionedMaxDac = 160,
                                int32_t alphaNum = DefaultAlphaNum)
      : base_(hardwareConditioningVerified, conditionedMaxDac),
        alphaNum_(clampAlpha(alphaNum)),
        errQ12_(0) {}

  void reset() { errQ12_ = 0; }

  void setAlphaNum(int32_t alphaNum) { alphaNum_ = clampAlpha(alphaNum); }
  int32_t alphaNum() const { return alphaNum_; }

  // Maps signed PCM16 [-32768..32767] into strictly clamped [0..maxLevel()] using Q12 error diffusion.
  // Guaranteed IRAM-inlined when called from the 64 kHz hardware timer ISR (pure integer, zero float/flash).
  YARAANI_ALWAYS_INLINE uint8_t mapPcm16(int16_t sample) {
    const int32_t maxDac = static_cast<int32_t>(base_.maxLevel());
    const int32_t shifted = static_cast<int32_t>(sample) + 32768;
    const int32_t fb = alphaNum_ > 0 ? ((errQ12_ * alphaNum_) / 16) : 0;
    const int32_t targetQ12 = ((shifted * maxDac) >> 4) + fb;
    int32_t q = (targetQ12 + 2048) >> 12;
    if (q < 0) q = 0;
    else if (q > maxDac) q = maxDac;

    int32_t err = targetQ12 - (q << 12);
    if (err > 4096) err = 4096;
    else if (err < -4096) err = -4096;
    errQ12_ = err;
    return static_cast<uint8_t>(q);
  }

  YARAANI_ALWAYS_INLINE uint8_t idleLevel() const { return base_.idleLevel(); }
  YARAANI_ALWAYS_INLINE uint8_t activeMidpoint() const { return base_.activeMidpoint(); }
  YARAANI_ALWAYS_INLINE uint8_t maxLevel() const { return base_.maxLevel(); }
  bool isConditioningVerified() const { return base_.isConditioningVerified(); }
  const char* safetyModeName() const { return base_.safetyModeName(); }

 private:
  static int32_t clampAlpha(int32_t a) {
    return a < 0 ? 0 : (a > 15 ? 15 : a);
  }

  SafeDacMapper base_;
  int32_t alphaNum_ = DefaultAlphaNum;
  int32_t errQ12_ = 0;
};

// Wait-free Single-Producer Single-Consumer (SPSC) static ring buffer (power-of-2 capacity).
// Producer: Core 0 WebSocket receiver. Consumer: Core 1 32 kHz hardware timer DAC ISR.
// Zero heap allocation, zero spinlock contention, 100% IRAM-safe!
template <size_t Capacity>
class SpscInt8RingBuffer {
 public:
  static_assert(Capacity >= 256 && ((Capacity & (Capacity - 1)) == 0),
                "SPSC ring buffer capacity must be a power of 2 >= 256");

  void clear() {
    head_.store(0, std::memory_order_relaxed);
    tail_.store(0, std::memory_order_relaxed);
  }

  inline size_t size() const {
    const size_t h = head_.load(std::memory_order_acquire);
    const size_t t = tail_.load(std::memory_order_acquire);
    return (h - t) & Mask;
  }

  inline size_t freeSpace() const {
    return (Capacity - 1) - size();
  }

  inline bool empty() const {
    return head_.load(std::memory_order_acquire) == tail_.load(std::memory_order_acquire);
  }

  inline size_t write(const int8_t* data, size_t len) {
    if (!data || len == 0) return 0;
    size_t h = head_.load(std::memory_order_relaxed);
    const size_t t = tail_.load(std::memory_order_acquire);
    const size_t avail = (t - h - 1) & Mask;
    const size_t n = len < avail ? len : avail;
    for (size_t i = 0; i < n; ++i) {
      buf_[h] = data[i];
      h = (h + 1) & Mask;
    }
    head_.store(h, std::memory_order_release);
    return n;
  }

  inline bool pop(int8_t& out) {
    const size_t t = tail_.load(std::memory_order_relaxed);
    const size_t h = head_.load(std::memory_order_acquire);
    if (t == h) return false;
    out = buf_[t];
    tail_.store((t + 1) & Mask, std::memory_order_release);
    return true;
  }

 private:
  static constexpr size_t Mask = Capacity - 1;
  int8_t buf_[Capacity]{};
  std::atomic<size_t> head_{0};
  std::atomic<size_t> tail_{0};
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

// P27-B08: Real-time audio-reactive dual-LED (parallel on single GPIO18 PWM channel) envelope tracker.
// Driven strictly by ACTUAL played PCM samples clocked out to DAC2 (never backend state alone,
// never random blink). Pure C++11, zero heap allocation, host-CI testable and IRAM-safe.
struct AudioEnvelopeSample {
  float rmsNorm = 0.0f;      // DC-removed RMS normalized to [0.0 .. 1.0]
  float peakNorm = 0.0f;     // DC-removed half peak-to-peak amplitude normalized to [0.0 .. 1.0]
  float blendedNorm = 0.0f;  // 0.75 * rmsNorm + 0.25 * peakNorm
};

struct ReactiveLedOutput {
  uint16_t pwmDuty = 0;      // Single LEDC PWM channel duty driving both parallel LEDs (0 .. pwmMaxDuty)
  float envelope = 0.0f;     // Smoothed envelope [0.0 .. 1.0]
  bool gateOpen = false;     // True while speech energy exceeds noise gate
};

class AudioReactiveLedController {
 public:
  struct Config {
    uint16_t pwmMaxDuty = 1023;      // 10-bit LEDC @ 25 kHz (ultrasonic — zero audible LM386 whine)
    uint16_t minActiveDuty = 55;     // ~5.4% gentle glow on quiet syllables (strictly 0 when gated OFF)
    uint16_t maxActiveDuty = 920;    // ~90% bright vivid peak without glare or VDD rail droop
    float noiseGateOpen = 0.032f;    // ~-30 dBFS blended energy to open gate
    float noiseGateClose = 0.018f;   // ~-35 dBFS hysteresis close threshold
    float referenceFullLevel = 0.38f;// Speech level mapped to maxActiveDuty
    float attackTimeMs = 22.0f;      // Fast natural syllable attack
    float releaseTimeMs = 125.0f;    // Smooth organic decay to OFF during pauses
    float gamma = 1.65f;             // Perceptual LED gamma curve
    uint16_t silenceHoldMs = 35;     // Brief hold across stop-consonant gaps (<35 ms)
  };

  AudioReactiveLedController() = default;
  explicit AudioReactiveLedController(const Config& cfg) : cfg_(cfg) {
    sanitizeConfig();
  }

  void setConfig(const Config& cfg) {
    cfg_ = cfg;
    sanitizeConfig();
  }

  const Config& config() const { return cfg_; }

  void reset() {
    envelope_ = 0.0f;
    gateOpen_ = false;
    silenceHoldAccumMs_ = 0.0f;
    lastOutput_ = ReactiveLedOutput{};
  }

  // Immediate deterministic shutdown for playback end, abort, disconnect, browser fallback, or boot.
  ReactiveLedOutput forceOff() {
    reset();
    return lastOutput_;
  }

  // Computes exact DC-removed RMS and DC-removed peak from integer ISR block accumulators
  // (where each sample was scaled by `>> 6` into [-512..+511], fullScale = 512.0f).
  static AudioEnvelopeSample computeEnvelopeFromAccumulators(int32_t sumScaled,
                                                             uint32_t sumSqScaled,
                                                             int32_t minScaled,
                                                             int32_t maxScaled,
                                                             uint16_t sampleCount,
                                                             float fullScale = 512.0f) {
    AudioEnvelopeSample out{};
    if (sampleCount == 0 || fullScale <= 0.0f) return out;
    const float invN = 1.0f / static_cast<float>(sampleCount);
    const float mean = static_cast<float>(sumScaled) * invN;
    const float meanSq = static_cast<float>(sumSqScaled) * invN;
    float var = meanSq - (mean * mean);
    if (var < 0.0f) var = 0.0f;
    float rms = sqrtf(var) / fullScale;
    if (rms > 1.0f) rms = 1.0f;

    float halfP2p = 0.0f;
    if (maxScaled > minScaled) {
      halfP2p = 0.5f * static_cast<float>(maxScaled - minScaled) / fullScale;
    }
    if (halfP2p > 1.0f) halfP2p = 1.0f;

    out.rmsNorm = rms;
    out.peakNorm = halfP2p;
    out.blendedNorm = 0.75f * rms + 0.25f * halfP2p;
    if (out.blendedNorm > 1.0f) out.blendedNorm = 1.0f;
    return out;
  }

  // Convenience helper for direct PCM16 buffers (exact mathematical match with ISR accumulators).
  static AudioEnvelopeSample computeEnvelopeFromPcm16(const int16_t* samples, size_t count) {
    if (!samples || count == 0) return AudioEnvelopeSample{};
    int32_t sum = 0;
    uint32_t sumSq = 0;
    int32_t minS = 512;
    int32_t maxS = -512;
    for (size_t i = 0; i < count; ++i) {
      const int32_t s = static_cast<int32_t>(samples[i]) >> 6;
      sum += s;
      sumSq += static_cast<uint32_t>(s * s);
      if (s < minS) minS = s;
      if (s > maxS) maxS = s;
    }
    return computeEnvelopeFromAccumulators(
        sum, sumSq, minS, maxS, static_cast<uint16_t>(count), 512.0f);
  }

  // Advances envelope tracking by dtMs using the latest DC-removed envelope measurement.
  ReactiveLedOutput update(const AudioEnvelopeSample& sample, bool playbackActive, float dtMs) {
    if (dtMs < 1.0f) dtMs = 1.0f;
    if (dtMs > 250.0f) dtMs = 250.0f;

    float targetNorm = 0.0f;
    if (!playbackActive) {
      gateOpen_ = false;
      silenceHoldAccumMs_ = 0.0f;
      targetNorm = 0.0f;
    } else {
      const float level = sample.blendedNorm;
      if (!gateOpen_) {
        if (level >= cfg_.noiseGateOpen) {
          gateOpen_ = true;
          silenceHoldAccumMs_ = 0.0f;
        }
      } else {
        if (level < cfg_.noiseGateClose) {
          silenceHoldAccumMs_ += dtMs;
          if (silenceHoldAccumMs_ >= static_cast<float>(cfg_.silenceHoldMs)) {
            gateOpen_ = false;
          }
        } else {
          silenceHoldAccumMs_ = 0.0f;
        }
      }

      if (gateOpen_ && level > cfg_.noiseGateClose) {
        const float span = cfg_.referenceFullLevel - cfg_.noiseGateClose;
        if (span > 0.001f) {
          targetNorm = (level - cfg_.noiseGateClose) / span;
          if (targetNorm < 0.0f) targetNorm = 0.0f;
          if (targetNorm > 1.0f) targetNorm = 1.0f;
        }
      }
    }

    // Asymmetric 1-pole exponential smoothing (fast attack, smooth release).
    const float tau = (targetNorm > envelope_)
                          ? cfg_.attackTimeMs
                          : (playbackActive ? cfg_.releaseTimeMs : (cfg_.releaseTimeMs * 0.35f));
    const float alpha = (tau > 0.5f) ? (1.0f - expf(-dtMs / tau)) : 1.0f;
    envelope_ += alpha * (targetNorm - envelope_);

    if (envelope_ < 0.005f && !gateOpen_) {
      envelope_ = 0.0f;
    } else if (envelope_ > 1.0f) {
      envelope_ = 1.0f;
    }

    uint16_t duty = 0;
    if (envelope_ > 0.0f) {
      if (gateOpen_) {
        const float perceptual = powf(envelope_, cfg_.gamma);
        const float spanDuty = static_cast<float>(cfg_.maxActiveDuty - cfg_.minActiveDuty);
        const float rawDuty = static_cast<float>(cfg_.minActiveDuty) + perceptual * spanDuty;
        duty = static_cast<uint16_t>(rawDuty + 0.5f);
      } else {
        // Smooth tail fade strictly down to 0 after speech pauses or stop.
        const float perceptual = powf(envelope_, cfg_.gamma);
        const float rawDuty = perceptual * static_cast<float>(cfg_.maxActiveDuty);
        duty = static_cast<uint16_t>(rawDuty + 0.5f);
        if (duty < 4) {
          duty = 0;
          envelope_ = 0.0f;
        }
      }
      if (duty > cfg_.maxActiveDuty) duty = cfg_.maxActiveDuty;
      if (duty > cfg_.pwmMaxDuty) duty = cfg_.pwmMaxDuty;
    }

    lastOutput_.pwmDuty = duty;
    lastOutput_.envelope = envelope_;
    lastOutput_.gateOpen = gateOpen_;
    return lastOutput_;
  }

  ReactiveLedOutput lastOutput() const { return lastOutput_; }

 private:
  void sanitizeConfig() {
    if (cfg_.pwmMaxDuty == 0) cfg_.pwmMaxDuty = 1023;
    if (cfg_.maxActiveDuty > cfg_.pwmMaxDuty) cfg_.maxActiveDuty = cfg_.pwmMaxDuty;
    if (cfg_.minActiveDuty > cfg_.maxActiveDuty) cfg_.minActiveDuty = cfg_.maxActiveDuty;
    if (cfg_.noiseGateClose > cfg_.noiseGateOpen) cfg_.noiseGateClose = cfg_.noiseGateOpen * 0.6f;
    if (cfg_.referenceFullLevel <= cfg_.noiseGateOpen + 0.02f) {
      cfg_.referenceFullLevel = cfg_.noiseGateOpen + 0.25f;
    }
    if (cfg_.gamma < 1.0f) cfg_.gamma = 1.0f;
  }

  Config cfg_{};
  float envelope_ = 0.0f;
  bool gateOpen_ = false;
  float silenceHoldAccumMs_ = 0.0f;
  ReactiveLedOutput lastOutput_{};
};

}  // namespace AudioDsp
