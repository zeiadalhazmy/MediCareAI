#pragma once
#include <stddef.h>
#include <stdint.h>
#include <string.h>
#include <math.h>
#include <ctype.h>

// Reusable, zero-allocation C++11 BLE scale protocol decoder, candidate/binding
// state machine, GATT connection watchdog, and atomic cycle-safe measurement tracker.
//
// Supported verified protocols:
//  1. Bluetooth SIG Weight Scale Service (0x181D / characteristic 0x2A9D).
//  2. Bluetooth SIG Body Composition Service (0x181B / characteristic 0x2A9C) —
//     fields decoded ONLY when explicitly flagged, single-packet, and verified.
//  3. Verified IF vendor scale protocol (service 0xFFF0 / notification 0xFFF1):
//     14-byte weight frame:
//       byte[0]    = 0x10
//       byte[4]    = 0x0E
//       byte[5]    = 0x03
//       byte[6]    = 0x80 (weight message; 0x82 fragmented/31-byte messages rejected)
//       byte[7..8] = uint16 BE kilograms * 100 (authoritative kg value)
//       byte[9..10]= uint16 BE pounds * 10 (internal cross-check validation ONLY)
//       byte[11]   = scale display-unit indicator (0x11/0x12; NEVER alters weightKg)
//       byte[12]   = 0xA0 (live) or 0xAA (stable)
//       byte[13]   = sum(bytes[4..12]) mod 256
//
// Mandatory invariants (P27-B01 + P27-B01-R01):
//  - Kilograms (kg) ONLY across Yaraani; pounds are never exported.
//  - Never hardcode a MAC address or device name.
//  - Preserve existing NVS scale binding; never silently overwrite it.
//  - Auto-bind when exactly 1 compatible scale is discovered; require one-time
//    selection when multiple compatible scales are discovered.
//  - Reject stale, pre-exam, post-reconnect cached replay, and zero-weight frames.
//  - Bind weight and verified body composition atomically to a single cycle,
//    connection epoch, timestamp, and source; never leak old body composition.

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

constexpr uint32_t StaleReplayGuardMs = 2000;
constexpr uint32_t PairedBodyCompWindowMs = 4000;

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

inline bool isVerifiedBodyCompProtocol(ProtocolKind kind) {
  return kind == ProtocolKind::StandardBodyComp181B;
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

struct SigTimestamp {
  bool valid = false;
  uint16_t year = 0;
  uint8_t month = 0;
  uint8_t day = 0;
  uint8_t hour = 0;
  uint8_t minute = 0;
  uint8_t second = 0;

  bool equals(const SigTimestamp& other) const {
    return valid && other.valid &&
           year == other.year && month == other.month && day == other.day &&
           hour == other.hour && minute == other.minute && second == other.second;
  }
};

struct DecodedFrame {
  bool valid = false;
  bool isZeroUnload = false;  // Valid-checksum 0.00 kg IF frame: proves scale unloaded, NEVER a valid weight
  ProtocolKind protocol = ProtocolKind::Unknown;
  bool hasWeight = false;
  float weightKg = NAN;
  bool isStable = false;
  uint8_t rawDisplayUnitByte = 0;  // diagnostic only (IF byte 11: 0x11 vs 0x12); NEVER alters weightKg
  SigTimestamp sigTimestamp{};
  bool hasUserId = false;
  uint8_t userId = 0xFF;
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

inline SigTimestamp readSigTimestamp(const uint8_t* p) {
  SigTimestamp ts{};
  ts.year = readU16LE(p);
  ts.month = p[2];
  ts.day = p[3];
  ts.hour = p[4];
  ts.minute = p[5];
  ts.second = p[6];
  ts.valid = (ts.year >= 2000 && ts.year <= 2100 &&
              ts.month >= 1 && ts.month <= 12 &&
              ts.day >= 1 && ts.day <= 31 &&
              ts.hour <= 23 && ts.minute <= 59 && ts.second <= 59);
  return ts;
}

inline bool elapsedMs(uint32_t nowMs, uint32_t sinceMs, uint32_t intervalMs) {
  return static_cast<uint32_t>(nowMs - sinceMs) >= intervalMs;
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
// Strictly rejects fragmented/31-byte 0x82 frames, bad checksums, unknown stability
// bytes, and implausible/contradictory weights. Valid-checksum 0.00 kg frames are
// marked isZeroUnload=true with valid=false so they never become examination weights
// while reliably signaling scale unload for fresh-cycle tracking.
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

  const uint16_t rawKgCenti = readU16BE(data + 7);
  const uint16_t rawLbTenth = readU16BE(data + 9);
  if (rawKgCenti == 0) {
    // Valid checksum 0.00 kg frame: rejected as measurement (valid=false), flagged as unload.
    out.isZeroUnload = true;
    out.protocol = ProtocolKind::VerifiedIfFff0;
    out.rawDisplayUnitByte = data[11];
    return out;
  }

  // Kilograms decoded directly from bytes 7..8 / 100 regardless of display unit byte 11 (0x11 vs 0x12).
  // Pounds (bytes 9..10 / 10) are used ONLY for internal protocol validation and never exported.
  const float kg = static_cast<float>(rawKgCenti) / 100.0f;
  const float lbValidation = static_cast<float>(rawLbTenth) / 10.0f;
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

  const float kg = imperial
      ? (static_cast<float>(rawWeight) * 0.01f * LbToKgFactor)
      : (static_cast<float>(rawWeight) * 0.005f);
  if (!plausibleWeight(kg)) return out;

  size_t offset = 3;
  if (hasTimestamp) {
    out.sigTimestamp = readSigTimestamp(data + offset);
    offset += 7;
  }
  if (hasUserId) {
    out.hasUserId = true;
    out.userId = data[offset];
    offset += 1;
  }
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
          : (static_cast<float>(rawHeight) * 0.1f);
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

  if (hasTimestamp) {
    out.sigTimestamp = readSigTimestamp(data + cursor);
    cursor += 7;
  }
  if (hasUserId) {
    out.hasUserId = true;
    out.userId = data[cursor];
    cursor += 1;
  }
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

// ---------------- Generic Advertisement Parsing ----------------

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

    if ((adType == 0x02 || adType == 0x03) && valLen >= 2) {
      for (size_t i = 0; i + 1 < valLen; i += 2) {
        const uint16_t u16 = readU16LE(val + i);
        if (u16 == UuidWeightScaleService) info.hasWeightService181D = true;
        else if (u16 == UuidBodyCompService) info.hasBodyCompService181B = true;
        else if (u16 == UuidIfVendorService) info.hasIfServiceFFF0 = true;
      }
    } else if (adType == 0x16 && valLen >= 2) {
      const uint16_t u16 = readU16LE(val);
      if (u16 == UuidWeightScaleService) info.hasWeightService181D = true;
      else if (u16 == UuidBodyCompService) info.hasBodyCompService181B = true;
      else if (u16 == UuidIfVendorService) info.hasIfServiceFFF0 = true;
    } else if ((adType == 0x08 || adType == 0x09) && valLen > 0) {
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
  static const char* const kScaleNameHints[] = {
      "scale", "weight", "mibfs", "mibcs", "qn-", "if_", "yunmai", "renpho", "beurer", "fitdays"
  };
  for (size_t i = 0; i < sizeof(kScaleNameHints) / sizeof(kScaleNameHints[0]); ++i) {
    if (containsCaseInsensitive(info.name, kScaleNameHints[i])) return true;
  }
  return false;
}

// ---------------- Binding & Multi-Scale Selection Policy ----------------

struct PeerAddress {
  bool valid = false;
  uint8_t mac[6] = {};
  uint8_t addrType = 0;
};

struct CandidatePeer {
  uint8_t mac[6] = {};
  uint8_t addrType = 0;
  int rssi = -127;
  char name[33] = {};
};

enum class ScanDecision : uint8_t {
  None = 0,
  ConnectBound = 1,
  AutoConnectSingle = 2,
  SelectionRequired = 3,
  ConnectSelected = 4
};

inline bool macEqual6(const uint8_t a[6], const uint8_t b[6]) {
  return memcmp(a, b, 6) == 0;
}

inline bool parseMacString(const char* text, uint8_t outMac[6]) {
  if (!text || strlen(text) != 17) return false;
  for (int i = 0; i < 6; ++i) {
    if (i > 0 && text[i * 3 - 1] != ':') return false;
    auto hexVal = [](char c) -> int {
      if (c >= '0' && c <= '9') return c - '0';
      if (c >= 'a' && c <= 'f') return 10 + (c - 'a');
      if (c >= 'A' && c <= 'F') return 10 + (c - 'A');
      return -1;
    };
    const int hi = hexVal(text[i * 3]);
    const int lo = hexVal(text[i * 3 + 1]);
    if (hi < 0 || lo < 0) return false;
    outMac[i] = static_cast<uint8_t>((hi << 4) | lo);
  }
  return true;
}

// Enforces strict NVS binding preservation and safe multi-scale disambiguation:
//  - When a scale is already bound in NVS, ONLY that bound MAC is eligible; other nearby
//    scales are ignored and NEVER overwrite NVS without explicit forgetBound() or user selection.
//  - When unbound, a full scan window collects all unique compatible candidates:
//      * 1 candidate  -> AutoConnectSingle (auto-binds after verifying GATT characteristic).
//      * 2+ candidates -> SelectionRequired (no auto-connect; waits for one-time user selection).
class BindingSelector {
 public:
  static constexpr size_t MaxCandidates = 8;
  static constexpr size_t MaxNegCache = 12;

  void loadBound(const uint8_t mac[6], uint8_t addrType) {
    bound_.valid = true;
    memcpy(bound_.mac, mac, 6);
    bound_.addrType = addrType;
    selectionRequired_ = false;
  }

  void forgetBound() {
    bound_ = PeerAddress{};
    explicitTarget_ = PeerAddress{};
    selectionRequired_ = false;
    candidateCount_ = 0;
    negCount_ = 0;
    negCursor_ = 0;
  }

  void beginScan() {
    boundSeenInScan_ = false;
    explicitSeenInScan_ = false;
    if (!selectionRequired_) {
      candidateCount_ = 0;
    }
  }

  bool isInNegativeCache(const uint8_t mac[6]) const {
    for (size_t i = 0; i < negCount_; ++i) {
      if (macEqual6(negCache_[i], mac)) return true;
    }
    return false;
  }

  void addNegativeCache(const uint8_t mac[6]) {
    if (isInNegativeCache(mac)) return;
    memcpy(negCache_[negCursor_], mac, 6);
    negCursor_ = (negCursor_ + 1) % MaxNegCache;
    if (negCount_ < MaxNegCache) negCount_++;
  }

  // Returns true ONLY when scanning can stop immediately (bound or explicitly selected peer seen).
  // When unbound, returns false so the full scan window completes and detects multiple scales!
  bool onAdvertisement(const uint8_t mac[6], uint8_t addrType, int rssi, const AdvertisementInfo& info) {
    if (explicitTarget_.valid) {
      if (macEqual6(explicitTarget_.mac, mac)) {
        explicitTarget_.addrType = addrType;
        explicitSeenInScan_ = true;
        return true;
      }
      return false;
    }

    if (bound_.valid) {
      if (macEqual6(bound_.mac, mac)) {
        bound_.addrType = addrType;
        boundSeenInScan_ = true;
        return true;
      }
      // Strictly ignore every other scale while a bound scale exists in NVS!
      return false;
    }

    if (isInNegativeCache(mac)) return false;
    if (!isCandidateScaleAdvertisement(info, rssi)) return false;

    for (size_t i = 0; i < candidateCount_; ++i) {
      if (macEqual6(candidates_[i].mac, mac)) {
        candidates_[i].rssi = rssi;
        candidates_[i].addrType = addrType;
        if (info.name[0] != '\0') {
          strncpy(candidates_[i].name, info.name, sizeof(candidates_[i].name) - 1);
          candidates_[i].name[sizeof(candidates_[i].name) - 1] = '\0';
        }
        return false;
      }
    }

    if (candidateCount_ < MaxCandidates) {
      CandidatePeer& c = candidates_[candidateCount_++];
      memcpy(c.mac, mac, 6);
      c.addrType = addrType;
      c.rssi = rssi;
      strncpy(c.name, info.name, sizeof(c.name) - 1);
      c.name[sizeof(c.name) - 1] = '\0';
    }
    return false;
  }

  ScanDecision finishScan(PeerAddress& outTarget) {
    outTarget = PeerAddress{};
    if (explicitTarget_.valid) {
      if (explicitSeenInScan_) {
        outTarget = explicitTarget_;
        return ScanDecision::ConnectSelected;
      }
      return ScanDecision::None;
    }

    if (bound_.valid) {
      if (boundSeenInScan_) {
        outTarget = bound_;
        return ScanDecision::ConnectBound;
      }
      return ScanDecision::None;
    }

    if (candidateCount_ == 0) {
      selectionRequired_ = false;
      return ScanDecision::None;
    }

    if (candidateCount_ == 1) {
      selectionRequired_ = false;
      outTarget.valid = true;
      memcpy(outTarget.mac, candidates_[0].mac, 6);
      outTarget.addrType = candidates_[0].addrType;
      return ScanDecision::AutoConnectSingle;
    }

    // Multiple compatible scales detected: NEVER bind blindly; require one-time user selection.
    selectionRequired_ = true;
    return ScanDecision::SelectionRequired;
  }

  bool selectCandidateByIndex(size_t oneBasedIndex, PeerAddress& outTarget) {
    if (oneBasedIndex == 0 || oneBasedIndex > candidateCount_) return false;
    const CandidatePeer& c = candidates_[oneBasedIndex - 1];
    return selectCandidateByMac(c.mac, c.addrType, outTarget);
  }

  bool selectCandidateByMac(const uint8_t mac[6], uint8_t addrType, PeerAddress& outTarget) {
    explicitTarget_.valid = true;
    memcpy(explicitTarget_.mac, mac, 6);
    explicitTarget_.addrType = addrType;
    selectionRequired_ = false;
    outTarget = explicitTarget_;
    return true;
  }

  // Strictly prevents silent replacement of an existing bound scale!
  bool canAcceptVerifiedPeer(const uint8_t mac[6]) const {
    if (explicitTarget_.valid) return macEqual6(explicitTarget_.mac, mac);
    if (bound_.valid) return macEqual6(bound_.mac, mac);
    return true;
  }

  // Commits verified peer binding ONLY when allowed; returns true if NVS must be updated.
  bool confirmVerifiedPeer(const uint8_t mac[6], uint8_t addrType, bool& outShouldPersistNvs) {
    outShouldPersistNvs = false;
    if (!canAcceptVerifiedPeer(mac)) return false;

    const bool wasExplicit = explicitTarget_.valid && macEqual6(explicitTarget_.mac, mac);
    const bool changed = !bound_.valid || !macEqual6(bound_.mac, mac) || bound_.addrType != addrType;
    if (!bound_.valid || wasExplicit) {
      bound_.valid = true;
      memcpy(bound_.mac, mac, 6);
      bound_.addrType = addrType;
      explicitTarget_ = PeerAddress{};
      selectionRequired_ = false;
      outShouldPersistNvs = changed;
    }
    return true;
  }

  const PeerAddress& bound() const { return bound_; }
  bool selectionRequired() const { return selectionRequired_; }
  size_t candidateCount() const { return candidateCount_; }
  const CandidatePeer& candidate(size_t i) const { return candidates_[i]; }

 private:
  PeerAddress bound_{};
  PeerAddress explicitTarget_{};
  bool boundSeenInScan_ = false;
  bool explicitSeenInScan_ = false;
  bool selectionRequired_ = false;
  CandidatePeer candidates_[MaxCandidates]{};
  size_t candidateCount_ = 0;
  uint8_t negCache_[MaxNegCache][6]{};
  size_t negCount_ = 0;
  size_t negCursor_ = 0;
};

// ---------------- GATT Connection Phase & Lifecycle State Machine (P27-B05) ----------------

enum class ConnectionPhase : uint8_t {
  Idle = 0,
  Scanning = 1,
  StoppingScan = 2,
  OpeningGatt = 3,
  DiscoveringServices = 4,
  SubscribingCccd = 5,
  Ready = 6
};

enum class ScaleLifecycleState : uint8_t {
  Disconnected = 0,
  Searching = 1,
  Discovered = 2,
  Connecting = 3,
  DiscoveringServices = 4,
  Subscribing = 5,
  Connected = 6,
  Measuring = 7,
  StableMeasurement = 8,
  Recovering = 9
};

inline const char* lifecycleStateName(ScaleLifecycleState state) {
  switch (state) {
    case ScaleLifecycleState::Searching: return "searching";
    case ScaleLifecycleState::Discovered: return "discovered";
    case ScaleLifecycleState::Connecting: return "connecting";
    case ScaleLifecycleState::DiscoveringServices: return "discovering_services";
    case ScaleLifecycleState::Subscribing: return "subscribing";
    case ScaleLifecycleState::Connected: return "connected";
    case ScaleLifecycleState::Measuring: return "measuring";
    case ScaleLifecycleState::StableMeasurement: return "stable";
    case ScaleLifecycleState::Recovering: return "recovering";
    default: return "disconnected";
  }
}

// Adaptive background BLE scan scheduler tuned for ESP32 Classic Wi-Fi + BLE coexistence (P31).
// Ultra-responsive during weight exams (3.15s cycle) while keeping Wi-Fi/MQTT TLS smooth in background.
struct AdaptiveScanPolicy {
  static constexpr uint8_t ScanDurationSec = 3;
  static constexpr uint32_t FastScanIntervalMs = 3150;       // 3s scan + 0.15s breather (boot/recovery/weight exam)
  static constexpr uint32_t BackgroundScanIntervalMs = 4500; // 3s scan + 1.5s breather (normal background)
  static constexpr uint32_t DeepIdleScanIntervalMs = 8000;   // 3s scan + 5.0s breather (>180s unseen while idle)
  static constexpr uint32_t FastBoostWindowMs = 60000;       // Fast scan window after boot or disconnect
  static constexpr uint32_t DeepIdleAfterMs = 180000;        // Relax duty slightly after 3 min unseen idle

  static uint32_t selectScanIntervalMs(uint32_t nowMs,
                                       uint32_t lastActivityOrBootMs,
                                       bool examPriorityActive) {
    if (examPriorityActive) return FastScanIntervalMs;
    const uint32_t elapsedSinceActivity = static_cast<uint32_t>(nowMs - lastActivityOrBootMs);
    if (elapsedSinceActivity < FastBoostWindowMs) return FastScanIntervalMs;
    if (elapsedSinceActivity < DeepIdleAfterMs) return BackgroundScanIntervalMs;
    return DeepIdleScanIntervalMs;
  }
};

class ConnectionWatchdog {
 public:
  static constexpr uint32_t ScanTimeoutMs = 6000;
  static constexpr uint32_t StopScanTimeoutMs = 2500;
  static constexpr uint32_t OpenGattTimeoutMs = 7000;
  static constexpr uint32_t DiscoveryTimeoutMs = 6000;
  static constexpr uint32_t SubscribeTimeoutMs = 4000;
  static constexpr uint32_t CleanDisconnectRetryMs = 400; // Fast recovery after normal scale sleep/disconnect
  static constexpr uint32_t BaseBackoffMs = 1500;         // Adaptive failure backoff: 1.5s -> 3s -> 6s -> 12s
  static constexpr uint32_t MaxBackoffMs = 12000;

  void enter(ConnectionPhase next, uint32_t nowMs) {
    phase_ = next;
    phaseEnteredAtMs_ = nowMs;
    if (next == ConnectionPhase::Ready) {
      consecutiveFailures_ = 0;
      hadPreviousConnection_ = true;
    }
  }

  void onFailureOrDisconnect(uint32_t nowMs, bool countAsFailure) {
    phase_ = ConnectionPhase::Idle;
    phaseEnteredAtMs_ = nowMs;
    lastDisconnectAtMs_ = nowMs;
    if (countAsFailure && consecutiveFailures_ < 6) {
      consecutiveFailures_++;
    } else if (!countAsFailure) {
      consecutiveFailures_ = 0;
    }
  }

  void resetBackoff() {
    lastDisconnectAtMs_ = 0;
    consecutiveFailures_ = 0;
  }

  uint32_t currentBackoffMs() const {
    if (consecutiveFailures_ == 0) {
      return CleanDisconnectRetryMs;
    }
    const uint8_t shift = (consecutiveFailures_ - 1) > 3 ? 3 : (consecutiveFailures_ - 1);
    const uint32_t b = BaseBackoffMs << shift;
    return b > MaxBackoffMs ? MaxBackoffMs : b;
  }

  bool isInBackoff(uint32_t nowMs) const {
    return phase_ == ConnectionPhase::Idle &&
           lastDisconnectAtMs_ != 0 &&
           !elapsedMs(nowMs, lastDisconnectAtMs_, currentBackoffMs());
  }

  bool canStartScan(uint32_t nowMs, uint32_t lastScanStartMs, uint32_t scanIntervalMs) const {
    if (phase_ != ConnectionPhase::Idle) return false;
    if (lastDisconnectAtMs_ != 0 && !elapsedMs(nowMs, lastDisconnectAtMs_, currentBackoffMs())) {
      return false;
    }
    if (lastScanStartMs != 0 && !elapsedMs(nowMs, lastScanStartMs, scanIntervalMs)) {
      return false;
    }
    return true;
  }

  bool isTimedOut(uint32_t nowMs) const {
    switch (phase_) {
      case ConnectionPhase::Scanning:
        return elapsedMs(nowMs, phaseEnteredAtMs_, ScanTimeoutMs);
      case ConnectionPhase::StoppingScan:
        return elapsedMs(nowMs, phaseEnteredAtMs_, StopScanTimeoutMs);
      case ConnectionPhase::OpeningGatt:
        return elapsedMs(nowMs, phaseEnteredAtMs_, OpenGattTimeoutMs);
      case ConnectionPhase::DiscoveringServices:
        return elapsedMs(nowMs, phaseEnteredAtMs_, DiscoveryTimeoutMs);
      case ConnectionPhase::SubscribingCccd:
        return elapsedMs(nowMs, phaseEnteredAtMs_, SubscribeTimeoutMs);
      default:
        return false;
    }
  }

  ConnectionPhase phase() const { return phase_; }
  uint8_t consecutiveFailures() const { return consecutiveFailures_; }
  bool hadPreviousConnection() const { return hadPreviousConnection_; }

 private:
  ConnectionPhase phase_ = ConnectionPhase::Idle;
  uint32_t phaseEnteredAtMs_ = 0;
  uint32_t lastDisconnectAtMs_ = 0;
  uint8_t consecutiveFailures_ = 0;
  bool hadPreviousConnection_ = false;
};

inline ScaleLifecycleState resolveLifecycleState(ConnectionPhase phase,
                                                 bool bleInitialized,
                                                 bool selectionRequired,
                                                 bool inBackoff,
                                                 bool hasFreshLive,
                                                 bool hasFreshStable) {
  if (!bleInitialized) return ScaleLifecycleState::Disconnected;
  switch (phase) {
    case ConnectionPhase::Ready:
      if (hasFreshStable) return ScaleLifecycleState::StableMeasurement;
      if (hasFreshLive) return ScaleLifecycleState::Measuring;
      return ScaleLifecycleState::Connected;
    case ConnectionPhase::SubscribingCccd:
      return ScaleLifecycleState::Subscribing;
    case ConnectionPhase::DiscoveringServices:
      return ScaleLifecycleState::DiscoveringServices;
    case ConnectionPhase::OpeningGatt:
      return ScaleLifecycleState::Connecting;
    case ConnectionPhase::StoppingScan:
      return ScaleLifecycleState::Discovered;
    case ConnectionPhase::Scanning:
      return ScaleLifecycleState::Searching;
    case ConnectionPhase::Idle:
    default:
      if (selectionRequired) return ScaleLifecycleState::Disconnected;
      if (inBackoff) return ScaleLifecycleState::Recovering;
      return ScaleLifecycleState::Searching;
  }
}

// ---------------- Cycle-Safe, Reconnect-Safe Atomic Measurement Tracker ----------------

struct ScaleMeasurementState {
  bool examActive = false;
  uint32_t generation = 0;
  uint32_t connectionEpoch = 0;
  uint32_t lastFrameAtMs = 0;
  bool hasLiveWeight = false;
  float liveWeightKg = NAN;
  bool hasStableWeight = false;
  float stableWeightKg = NAN;
  uint32_t stableCapturedAtMs = 0;
  uint32_t stableConnectionEpoch = 0;
  uint32_t stableCycleId = 0;
  uint32_t stableEmitSequence = 0;
  SigTimestamp stableSigTimestamp{};
  bool stableHasUserId = false;
  uint8_t stableUserId = 0xFF;
  ProtocolKind protocol = ProtocolKind::Unknown;
  bool hasVerifiedBodyComp = false;
  ProtocolKind bodyCompProtocol = ProtocolKind::Unknown;
  uint32_t bodyCompCapturedAtMs = 0;
  BodyCompositionReading bodyComp{};
  // Passive (out-of-exam) live/stable observations for real-time scale status ONLY;
  // NEVER staged for MQTT health-record persistence and NEVER reused inside a later exam.
  bool hasPassiveLive = false;
  float passiveLiveWeightKg = NAN;
  uint32_t passiveLiveAtMs = 0;
  bool hasPassiveStable = false;
  float passiveStableWeightKg = NAN;
  uint32_t passiveStableAtMs = 0;
};

class MeasurementTracker {
 public:
  void setExamContext(uint32_t generation, bool examActive, uint32_t nowMs) {
    const bool genChanged = (state_.generation != generation);
    const bool becameActive = (!state_.examActive && examActive);
    const bool becameInactive = (state_.examActive && !examActive);

    if (genChanged || becameActive || becameInactive) {
      // Preserve last observed stable value & SIG timestamp as stale-replay fingerprint before wiping current-exam state.
      if (state_.hasStableWeight && plausibleWeight(state_.stableWeightKg)) {
        hasPriorStableFingerprint_ = true;
        priorStableCentiKg_ = static_cast<int32_t>(lroundf(state_.stableWeightKg * 100.0f));
        priorStableSigTimestamp_ = state_.stableSigTimestamp;
      }
      const uint32_t keptConnEpoch = state_.connectionEpoch;
      state_ = ScaleMeasurementState{};
      state_.generation = generation;
      state_.examActive = examActive;
      state_.connectionEpoch = keptConnEpoch;
      examStartedAtMs_ = nowMs;
      sawActivityInExam_ = false;
      sawActivityInConn_ = false;
      hasEmittedStableForGen_ = false;
      lastEmittedStableCentiKg_ = -1;
    }
  }

  void onConnected(uint32_t nowMs) {
    state_.connectionEpoch++;
    connectedAtMs_ = nowMs;
    state_.hasLiveWeight = false;
    state_.liveWeightKg = NAN;
    sawActivityInConn_ = false;
  }

  void onDisconnected() {
    state_.hasLiveWeight = false;
    state_.liveWeightKg = NAN;
    state_.hasPassiveLive = false;
    state_.passiveLiveWeightKg = NAN;
    state_.hasPassiveStable = false;
    state_.passiveStableWeightKg = NAN;
    sawActivityInConn_ = false;
  }

  // Backward-compatible helper for resetting to an active exam generation cleanly.
  void resetForGeneration(uint32_t generation, uint32_t nowMs = 0) {
    setExamContext(generation, true, nowMs);
  }

  // Observes a decoded BLE scale frame. Returns true ONLY when a fresh, proven,
  // deduplicated stable weight cycle for the active exam is accepted (or when a
  // provably linked verified 0x181B body composition attaches once to that exact cycle).
  bool observe(const DecodedFrame& frame, uint32_t nowMs, bool& newlyStabilized) {
    newlyStabilized = false;

    // 1. Valid-checksum 0.00 kg unload frame: NEVER a measurement, proves user stepped off!
    if (frame.isZeroUnload) {
      state_.hasLiveWeight = false;
      state_.liveWeightKg = NAN;
      state_.hasPassiveLive = false;
      state_.passiveLiveWeightKg = NAN;
      state_.hasPassiveStable = false;
      state_.passiveStableWeightKg = NAN;
      hasPriorStableFingerprint_ = false;
      priorStableSigTimestamp_ = SigTimestamp{};
      if (state_.examActive) {
        sawActivityInExam_ = true;
        sawActivityInConn_ = true;
      }
      return false;
    }

    if (!frame.valid) return false;

    // 2. Outside an active examination session: allow passive reception for live scale state
    //    ("measuring" / "stable") and diagnostics WITHOUT ever persisting to health records,
    //    and remember stable fingerprint & SIG timestamp to reject cached replay once an exam starts!
    if (!state_.examActive) {
      if (frame.hasWeight) {
        if (frame.isStable) {
          state_.hasPassiveStable = true;
          state_.passiveStableWeightKg = frame.weightKg;
          state_.passiveStableAtMs = nowMs;
          state_.hasPassiveLive = false;
          state_.passiveLiveWeightKg = NAN;
          hasPriorStableFingerprint_ = true;
          priorStableCentiKg_ = static_cast<int32_t>(lroundf(frame.weightKg * 100.0f));
          priorStableSigTimestamp_ = frame.sigTimestamp;
        } else {
          state_.hasPassiveLive = true;
          state_.passiveLiveWeightKg = frame.weightKg;
          state_.passiveLiveAtMs = nowMs;
          state_.hasPassiveStable = false;
          state_.passiveStableWeightKg = NAN;
        }
      }
      return false;
    }

    // 3. Separate verified 0x181B body-composition packet (without embedded weight):
    //    Attach AT MOST ONCE and ONLY when provably linked to the exact current stable
    //    0x181D weight: same exam generation, same connectionEpoch, within window,
    //    not already attached (no duplicate re-emission), AND identical valid Bluetooth SIG
    //    timestamp (and matching userId when present). If linkage cannot be proven, leave
    //    body composition unavailable!
    if (!frame.hasWeight) {
      if (!isVerifiedBodyCompProtocol(frame.protocol) || !frame.bodyComp.hasAny()) {
        return false;
      }
      if (!state_.hasStableWeight ||
          state_.protocol != ProtocolKind::StandardWeight181D ||
          state_.stableConnectionEpoch != state_.connectionEpoch ||
          state_.hasVerifiedBodyComp ||
          elapsedMs(nowMs, state_.stableCapturedAtMs, PairedBodyCompWindowMs)) {
        return false;
      }
      const bool timestampProven = state_.stableSigTimestamp.equals(frame.sigTimestamp);
      const bool userCompatible = (!state_.stableHasUserId || !frame.hasUserId ||
                                   state_.stableUserId == frame.userId);
      if (!timestampProven || !userCompatible) {
        // Cannot prove this standalone 0x2A9C belongs to the exact 0x2A9D weight -> leave unavailable!
        return false;
      }

      state_.hasVerifiedBodyComp = true;
      state_.bodyCompProtocol = frame.protocol;
      state_.bodyCompCapturedAtMs = nowMs;
      state_.bodyComp = frame.bodyComp;
      state_.stableEmitSequence++;
      newlyStabilized = true;
      return true;
    }

    // 4. Live unstable frame (0xA0): marks fresh physical cycle activity; NEVER confirms weight
    //    and NEVER attaches body composition.
    if (!frame.isStable) {
      state_.lastFrameAtMs = nowMs;
      state_.protocol = frame.protocol;
      state_.hasLiveWeight = true;
      state_.liveWeightKg = frame.weightKg;
      sawActivityInExam_ = true;
      sawActivityInConn_ = true;
      return false;
    }

    // 5. Stable weight frame (0xAA or standard SIG 0x2A9D / 0x2A9C with embedded weight):
    const int32_t centiKg = static_cast<int32_t>(lroundf(frame.weightKg * 100.0f));

    // 5a. If a verified 0x181B packet WITH embedded weight matches the exact already-confirmed
    //     0x181D weight on the SAME connectionEpoch & cycle window and bodyComp is not yet
    //     attached, attach it ONCE (provably same weight, same epoch, never re-emitted).
    if (hasEmittedStableForGen_ && centiKg == lastEmittedStableCentiKg_) {
      if (isVerifiedBodyCompProtocol(frame.protocol) && frame.bodyComp.hasAny() &&
          state_.hasStableWeight &&
          state_.protocol == ProtocolKind::StandardWeight181D &&
          state_.stableConnectionEpoch == state_.connectionEpoch &&
          !state_.hasVerifiedBodyComp &&
          !elapsedMs(nowMs, state_.stableCapturedAtMs, PairedBodyCompWindowMs)) {
        const bool userCompatible = (!state_.stableHasUserId || !frame.hasUserId ||
                                     state_.stableUserId == frame.userId);
        const bool tsCompatible =
            (state_.stableSigTimestamp.valid && frame.sigTimestamp.valid &&
             state_.stableSigTimestamp.equals(frame.sigTimestamp)) ||
            (!state_.stableSigTimestamp.valid && !frame.sigTimestamp.valid);
        if (userCompatible && tsCompatible) {
          state_.hasVerifiedBodyComp = true;
          state_.bodyCompProtocol = frame.protocol;
          state_.bodyCompCapturedAtMs = nowMs;
          state_.bodyComp = frame.bodyComp;
          state_.stableEmitSequence++;
          newlyStabilized = true;
          return true;
        }
      }
      // Duplicate stable weight (or duplicate 0x181B body composition) -> strictly suppress!
      return false;
    }

    // 5b. Strict fresh-cycle verification — NEVER treat mere passage of time as proof of freshness!
    if (frame.protocol == ProtocolKind::VerifiedIfFff0) {
      // Verified IF scales emit 0.00 kg unload and/or 0xA0 live frames on every real weighing cycle.
      // Reject ANY IF 0xAA frame lacking explicit fresh cycle activity in BOTH the current exam
      // AND the current BLE connection epoch — even if StaleReplayGuardMs has long since passed!
      if (!sawActivityInExam_ || !sawActivityInConn_) {
        return false;
      }
    } else {
      // Standard SIG 0x181D / 0x181B:
      //  - Reject any cached replay of a prior weight fingerprint unless cleared by unload or distinct
      //    valid SIG timestamp (elapsed time alone NEVER proves a cached weight is fresh!).
      //  - Also reject timestamp-less notifications arriving inside the immediate post-connect or
      //    post-exam-start replay guard window.
      const bool matchesPriorCached = hasPriorStableFingerprint_ && (centiKg == priorStableCentiKg_);
      if (matchesPriorCached) {
        const bool hasDistinctTimestamp =
            frame.sigTimestamp.valid &&
            (!priorStableSigTimestamp_.valid || !priorStableSigTimestamp_.equals(frame.sigTimestamp));
        if (!hasDistinctTimestamp) {
          return false;
        }
      }
      if (!frame.sigTimestamp.valid &&
          (!elapsedMs(nowMs, connectedAtMs_, StaleReplayGuardMs) ||
           !elapsedMs(nowMs, examStartedAtMs_, StaleReplayGuardMs))) {
        return false;
      }
    }

    // 5c. Atomically replace stable bundle for this single confirmed cycle (explicitly clearing
    //     any prior body composition so two measurement cycles can NEVER mix!).
    nextCycleId_++;
    state_.lastFrameAtMs = nowMs;
    state_.protocol = frame.protocol;
    state_.hasLiveWeight = true;
    state_.liveWeightKg = frame.weightKg;
    state_.hasStableWeight = true;
    state_.stableWeightKg = frame.weightKg;
    state_.stableCapturedAtMs = nowMs;
    state_.stableConnectionEpoch = state_.connectionEpoch;
    state_.stableCycleId = nextCycleId_;
    state_.stableEmitSequence++;
    state_.stableSigTimestamp = frame.sigTimestamp;
    state_.stableHasUserId = frame.hasUserId;
    state_.stableUserId = frame.userId;

    // Attach body composition ONLY if it came atomically from this same verified 0x181B frame
    // (provably linked to this exact weight in the same packet).
    if (isVerifiedBodyCompProtocol(frame.protocol) && frame.bodyComp.hasAny()) {
      state_.hasVerifiedBodyComp = true;
      state_.bodyCompProtocol = frame.protocol;
      state_.bodyCompCapturedAtMs = nowMs;
      state_.bodyComp = frame.bodyComp;
    } else {
      state_.hasVerifiedBodyComp = false;
      state_.bodyCompProtocol = ProtocolKind::Unknown;
      state_.bodyCompCapturedAtMs = 0;
      state_.bodyComp = BodyCompositionReading{};
    }

    lastEmittedStableCentiKg_ = centiKg;
    hasEmittedStableForGen_ = true;
    hasPriorStableFingerprint_ = true;
    priorStableCentiKg_ = centiKg;
    priorStableSigTimestamp_ = frame.sigTimestamp;
    // Require fresh live/unload activity before accepting a subsequent different IF stable cycle.
    sawActivityInConn_ = false;
    newlyStabilized = true;
    return true;
  }

  bool isFreshStable(uint32_t nowMs, uint32_t generation, uint32_t maxAgeMs) const {
    if (!state_.examActive || !state_.hasStableWeight || state_.generation != generation) return false;
    return !elapsedMs(nowMs, state_.stableCapturedAtMs, maxAgeMs);
  }

  bool isFreshLive(uint32_t nowMs, uint32_t generation, uint32_t maxAgeMs) const {
    if (!state_.examActive || !state_.hasLiveWeight || state_.generation != generation) return false;
    return !elapsedMs(nowMs, state_.lastFrameAtMs, maxAgeMs);
  }

  const ScaleMeasurementState& state() const { return state_; }

 private:
  ScaleMeasurementState state_{};
  uint32_t examStartedAtMs_ = 0;
  uint32_t connectedAtMs_ = 0;
  uint32_t nextCycleId_ = 0;
  bool sawActivityInExam_ = false;
  bool sawActivityInConn_ = false;
  bool hasPriorStableFingerprint_ = false;
  int32_t priorStableCentiKg_ = -1;
  SigTimestamp priorStableSigTimestamp_{};
  bool hasEmittedStableForGen_ = false;
  int32_t lastEmittedStableCentiKg_ = -1;
};

// ---------------- Durable, Idempotent Stable-Weight Delivery Buffer ----------------
//
// Ensures confirmed stable scale readings are NEVER lost to xQueueOverwrite(samples)
// from subsequent 1 Hz telemetry ticks, NEVER marked delivered before MQTT PUBACK == 0x00,
// retain the exact same measurementId across transient MQTT retries within session and
// freshness bounds, and are NEVER duplicated after MQTT acceptance.

struct StableDeliveryItem {
  bool valid = false;
  uint32_t generation = 0;
  uint32_t emitSeq = 0;
  uint32_t cycleId = 0;
  uint32_t capturedAtMs = 0;
  float weightKg = NAN;
  ProtocolKind protocol = ProtocolKind::Unknown;
  bool hasVerifiedBodyComp = false;
  ProtocolKind bodyCompProtocol = ProtocolKind::Unknown;
  BodyCompositionReading bodyComp{};
  uint32_t measurementSeqId = 0;  // stable idempotency ID reused across MQTT retries
};

class StableDeliveryBuffer {
 public:
  void onExamChanged(uint32_t newGeneration) {
    activeGeneration_ = newGeneration;
    staged_ = StableDeliveryItem{};
    ackedEmitSeq_ = 0;
  }

  // Stages a newly confirmed stable scale reading from BleScaleAdapter::snapshot().
  // Returns true if a new unacked item was staged; never overwrites an in-flight identical item
  // and never re-stages an already MQTT-acked emitSeq.
  bool stage(uint32_t generation,
             uint32_t emitSeq,
             uint32_t cycleId,
             uint32_t capturedAtMs,
             float weightKg,
             ProtocolKind protocol,
             bool hasVerifiedBodyComp,
             ProtocolKind bodyCompProtocol,
             const BodyCompositionReading& bodyComp,
             uint32_t nowMs,
             uint32_t maxAgeMs,
             uint32_t& sequenceCounter) {
    if (generation != activeGeneration_ || emitSeq == 0 || !plausibleWeight(weightKg)) {
      return false;
    }
    if (emitSeq <= ackedEmitSeq_) {
      return false;
    }
    if (elapsedMs(nowMs, capturedAtMs, maxAgeMs)) {
      return false;
    }
    if (staged_.valid && staged_.generation == generation && staged_.emitSeq == emitSeq) {
      // Exact same unacked reading already held for delivery/retry; preserve its measurementSeqId!
      return false;
    }

    staged_.valid = true;
    staged_.generation = generation;
    staged_.emitSeq = emitSeq;
    staged_.cycleId = cycleId;
    staged_.capturedAtMs = capturedAtMs;
    staged_.weightKg = weightKg;
    staged_.protocol = protocol;
    staged_.hasVerifiedBodyComp = hasVerifiedBodyComp && isVerifiedBodyCompProtocol(bodyCompProtocol) && bodyComp.hasAny();
    staged_.bodyCompProtocol = staged_.hasVerifiedBodyComp ? bodyCompProtocol : ProtocolKind::Unknown;
    staged_.bodyComp = staged_.hasVerifiedBodyComp ? bodyComp : BodyCompositionReading{};
    staged_.measurementSeqId = ++sequenceCounter;
    return true;
  }

  // Returns true with the staged item if still valid & within freshness bounds for active exam.
  // Automatically expires stale staged items without marking them acked.
  bool peekReady(uint32_t nowMs, uint32_t maxAgeMs, StableDeliveryItem& outItem) {
    if (!staged_.valid) return false;
    if (staged_.generation != activeGeneration_ || elapsedMs(nowMs, staged_.capturedAtMs, maxAgeMs)) {
      staged_ = StableDeliveryItem{};
      return false;
    }
    outItem = staged_;
    return true;
  }

  // Called ONLY when MQTT PUBACK reason == 0x00 confirms durable broker acceptance.
  void onMqttAccepted(uint32_t generation, uint32_t emitSeq) {
    if (generation != activeGeneration_) return;
    if (emitSeq > ackedEmitSeq_) {
      ackedEmitSeq_ = emitSeq;
    }
    if (staged_.valid && staged_.generation == generation && staged_.emitSeq <= ackedEmitSeq_) {
      staged_ = StableDeliveryItem{};
    }
  }

  // Called on non-success PUBACK (e.g. session closed/unauthorized/conflict): broker
  // definitively rejected this emitSeq, so drop it and suppress infinite re-staging.
  void onMqttRejected(uint32_t generation, uint32_t emitSeq) {
    if (generation != activeGeneration_) return;
    if (emitSeq > ackedEmitSeq_) {
      ackedEmitSeq_ = emitSeq;
    }
    if (staged_.valid && staged_.generation == generation && staged_.emitSeq <= ackedEmitSeq_) {
      staged_ = StableDeliveryItem{};
    }
  }

  bool hasPending() const { return staged_.valid; }
  uint32_t ackedEmitSeq() const { return ackedEmitSeq_; }

 private:
  uint32_t activeGeneration_ = 0;
  uint32_t ackedEmitSeq_ = 0;
  StableDeliveryItem staged_{};
};

}  // namespace BleScale
