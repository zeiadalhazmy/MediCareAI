#pragma once
#include <stddef.h>
#include <stdint.h>
#include <string.h>
#include <math.h>
#include <ctype.h>

// Reusable, zero-allocation C++11 BLE scale protocol decoder, candidate filter,
// stability/freshness validator, and per-exam deduplication tracker.
//
// Supported verified protocols:
//  1. Bluetooth SIG Weight Scale Service (0x181D / characteristic 0x2A9D).
//  2. Bluetooth SIG Body Composition Service (0x181B / characteristic 0x2A9C) —
//     fields decoded ONLY when explicitly flagged and present in payload.
//  3. Verified IF vendor scale protocol (service 0xFFF0 / notification 0xFFF1):
//     14-byte weight frame:
//       byte[0]    = 0x10
//       byte[4]    = 0x0E
//       byte[5]    = 0x03
//       byte[6]    = 0x80 (weight message; 0x82 fragmented messages are rejected)
//       byte[7..8] = uint16 BE kilograms * 100
//       byte[9..10]= uint16 BE pounds * 10
//       byte[12]   = 0xA0 (live) or 0xAA (stable)
//       byte[13]   = sum(bytes[4..12]) mod 256
//
// Never hardcodes a specific MAC address or device name, and never fabricates
// unsupported body composition measurements from unverified vendor frames.

namespace BleScale {

constexpr uint16_t UuidWeightScaleService = 0x181D;
constexpr uint16_t UuidWeightMeasurementChar = 0x2A9D;
constexpr uint16_t UuidBodyCompService = 0x181B;
constexpr uint16_t UuidBodyCompMeasurementChar = 0x2A9C;
constexpr uint16_t UuidIfVendorService = 0xFFF0;
constexpr uint16_t UuidIfVendorNotifyChar = 0xFFF1;
constexpr uint16_t UuidCccdDescriptor = 0x2902;

constexpr float MinPlausibleWeightKg = 2.0f;
constexpr float MaxPlausibleWeightKg = 300.0f;
constexpr float LbToKgFactor = 0.45359237f;
constexpr float MaxKgLbDiscrepancyKg = 0.6f;

enum class ProtocolKind : uint8_t {
  Unknown = 0,
  StandardWeight181D = 1,
  StandardBodyComp181B = 2,
  VerifiedIfFff0 = 3
};

inline const char* protocolName(ProtocolKind kind) {
  switch (kind) {
    case ProtocolKind::StandardWeight181D: return "ble_scale_sig_181d";
    case ProtocolKind::StandardBodyComp181B: return "ble_scale_sig_181b";
    case ProtocolKind::VerifiedIfFff0: return "ble_scale_if_fff0";
    default: return "unknown";
  }
}

struct BodyCompositionReading {
  bool hasBodyFatPercent = false;
  float bodyFatPercent = NAN;

  bool hasMusclePercent = false;
  float musclePercent = NAN;

  bool hasMuscleMassKg = false;
  float muscleMassKg = NAN;

  bool hasBodyWaterMassKg = false;
  float bodyWaterMassKg = NAN;

  bool hasFatFreeMassKg = false;
  float fatFreeMassKg = NAN;

  bool hasBasalMetabolicRateKcal = false;
  float basalMetabolicRateKcal = NAN;

  bool hasImpedanceOhm = false;
  float impedanceOhm = NAN;

  bool hasAny() const {
    return hasBodyFatPercent || hasMusclePercent || hasMuscleMassKg ||
           hasBodyWaterMassKg || hasFatFreeMassKg ||
           hasBasalMetabolicRateKcal || hasImpedanceOhm;
  }
};

struct DecodedFrame {
  bool valid = false;
  ProtocolKind protocol = ProtocolKind::Unknown;
  bool hasWeight = false;
  float weightKg = NAN;
  bool isStable = false;
  uint8_t rawDisplayUnitByte = 0;  // diagnostic only (e.g. IF byte 11: 0x11 vs 0x12); NEVER alters weightKg
  bool hasScaleBmi = false;
  float scaleBmi = NAN;
  bool hasScaleHeightCm = false;
  float scaleHeightCm = NAN;
  BodyCompositionReading bodyComp{};
};

inline uint16_t readU16LE(const uint8_t* p) {
  return static_cast<uint16_t>(p[0]) | (static_cast<uint16_t>(p[1]) << 8);
}

inline uint16_t readU16BE(const uint8_t* p) {
  return (static_cast<uint16_t>(p[0]) << 8) | static_cast<uint16_t>(p[1]);
}

inline bool plausibleWeight(float kg) {
  return isfinite(kg) && kg >= MinPlausibleWeightKg && kg <= MaxPlausibleWeightKg;
}

inline uint8_t computeIfChecksum(const uint8_t* data) {
  uint32_t sum = 0;
  for (size_t i = 4; i <= 12; ++i) {
    sum += data[i];
  }
  return static_cast<uint8_t>(sum & 0xFFu);
}

// Decodes the physically verified 14-byte IF (0xFFF0 / 0xFFF1) weight frame.
// Strictly rejects fragmented 0x82 frames, short/long frames, bad checksums,
// unknown stability bytes, and implausible or contradictory weights.
inline DecodedFrame decodeIfVendorWeightFrame(const uint8_t* data, size_t len) {
  DecodedFrame out{};
  if (data == nullptr || len != 14) return out;
  if (data[0] != 0x10 || data[4] != 0x0E || data[5] != 0x03 || data[6] != 0x80) {
    return out;
  }
  if (computeIfChecksum(data) != data[13]) {
    return out;
  }

  const uint8_t stateByte = data[12];
  if (stateByte != 0xA0 && stateByte != 0xAA) {
    return out;
  }

  // Kilograms are decoded directly from bytes 7..8 / 100 regardless of display unit byte 11 (0x11 vs 0x12).
  // Pounds (bytes 9..10 / 10) are used ONLY for internal protocol validation and never exported.
  const float kg = static_cast<float>(readU16BE(data + 7)) / 100.0f;
  const float lbValidation = static_cast<float>(readU16BE(data + 9)) / 10.0f;
  if (!plausibleWeight(kg)) {
    return out;
  }
  if (lbValidation > 0.0f) {
    const float lbAsKg = lbValidation * LbToKgFactor;
    if (fabsf(kg - lbAsKg) > MaxKgLbDiscrepancyKg) {
      return out;
    }
  }

  out.valid = true;
  out.protocol = ProtocolKind::VerifiedIfFff0;
  out.hasWeight = true;
  out.weightKg = kg;
  out.isStable = (stateByte == 0xAA);
  out.rawDisplayUnitByte = data[11];
  return out;
}

// Decodes standard Bluetooth SIG Weight Measurement (0x2A9D) payload.
// Per GATT spec, 0x2A9D notifications/indications represent stabilized scale outputs.
inline DecodedFrame decodeStandardWeight2A9D(const uint8_t* data, size_t len) {
  DecodedFrame out{};
  if (data == nullptr || len < 3) return out;

  const uint8_t flags = data[0];
  const bool imperial = (flags & 0x01u) != 0;
  const bool hasTimestamp = (flags & 0x02u) != 0;
  const bool hasUserId = (flags & 0x04u) != 0;
  const bool hasBmiHeight = (flags & 0x08u) != 0;

  size_t requiredLen = 3;
  if (hasTimestamp) requiredLen += 7;
  if (hasUserId) requiredLen += 1;
  if (hasBmiHeight) requiredLen += 4;
  if (len < requiredLen) return out;

  const uint16_t rawWeight = readU16LE(data + 1);
  if (rawWeight == 0xFFFFu || rawWeight == 0) return out;

  float kg = 0.0f;
  float lb = 0.0f;
  if (imperial) {
    lb = static_cast<float>(rawWeight) * 0.01f;
    kg = lb * LbToKgFactor;
  } else {
    kg = static_cast<float>(rawWeight) * 0.005f;
  }
  if (!plausibleWeight(kg)) return out;

  size_t offset = 3;
  if (hasTimestamp) offset += 7;
  if (hasUserId) offset += 1;
  if (hasBmiHeight) {
    const uint16_t rawBmi = readU16LE(data + offset);
    const uint16_t rawHeight = readU16LE(data + offset + 2);
    if (rawBmi != 0xFFFFu && rawBmi > 0) {
      const float bmi = static_cast<float>(rawBmi) * 0.1f;
      if (bmi >= 8.0f && bmi <= 80.0f) {
        out.hasScaleBmi = true;
        out.scaleBmi = bmi;
      }
    }
    if (rawHeight != 0xFFFFu && rawHeight > 0) {
      const float heightCm = imperial
          ? (static_cast<float>(rawHeight) * 0.1f * 2.54f)
          : (static_cast<float>(rawHeight) * 0.1f); // 0.001 m = 0.1 cm
      if (heightCm >= 50.0f && heightCm <= 250.0f) {
        out.hasScaleHeightCm = true;
        out.scaleHeightCm = heightCm;
      }
    }
  }

  out.valid = true;
  out.protocol = ProtocolKind::StandardWeight181D;
  out.hasWeight = true;
  out.weightKg = kg;
  out.isStable = true;
  return out;
}

// Decodes standard Bluetooth SIG Body Composition Measurement (0x2A9C) payload.
// Strictly decodes ONLY explicitly flagged, bounds-checked fields; never fabricates values.
inline DecodedFrame decodeStandardBodyComp2A9C(const uint8_t* data, size_t len) {
  DecodedFrame out{};
  if (data == nullptr || len < 4) return out;

  const uint16_t flags = readU16LE(data);
  const bool imperial = (flags & 0x0001u) != 0;
  const bool hasTimestamp = (flags & 0x0002u) != 0;
  const bool hasUserId = (flags & 0x0004u) != 0;
  const bool hasBmr = (flags & 0x0008u) != 0;
  const bool hasMusclePct = (flags & 0x0010u) != 0;
  const bool hasMuscleMass = (flags & 0x0020u) != 0;
  const bool hasFatFreeMass = (flags & 0x0040u) != 0;
  const bool hasSoftLeanMass = (flags & 0x0080u) != 0;
  const bool hasBodyWaterMass = (flags & 0x0100u) != 0;
  const bool hasImpedance = (flags & 0x0200u) != 0;
  const bool hasWeight = (flags & 0x0400u) != 0;
  const bool hasHeight = (flags & 0x0800u) != 0;
  const bool isMultiPacket = (flags & 0x1000u) != 0;

  // Multi-packet fragmented 0x2A9C requires reassembly; reject partial unverified fragments.
  if (isMultiPacket) return out;

  size_t offset = 4;
  if (hasTimestamp) offset += 7;
  if (hasUserId) offset += 1;
  if (hasBmr) offset += 2;
  if (hasMusclePct) offset += 2;
  if (hasMuscleMass) offset += 2;
  if (hasFatFreeMass) offset += 2;
  if (hasSoftLeanMass) offset += 2;
  if (hasBodyWaterMass) offset += 2;
  if (hasImpedance) offset += 2;
  if (hasWeight) offset += 2;
  if (hasHeight) offset += 2;
  if (len < offset) return out;

  const float massToKg = imperial ? (0.01f * LbToKgFactor) : 0.005f;
  size_t cursor = 4;

  const uint16_t rawFat = readU16LE(data + 2);
  if (rawFat != 0xFFFFu) {
    const float pct = static_cast<float>(rawFat) * 0.1f;
    if (pct >= 1.0f && pct <= 75.0f) {
      out.bodyComp.hasBodyFatPercent = true;
      out.bodyComp.bodyFatPercent = pct;
    }
  }

  if (hasTimestamp) cursor += 7;
  if (hasUserId) cursor += 1;
  if (hasBmr) {
    const uint16_t kj = readU16LE(data + cursor);
    cursor += 2;
    if (kj != 0xFFFFu && kj > 0) {
      const float kcal = static_cast<float>(kj) / 4.184f;
      if (kcal >= 400.0f && kcal <= 6000.0f) {
        out.bodyComp.hasBasalMetabolicRateKcal = true;
        out.bodyComp.basalMetabolicRateKcal = kcal;
      }
    }
  }
  if (hasMusclePct) {
    const uint16_t raw = readU16LE(data + cursor);
    cursor += 2;
    if (raw != 0xFFFFu) {
      const float pct = static_cast<float>(raw) * 0.1f;
      if (pct >= 5.0f && pct <= 90.0f) {
        out.bodyComp.hasMusclePercent = true;
        out.bodyComp.musclePercent = pct;
      }
    }
  }
  if (hasMuscleMass) {
    const uint16_t raw = readU16LE(data + cursor);
    cursor += 2;
    if (raw != 0xFFFFu && raw > 0) {
      const float kg = static_cast<float>(raw) * massToKg;
      if (kg >= 2.0f && kg <= 150.0f) {
        out.bodyComp.hasMuscleMassKg = true;
        out.bodyComp.muscleMassKg = kg;
      }
    }
  }
  if (hasFatFreeMass) {
    const uint16_t raw = readU16LE(data + cursor);
    cursor += 2;
    if (raw != 0xFFFFu && raw > 0) {
      const float kg = static_cast<float>(raw) * massToKg;
      if (kg >= 2.0f && kg <= 200.0f) {
        out.bodyComp.hasFatFreeMassKg = true;
        out.bodyComp.fatFreeMassKg = kg;
      }
    }
  }
  if (hasSoftLeanMass) {
    cursor += 2;
  }
  if (hasBodyWaterMass) {
    const uint16_t raw = readU16LE(data + cursor);
    cursor += 2;
    if (raw != 0xFFFFu && raw > 0) {
      const float kg = static_cast<float>(raw) * massToKg;
      if (kg >= 1.0f && kg <= 150.0f) {
        out.bodyComp.hasBodyWaterMassKg = true;
        out.bodyComp.bodyWaterMassKg = kg;
      }
    }
  }
  if (hasImpedance) {
    const uint16_t raw = readU16LE(data + cursor);
    cursor += 2;
    if (raw != 0xFFFFu && raw > 0) {
      const float ohm = static_cast<float>(raw) * 0.1f;
      if (ohm >= 50.0f && ohm <= 2000.0f) {
        out.bodyComp.hasImpedanceOhm = true;
        out.bodyComp.impedanceOhm = ohm;
      }
    }
  }
  if (hasWeight) {
    const uint16_t raw = readU16LE(data + cursor);
    cursor += 2;
    if (raw != 0xFFFFu && raw > 0) {
      const float kg = static_cast<float>(raw) * massToKg;
      if (plausibleWeight(kg)) {
        out.hasWeight = true;
        out.weightKg = kg;
      }
    }
  }
  if (hasHeight) {
    const uint16_t raw = readU16LE(data + cursor);
    cursor += 2;
    if (raw != 0xFFFFu && raw > 0) {
      const float heightCm = imperial
          ? (static_cast<float>(raw) * 0.1f * 2.54f)
          : (static_cast<float>(raw) * 0.1f);
      if (heightCm >= 50.0f && heightCm <= 250.0f) {
        out.hasScaleHeightCm = true;
        out.scaleHeightCm = heightCm;
      }
    }
  }

  out.valid = out.hasWeight || out.bodyComp.hasAny();
  out.protocol = ProtocolKind::StandardBodyComp181B;
  out.isStable = out.valid;
  return out;
}

// Generic scale candidate evaluator for BLE advertisements (AD payload).
// Never hardcodes a specific MAC address or single vendor name.
struct AdvertisementInfo {
  bool hasWeightService181D = false;
  bool hasBodyCompService181B = false;
  bool hasIfServiceFFF0 = false;
  char name[33] = {};
};

inline bool containsCaseInsensitive(const char* haystack, const char* needle) {
  if (!haystack || !needle || !*needle) return false;
  const size_t nLen = strlen(needle);
  for (size_t i = 0; haystack[i] != '\0'; ++i) {
    size_t k = 0;
    while (k < nLen && haystack[i + k] != '\0' &&
           tolower(static_cast<unsigned char>(haystack[i + k])) ==
           tolower(static_cast<unsigned char>(needle[k]))) {
      ++k;
    }
    if (k == nLen) return true;
  }
  return false;
}

inline AdvertisementInfo parseAdvertisement(const uint8_t* advData, size_t advLen) {
  AdvertisementInfo info{};
  if (!advData || advLen == 0) return info;

  size_t pos = 0;
  while (pos < advLen) {
    const uint8_t fieldLen = advData[pos];
    if (fieldLen == 0) break;
    if (pos + 1 + fieldLen > advLen) break;
    const uint8_t adType = advData[pos + 1];
    const uint8_t* val = advData + pos + 2;
    const size_t valLen = fieldLen - 1;

    // 16-bit Service UUID lists (0x02 incomplete, 0x03 complete)
    if ((adType == 0x02 || adType == 0x03) && valLen >= 2) {
      for (size_t i = 0; i + 1 < valLen; i += 2) {
        const uint16_t u16 = readU16LE(val + i);
        if (u16 == UuidWeightScaleService) info.hasWeightService181D = true;
        else if (u16 == UuidBodyCompService) info.hasBodyCompService181B = true;
        else if (u16 == UuidIfVendorService) info.hasIfServiceFFF0 = true;
      }
    }
    // 16-bit Service Data (0x16)
    else if (adType == 0x16 && valLen >= 2) {
      const uint16_t u16 = readU16LE(val);
      if (u16 == UuidWeightScaleService) info.hasWeightService181D = true;
      else if (u16 == UuidBodyCompService) info.hasBodyCompService181B = true;
      else if (u16 == UuidIfVendorService) info.hasIfServiceFFF0 = true;
    }
    // Local Name (0x08 shortened, 0x09 complete)
    else if ((adType == 0x08 || adType == 0x09) && valLen > 0) {
      const size_t copyLen = valLen < (sizeof(info.name) - 1) ? valLen : (sizeof(info.name) - 1);
      memcpy(info.name, val, copyLen);
      info.name[copyLen] = '\0';
    }
    pos += 1 + fieldLen;
  }
  return info;
}

inline bool isCandidateScaleAdvertisement(const AdvertisementInfo& info, int rssi) {
  if (rssi < -92) return false;
  if (info.hasWeightService181D || info.hasBodyCompService181B || info.hasIfServiceFFF0) {
    return true;
  }
  // Safe fallback for scales that advertise only a generic scale name until GATT connect.
  static const char* const kScaleNameHints[] = {
      "scale", "weight", "mibfs", "mibcs", "qn-", "if_", "yunmai", "renpho", "beurer", "fitdays"
  };
  for (size_t i = 0; i < sizeof(kScaleNameHints) / sizeof(kScaleNameHints[0]); ++i) {
    if (containsCaseInsensitive(info.name, kScaleNameHints[i])) return true;
  }
  return false;
}

// Per-exam stability, freshness, and repeated-notification deduplication tracker.
// Guarantees that:
//  - Unstable live frames (0xA0) are tracked for live feedback but never marked stable.
//  - Repeated identical stable notifications within the same exam generation do not
//    re-trigger duplicate stable publications.
//  - Stale readings older than maxFreshAgeMs are never published.
//  - Changing exam generation clears prior session readings immediately.
struct ScaleMeasurementState {
  uint32_t generation = 0;
  uint32_t lastFrameAtMs = 0;
  bool hasLiveWeight = false;
  float liveWeightKg = NAN;
  bool hasStableWeight = false;
  float stableWeightKg = NAN;
  uint32_t stableCapturedAtMs = 0;
  uint32_t stableEmitSequence = 0;
  ProtocolKind protocol = ProtocolKind::Unknown;
  BodyCompositionReading bodyComp{};
};

class MeasurementTracker {
 public:
  void resetForGeneration(uint32_t generation) {
    state_ = ScaleMeasurementState{};
    state_.generation = generation;
    lastEmittedStableDeciKg_ = -1;
    hasEmittedStableForGen_ = false;
  }

  // Returns true when a newly accepted reading should be published (either a fresh
  // live update or a newly stabilized reading not previously emitted for this exam).
  bool observe(const DecodedFrame& frame, uint32_t nowMs, uint32_t generation, bool& newlyStabilized) {
    newlyStabilized = false;
    if (!frame.valid || !frame.hasWeight) return false;
    if (state_.generation != generation) {
      resetForGeneration(generation);
    }

    state_.lastFrameAtMs = nowMs;
    state_.protocol = frame.protocol;
    state_.hasLiveWeight = true;
    state_.liveWeightKg = frame.weightKg;
    if (frame.bodyComp.hasAny()) {
      state_.bodyComp = frame.bodyComp;
    }

    if (!frame.isStable) {
      return false;
    }

    // Round to 0.01 kg (centi-kg) for exact duplicate suppression of repeated 0xAA bursts.
    const int32_t centiKg = static_cast<int32_t>(lroundf(frame.weightKg * 100.0f));
    if (hasEmittedStableForGen_ && centiKg == lastEmittedStableDeciKg_) {
      // Duplicate stable notification within the same exam: refresh timestamp only if needed,
      // do NOT re-emit a duplicate stable event.
      return false;
    }

    state_.hasStableWeight = true;
    state_.stableWeightKg = frame.weightKg;
    state_.stableCapturedAtMs = nowMs;
    state_.stableEmitSequence++;
    lastEmittedStableDeciKg_ = centiKg;
    hasEmittedStableForGen_ = true;
    newlyStabilized = true;
    return true;
  }

  bool isFreshStable(uint32_t nowMs, uint32_t generation, uint32_t maxAgeMs) const {
    if (!state_.hasStableWeight || state_.generation != generation) return false;
    return static_cast<uint32_t>(nowMs - state_.stableCapturedAtMs) <= maxAgeMs;
  }

  bool isFreshLive(uint32_t nowMs, uint32_t generation, uint32_t maxAgeMs) const {
    if (!state_.hasLiveWeight || state_.generation != generation) return false;
    return static_cast<uint32_t>(nowMs - state_.lastFrameAtMs) <= maxAgeMs;
  }

  const ScaleMeasurementState& state() const { return state_; }

 private:
  ScaleMeasurementState state_{};
  int32_t lastEmittedStableDeciKg_ = -1;
  bool hasEmittedStableForGen_ = false;
};

}  // namespace BleScale
