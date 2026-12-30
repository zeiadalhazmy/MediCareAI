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
// - Never converts surface temperature to core body temperature and never claims
//   a temperature band alone proves human presence.
// - Verifies both ambient (-10..60 C) and surface (0..60 C) plausibility to catch I2C NACK/0xFFFF faults.
// - HW-511 (objectDetected) acts as a helpful auxiliary proximity confirmation when aligned.
// - During an active temperature-eligible exam step (allowIndependent == true), MLX90614 can also
//   acquire independently when surfaceC departs meaningfully above the dynamically measured empty-room
//   resting baseline (rejecting empty room & static pre-existing warm objects) and stays within basic
//   non-extreme physical sensor plausibility (25..45 C), requiring 3 stable samples.
// - Tolerates a single transient shared-I2C read glitch without wiping an established window;
//   clears after 2 consecutive invalid reads.
class SurfaceFilter {
 public:
  void clear() {
    window_.clear();
    consecutiveInvalid_ = 0;
  }

  void resetBaseline() {
    hasBaseline_ = false;
    baselineC_ = 0.0f;
  }

  bool hasBaseline() const { return hasBaseline_; }
  float baselineC() const { return baselineC_; }

  void observe(bool objectDetected, double ambientC, double surfaceC, bool allowIndependent = false) {
    const bool ambientOk = isfinite(ambientC) && ambientC >= -10.0 && ambientC <= 60.0;
    const bool surfaceOk = isfinite(surfaceC) && surfaceC >= 0.0 && surfaceC <= 60.0;
    if (!ambientOk || !surfaceOk) {
      ++consecutiveInvalid_;
      if (consecutiveInvalid_ >= 2) {
        clear();
      }
      return;
    }
    consecutiveInvalid_ = 0;

    // Continuously learn empty-room resting background while idle and HW-511 is clear.
    // Guard against warm hand/object spikes before exam start (indoor empty background is
    // near or below ambient, never significantly hotter than ambient), and freeze during exam.
    if (!objectDetected && !allowIndependent) {
      const float s = static_cast<float>(surfaceC);
      if (!hasBaseline_) {
        baselineC_ = (surfaceC <= ambientC + 1.5) ? s : static_cast<float>(ambientC);
        hasBaseline_ = true;
      } else if (surfaceC <= ambientC + 1.5) {
        baselineC_ = baselineC_ * 0.9f + s * 0.1f;
      }
      clear();
      return;
    }

    if (objectDetected) {
      // Auxiliary HW-511 confirms close target presence right in front of the sensor.
      window_.push(static_cast<float>(surfaceC));
      return;
    }

    // Active temperature exam step without HW-511 alignment:
    // Require clear positive departure above the dynamically measured empty-room baseline
    // (never accepting empty room or pre-existing static warm objects) plus basic non-extreme
    // prototype bounds (25..45 C) to filter out hot cups/lamps/walls.
    const float refBaseline = hasBaseline_ ? baselineC_ : static_cast<float>(ambientC);
    const float deltaFromBaseline = static_cast<float>(surfaceC) - refBaseline;
    const bool aboveBaseline = window_.count() > 0 ? (deltaFromBaseline >= 1.5f) : (deltaFromBaseline >= 2.0f);
    const bool plausibleTarget = surfaceC >= 25.0 && surfaceC <= 45.0;
    if (aboveBaseline && plausibleTarget) {
      window_.push(static_cast<float>(surfaceC));
    } else {
      clear();
    }
  }

  bool estimate(float maxSpread, float& result) const {
    return window_.estimate(maxSpread, result);
  }

 private:
  Window<5> window_;
  uint8_t consecutiveInvalid_ = 0;
  bool hasBaseline_ = false;
  float baselineC_ = 0.0f;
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

// HC-SR04 ultrasonic positioning & proximity engine (complementary to HW-511 binary IR presence):
// - Separates general robot proximity (unknown / no_target / target_detected / approaching /
//   moving_away / unstable / sensor_fault) from examination measurement positioning
//   (too_close / in_range / too_far / unstable / no_target / sensor_fault / unavailable).
// - NEVER claims human presence or identity, NEVER replaces HW-511, NEVER gates MAX30100 pulse/SpO2
//   or BLE scale weight, and NEVER auto-starts an examination.
// - Enforces HC-SR04 physical bounds (20..4000 mm), single-spike outlier rejection, 5-sample median
//   smoothing, boundary hysteresis, transition debouncing, stuck-HIGH fault detection, No-Echo
//   differentiation (open space vs fault), stale expiry, and automatic recovery.
enum class PositioningStatus : uint8_t {
  Unavailable = 0,
  Unknown = 1,
  NoTarget = 2,
  TargetDetected = 3,
  Approaching = 4,
  MovingAway = 5,
  TooClose = 6,
  InRange = 7,
  TooFar = 8,
  Unstable = 9,
  SensorFault = 10
};

inline const char* positioningStatusName(PositioningStatus status) {
  switch (status) {
    case PositioningStatus::Unknown: return "unknown";
    case PositioningStatus::NoTarget: return "no_target";
    case PositioningStatus::TargetDetected: return "target_detected";
    case PositioningStatus::Approaching: return "approaching";
    case PositioningStatus::MovingAway: return "moving_away";
    case PositioningStatus::TooClose: return "too_close";
    case PositioningStatus::InRange: return "in_range";
    case PositioningStatus::TooFar: return "too_far";
    case PositioningStatus::Unstable: return "unstable";
    case PositioningStatus::SensorFault: return "sensor_fault";
    default: return "unavailable";
  }
}

struct PositioningConfig {
  int16_t sensorMinMm = 20;
  int16_t sensorMaxMm = 4000;
  // Calibrated from P27-B07 real physical mounting measurements on COM5 (close hand/skin 65-93 mm,
  // open-room background ~2630 mm, configurable at runtime via 'dist range <min> <max>').
  int16_t measureMinMm = 80;
  int16_t measureMaxMm = 350;
  int16_t presenceMaxMm = 1500;
  int16_t interactionMaxMm = 1000;
  int16_t hysteresisMm = 20;
  uint32_t stateDebounceMs = 300;
  uint32_t approachHoldMs = 800;
  float outlierJumpMm = 350.0f;
  float steadySpreadMm = 50.0f;
  int16_t trendDeltaMm = 45;
  uint32_t staleMs = 3000;
  uint8_t missClearCount = 4;
  uint8_t faultNoEchoInitCount = 12;
  uint8_t faultStuckHighCount = 8;
};

struct DistanceEstimate {
  bool hasDistance = false;
  bool stable = false;
  bool ready = false;
  bool stale = false;
  bool fault = false;
  bool sustainedPresence = false;
  int16_t distanceMm = 0;
  PositioningStatus positioningStatus = PositioningStatus::Unknown;
  PositioningStatus proximityState = PositioningStatus::Unknown;
  uint32_t lastEchoUs = 0;
  uint16_t noEchoStreak = 0;
  uint32_t echoOkCount = 0;
  uint32_t noEchoCount = 0;
  uint32_t outlierCount = 0;
  uint32_t stuckHighCount = 0;
};

inline bool echoUsToDistanceMm(uint32_t echoUs, int16_t& outMm) {
  // Speed of sound ~343 m/s => 0.343 mm/us round-trip => mm = (echoUs * 343) / 2000.
  // Full HC-SR04 datasheet band: 20 mm (~117 us) .. 4000 mm (~23324 us).
  // Never converts No-Echo (0 us) or out-of-range echoes to 0 mm.
  if (echoUs < 115u || echoUs > 23400u) return false;
  const uint32_t mm = (echoUs * 343u + 1000u) / 2000u;
  if (mm < 20u || mm > 4000u) return false;
  outMm = static_cast<int16_t>(mm);
  return true;
}

class DistanceFilter {
 public:
  static constexpr int16_t DefaultMinInRangeMm = 80;
  static constexpr int16_t DefaultMaxInRangeMm = 350;
  static constexpr uint32_t DefaultStaleMs = 3000;
  static constexpr float DefaultMaxSpreadMm = 50.0f;

  void setConfig(const PositioningConfig& cfg) {
    if (cfg.measureMinMm >= 20 && cfg.measureMaxMm > cfg.measureMinMm && cfg.measureMaxMm <= 4000) {
      cfg_ = cfg;
    }
  }
  const PositioningConfig& config() const { return cfg_; }

  void clear() {
    window_.clear();
    lastValidAtMs_ = 0;
    hasValid_ = false;
    hasSteadyMedian_ = false;
    lastSteadyMm_ = 0;
    pendingOutlierCount_ = 0;
    pendingOutlierMm_ = 0;
    committedZone_ = PositioningStatus::Unknown;
    pendingZone_ = PositioningStatus::Unknown;
    pendingZoneSinceMs_ = 0;
    presenceActive_ = false;
    presenceSinceMs_ = 0;
    trendCount_ = 0;
    trendNext_ = 0;
  }

  void resetAll() {
    clear();
    everSeenEcho_ = false;
    noEchoStreak_ = 0;
    stuckHighStreak_ = 0;
    lastEchoUs_ = 0;
    echoOkCount_ = 0;
    noEchoCount_ = 0;
    outlierCount_ = 0;
    stuckHighCount_ = 0;
  }

  void observeEchoUs(uint32_t nowMs, uint32_t echoUs, bool gotEcho, bool echoStuckHigh = false) {
    if (echoStuckHigh) {
      if (stuckHighStreak_ < 255u) ++stuckHighStreak_;
      ++stuckHighCount_;
      if (stuckHighStreak_ >= cfg_.faultStuckHighCount) {
        clear();
      }
      return;
    }
    stuckHighStreak_ = 0;

    int16_t mm = 0;
    if (gotEcho && echoUsToDistanceMm(echoUs, mm)) {
      everSeenEcho_ = true;
      noEchoStreak_ = 0;
      lastEchoUs_ = echoUs;
      ++echoOkCount_;
      lastValidAtMs_ = nowMs;
      hasValid_ = true;

      // Single-frame multipath / spike outlier guard:
      // Reject one isolated spike jumping > outlierJumpMm from steady median;
      // if the next sample confirms a genuine move to the new range, follow immediately.
      if (hasSteadyMedian_ && fabsf(static_cast<float>(mm - lastSteadyMm_)) > cfg_.outlierJumpMm) {
        if (pendingOutlierCount_ == 0) {
          pendingOutlierMm_ = mm;
          pendingOutlierCount_ = 1;
          ++outlierCount_;
          return;
        }
        if (abs(mm - pendingOutlierMm_) <= 160) {
          // Confirmed real step movement to a new distance: re-seed window promptly.
          window_.clear();
          trendCount_ = 0;
          trendNext_ = 0;
          window_.push(static_cast<float>(pendingOutlierMm_));
          pushTrend(pendingOutlierMm_);
          window_.push(static_cast<float>(mm));
          pushTrend(mm);
          pendingOutlierCount_ = 0;
          hasSteadyMedian_ = false;
          updatePresenceHold(nowMs, mm);
          return;
        }
        // Contradictory wild spikes: surface as unstable rather than silently masking jitter.
        pendingOutlierMm_ = mm;
        ++outlierCount_;
        window_.push(static_cast<float>(mm));
        pushTrend(mm);
        return;
      }

      pendingOutlierCount_ = 0;
      window_.push(static_cast<float>(mm));
      pushTrend(mm);
      updatePresenceHold(nowMs, mm);
      tickDebounce(nowMs);
      return;
    }

    // Echo > sensorMaxMm (valid pulse returned from > 4 m) proves sensor hardware is alive!
    if (gotEcho && echoUs > 23400u && echoUs <= 40000u) {
      everSeenEcho_ = true;
      lastEchoUs_ = echoUs;
    }

    if (noEchoStreak_ < 65000u) ++noEchoStreak_;
    ++noEchoCount_;
    if (noEchoStreak_ >= cfg_.missClearCount) {
      clear();
    }
  }

  // Advance zone hysteresis/debounce at full sampling cadence (e.g. 120 ms) rather than waiting
  // for 1 Hz report ticks, eliminating 1-2s state transition lag while keeping hysteresis intact.
  void tickDebounce(uint32_t nowMs) {
    float filtered = 0.0f;
    if (!hasValid_ || !window_.estimate(cfg_.steadySpreadMm, filtered)) return;
    const int16_t mm = static_cast<int16_t>(lroundf(filtered));
    if (mm < cfg_.sensorMinMm || mm > cfg_.sensorMaxMm) return;
    hasSteadyMedian_ = true;
    lastSteadyMm_ = mm;
    const PositioningStatus rawZone = classifyZoneWithHysteresis(mm, cfg_.measureMinMm, cfg_.measureMaxMm);
    commitZoneWithDebounce(nowMs, rawZone);
  }

  void estimateDetailed(uint32_t nowMs,
                        DistanceEstimate& out,
                        int16_t minInRangeMm = -1,
                        int16_t maxInRangeMm = -1) {
    const int16_t minMm = (minInRangeMm >= 20) ? minInRangeMm : cfg_.measureMinMm;
    const int16_t maxMm = (maxInRangeMm > minMm) ? maxInRangeMm : cfg_.measureMaxMm;

    out = DistanceEstimate{};
    out.lastEchoUs = lastEchoUs_;
    out.noEchoStreak = noEchoStreak_;
    out.echoOkCount = echoOkCount_;
    out.noEchoCount = noEchoCount_;
    out.outlierCount = outlierCount_;
    out.stuckHighCount = stuckHighCount_;

    // 1. Hardware fault detection (ECHO latched HIGH or never echoed after initial probe window)
    if (stuckHighStreak_ >= cfg_.faultStuckHighCount ||
        (!everSeenEcho_ && noEchoStreak_ >= cfg_.faultNoEchoInitCount)) {
      out.fault = true;
      out.ready = false;
      out.positioningStatus = PositioningStatus::SensorFault;
      out.proximityState = PositioningStatus::SensorFault;
      return;
    }

    // 2. Startup warmup before enough echoes/misses have arrived
    if (!everSeenEcho_ && !hasValid_) {
      out.ready = false;
      out.positioningStatus = PositioningStatus::Unknown;
      out.proximityState = PositioningStatus::Unknown;
      return;
    }

    out.ready = everSeenEcho_;

    // 3. Stale or No-Echo open space (healthy sensor, no reflective target in range)
    if (!hasValid_ || elapsed(nowMs, lastValidAtMs_, cfg_.staleMs)) {
      const bool wasValid = hasValid_;
      if (wasValid) {
        out.stale = true;
        clear();
      }
      out.positioningStatus = PositioningStatus::NoTarget;
      out.proximityState = PositioningStatus::NoTarget;
      return;
    }

    // 4. Filter steady median vs unstable jitter
    float filtered = 0.0f;
    if (!window_.estimate(cfg_.steadySpreadMm, filtered)) {
      if (window_.count() >= 3) {
        // Valid echoes are arriving, but spread exceeds steadySpreadMm -> actively unstable/moving.
        out.positioningStatus = PositioningStatus::Unstable;
        out.proximityState = classifyTrendOrUnstable();
      } else {
        out.positioningStatus = PositioningStatus::Unknown;
        out.proximityState = PositioningStatus::Unknown;
      }
      return;
    }

    const int16_t mm = static_cast<int16_t>(lroundf(filtered));
    if (mm < cfg_.sensorMinMm || mm > cfg_.sensorMaxMm) {
      out.positioningStatus = PositioningStatus::NoTarget;
      out.proximityState = PositioningStatus::NoTarget;
      return;
    }

    hasSteadyMedian_ = true;
    lastSteadyMm_ = mm;
    out.hasDistance = true;
    out.stable = true;
    out.distanceMm = mm;

    // 5. Measurement positioning zone with hysteresis + transition debouncing
    const PositioningStatus rawZone = classifyZoneWithHysteresis(mm, minMm, maxMm);
    out.positioningStatus = commitZoneWithDebounce(nowMs, rawZone);

    // 6. General robot proximity state (independent of measurement band; ignores rapid walk-by)
    if (mm > cfg_.presenceMaxMm) {
      out.proximityState = PositioningStatus::NoTarget;
      out.sustainedPresence = false;
    } else {
      const bool held = presenceActive_ && elapsed(nowMs, presenceSinceMs_, cfg_.approachHoldMs);
      out.sustainedPresence = held;
      const PositioningStatus motion = detectTrend();
      if (motion == PositioningStatus::Approaching || motion == PositioningStatus::MovingAway) {
        out.proximityState = motion;
      } else if (out.positioningStatus == PositioningStatus::InRange) {
        out.proximityState = PositioningStatus::InRange;
      } else if (held) {
        out.proximityState = PositioningStatus::TargetDetected;
      } else {
        // Brief pass-by (< approachHoldMs) stays Unknown/non-triggering until sustained
        out.proximityState = PositioningStatus::Unknown;
      }
    }
  }

  // Backward-compatible summary API (returns true only when a stable filtered distance exists).
  bool estimate(uint32_t nowMs,
                int16_t& outDistanceMm,
                PositioningStatus& outStatus,
                int16_t minInRangeMm = DefaultMinInRangeMm,
                int16_t maxInRangeMm = DefaultMaxInRangeMm) {
    DistanceEstimate detail{};
    estimateDetailed(nowMs, detail, minInRangeMm, maxInRangeMm);
    outDistanceMm = detail.hasDistance ? detail.distanceMm : 0;
    outStatus = detail.positioningStatus;
    return detail.hasDistance;
  }

  bool hasRecentEcho(uint32_t nowMs) const {
    return hasValid_ && !elapsed(nowMs, lastValidAtMs_, cfg_.staleMs);
  }

  bool isHealthyReady() const {
    return everSeenEcho_ && stuckHighStreak_ < cfg_.faultStuckHighCount;
  }

 private:
  void pushTrend(int16_t mm) {
    trendBuf_[trendNext_] = mm;
    trendNext_ = (trendNext_ + 1) % 4;
    if (trendCount_ < 4) ++trendCount_;
  }

  void updatePresenceHold(uint32_t nowMs, int16_t mm) {
    if (mm <= cfg_.presenceMaxMm) {
      if (!presenceActive_) {
        presenceActive_ = true;
        presenceSinceMs_ = nowMs;
      }
    } else {
      presenceActive_ = false;
      presenceSinceMs_ = 0;
    }
  }

  PositioningStatus detectTrend() const {
    if (trendCount_ < 3) return PositioningStatus::Unknown;
    const size_t oldestIdx = (trendCount_ < 4) ? 0 : trendNext_;
    const size_t newestIdx = (trendNext_ + 3) % 4;
    const size_t prevIdx = (trendNext_ + 2) % 4;
    const int16_t oldest = trendBuf_[oldestIdx];
    const int16_t prev = trendBuf_[prevIdx];
    const int16_t newest = trendBuf_[newestIdx];
    const int16_t delta = newest - oldest;
    if (delta <= -cfg_.trendDeltaMm && newest <= prev + 15) {
      return PositioningStatus::Approaching;
    }
    if (delta >= cfg_.trendDeltaMm && newest >= prev - 15) {
      return PositioningStatus::MovingAway;
    }
    return PositioningStatus::Unknown;
  }

  PositioningStatus classifyTrendOrUnstable() const {
    const PositioningStatus t = detectTrend();
    return (t == PositioningStatus::Approaching || t == PositioningStatus::MovingAway)
               ? t
               : PositioningStatus::Unstable;
  }

  PositioningStatus classifyZoneWithHysteresis(int16_t mm, int16_t minMm, int16_t maxMm) const {
    const int16_t h = cfg_.hysteresisMm;
    if (committedZone_ == PositioningStatus::TooClose) {
      if (mm < minMm + h) return PositioningStatus::TooClose;
      return (mm > maxMm) ? PositioningStatus::TooFar : PositioningStatus::InRange;
    }
    if (committedZone_ == PositioningStatus::TooFar) {
      if (mm > maxMm - h) return PositioningStatus::TooFar;
      return (mm < minMm) ? PositioningStatus::TooClose : PositioningStatus::InRange;
    }
    if (committedZone_ == PositioningStatus::InRange) {
      if (mm < minMm - h) return PositioningStatus::TooClose;
      if (mm > maxMm + h) return PositioningStatus::TooFar;
      return PositioningStatus::InRange;
    }
    if (mm < minMm) return PositioningStatus::TooClose;
    if (mm > maxMm) return PositioningStatus::TooFar;
    return PositioningStatus::InRange;
  }

  PositioningStatus commitZoneWithDebounce(uint32_t nowMs, PositioningStatus rawZone) {
    const bool hasCommitted =
        committedZone_ == PositioningStatus::TooClose ||
        committedZone_ == PositioningStatus::InRange ||
        committedZone_ == PositioningStatus::TooFar;
    if (!hasCommitted) {
      committedZone_ = rawZone;
      pendingZone_ = rawZone;
      pendingZoneSinceMs_ = nowMs;
      return committedZone_;
    }
    if (rawZone == committedZone_) {
      pendingZone_ = committedZone_;
      pendingZoneSinceMs_ = nowMs;
      return committedZone_;
    }
    if (rawZone != pendingZone_) {
      pendingZone_ = rawZone;
      pendingZoneSinceMs_ = nowMs;
      return committedZone_;
    }
    if (elapsed(nowMs, pendingZoneSinceMs_, cfg_.stateDebounceMs)) {
      committedZone_ = rawZone;
    }
    return committedZone_;
  }

  PositioningConfig cfg_{};
  Window<5> window_;
  uint32_t lastValidAtMs_ = 0;
  bool hasValid_ = false;
  bool everSeenEcho_ = false;
  bool hasSteadyMedian_ = false;
  int16_t lastSteadyMm_ = 0;
  uint8_t pendingOutlierCount_ = 0;
  int16_t pendingOutlierMm_ = 0;
  PositioningStatus committedZone_ = PositioningStatus::Unknown;
  PositioningStatus pendingZone_ = PositioningStatus::Unknown;
  uint32_t pendingZoneSinceMs_ = 0;
  bool presenceActive_ = false;
  uint32_t presenceSinceMs_ = 0;
  int16_t trendBuf_[4]{};
  size_t trendCount_ = 0;
  size_t trendNext_ = 0;
  uint16_t noEchoStreak_ = 0;
  uint8_t stuckHighStreak_ = 0;
  uint32_t lastEchoUs_ = 0;
  uint32_t echoOkCount_ = 0;
  uint32_t noEchoCount_ = 0;
  uint32_t outlierCount_ = 0;
  uint32_t stuckHighCount_ = 0;
};
} // namespace SensorQuality
