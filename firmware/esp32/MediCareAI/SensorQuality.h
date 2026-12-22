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
    if (count_ < N) return false;
    float sorted[N];
    for (size_t i = 0; i < N; ++i) {
      size_t j = i;
      while (j > 0 && sorted[j-1] > values_[i]) {
        sorted[j] = sorted[j-1]; --j;
      }
      sorted[j] = values_[i];
    }
    if (sorted[N-1] - sorted[0] > maxSpread) return false;
    result = sorted[N/2];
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
    if (!isfinite(bpm) || bpm < 30 || bpm > 220 || spo2 < 50 || spo2 > 100) {
      clear(); return;
    }
    lastBeat_ = now; seen_ = true;
    bpm_.push(bpm); spo2_.push(float(spo2));
  }
  bool estimate(uint32_t now, float& bpm, uint8_t& spo2) {
    if (!seen_ || elapsed(now, lastBeat_, 3000)) { clear(); return false; }
    float saturation = 0;
    if (!bpm_.estimate(15, bpm) || !spo2_.estimate(4, saturation)) return false;
    spo2 = static_cast<uint8_t>(saturation);
    return true;
  }
 private:
  Window<3> bpm_, spo2_;
  uint32_t lastBeat_ = 0;
  bool seen_ = false;
};
}
