#pragma once
#include <stddef.h>
#include <stdint.h>
#include <math.h>

// Simple, bounded engineering stability checks for the educational prototype.
// These do not calibrate the sensors or validate medical accuracy.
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
      while (j > 0 && sorted[j-1] > values_[i]) {
        sorted[j] = sorted[j-1]; --j;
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

class PulseWindow {
 public:
  void clear() { bpm_.clear(); spo2_.clear(); lastBeat_ = 0; seen_ = false; }
  void onBeat(uint32_t now, float bpm, uint8_t spo2) {
    if (seen_ && elapsed(now, lastBeat_, 3000)) clear();
    // Total signal loss or implausible heart rate invalidates the entire window.
    if (!isfinite(bpm) || bpm < 30 || bpm > 220) {
      clear(); return;
    }
    // Non-zero implausible SpO2 invalidates the window; preliminary spo2==0 during
    // initial MAX30100 beat lock-in preserves valid bpm beats while still requiring
    // three consistent valid SpO2 samples before estimate() returns true.
    if (spo2 > 100 || (spo2 > 0 && spo2 < 50)) {
      clear(); return;
    }
    lastBeat_ = now; seen_ = true;
    bpm_.push(bpm);
    if (spo2 >= 50) spo2_.push(float(spo2));
  }
  bool estimate(uint32_t now, float& bpm, uint8_t& spo2) {
    if (!seen_ || elapsed(now, lastBeat_, 3000)) { clear(); return false; }
    float saturation = 0;
    if (!bpm_.estimate(15, bpm) || !spo2_.estimate(4, saturation)) return false;
    spo2 = static_cast<uint8_t>(saturation);
    return true;
  }
 private:
  Window<5> bpm_, spo2_;
  uint32_t lastBeat_ = 0;
  bool seen_ = false;
};
}
