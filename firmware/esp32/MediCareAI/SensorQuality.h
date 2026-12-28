#pragma once
#include <stddef.h>
#include <stdint.h>
#include <math.h>

// Bounded engineering stability checks for the educational prototype.
// These improve signal stability and reject bus/motion artifacts; they do NOT
// calibrate the sensors or provide clinical diagnostic accuracy.
namespace SensorQuality {
inline bool elapsed(uint32_t now, uint32_t since, uint32_t period) {
  return uint32_t(now - since) >= period;
}

class DebouncedObject {
 public:
  void reset(bool raw, uint32_t now) {
    raw_ = raw; stable_ = false; changed_ = now;
  }
  bool update(bool raw, uint32_t now) {
    if (raw != raw_) { raw_ = raw; changed_ = now; }
    if (elapsed(now, changed_, raw_ ? 300 : 500)) stable_ = raw_;
    return stable_;
  }
 private:
  bool raw_ = false, stable_ = false;
  uint32_t changed_ = 0;
};

template <size_t N> class Window {
 public:
  void clear() { count_ = 0; next_ = 0; }
  size_t count() const { return count_; }
  void push(float value) {
    if (!isfinite(value)) { clear(); return; }
    values_[next_] = value;
    next_ = (next_ + 1) % N;
    if (count_ < N) ++count_;
  }
  bool estimate(float maxSpread, float& result) const {
    // Require a majority of three mutually consistent recent samples.
    // A single outlier must not blank an otherwise steady stream.
    constexpr size_t required = 3;
    static_assert(N >= required, "window must contain at least three samples");
    if (count_ < required) return false;
    float sorted[N];
    for (size_t i = 0; i < count_; ++i) {
      size_t j = i;
      while (j > 0 && sorted[j - 1] > values_[i]) {
        sorted[j] = sorted[j - 1]; --j;
      }
      sorted[j] = values_[i];
    }
    const size_t middle = count_ / 2;
    bool consistent = false;
    for (size_t i = 0; i + required <= count_; ++i) {
      if (i <= middle && middle < i + required &&
          sorted[i + required - 1] - sorted[i] <= maxSpread) {
        consistent = true; break;
      }
    }
    if (!consistent) return false;
    result = sorted[middle];
    return true;
  }
 private:
  float values_[N]{};
  size_t count_ = 0, next_ = 0;
};

// MLX90614 surface temperature filter:
// - Never converts surface temperature to core body temperature.
// - Verifies both ambient (-10..60 C) and surface (0..60 C) plausibility to catch I2C NACK/0xFFFF faults.
// - Clears immediately when target leaves binary IR sensor (never carries prior target values).
// - Tolerates a single transient shared-I2C read glitch without wiping an established window;
//   clears after 2 consecutive invalid reads.
class SurfaceFilter {
 public:
  void clear() {
    window_.clear();
    consecutiveInvalid_ = 0;
  }

  void observe(bool objectDetected, double ambientC, double surfaceC) {
    if (!objectDetected) {
      clear();
      return;
    }
    const bool ambientOk = isfinite(ambientC) && ambientC >= -10.0 && ambientC <= 60.0;
    const bool surfaceOk = isfinite(surfaceC) && surfaceC >= 0.0 && surfaceC <= 60.0;
    if (ambientOk && surfaceOk) {
      consecutiveInvalid_ = 0;
      window_.push(static_cast<float>(surfaceC));
    } else {
      ++consecutiveInvalid_;
      if (consecutiveInvalid_ >= 2) {
        clear();
      }
    }
  }

  bool estimate(float maxSpread, float& result) const {
    return window_.estimate(maxSpread, result);
  }

 private:
  Window<5> window_;
  uint8_t consecutiveInvalid_ = 0;
};

// MAX30100 optical pulse & SpO2 filter (independent of the separate binary IR sensor):
// - Finger removal / signal loss (bpm <= 0, non-finite, or > 3000 ms without beats) clears both windows immediately.
// - Single transient motion-artifact beat (implausible bpm or non-zero implausible SpO2) is dropped without
//   wiping steady history; 2 consecutive artifact beats clear the affected window.
// - Preliminary spo2 == 0 during initial MAX30100 lock-in preserves valid bpm beats and allows heart rate to
//   report independently once 3 consistent beats arrive (never fabricating or clamping SpO2).
class PulseWindow {
 public:
  void clear() {
    bpm_.clear();
    spo2_.clear();
    lastBeat_ = 0;
    seen_ = false;
    bpmArtifacts_ = 0;
    spo2Artifacts_ = 0;
  }

  void onBeat(uint32_t now, float bpm, uint8_t spo2) {
    if (seen_ && elapsed(now, lastBeat_, 3000)) clear();

    // True signal loss / finger removed: clear both windows immediately.
    if (!isfinite(bpm) || bpm <= 0.0f) {
      clear();
      return;
    }

    // Implausible non-zero heart rate (e.g. brief motion artifact): reject sample; clear on 2 consecutive artifacts.
    if (bpm < 30.0f || bpm > 220.0f) {
      ++bpmArtifacts_;
      if (bpmArtifacts_ >= 2) clear();
      return;
    }

    bpmArtifacts_ = 0;
    lastBeat_ = now;
    seen_ = true;
    bpm_.push(bpm);

    // Independent SpO2 validation: preliminary 0 keeps bpm_ intact without pushing fake SpO2.
    if (spo2 == 0) {
      spo2Artifacts_ = 0;
      return;
    }
    if (spo2 > 100 || spo2 < 50) {
      ++spo2Artifacts_;
      if (spo2Artifacts_ >= 2) {
        spo2_.clear();
        spo2Artifacts_ = 0;
      }
      return;
    }

    spo2Artifacts_ = 0;
    spo2_.push(static_cast<float>(spo2));
  }

  // Independent heart rate and SpO2 estimation (returns true if at least one metric is ready).
  bool estimatePartial(uint32_t now, float& bpm, bool& hasBpm, uint8_t& spo2, bool& hasSpo2) {
    hasBpm = false;
    hasSpo2 = false;
    bpm = NAN;
    spo2 = 0;
    if (!seen_ || elapsed(now, lastBeat_, 3000)) {
      clear();
      return false;
    }
    float hrVal = 0.0f;
    if (bpm_.estimate(15.0f, hrVal)) {
      bpm = hrVal;
      hasBpm = true;
    }
    float satVal = 0.0f;
    if (spo2_.estimate(4.0f, satVal)) {
      spo2 = static_cast<uint8_t>(satVal);
      hasSpo2 = true;
    }
    return hasBpm || hasSpo2;
  }

  // Backward-compatible combined check (true only when both HR and SpO2 are stable).
  bool estimate(uint32_t now, float& bpm, uint8_t& spo2) {
    bool hasBpm = false, hasSpo2 = false;
    estimatePartial(now, bpm, hasBpm, spo2, hasSpo2);
    return hasBpm && hasSpo2;
  }

 private:
  Window<5> bpm_, spo2_;
  uint32_t lastBeat_ = 0;
  bool seen_ = false;
  uint8_t bpmArtifacts_ = 0;
  uint8_t spo2Artifacts_ = 0;
};

// HC-SR04 ultrasonic positioning helper (complementary to HW-511 binary IR presence):
// - Used strictly for positioning assistance ("too_close" / "in_range" / "too_far" / "unavailable").
// - NEVER proves human presence, NEVER replaces HW-511, and NEVER auto-starts an examination.
// - Rejects No-Echo, out-of-range (< 20 mm or > 2000 mm), single multipath spikes, and stale samples (> 3000 ms).
enum class PositioningStatus : uint8_t {
  Unavailable = 0,
  TooClose = 1,
  InRange = 2,
  TooFar = 3
};

inline const char* positioningStatusName(PositioningStatus status) {
  switch (status) {
    case PositioningStatus::TooClose: return "too_close";
    case PositioningStatus::InRange: return "in_range";
    case PositioningStatus::TooFar: return "too_far";
    default: return "unavailable";
  }
}

inline bool echoUsToDistanceMm(uint32_t echoUs, int16_t& outMm) {
  // Speed of sound ~343 m/s => 0.343 mm/us round-trip => mm = (echoUs * 343) / 2000.
  // Valid HC-SR04 band: 20 mm (~117 us) .. 2000 mm (~11662 us).
  if (echoUs < 115u || echoUs > 12000u) return false;
  const uint32_t mm = (echoUs * 343u + 1000u) / 2000u;
  if (mm < 20u || mm > 2000u) return false;
  outMm = static_cast<int16_t>(mm);
  return true;
}

class DistanceFilter {
 public:
  static constexpr int16_t DefaultMinInRangeMm = 150;
  static constexpr int16_t DefaultMaxInRangeMm = 450;
  static constexpr uint32_t DefaultStaleMs = 3000;
  static constexpr float DefaultMaxSpreadMm = 45.0f;

  void clear() {
    window_.clear();
    lastValidAtMs_ = 0;
    hasValid_ = false;
    consecutiveMisses_ = 0;
  }

  void observeEchoUs(uint32_t nowMs, uint32_t echoUs, bool gotEcho) {
    int16_t mm = 0;
    if (gotEcho && echoUsToDistanceMm(echoUs, mm)) {
      consecutiveMisses_ = 0;
      lastValidAtMs_ = nowMs;
      hasValid_ = true;
      window_.push(static_cast<float>(mm));
      return;
    }
    ++consecutiveMisses_;
    if (consecutiveMisses_ >= 3) {
      clear();
    }
  }

  bool estimate(uint32_t nowMs,
                int16_t& outDistanceMm,
                PositioningStatus& outStatus,
                int16_t minInRangeMm = DefaultMinInRangeMm,
                int16_t maxInRangeMm = DefaultMaxInRangeMm) {
    outDistanceMm = 0;
    outStatus = PositioningStatus::Unavailable;
    if (!hasValid_ || elapsed(nowMs, lastValidAtMs_, DefaultStaleMs)) {
      clear();
      return false;
    }
    float filtered = 0.0f;
    if (!window_.estimate(DefaultMaxSpreadMm, filtered)) {
      return false;
    }
    const int16_t mm = static_cast<int16_t>(lroundf(filtered));
    if (mm < 20 || mm > 2000) return false;
    outDistanceMm = mm;
    if (mm < minInRangeMm) outStatus = PositioningStatus::TooClose;
    else if (mm > maxInRangeMm) outStatus = PositioningStatus::TooFar;
    else outStatus = PositioningStatus::InRange;
    return true;
  }

  bool hasRecentEcho(uint32_t nowMs) const {
    return hasValid_ && !elapsed(nowMs, lastValidAtMs_, DefaultStaleMs);
  }

 private:
  Window<5> window_;
  uint32_t lastValidAtMs_ = 0;
  bool hasValid_ = false;
  uint8_t consecutiveMisses_ = 0;
};
} // namespace SensorQuality
