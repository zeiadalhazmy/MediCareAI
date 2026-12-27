/*
 * Yaraani (MediCareAI) — P27-B01 / G1 Isolated BLE Scale Discovery & Protocol Diagnostic
 *
 * PURPOSE:
 *   Standalone Arduino diagnostic sketch for ESP32 Arduino Core 2.0.17 (built-in BLE library).
 *   Does NOT touch production MediCareAI firmware, Wi-Fi, MQTT, secrets, or sensors.
 *   Run on a spare ESP32 if available, or temporarily on the primary ESP32 only after
 *   verifying you can re-upload firmware/esp32/MediCareAI/MediCareAI.ino as rollback.
 *
 * CAPABILITIES:
 *   - Discovers nearby BLE devices: name, MAC, address type, RSSI, advertised services,
 *     manufacturer data, service data, and raw advertisement payload hex.
 *   - Supports broadcast-only scales (wantDuplicates=true) and logs every live payload change.
 *   - Detects standard Bluetooth SIG Weight Scale Service (0x181D / 0x2A9D) and
 *     Body Composition Service (0x181B / 0x2A9C), plus common scale vendor services.
 *   - Never connects indiscriminately to unrelated devices: allows explicit selection by index
 *     or MAC address, with optional automatic reconnection to that chosen device.
 *   - Performs full GATT service, characteristic, and descriptor discovery, reads safe
 *     Device Info (0x180A), Battery (0x180F), and Feature (0x2A9E/0x2A9B) characteristics,
 *     and subscribes to notifications and indications on relevant characteristics.
 *   - Prints raw hex + tentative standard decoders (0x2A9D, 0x2A9C, 0x181D/0x181B broadcast)
 *     so measurements can be physically verified against the scale LCD display.
 *
 * SERIAL MONITOR: 115200 baud, Newline (LF) or Both NL & CR.
 */

#include <Arduino.h>
#include <BLEDevice.h>
#include <BLEUtils.h>
#include <BLEScan.h>
#include <BLEAdvertisedDevice.h>
#include <BLEClient.h>
#include <BLE2902.h>
#include <string>
#include <vector>
#include <map>
#include <ctype.h>
#include <string.h>

namespace {

constexpr uint32_t kSerialBaud = 115200;
constexpr uint32_t kDefaultScanSeconds = 10;
constexpr uint32_t kWatchSliceSeconds = 6;
constexpr uint32_t kReconnectIntervalMs = 4000;
constexpr size_t kMaxTrackedDevices = 48;
constexpr size_t kMaxRawHexBytes = 64;

struct TrackedDevice {
  std::string address;
  esp_ble_addr_type_t addressType = BLE_ADDR_TYPE_PUBLIC;
  std::string name;
  int rssi = -127;
  uint32_t lastSeenMs = 0;
  uint32_t packetCount = 0;
  uint32_t payloadChanges = 0;
  bool hasWeightService = false;      // 0x181D
  bool hasBodyCompService = false;    // 0x181B
  bool hasVendorScaleHint = false;
  std::vector<std::string> serviceUuids;
  std::string lastMfgHex;
  std::string lastSvcDataSummary;
  std::string lastRawPayloadHex;
  int candidateScore = 0;
};

std::vector<TrackedDevice> gDevices;
BLEScan* gScan = nullptr;
BLEClient* gClient = nullptr;

bool gWatchBroadcasts = false;
bool gAutoReconnect = false;
bool gConnected = false;
bool gConnectRequested = false;
std::string gTargetAddress;
esp_ble_addr_type_t gTargetAddressType = BLE_ADDR_TYPE_PUBLIC;
std::string gTargetName;
uint32_t gLastReconnectAttemptMs = 0;
uint32_t gNotifyPacketCounter = 0;
String gSerialLine;

// ---------------- Formatting & Utility Helpers ----------------

std::string toLowerCopy(const std::string& input) {
  std::string out = input;
  for (size_t i = 0; i < out.size(); ++i) {
    out[i] = static_cast<char>(tolower(static_cast<unsigned char>(out[i])));
  }
  return out;
}

std::string bytesToHex(const uint8_t* data, size_t len, size_t maxBytes = kMaxRawHexBytes) {
  if (data == nullptr || len == 0) return "";
  const size_t limit = len < maxBytes ? len : maxBytes;
  std::string out;
  out.reserve(limit * 3 + 8);
  char buf[4];
  for (size_t i = 0; i < limit; ++i) {
    if (i > 0) out.push_back(' ');
    snprintf(buf, sizeof(buf), "%02X", data[i]);
    out.append(buf);
  }
  if (len > limit) {
    out.append(" ...");
  }
  return out;
}

const char* addressTypeToString(esp_ble_addr_type_t t) {
  switch (t) {
    case BLE_ADDR_TYPE_PUBLIC: return "PUBLIC";
    case BLE_ADDR_TYPE_RANDOM: return "RANDOM";
    case BLE_ADDR_TYPE_RPA_PUBLIC: return "RPA_PUBLIC";
    case BLE_ADDR_TYPE_RPA_RANDOM: return "RPA_RANDOM";
    default: return "UNKNOWN";
  }
}

uint16_t readU16LE(const uint8_t* p) {
  return static_cast<uint16_t>(p[0]) | (static_cast<uint16_t>(p[1]) << 8);
}

uint16_t readU16BE(const uint8_t* p) {
  return (static_cast<uint16_t>(p[0]) << 8) | static_cast<uint16_t>(p[1]);
}

bool uuidMatches16(BLEUUID uuid, uint16_t shortUuid) {
  return uuid.equals(BLEUUID(shortUuid));
}

bool uuidStringMatches16(const std::string& uuidStr, const char* hex4Lower) {
  const std::string lower = toLowerCopy(uuidStr);
  if (lower == hex4Lower) return true;
  if (lower.size() == 6 && lower.substr(0, 2) == "0x" && lower.substr(2) == hex4Lower) return true;
  std::string fullPrefix = std::string("0000") + hex4Lower + "-0000-1000-8000-00805f9b34fb";
  return lower == fullPrefix;
}

bool isKnownScaleVendorService(const std::string& uuidStr) {
  return uuidStringMatches16(uuidStr, "ffb0") ||
         uuidStringMatches16(uuidStr, "fff0") ||
         uuidStringMatches16(uuidStr, "ffe0") ||
         uuidStringMatches16(uuidStr, "ffe1") ||
         uuidStringMatches16(uuidStr, "1910") ||
         uuidStringMatches16(uuidStr, "fee0");
}

bool nameLooksLikeScale(const std::string& name) {
  if (name.empty()) return false;
  const std::string n = toLowerCopy(name);
  const char* keywords[] = {
      "scale", "weight", "mibfs", "mibcs", "mi_scale", "mi scale",
      "qn-scale", "qn_", "yunmai", "okok", "chipsea", "renpho",
      "fitdays", "beurer", "eufy", "wyze", "body", "fat",
      "senssun", "icomon", "my_scale", "if_b7", "electronic", "health",
      "bf", "cf", "es-", "vscale", "medisana", "soehnle", "tanita"
  };
  for (size_t i = 0; i < sizeof(keywords) / sizeof(keywords[0]); ++i) {
    if (n.find(keywords[i]) != std::string::npos) return true;
  }
  return false;
}

bool isSafeGenericSkipService(const std::string& uuidStr) {
  return uuidStringMatches16(uuidStr, "1800") || // Generic Access
         uuidStringMatches16(uuidStr, "1801") || // Generic Attribute
         uuidStringMatches16(uuidStr, "180a") || // Device Information (read only)
         uuidStringMatches16(uuidStr, "180f");   // Battery Service (read only)
}

void printPrintableAsciiIfReasonable(const uint8_t* data, size_t len) {
  if (len == 0) return;
  bool allPrintable = true;
  for (size_t i = 0; i < len; ++i) {
    if (data[i] == 0) continue;
    if (data[i] < 0x20 || data[i] > 0x7E) {
      allPrintable = false;
      break;
    }
  }
  if (allPrintable) {
    Serial.print(" ascii=\"");
    for (size_t i = 0; i < len; ++i) {
      if (data[i] >= 0x20 && data[i] <= 0x7E) Serial.print(static_cast<char>(data[i]));
    }
    Serial.print("\"");
  }
}

// ---------------- Standard & Broadcast Tentative Decoders ----------------

void tryDecodeStandardWeight2A9D(const uint8_t* data, size_t len) {
  if (len < 3) {
    Serial.println("    [0x2A9D] Payload too short (<3 bytes)");
    return;
  }
  const uint8_t flags = data[0];
  const bool imperial = (flags & 0x01) != 0;
  const bool hasTimestamp = (flags & 0x02) != 0;
  const bool hasUserId = (flags & 0x04) != 0;
  const bool hasBmiHeight = (flags & 0x08) != 0;

  const uint16_t rawWeight = readU16LE(data + 1);
  size_t offset = 3;

  Serial.print("    [DECODED-STANDARD 0x2A9D] flags=0x");
  Serial.printf("%02X", flags);
  if (rawWeight == 0xFFFF) {
    Serial.print(" weight=INVALID(0xFFFF)");
  } else if (imperial) {
    const double lb = rawWeight * 0.01;
    const double kg = lb * 0.45359237;
    Serial.printf(" weight=%.2f lb (%.2f kg)", lb, kg);
  } else {
    const double kg = rawWeight * 0.005;
    Serial.printf(" weight=%.3f kg", kg);
  }

  if (hasTimestamp && offset + 7 <= len) {
    const uint16_t year = readU16LE(data + offset);
    const uint8_t month = data[offset + 2];
    const uint8_t day = data[offset + 3];
    const uint8_t hour = data[offset + 4];
    const uint8_t minute = data[offset + 5];
    const uint8_t second = data[offset + 6];
    Serial.printf(" ts=%04u-%02u-%02uT%02u:%02u:%02u", year, month, day, hour, minute, second);
    offset += 7;
  }
  if (hasUserId && offset + 1 <= len) {
    Serial.printf(" userId=%u", data[offset]);
    offset += 1;
  }
  if (hasBmiHeight && offset + 4 <= len) {
    const uint16_t rawBmi = readU16LE(data + offset);
    const uint16_t rawHeight = readU16LE(data + offset + 2);
    Serial.printf(" bmi=%.1f", rawBmi * 0.1);
    if (imperial) {
      Serial.printf(" height=%.1f in", rawHeight * 0.1);
    } else {
      Serial.printf(" height=%.3f m", rawHeight * 0.001);
    }
    offset += 4;
  }
  Serial.println("  <-- COMPARE WITH SCALE DISPLAY");
}

void tryDecodeStandardBodyComp2A9C(const uint8_t* data, size_t len) {
  if (len < 4) {
    Serial.println("    [0x2A9C] Payload too short (<4 bytes)");
    return;
  }
  const uint16_t flags = readU16LE(data);
  const bool imperial = (flags & 0x0001) != 0;
  const bool hasTimestamp = (flags & 0x0002) != 0;
  const bool hasUserId = (flags & 0x0004) != 0;
  const bool hasBmr = (flags & 0x0008) != 0;
  const bool hasMusclePct = (flags & 0x0010) != 0;
  const bool hasMuscleMass = (flags & 0x0020) != 0;
  const bool hasFatFreeMass = (flags & 0x0040) != 0;
  const bool hasSoftLeanMass = (flags & 0x0080) != 0;
  const bool hasBodyWaterMass = (flags & 0x0100) != 0;
  const bool hasImpedance = (flags & 0x0200) != 0;
  const bool hasWeight = (flags & 0x0400) != 0;
  const bool hasHeight = (flags & 0x0800) != 0;
  const bool multiPacket = (flags & 0x1000) != 0;

  const uint16_t rawBodyFat = readU16LE(data + 2);
  size_t offset = 4;

  Serial.printf("    [DECODED-STANDARD 0x2A9C] flags=0x%04X unit=%s multi=%d",
                flags, imperial ? "IMPERIAL" : "SI", multiPacket ? 1 : 0);
  if (rawBodyFat == 0xFFFF) {
    Serial.print(" bodyFat=INVALID");
  } else {
    Serial.printf(" bodyFat=%.1f%%", rawBodyFat * 0.1);
  }

  auto massScale = imperial ? 0.01 : 0.005;
  const char* massUnit = imperial ? "lb" : "kg";

  if (hasTimestamp && offset + 7 <= len) {
    const uint16_t year = readU16LE(data + offset);
    Serial.printf(" ts=%04u-%02u-%02uT%02u:%02u:%02u",
                  year, data[offset + 2], data[offset + 3],
                  data[offset + 4], data[offset + 5], data[offset + 6]);
    offset += 7;
  }
  if (hasUserId && offset + 1 <= len) {
    Serial.printf(" userId=%u", data[offset]);
    offset += 1;
  }
  if (hasBmr && offset + 2 <= len) {
    const uint16_t bmrKj = readU16LE(data + offset);
    Serial.printf(" bmr=%u kJ (%.0f kcal)", bmrKj, bmrKj / 4.184);
    offset += 2;
  }
  if (hasMusclePct && offset + 2 <= len) {
    Serial.printf(" musclePct=%.1f%%", readU16LE(data + offset) * 0.1);
    offset += 2;
  }
  if (hasMuscleMass && offset + 2 <= len) {
    Serial.printf(" muscleMass=%.3f %s", readU16LE(data + offset) * massScale, massUnit);
    offset += 2;
  }
  if (hasFatFreeMass && offset + 2 <= len) {
    Serial.printf(" fatFreeMass=%.3f %s", readU16LE(data + offset) * massScale, massUnit);
    offset += 2;
  }
  if (hasSoftLeanMass && offset + 2 <= len) {
    Serial.printf(" softLeanMass=%.3f %s", readU16LE(data + offset) * massScale, massUnit);
    offset += 2;
  }
  if (hasBodyWaterMass && offset + 2 <= len) {
    Serial.printf(" bodyWaterMass=%.3f %s", readU16LE(data + offset) * massScale, massUnit);
    offset += 2;
  }
  if (hasImpedance && offset + 2 <= len) {
    Serial.printf(" impedance=%.1f Ohm", readU16LE(data + offset) * 0.1);
    offset += 2;
  }
  if (hasWeight && offset + 2 <= len) {
    Serial.printf(" weight=%.3f %s", readU16LE(data + offset) * massScale, massUnit);
    offset += 2;
  }
  if (hasHeight && offset + 2 <= len) {
    Serial.printf(" height=%.3f %s",
                  readU16LE(data + offset) * (imperial ? 0.1 : 0.001),
                  imperial ? "in" : "m");
    offset += 2;
  }
  Serial.println("  <-- COMPARE WITH SCALE DISPLAY");
}

void tryInspectBroadcastServiceData(const std::string& svcUuidStr, const uint8_t* data, size_t len) {
  // Check Xiaomi/Mi-style 0x181D broadcast (10 bytes: ctrl, weight LE /200 kg, timestamp)
  if (uuidStringMatches16(svcUuidStr, "181d") && len >= 3) {
    const uint8_t ctrl = data[0];
    const uint16_t raw = readU16LE(data + 1);
    const bool isLb = (ctrl & 0x01) != 0;
    const bool isJin = (ctrl & 0x10) != 0;
    const bool stabilized = (ctrl & 0x20) != 0;
    const bool loadRemoved = (ctrl & 0x80) != 0;
    double kg = 0.0;
    if (isLb) kg = (raw / 100.0) * 0.45359237;
    else if (isJin) kg = (raw / 100.0) * 0.5;
    else kg = raw / 200.0;
    Serial.printf("    [TENTATIVE-BROADCAST 0x181D] ctrl=0x%02X raw=%u -> %.2f kg (stable=%d removed=%d) <-- VERIFY AGAINST LCD\n",
                  ctrl, raw, kg, stabilized ? 1 : 0, loadRemoved ? 1 : 0);
  }
  // Check Xiaomi/Mi Body Composition v2 style 0x181B broadcast (13 bytes: ctrl1, ctrl2, ts(7), imp(2), weight(2))
  if (uuidStringMatches16(svcUuidStr, "181b") && len >= 13) {
    const uint8_t c0 = data[0];
    const uint8_t c1 = data[1];
    const bool isLb = (c0 & 0x01) != 0;
    const bool isCatty = (c1 & 0x40) != 0;
    const bool stabilized = (c1 & 0x20) != 0;
    const bool hasImpedance = (c1 & 0x02) != 0;
    const bool loadRemoved = (c1 & 0x80) != 0;
    const uint16_t impedance = readU16LE(data + 9);
    const uint16_t rawWeight = readU16LE(data + 11);
    double kg = 0.0;
    if (isLb) kg = (rawWeight / 100.0) * 0.45359237;
    else if (isCatty) kg = (rawWeight / 100.0) * 0.5;
    else kg = rawWeight / 200.0;
    Serial.printf("    [TENTATIVE-BROADCAST 0x181B] c0=0x%02X c1=0x%02X rawW=%u -> %.2f kg imp=%u (hasImp=%d stable=%d removed=%d) <-- VERIFY AGAINST LCD\n",
                  c0, c1, rawWeight, kg, impedance, hasImpedance ? 1 : 0, stabilized ? 1 : 0, loadRemoved ? 1 : 0);
  }
}

void tryInspectBroadcastManufacturerData(const uint8_t* data, size_t len) {
  if (len < 2) return;
  const uint16_t companyIdLE = readU16LE(data);
  Serial.printf("    [MFG-DETAIL] companyIdLE=0x%04X len=%u hex=[%s]\n",
                companyIdLE, static_cast<unsigned>(len), bytesToHex(data, len).c_str());
  // Print common candidate 16-bit big/little endian scaled readings ONLY as diagnostic hints
  // when payload length is typical for broadcast scales (6..20 bytes), never claiming validity.
  if (len >= 6 && len <= 20) {
    // Common Chipsea/OKOK/VScale/QN broadcast frames often embed weight as u16 BE/LE /100 or /10 or /200
    Serial.print("    [MFG-HINTS-UNVERIFIED] u16_BE@2=");
    Serial.printf("%.2f(/100) %.2f(/200) | u16_LE@2=%.2f(/100) %.2f(/200)",
                  readU16BE(data + 2) / 100.0, readU16BE(data + 2) / 200.0,
                  readU16LE(data + 2) / 100.0, readU16LE(data + 2) / 200.0);
    if (len >= 6) {
      Serial.printf(" | u16_BE@4=%.2f(/100) | u16_LE@4=%.2f(/100)",
                    readU16BE(data + 4) / 100.0, readU16LE(data + 4) / 100.0);
    }
    Serial.println();
  }
}

// ---------------- Device Registry & Scan Callback ----------------

int findDeviceIndexByAddress(const std::string& addrLower) {
  for (size_t i = 0; i < gDevices.size(); ++i) {
    if (toLowerCopy(gDevices[i].address) == addrLower) return static_cast<int>(i);
  }
  return -1;
}

int computeCandidateScore(const TrackedDevice& d) {
  int score = 0;
  if (d.hasWeightService) score += 100;
  if (d.hasBodyCompService) score += 100;
  if (d.hasVendorScaleHint) score += 45;
  if (nameLooksLikeScale(d.name)) score += 60;
  if (d.payloadChanges > 0) score += 25;
  if (d.rssi > -70) score += 10;
  return score;
}

void printTrackedDeviceDetailed(size_t idx, const TrackedDevice& d, const char* tag) {
  Serial.printf("[%s] #%u addr=%s type=%s rssi=%d name=\"%s\" score=%d pkts=%lu chg=%lu",
                tag,
                static_cast<unsigned>(idx + 1),
                d.address.c_str(),
                addressTypeToString(d.addressType),
                d.rssi,
                d.name.empty() ? "<none>" : d.name.c_str(),
                d.candidateScore,
                static_cast<unsigned long>(d.packetCount),
                static_cast<unsigned long>(d.payloadChanges));
  if (d.hasWeightService) Serial.print(" [SIG:0x181D-WEIGHT]");
  if (d.hasBodyCompService) Serial.print(" [SIG:0x181B-BODYCOMP]");
  if (d.hasVendorScaleHint) Serial.print(" [VENDOR-SCALE-HINT]");
  Serial.println();

  if (!d.serviceUuids.empty()) {
    Serial.print("    advServices: ");
    for (size_t i = 0; i < d.serviceUuids.size(); ++i) {
      if (i > 0) Serial.print(", ");
      Serial.print(d.serviceUuids[i].c_str());
    }
    Serial.println();
  }
  if (!d.lastMfgHex.empty()) {
    Serial.printf("    mfgData: %s\n", d.lastMfgHex.c_str());
  }
  if (!d.lastSvcDataSummary.empty()) {
    Serial.printf("    svcData: %s\n", d.lastSvcDataSummary.c_str());
  }
  if (!d.lastRawPayloadHex.empty()) {
    Serial.printf("    rawAdv:  %s\n", d.lastRawPayloadHex.c_str());
  }
}

class DiscoveryCallbacks : public BLEAdvertisedDeviceCallbacks {
  void onResult(BLEAdvertisedDevice dev) override {
    const std::string addr = dev.getAddress().toString();
    const std::string addrLower = toLowerCopy(addr);
    int idx = findDeviceIndexByAddress(addrLower);
    bool isNew = false;

    if (idx < 0) {
      if (gDevices.size() >= kMaxTrackedDevices) return;
      TrackedDevice fresh;
      fresh.address = addr;
      gDevices.push_back(fresh);
      idx = static_cast<int>(gDevices.size() - 1);
      isNew = true;
    }

    TrackedDevice& entry = gDevices[idx];
    entry.addressType = dev.getAddressType();
    entry.rssi = dev.getRSSI();
    entry.lastSeenMs = millis();
    entry.packetCount++;

    if (dev.haveName() && !dev.getName().empty()) {
      entry.name = dev.getName();
    }

    // Collect advertised service UUIDs
    const int svcCount = dev.getServiceUUIDCount();
    for (int i = 0; i < svcCount; ++i) {
      std::string su = dev.getServiceUUID(i).toString();
      if (uuidStringMatches16(su, "181d")) entry.hasWeightService = true;
      if (uuidStringMatches16(su, "181b")) entry.hasBodyCompService = true;
      if (isKnownScaleVendorService(su)) entry.hasVendorScaleHint = true;
      bool exists = false;
      for (size_t k = 0; k < entry.serviceUuids.size(); ++k) {
        if (entry.serviceUuids[k] == su) {
          exists = true;
          break;
        }
      }
      if (!exists) entry.serviceUuids.push_back(su);
    }

    // Manufacturer data
    std::string newMfgHex;
    std::string mfgRaw;
    if (dev.haveManufacturerData()) {
      mfgRaw = dev.getManufacturerData();
      newMfgHex = bytesToHex(reinterpret_cast<const uint8_t*>(mfgRaw.data()), mfgRaw.size());
    }

    // Service data (all entries)
    std::string newSvcSummary;
    const int svcDataCount = dev.getServiceDataCount();
    const int svcDataUuidCount = dev.getServiceDataUUIDCount();
    for (int i = 0; i < svcDataCount; ++i) {
      std::string sdUuid = (i < svcDataUuidCount) ? dev.getServiceDataUUID(i).toString() : "<unknown-uuid>";
      if (uuidStringMatches16(sdUuid, "181d")) entry.hasWeightService = true;
      if (uuidStringMatches16(sdUuid, "181b")) entry.hasBodyCompService = true;
      if (isKnownScaleVendorService(sdUuid)) entry.hasVendorScaleHint = true;

      std::string sdBytes = dev.getServiceData(i);
      std::string sdHex = bytesToHex(reinterpret_cast<const uint8_t*>(sdBytes.data()), sdBytes.size());
      if (i > 0) newSvcSummary.append(" | ");
      newSvcSummary.append(sdUuid).append("=[").append(sdHex).append("]");
    }

    // Raw advertisement payload
    std::string newRawHex;
    if (dev.getPayload() != nullptr && dev.getPayloadLength() > 0) {
      newRawHex = bytesToHex(dev.getPayload(), dev.getPayloadLength());
    }

    const bool payloadChanged = (!isNew) &&
                                ((newMfgHex != entry.lastMfgHex && !newMfgHex.empty()) ||
                                 (newSvcSummary != entry.lastSvcDataSummary && !newSvcSummary.empty()));

    if (payloadChanged) {
      entry.payloadChanges++;
    }
    if (!newMfgHex.empty()) entry.lastMfgHex = newMfgHex;
    if (!newSvcSummary.empty()) entry.lastSvcDataSummary = newSvcSummary;
    if (!newRawHex.empty()) entry.lastRawPayloadHex = newRawHex;

    entry.candidateScore = computeCandidateScore(entry);

    const bool isSelectedTarget = (!gTargetAddress.empty() && toLowerCopy(gTargetAddress) == addrLower);
    const bool interesting = entry.candidateScore >= 40 || isSelectedTarget;

    if (isNew || (payloadChanged && (gWatchBroadcasts || interesting))) {
      printTrackedDeviceDetailed(static_cast<size_t>(idx), entry,
                                 isNew ? "ADV-NEW" : "ADV-CHANGED");
      for (int i = 0; i < svcDataCount; ++i) {
        std::string sdUuid = (i < svcDataUuidCount) ? dev.getServiceDataUUID(i).toString() : "";
        std::string sdBytes = dev.getServiceData(i);
        tryInspectBroadcastServiceData(sdUuid,
                                       reinterpret_cast<const uint8_t*>(sdBytes.data()),
                                       sdBytes.size());
      }
      if (!mfgRaw.empty() && (interesting || gWatchBroadcasts)) {
        tryInspectBroadcastManufacturerData(reinterpret_cast<const uint8_t*>(mfgRaw.data()), mfgRaw.size());
      }
    }
  }
};

DiscoveryCallbacks gDiscoveryCallbacks;

// ---------------- GATT Client Callbacks & Discovery ----------------

class ScaleClientCallbacks : public BLEClientCallbacks {
  void onConnect(BLEClient* pClient) override {
    gConnected = true;
    Serial.printf("[GATT] Connected to %s (freeHeap=%u)\n",
                  gTargetAddress.c_str(), ESP.getFreeHeap());
  }

  void onDisconnect(BLEClient* pClient) override {
    gConnected = false;
    Serial.printf("[GATT] Disconnected from %s (freeHeap=%u)\n",
                  gTargetAddress.c_str(), ESP.getFreeHeap());
  }
};

ScaleClientCallbacks gClientCallbacks;

void onCharacteristicData(BLERemoteCharacteristic* pChr,
                          uint8_t* pData,
                          size_t length,
                          bool isNotify) {
  gNotifyPacketCounter++;
  const std::string chrUuid = pChr->getUUID().toString();
  const std::string svcUuid = pChr->getRemoteService() ? pChr->getRemoteService()->getUUID().toString() : "?";
  Serial.printf("[GATT-%s #%lu t=%lums] svc=%s chr=%s handle=0x%04X len=%u hex=[%s]\n",
                isNotify ? "NOTIFY" : "INDICATE",
                static_cast<unsigned long>(gNotifyPacketCounter),
                static_cast<unsigned long>(millis()),
                svcUuid.c_str(),
                chrUuid.c_str(),
                pChr->getHandle(),
                static_cast<unsigned>(length),
                bytesToHex(pData, length).c_str());

  if (uuidStringMatches16(chrUuid, "2a9d")) {
    tryDecodeStandardWeight2A9D(pData, length);
  } else if (uuidStringMatches16(chrUuid, "2a9c")) {
    tryDecodeStandardBodyComp2A9C(pData, length);
  }
}

void describeProperties(BLERemoteCharacteristic* c, char* out, size_t outSize) {
  snprintf(out, outSize, "%s%s%s%s%s",
           c->canRead() ? "R" : "-",
           c->canWrite() ? "W" : "-",
           c->canWriteNoResponse() ? "w" : "-",
           c->canNotify() ? "N" : "-",
           c->canIndicate() ? "I" : "-");
}

void runGattDiscoveryAndSubscribe() {
  if (!gClient || !gClient->isConnected()) {
    Serial.println("[GATT] Not connected.");
    return;
  }

  Serial.println("============================================================");
  Serial.printf("[GATT] Discovering services on %s (%s)...\n",
                gTargetAddress.c_str(),
                gTargetName.empty() ? "<no-name>" : gTargetName.c_str());

  std::map<std::string, BLERemoteService*>* services = gClient->getServices();
  if (services == nullptr || services->empty()) {
    Serial.println("[GATT] No services discovered.");
    return;
  }

  bool foundWeightSvc = false;
  bool foundBodyCompSvc = false;
  int subscribedCount = 0;

  for (auto it = services->begin(); it != services->end(); ++it) {
    BLERemoteService* svc = it->second;
    if (!svc) continue;
    const std::string svcUuid = svc->getUUID().toString();
    const bool isWeightSvc = uuidStringMatches16(svcUuid, "181d");
    const bool isBodyCompSvc = uuidStringMatches16(svcUuid, "181b");
    const bool isDevInfoSvc = uuidStringMatches16(svcUuid, "180a");
    const bool isBatterySvc = uuidStringMatches16(svcUuid, "180f");
    if (isWeightSvc) foundWeightSvc = true;
    if (isBodyCompSvc) foundBodyCompSvc = true;

    Serial.printf("\n  SERVICE %s (handle=0x%04X)", svcUuid.c_str(), svc->getHandle());
    if (isWeightSvc) Serial.print("  <-- STANDARD WEIGHT SCALE SERVICE (0x181D)");
    if (isBodyCompSvc) Serial.print("  <-- STANDARD BODY COMPOSITION SERVICE (0x181B)");
    if (isDevInfoSvc) Serial.print("  <-- DEVICE INFORMATION (0x180A)");
    if (isBatterySvc) Serial.print("  <-- BATTERY SERVICE (0x180F)");
    Serial.println();

    std::map<std::string, BLERemoteCharacteristic*>* chars = svc->getCharacteristics();
    if (!chars) continue;

    for (auto cit = chars->begin(); cit != chars->end(); ++cit) {
      BLERemoteCharacteristic* chr = cit->second;
      if (!chr) continue;
      const std::string chrUuid = chr->getUUID().toString();
      char props[8];
      describeProperties(chr, props, sizeof(props));

      const bool isWeightMeas = uuidStringMatches16(chrUuid, "2a9d");
      const bool isWeightFeat = uuidStringMatches16(chrUuid, "2a9e");
      const bool isBodyMeas = uuidStringMatches16(chrUuid, "2a9c");
      const bool isBodyFeat = uuidStringMatches16(chrUuid, "2a9b");

      Serial.printf("    CHAR %s handle=0x%04X props=[%s]", chrUuid.c_str(), chr->getHandle(), props);
      if (isWeightMeas) Serial.print("  <-- Weight Measurement (0x2A9D)");
      if (isWeightFeat) Serial.print("  <-- Weight Scale Feature (0x2A9E)");
      if (isBodyMeas) Serial.print("  <-- Body Composition Measurement (0x2A9C)");
      if (isBodyFeat) Serial.print("  <-- Body Composition Feature (0x2A9B)");
      Serial.println();

      // List descriptors
      std::map<std::string, BLERemoteDescriptor*>* descs = chr->getDescriptors();
      if (descs && !descs->empty()) {
        Serial.print("      descriptors: ");
        bool firstD = true;
        for (auto dit = descs->begin(); dit != descs->end(); ++dit) {
          if (!firstD) Serial.print(", ");
          firstD = false;
          Serial.print(dit->first.c_str());
        }
        Serial.println();
      }

      // Safely read informational / feature characteristics
      if (chr->canRead() && (isDevInfoSvc || isBatterySvc || isWeightFeat || isBodyFeat)) {
        std::string val = chr->readValue();
        const uint8_t* raw = reinterpret_cast<const uint8_t*>(val.data());
        Serial.printf("      read(%u): [%s]",
                      static_cast<unsigned>(val.size()),
                      bytesToHex(raw, val.size()).c_str());
        if (isDevInfoSvc) {
          printPrintableAsciiIfReasonable(raw, val.size());
        } else if (isBatterySvc && val.size() >= 1) {
          Serial.printf(" battery=%u%%", raw[0]);
        } else if ((isWeightFeat || isBodyFeat) && val.size() >= 4) {
          uint32_t feat = static_cast<uint32_t>(raw[0]) |
                          (static_cast<uint32_t>(raw[1]) << 8) |
                          (static_cast<uint32_t>(raw[2]) << 16) |
                          (static_cast<uint32_t>(raw[3]) << 24);
          Serial.printf(" featureFlags=0x%08lX", static_cast<unsigned long>(feat));
        }
        Serial.println();
      }

      // Subscribe to relevant measurement or vendor characteristics (skipping generic 1800/1801/180A/180F)
      const bool shouldSubscribe = isWeightMeas || isBodyMeas ||
                                   (!isSafeGenericSkipService(svcUuid) && (chr->canNotify() || chr->canIndicate()));
      if (shouldSubscribe && (chr->canNotify() || chr->canIndicate())) {
        // Prefer Indications for standard 0x2A9D / 0x2A9C when supported (Bluetooth SIG requires Indicate)
        bool useNotify = true;
        if (chr->canIndicate() && (isWeightMeas || isBodyMeas || !chr->canNotify())) {
          useNotify = false;
        }
        chr->registerForNotify(onCharacteristicData, useNotify, true);
        subscribedCount++;
        Serial.printf("      -> SUBSCRIBED (%s)\n", useNotify ? "NOTIFY 0x0001" : "INDICATE 0x0002");
      }
    }
  }

  Serial.println("------------------------------------------------------------");
  Serial.printf("[GATT-SUMMARY] WeightSvc(0x181D)=%s | BodyCompSvc(0x181B)=%s | SubscribedChars=%d | freeHeap=%u\n",
                foundWeightSvc ? "YES" : "NO",
                foundBodyCompSvc ? "YES" : "NO",
                subscribedCount,
                ESP.getFreeHeap());
  Serial.println("Step onto the scale now and compare live GATT notifications/indications against the scale LCD.");
  Serial.println("============================================================");
}

bool connectToSelectedTarget() {
  if (gTargetAddress.empty()) {
    Serial.println("[GATT] No target selected. Run 'l' then 'c <index>' or 'c <MAC>'.");
    return false;
  }
  if (gScan) {
    gScan->stop();
  }
  if (gClient == nullptr) {
    gClient = BLEDevice::createClient();
    gClient->setClientCallbacks(&gClientCallbacks);
  }
  if (gClient->isConnected()) {
    gClient->disconnect();
    delay(150);
  }

  Serial.printf("[GATT] Connecting to %s (type=%s, name=\"%s\")...\n",
                gTargetAddress.c_str(),
                addressTypeToString(gTargetAddressType),
                gTargetName.empty() ? "<none>" : gTargetName.c_str());

  BLEAddress addr(gTargetAddress);
  const bool ok = gClient->connect(addr, gTargetAddressType);
  if (!ok) {
    Serial.println("[GATT] Connection failed (ensure scale screen is awake / step on scale briefly, then retry).");
    return false;
  }

  gClient->setMTU(185);
  runGattDiscoveryAndSubscribe();
  return true;
}

// ---------------- Scanning & CLI ----------------

void runScan(uint32_t seconds) {
  if (gConnected) {
    Serial.println("[SCAN] Disconnect first ('d') before running a full scan.");
    return;
  }
  Serial.printf("\n[SCAN] Starting BLE scan for %lu s (step on the scale so it wakes up and advertises)...\n",
                static_cast<unsigned long>(seconds));
  gScan->clearResults();
  gScan->start(seconds, false);
  gScan->clearResults();
  Serial.printf("[SCAN] Scan complete. Total unique devices tracked: %u (freeHeap=%u)\n",
                static_cast<unsigned>(gDevices.size()),
                ESP.getFreeHeap());
}

void printDeviceList() {
  Serial.println("\n================ DISCOVERED BLE DEVICES ================");
  if (gDevices.empty()) {
    Serial.println("  (none yet — type 's' to scan while stepping on the scale)");
  }
  for (size_t i = 0; i < gDevices.size(); ++i) {
    printTrackedDeviceDetailed(i, gDevices[i], "LIST");
  }
  Serial.println("========================================================");
  Serial.println("Tip: Type 'c <number>' (e.g. 'c 1') to inspect GATT services on a specific device,");
  Serial.println("     or 'w' to watch live broadcast-only advertisements while stepping on the scale.");
}

void printHelp() {
  Serial.println("\n--- Yaraani P27-B01 / G1 BLE Scale Diagnostic Commands ---");
  Serial.println("  s           : Scan BLE devices for 10 seconds");
  Serial.println("  w           : Toggle continuous Watch-Broadcasts mode (for broadcast-only scales)");
  Serial.println("  l           : List all discovered devices with candidate scores");
  Serial.println("  c <idx|MAC> : Select and connect to one specific device + inspect GATT & subscribe");
  Serial.println("  g           : Re-run GATT discovery & subscriptions on connected device");
  Serial.println("  a           : Toggle auto-reconnect to the selected target device");
  Serial.println("  d           : Disconnect current GATT session (and disable auto-reconnect)");
  Serial.println("  x           : Clear discovered device list");
  Serial.println("  h           : Show this help");
  Serial.println("----------------------------------------------------------");
}

void handleSerialCommand(const String& rawLine) {
  String line = rawLine;
  line.trim();
  if (line.length() == 0) return;

  const char cmd = static_cast<char>(tolower(line.charAt(0)));
  if (cmd == 'h' || cmd == '?') {
    printHelp();
  } else if (cmd == 's') {
    gWatchBroadcasts = false;
    runScan(kDefaultScanSeconds);
    printDeviceList();
  } else if (cmd == 'w') {
    if (gConnected) {
      Serial.println("[WATCH] Disconnect first ('d') to watch advertisements.");
      return;
    }
    gWatchBroadcasts = !gWatchBroadcasts;
    Serial.printf("[WATCH] Broadcast watch mode: %s\n", gWatchBroadcasts ? "ON (step on scale now)" : "OFF");
  } else if (cmd == 'l') {
    printDeviceList();
  } else if (cmd == 'x') {
    gDevices.clear();
    Serial.println("[LIST] Cleared tracked devices.");
  } else if (cmd == 'a') {
    gAutoReconnect = !gAutoReconnect;
    Serial.printf("[GATT] Auto-reconnect to selected target (%s): %s\n",
                  gTargetAddress.empty() ? "<none>" : gTargetAddress.c_str(),
                  gAutoReconnect ? "ON" : "OFF");
  } else if (cmd == 'd') {
    gAutoReconnect = false;
    gWatchBroadcasts = false;
    if (gClient && gClient->isConnected()) {
      gClient->disconnect();
    } else {
      Serial.println("[GATT] Already disconnected.");
    }
  } else if (cmd == 'g') {
    runGattDiscoveryAndSubscribe();
  } else if (cmd == 'c') {
    gWatchBroadcasts = false;
    String arg = line.substring(1);
    arg.trim();
    if (arg.length() == 0) {
      Serial.println("[GATT] Usage: c <index>  OR  c <aa:bb:cc:dd:ee:ff>");
      return;
    }
    // Check if numeric index
    bool allDigits = true;
    for (unsigned int i = 0; i < arg.length(); ++i) {
      if (!isdigit(static_cast<unsigned char>(arg.charAt(i)))) {
        allDigits = false;
        break;
      }
    }
    if (allDigits) {
      const int idx = arg.toInt() - 1;
      if (idx < 0 || idx >= static_cast<int>(gDevices.size())) {
        Serial.println("[GATT] Invalid device index. Run 'l' first.");
        return;
      }
      gTargetAddress = gDevices[idx].address;
      gTargetAddressType = gDevices[idx].addressType;
      gTargetName = gDevices[idx].name;
    } else {
      std::string mac = arg.c_str();
      int existing = findDeviceIndexByAddress(toLowerCopy(mac));
      gTargetAddress = mac;
      gTargetAddressType = (existing >= 0) ? gDevices[existing].addressType : BLE_ADDR_TYPE_PUBLIC;
      gTargetName = (existing >= 0) ? gDevices[existing].name : "";
    }
    gAutoReconnect = true;
    gConnectRequested = true;
  } else {
    Serial.printf("[CLI] Unknown command: '%s' (type 'h' for help)\n", line.c_str());
  }
}

void pollSerial() {
  while (Serial.available() > 0) {
    const char ch = static_cast<char>(Serial.read());
    if (ch == '\r' || ch == '\n') {
      if (gSerialLine.length() > 0) {
        handleSerialCommand(gSerialLine);
        gSerialLine = "";
      }
    } else if (gSerialLine.length() < 96) {
      gSerialLine += ch;
    }
  }
}

} // namespace

void setup() {
  Serial.begin(kSerialBaud);
  delay(800);
  Serial.println();
  Serial.println("============================================================");
  Serial.println("Yaraani (MediCareAI) — P27-B01 / G1 BLE Scale Diagnostic");
  Serial.printf("Chip=%s Rev=%d Flash=%uB FreeHeap=%uB\n",
                ESP.getChipModel(),
                ESP.getChipRevision(),
                ESP.getFlashChipSize(),
                ESP.getFreeHeap());
  Serial.println("Note: Production MediCareAI firmware is NOT modified by this sketch.");
  Serial.println("============================================================");

  BLEDevice::init("Yaraani-BLE-Diag");
  gScan = BLEDevice::getScan();
  // wantDuplicates=true ensures broadcast-only scales emit every updated weight frame.
  gScan->setAdvertisedDeviceCallbacks(&gDiscoveryCallbacks, /*wantDuplicates=*/true, /*shouldParse=*/true);
  gScan->setActiveScan(true);
  gScan->setInterval(100);
  gScan->setWindow(80);

  printHelp();
  runScan(kDefaultScanSeconds);
  printDeviceList();
}

void loop() {
  pollSerial();

  if (gConnectRequested) {
    gConnectRequested = false;
    gLastReconnectAttemptMs = millis();
    connectToSelectedTarget();
    return;
  }

  if (gWatchBroadcasts && !gConnected) {
    gScan->clearResults();
    gScan->start(kWatchSliceSeconds, false);
    gScan->clearResults();
    pollSerial();
    return;
  }

  if (gAutoReconnect && !gConnected && !gTargetAddress.empty()) {
    const uint32_t now = millis();
    if (now - gLastReconnectAttemptMs >= kReconnectIntervalMs) {
      gLastReconnectAttemptMs = now;
      Serial.println("[GATT] Auto-reconnect attempt to selected scale...");
      connectToSelectedTarget();
    }
  }

  delay(20);
}
