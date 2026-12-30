#pragma once
#include <Arduino.h>
#include <atomic>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <ArduinoJson.h>
#include <mbedtls/sha256.h>
#include <mbedtls/x509_crt.h>
#include <time.h>
#include <esp_system.h>
#include <freertos/FreeRTOS.h>
#include <freertos/task.h>
#include <freertos/queue.h>
#include <math.h>
#include "Mqtt5Packet.h"
#include "TlsVerify.h"
#include "Indicators.h"
#include "SensorQuality.h"
#include "BleScaleProtocol.h"
#include "BleScaleAdapter.h"
#include "DeviceSecrets.h"

#ifndef STATION_ID
#define STATION_ID "station-01"
#endif

namespace Lan {
static_assert(TlsVerify::BadCertCnMismatch == MBEDTLS_X509_BADCERT_CN_MISMATCH,
              "BadCertCnMismatch constant must match mbedTLS");

struct Sample {
  uint32_t capturedAt;
  uint32_t generation;
  double surface;
  float bpm;
  uint8_t spo2;
  bool hasSurface;
  bool hasHeartRate;
  bool hasSpO2;
  bool objectDetected;
  int16_t distanceMm;
  bool hasDistance;
  SensorQuality::PositioningStatus positioningStatus;
  float weightKg;
  bool hasWeight;
  bool weightStable;
  uint32_t weightCycleId;
  uint32_t weightEmitSeq;
  BleScale::ProtocolKind scaleProtocol;
  bool hasVerifiedBodyComp;
  BleScale::ProtocolKind bodyCompProtocol;
  BleScale::BodyCompositionReading bodyComp;
};

static QueueHandle_t samples = nullptr;
static std::atomic<uint32_t> sampleGeneration{0};
static std::atomic<uint8_t> linkState{static_cast<uint8_t>(Indicators::NetworkState::Starting)};
static std::atomic<bool> examActiveState{false};
static std::atomic<bool> tempExamActiveState{false};
static std::atomic<uint32_t> completedExamSeq{0};
static std::atomic<bool> diagMlxReady{false};
static std::atomic<bool> diagMaxReady{false};
static std::atomic<bool> diagDistanceReady{false};
static std::atomic<uint32_t> diagMaxPulseGapMs{0};
static std::atomic<int16_t> diagDistanceMm{0};
static std::atomic<bool> diagHasDistance{false};
static std::atomic<uint8_t> diagPositioningStatus{static_cast<uint8_t>(SensorQuality::PositioningStatus::Unknown)};
static std::atomic<uint8_t> diagProximityState{static_cast<uint8_t>(SensorQuality::PositioningStatus::Unknown)};
static std::atomic<uint16_t> diagDistanceNoEcho{0};
inline void updateSensorDiagnostics(bool mlxReady,
                                    bool maxReady,
                                    bool distanceReady,
                                    uint32_t maxPulseGapMs,
                                    int16_t distanceMm = 0,
                                    bool hasDistance = false,
                                    SensorQuality::PositioningStatus positioningStatus = SensorQuality::PositioningStatus::Unknown,
                                    SensorQuality::PositioningStatus proximityState = SensorQuality::PositioningStatus::Unknown,
                                    uint16_t distanceNoEcho = 0) {
  diagMlxReady.store(mlxReady);
  diagMaxReady.store(maxReady);
  diagDistanceReady.store(distanceReady);
  diagMaxPulseGapMs.store(maxPulseGapMs);
  diagDistanceMm.store(distanceMm);
  diagHasDistance.store(hasDistance);
  diagPositioningStatus.store(static_cast<uint8_t>(positioningStatus));
  diagProximityState.store(static_cast<uint8_t>(proximityState));
  diagDistanceNoEcho.store(distanceNoEcho);
}
inline uint32_t generation() { return sampleGeneration.load(); }
inline Indicators::NetworkState networkState() {
  return static_cast<Indicators::NetworkState>(linkState.load());
}
inline bool examActive() { return examActiveState.load(); }
inline bool isTemperatureExamActive() { return tempExamActiveState.load(); }
inline uint32_t completedExamCount() { return completedExamSeq.load(); }
constexpr uint32_t HeartbeatMs = 8000;                   // Idle heartbeat cadence (minimizes TLS heap fragmentation)
constexpr uint32_t ActiveExamHeartbeatMs = 8000;         // Keep MQTT TLS open continuously during active exam
constexpr uint32_t ScaleStateEventMinHeartbeatMs = 600;  // Fast push when scale connects/disconnects
constexpr uint32_t PublishMs = 1000;
constexpr uint32_t MqttIdleMs = 8000;
constexpr uint32_t FreshSampleMs = 3000;
constexpr uint32_t PendingMaxMs = 8000; // bounded live retry, not a historical backlog
constexpr uint32_t StableWeightDeliveryMaxMs = 15000; // bounded retry window until MQTT PUBACK == 0x00
constexpr uint32_t StartupGraceMs = 30000;
constexpr uint32_t NtpRetryMs = 60000;
constexpr time_t MinValidEpochUtc = 1700000000;

inline bool due(uint32_t now, uint32_t before, uint32_t ms) {
  return uint32_t(now - before) >= ms;
}
inline String origin() { return String("https://") + SERVER_HOST + ":5443"; }
inline String topic() { return String("medicare/v1/simulation/devices/") + DEVICE_ID + "/readings"; }
inline void submit(const Sample& s) {
  if (samples) xQueueOverwrite(samples, &s);
}

inline void formatUtcNow(char* buf, size_t size, time_t& epochOut) {
  epochOut = time(nullptr);
  struct tm utc{};
  gmtime_r(&epochOut, &utc);
  snprintf(buf, size, "%04d-%02d-%02dT%02d:%02d:%02dZ",
           utc.tm_year + 1900, utc.tm_mon + 1, utc.tm_mday,
           utc.tm_hour, utc.tm_min, utc.tm_sec);
}

inline void formatSha256Hex(const uint8_t digest[32], char* buf, size_t size) {
  if (size < 96) {
    if (size > 0) buf[0] = '\0';
    return;
  }
  size_t pos = 0;
  for (size_t i = 0; i < 32; ++i) {
    if (i > 0) buf[pos++] = ':';
    pos += static_cast<size_t>(snprintf(buf + pos, size - pos, "%02X", digest[i]));
  }
  buf[pos] = '\0';
}

inline bool computeCaSha256(char* outHex, size_t outSize) {
  mbedtls_x509_crt ca;
  mbedtls_x509_crt_init(&ca);
  const int ret = mbedtls_x509_crt_parse(
      &ca, reinterpret_cast<const unsigned char*>(ROOT_CA), strlen(ROOT_CA) + 1);
  if (ret != 0 || !ca.raw.p || ca.raw.len == 0) {
    mbedtls_x509_crt_free(&ca);
    snprintf(outHex, outSize, "PARSE_ERR(%d)", ret);
    return false;
  }
  uint8_t digest[32]{};
  const int hashRet = mbedtls_sha256_ret(ca.raw.p, ca.raw.len, digest, 0);
  mbedtls_x509_crt_free(&ca);
  if (hashRet != 0) {
    snprintf(outHex, outSize, "HASH_ERR(%d)", hashRet);
    return false;
  }
  formatSha256Hex(digest, outHex, outSize);
  return true;
}

inline void formatX509Time(const mbedtls_x509_time& t, char* buf, size_t size) {
  snprintf(buf, size, "%04d-%02d-%02dT%02d:%02d:%02dZ",
           t.year, t.mon, t.day, t.hour, t.min, t.sec);
}

// WiFiClientSecure wrapper that keeps MBEDTLS_SSL_VERIFY_REQUIRED (never setInsecure)
// while adding RFC 5280 IPv4 SAN verification for ESP32 Arduino Core 2.0.17 (Mbed TLS 2.28.7)
// and capturing exact X.509 verification flags for safe diagnostics.
class LanTlsClient : public WiFiClientSecure {
 public:
  struct VerifyState {
    char expectedHost[65]{};
    uint8_t expectedIp[4]{};
    bool hasExpectedIp = false;
    bool callbackRan = false;
    uint32_t caFlags = 0;
    uint32_t leafRawFlags = 0;
    uint32_t leafFinalFlags = 0;
    bool ipSanMatched = false;
    bool hasLeafCert = false;
    uint8_t leafSha256[32]{};
    char leafNotBefore[24]{};
    char leafNotAfter[24]{};
  };

  LanTlsClient() : WiFiClientSecure() {}

  int connect(const char* host, uint16_t port) override {
    prepareVerify(host);
    return WiFiClientSecure::connect(host, port);
  }
  int connect(const char* host, uint16_t port, int32_t timeout) override {
    prepareVerify(host);
    return WiFiClientSecure::connect(host, port, timeout);
  }
  int connect(IPAddress ip, uint16_t port) override {
    const String s = ip.toString();
    prepareVerify(s.c_str());
    return WiFiClientSecure::connect(ip, port);
  }
  int connect(IPAddress ip, uint16_t port, int32_t timeout) override {
    const String s = ip.toString();
    prepareVerify(s.c_str());
    return WiFiClientSecure::connect(ip, port, timeout);
  }

  const VerifyState& verifyState() const { return _verify; }

 private:
  VerifyState _verify{};

  void prepareVerify(const char* host) {
    _verify = VerifyState{};
    if (host) {
      strncpy(_verify.expectedHost, host, sizeof(_verify.expectedHost) - 1);
      _verify.expectedHost[sizeof(_verify.expectedHost) - 1] = '\0';
      _verify.hasExpectedIp = TlsVerify::parseIpv4(_verify.expectedHost, _verify.expectedIp);
    }
    if (sslclient) {
      mbedtls_ssl_set_verify(&sslclient->ssl_ctx, &LanTlsClient::verifyCallback, &_verify);
    }
  }

  static int verifyCallback(void* data, mbedtls_x509_crt* crt, int depth, uint32_t* flags) {
    auto* st = static_cast<VerifyState*>(data);
    if (!st || !crt || !flags) return 0;
    st->callbackRan = true;
    if (depth > 0) {
      st->caFlags |= *flags;
      return 0;
    }
    st->leafRawFlags = *flags;
    st->hasLeafCert = true;
    formatX509Time(crt->valid_from, st->leafNotBefore, sizeof(st->leafNotBefore));
    formatX509Time(crt->valid_to, st->leafNotAfter, sizeof(st->leafNotAfter));
    if (crt->raw.p && crt->raw.len > 0) {
      mbedtls_sha256_ret(crt->raw.p, crt->raw.len, st->leafSha256, 0);
    }
    *flags = TlsVerify::applyIpv4SanVerification(
        depth, *flags, crt->raw.p, crt->raw.len,
        st->hasExpectedIp, st->expectedIp, st->ipSanMatched);
    st->leafFinalFlags = *flags;
    return 0;
  }
};

inline void logTlsDiagnostics(const char* stage, uint16_t port, LanTlsClient& client, int httpStatus) {
  char utcBuf[32]{};
  time_t epochNow = 0;
  formatUtcNow(utcBuf, sizeof(utcBuf), epochNow);

  char tlsError[128]{};
  const int tlsCode = client.lastError(tlsError, sizeof(tlsError));
  const auto& v = client.verifyState();

  static char caFp[96]{};
  if (!caFp[0]) computeCaSha256(caFp, sizeof(caFp));

  Serial.printf("TLS diag [%s] utc=%s (epoch=%ld) endpoint=%s:%u mode=%s\n",
                stage, utcBuf, static_cast<long>(epochNow),
                v.expectedHost[0] ? v.expectedHost : SERVER_HOST,
                static_cast<unsigned>(port),
                v.hasExpectedIp ? "ipv4-san" : "dns");
  Serial.printf("TLS diag [%s] tlsErr=%d (%s) httpStatus=%d freeHeap=%u maxAlloc=%u\n",
                stage, tlsCode, tlsError[0] ? tlsError : "none", httpStatus,
                ESP.getFreeHeap(), ESP.getMaxAllocHeap());
  Serial.printf("TLS diag [%s] verifyRan=%d caFlags=0x%08lX leafRaw=0x%08lX leafFinal=0x%08lX ipSanMatch=%d\n",
                stage, v.callbackRan ? 1 : 0,
                static_cast<unsigned long>(v.caFlags),
                static_cast<unsigned long>(v.leafRawFlags),
                static_cast<unsigned long>(v.leafFinalFlags),
                v.ipSanMatched ? 1 : 0);
  Serial.printf("TLS diag [%s] caSha256=%s\n", stage, caFp);

  const uint32_t combinedFlags = v.caFlags | v.leafFinalFlags;
  if (combinedFlags != 0) {
    char info[256]{};
    mbedtls_x509_crt_verify_info(info, sizeof(info), " ! ", combinedFlags);
    Serial.printf("TLS diag [%s] verifyInfo:%s\n", stage, info);
  }
  if (v.hasLeafCert) {
    char leafFp[96]{};
    formatSha256Hex(v.leafSha256, leafFp, sizeof(leafFp));
    Serial.printf("TLS diag [%s] leafValid=%s..%s leafSha256=%s\n",
                  stage, v.leafNotBefore, v.leafNotAfter, leafFp);
  }
}

struct HeartbeatResult {
  String activeSession;
  String activeExamScope;
  String lastEndedSession;
  String lastEndedStatus;
  bool authRejected = false;
};

inline bool heartbeat(LanTlsClient& secure, HeartbeatResult& out) {
  out = HeartbeatResult{};
  secure.stop();
  secure.setCACert(ROOT_CA);
  secure.setHandshakeTimeout(5);
  String hbBody;
  {
    const auto scaleSnap = BleScaleAdapter::snapshot();
    JsonDocument hbReq;
    hbReq["nodeRole"] = "sensor";
    hbReq["stationId"] = STATION_ID;
    hbReq["firmwareVersion"] = "0.16.6-p31-sensor";
    hbReq["scaleConnected"] = scaleSnap.connected;
    hbReq["scaleState"] = BleScale::lifecycleStateName(scaleSnap.lifecycleState);
    hbReq["scaleProtocol"] = BleScale::protocolName(scaleSnap.protocol);
    if (scaleSnap.deviceName[0]) hbReq["scaleDeviceName"] = scaleSnap.deviceName;
    hbReq["scaleSupportsWeight"] = scaleSnap.supportsWeight;
    hbReq["scaleSupportsBodyComp"] = scaleSnap.supportsBodyComp;
    hbReq["scaleSelectionRequired"] = scaleSnap.selectionRequired;
    hbReq["mlxReady"] = diagMlxReady.load();
    hbReq["maxReady"] = diagMaxReady.load();
    hbReq["distanceReady"] = diagDistanceReady.load();
    if (diagHasDistance.load()) {
      const int16_t dmm = diagDistanceMm.load();
      if (dmm >= 20 && dmm <= 4000) hbReq["distanceMm"] = dmm;
    }
    hbReq["positioningStatus"] = SensorQuality::positioningStatusName(
        static_cast<SensorQuality::PositioningStatus>(diagPositioningStatus.load()));
    hbReq["proximityState"] = SensorQuality::positioningStatusName(
        static_cast<SensorQuality::PositioningStatus>(diagProximityState.load()));
    hbReq["distanceNoEchoCount"] = diagDistanceNoEcho.load();
    hbReq["freeHeapBytes"] = ESP.getFreeHeap();
    hbReq["maxPulseGapMs"] = diagMaxPulseGapMs.load();
    serializeJson(hbReq, hbBody);
  }
  HTTPClient http;
  http.setConnectTimeout(5000);
  http.setTimeout(5000);
  http.setReuse(false);
  const String url = origin() + "/api/v1/simulation/devices/" + DEVICE_ID + "/heartbeat";
  BleScaleAdapter::setTlsBusy(true);
  if (!http.begin(secure, url)) {
    secure.stop();
    BleScaleAdapter::setTlsBusy(false);
    return false;
  }
  http.addHeader("X-Device-Key", DEVICE_KEY);
  http.addHeader("Content-Type", "application/json");
  const int status = http.POST(hbBody);
  hbBody = "";
  if (status != 200) {
    if (status == 401 || status == 403) out.authRejected = true;
    Serial.printf("LAN heartbeat HTTP=%d (%s)\n",
                  status, HTTPClient::errorToString(status).c_str());
    if (status < 0) logTlsDiagnostics("https-heartbeat", 5443, secure, status);
    http.end();
    secure.stop();
    BleScaleAdapter::setTlsBusy(false);
    return false;
  }
  const String respBody = http.getString();
  http.end();
  secure.stop();
  BleScaleAdapter::setTlsBusy(false);
  JsonDocument doc;
  const auto error = deserializeJson(doc, respBody);
  if (error || doc["deviceId"].as<String>() != DEVICE_ID || !doc["active"].is<bool>() || !doc["active"].as<bool>()) {
    if (!error && doc["active"].is<bool>() && !doc["active"].as<bool>()) out.authRejected = true;
    Serial.println("LAN heartbeat response invalid");
    return false;
  }
  if (!doc["activeSession"].isNull()) {
    if (doc["activeSession"]["status"].as<String>() != "active" ||
        doc["activeSession"]["deviceId"].as<String>() != DEVICE_ID) return false;
    out.activeSession = doc["activeSession"]["id"].as<String>();
    out.activeExamScope = doc["activeSession"]["examScope"].as<String>();
    if (out.activeSession.length() != 36) return false;
  }
  if (!doc["lastEndedSession"].isNull()) {
    const String endedDev = doc["lastEndedSession"]["deviceId"].as<String>();
    const String endedId = doc["lastEndedSession"]["id"].as<String>();
    const String endedStatus = doc["lastEndedSession"]["status"].as<String>();
    if (endedDev == DEVICE_ID && endedId.length() == 36 &&
        (endedStatus == "completed" || endedStatus == "cancelled" || endedStatus == "timed_out")) {
      out.lastEndedSession = endedId;
      out.lastEndedStatus = endedStatus;
    }
  }
  return true;
}

inline bool sendPacket(WiFiClientSecure& c, uint8_t kind, const Mqtt5::Body& b) {
  uint8_t header[5] = {kind};
  const auto n = Mqtt5::encodeLength(b.size, header + 1);
  return n && c.write(header, n + 1) == n + 1 &&
         (!b.size || c.write(b.bytes, b.size) == b.size);
}
inline bool readByte(WiFiClientSecure& c, uint8_t& out, uint32_t start) {
  while (!due(millis(), start, 5000)) {
    if (c.available()) {
      const int v = c.read();
      if (v >= 0) { out = static_cast<uint8_t>(v); return true; }
    }
    if (!c.connected()) return false;
    vTaskDelay(pdMS_TO_TICKS(10));
  }
  return false;
}
inline bool readPacket(WiFiClientSecure& c, uint8_t expected, Mqtt5::Body& body) {
  const uint32_t started = millis();
  uint8_t byte = 0;
  if (!readByte(c, byte, started) || byte != expected) return false;
  size_t length = 0, multiplier = 1;
  for (size_t i = 0; i < 4; ++i) {
    if (!readByte(c, byte, started)) return false;
    length += (byte & 0x7F) * multiplier;
    if (!(byte & 0x80)) {
      if (length > Mqtt5::MaxBody) return false;
      for (size_t k = 0; k < length; ++k)
        if (!readByte(c, body.bytes[k], started)) return false;
      body.size = length;
      return true;
    }
    multiplier *= 128;
  }
  return false;
}

// One clean MQTT TLS connection during an active exam. Exactly one QoS1
// publication is in flight; a packet identifier can be reused only after ACK.
// On an unknown result, close before retrying the identical application payload.
class MqttLink {
 public:
  explicit MqttLink(LanTlsClient& sharedTls) : secure_(sharedTls) {}
  void close() {
    if (open_) secure_.stop();
    open_ = false;
    BleScaleAdapter::setTlsBusy(false);
  }
  void closeIfIdle(uint32_t now) {
    if (open_ && due(now, lastActivity_, MqttIdleMs)) close();
  }
  bool publish(const String& json, uint8_t& reason) {
    if (!ensureConnected()) return false;
    Mqtt5::Body request, response;
    const String target = topic();
    const bool ack = Mqtt5::publishBody(request, target.c_str(), json.c_str()) &&
                     sendPacket(secure_, 0x32, request) &&
                     readPacket(secure_, 0x40, response) &&
                     Mqtt5::puback(response, reason);
    lastActivity_ = millis();
    if (!ack || reason != 0) close();
    return ack;
  }
 private:
  LanTlsClient& secure_;
  bool open_ = false;
  uint32_t lastActivity_ = 0;

  bool ensureConnected() {
    if (open_ && secure_.connected() && !due(millis(), lastActivity_, MqttIdleMs))
      return true;
    close();
    secure_.setCACert(ROOT_CA);
    secure_.setHandshakeTimeout(5);
    const uint32_t started = millis();
    BleScaleAdapter::setTlsBusy(true);
    if (!secure_.connect(SERVER_HOST, 8883, 5000)) {
      Serial.println("MQTT TLS connect failed");
      logTlsDiagnostics("mqtt-tls", 8883, secure_, 0);
      secure_.stop();
      BleScaleAdapter::setTlsBusy(false);
      return false;
    }
    Mqtt5::Body request, response;
    uint8_t connReason = 0xFF;
    if (!Mqtt5::connectBody(request, DEVICE_ID, DEVICE_KEY) ||
        !sendPacket(secure_, 0x10, request) ||
        !readPacket(secure_, 0x20, response) ||
        !Mqtt5::connack(response, connReason) || connReason != 0) {
      Serial.printf("MQTT CONNACK unavailable/rejected: 0x%02X\n", connReason);
      secure_.stop();
      BleScaleAdapter::setTlsBusy(false);
      return false;
    }
    open_ = true;
    lastActivity_ = millis();
    Serial.printf("MQTT connected tlsMs=%lu\n", (unsigned long)(lastActivity_ - started));
    return true;
  }
};

inline String makePayload(const Sample& s, const String& session, const String& id) {
  JsonDocument doc;
  doc["deviceId"] = DEVICE_ID;
  doc["sessionId"] = session;
  doc["measurementId"] = id;
  doc["objectDetected"] = s.objectDetected;
  // HW-511 is an independent auxiliary proximity detector; never suppress validated MLX90614 readings.
  if (s.hasSurface) doc["temperatureC"] = s.surface;
  else doc["temperatureC"] = nullptr;
  // MAX30100 heart rate and SpO2 are validated and reported independently; never fabricate missing values.
  if (s.hasHeartRate) doc["heartRateBpm"] = static_cast<int>(lroundf(s.bpm));
  else doc["heartRateBpm"] = nullptr;
  if (s.hasSpO2) doc["spo2Percent"] = s.spo2;
  else doc["spo2Percent"] = nullptr;
  // HC-SR04 positioning assistance only (complementary to HW-511; never a clinical vital sign).
  if (s.hasDistance && s.distanceMm >= 20 && s.distanceMm <= 4000) {
    doc["distanceMm"] = s.distanceMm;
    doc["positioningStatus"] = SensorQuality::positioningStatusName(s.positioningStatus);
  } else if (s.positioningStatus == SensorQuality::PositioningStatus::NoTarget ||
             s.positioningStatus == SensorQuality::PositioningStatus::Unstable ||
             s.positioningStatus == SensorQuality::PositioningStatus::SensorFault) {
    doc["positioningStatus"] = SensorQuality::positioningStatusName(s.positioningStatus);
  }
  // Kilograms ONLY across Yaraani; never transmit pounds.
  if (s.hasWeight && BleScale::plausibleWeight(s.weightKg)) {
    doc["weightKg"] = roundf(s.weightKg * 100.0f) / 100.0f;
    doc["weightStable"] = s.weightStable;
    doc["weightSource"] = BleScale::protocolName(s.scaleProtocol);
    if (s.weightStable && s.weightCycleId > 0) {
      doc["measurementCycleId"] = String("gen-") + String(s.generation) + "-c" + String(s.weightCycleId);
    }
  }
  // Optional verified body composition fields ONLY when atomically bound to a confirmed stable
  // measurement from a verified standard body-composition protocol (e.g. 0x181B).
  if (s.hasWeight && s.weightStable && s.hasVerifiedBodyComp &&
      BleScale::isVerifiedBodyCompProtocol(s.bodyCompProtocol) && s.bodyComp.hasAny()) {
    JsonObject bc = doc["bodyComposition"].to<JsonObject>();
    bc["source"] = BleScale::protocolName(s.bodyCompProtocol);
    if (s.weightCycleId > 0) {
      bc["measurementCycleId"] = String("gen-") + String(s.generation) + "-c" + String(s.weightCycleId);
    }
    if (s.bodyComp.hasBodyFatPercent) bc["bodyFatPercent"] = roundf(s.bodyComp.bodyFatPercent * 10.0f) / 10.0f;
    if (s.bodyComp.hasMusclePercent) bc["musclePercent"] = roundf(s.bodyComp.musclePercent * 10.0f) / 10.0f;
    if (s.bodyComp.hasMuscleMassKg) bc["muscleMassKg"] = roundf(s.bodyComp.muscleMassKg * 100.0f) / 100.0f;
    if (s.bodyComp.hasBodyWaterMassKg) bc["bodyWaterMassKg"] = roundf(s.bodyComp.bodyWaterMassKg * 100.0f) / 100.0f;
    if (s.bodyComp.hasFatFreeMassKg) bc["fatFreeMassKg"] = roundf(s.bodyComp.fatFreeMassKg * 100.0f) / 100.0f;
    if (s.bodyComp.hasBasalMetabolicRateKcal) bc["basalMetabolicRateKcal"] = static_cast<int>(lroundf(s.bodyComp.basalMetabolicRateKcal));
    if (s.bodyComp.hasImpedanceOhm) bc["impedanceOhm"] = roundf(s.bodyComp.impedanceOhm * 10.0f) / 10.0f;
  }
  String json;
  serializeJson(doc, json);
  return json;
}

inline String makeStableWeightPayload(const BleScale::StableDeliveryItem& w,
                                      const String& session,
                                      const String& id) {
  JsonDocument doc;
  doc["deviceId"] = DEVICE_ID;
  doc["sessionId"] = session;
  doc["measurementId"] = id;
  doc["weightKg"] = roundf(w.weightKg * 100.0f) / 100.0f;
  doc["weightStable"] = true;
  doc["weightSource"] = BleScale::protocolName(w.protocol);
  if (w.cycleId > 0) {
    doc["measurementCycleId"] = String("gen-") + String(w.generation) + "-c" + String(w.cycleId);
  }
  if (w.hasVerifiedBodyComp && BleScale::isVerifiedBodyCompProtocol(w.bodyCompProtocol) && w.bodyComp.hasAny()) {
    JsonObject bc = doc["bodyComposition"].to<JsonObject>();
    bc["source"] = BleScale::protocolName(w.bodyCompProtocol);
    if (w.cycleId > 0) {
      bc["measurementCycleId"] = String("gen-") + String(w.generation) + "-c" + String(w.cycleId);
    }
    if (w.bodyComp.hasBodyFatPercent) bc["bodyFatPercent"] = roundf(w.bodyComp.bodyFatPercent * 10.0f) / 10.0f;
    if (w.bodyComp.hasMusclePercent) bc["musclePercent"] = roundf(w.bodyComp.musclePercent * 10.0f) / 10.0f;
    if (w.bodyComp.hasMuscleMassKg) bc["muscleMassKg"] = roundf(w.bodyComp.muscleMassKg * 100.0f) / 100.0f;
    if (w.bodyComp.hasBodyWaterMassKg) bc["bodyWaterMassKg"] = roundf(w.bodyComp.bodyWaterMassKg * 100.0f) / 100.0f;
    if (w.bodyComp.hasFatFreeMassKg) bc["fatFreeMassKg"] = roundf(w.bodyComp.fatFreeMassKg * 100.0f) / 100.0f;
    if (w.bodyComp.hasBasalMetabolicRateKcal) bc["basalMetabolicRateKcal"] = static_cast<int>(lroundf(w.bodyComp.basalMetabolicRateKcal));
    if (w.bodyComp.hasImpedanceOhm) bc["impedanceOhm"] = roundf(w.bodyComp.impedanceOhm * 10.0f) / 10.0f;
  }
  String json;
  serializeJson(doc, json);
  return json;
}

inline void worker(void*) {
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  char bootId[33];
  snprintf(bootId, sizeof(bootId), "%08lx%08lx%08lx%08lx",
    (unsigned long)esp_random(), (unsigned long)esp_random(),
    (unsigned long)esp_random(), (unsigned long)esp_random());
  uint32_t sequence = 0, observedAt = 0, pendingAt = 0, ntpRequestedAt = 0;
  uint32_t heartbeatAt = 0, publishAt = 0;
  const uint32_t workerStartedAt = millis();
  bool heartbeatAttempted = false, sessionKnown = false, publishAttempted = false;
  bool everConnected = false;
  // Single shared TLS client across HTTPS heartbeat and MQTT TLS so ESP32 Classic NEVER holds
  // two simultaneous mbedTLS contexts (~84 KB) or two parsed CA certs (~7 KB) alongside BLE.
  LanTlsClient sharedTls;
  MqttLink mqtt(sharedTls);
  Indicators::SessionEventTracker sessionTracker;
  BleScale::StableDeliveryBuffer stableDelivery;
  bool pendingIsStableWeight = false;
  uint32_t pendingStableGen = 0;
  uint32_t pendingStableEmitSeq = 0;
  bool timeStarted = false;
  bool tlsBannerPrinted = false;
  bool lastReportedScaleConnected = false;
  bool lastReportedSelectionRequired = false;
  BleScale::ScaleLifecycleState lastReportedScaleState = BleScale::ScaleLifecycleState::Disconnected;
  uint8_t lastReportedProximityState = static_cast<uint8_t>(SensorQuality::PositioningStatus::Unknown);
  uint8_t consecutiveHbFailures = 0;
  constexpr uint8_t kMaxTransientHbFailures = 2;
  constexpr uint32_t kTransientRetryMs = 1500;
  constexpr uint32_t kMinorScaleStateMinHbMs = 3500;
  constexpr uint32_t kMaxBleSetupDeferMs = 2500;
  String session, activeScope, pending, pendingId;
  auto sleepWithBleService = [](uint32_t totalMs) {
    for (uint32_t waited = 0; waited < totalMs; waited += 200) {
      BleScaleAdapter::service(millis());
      vTaskDelay(pdMS_TO_TICKS(200));
    }
  };
  for (;;) {
    BleScaleAdapter::service(millis());
    if (WiFi.status() != WL_CONNECTED) {
      timeStarted = false;
      sessionKnown = false;
      heartbeatAttempted = false;
      examActiveState.store(false);
      tempExamActiveState.store(false);
      const Indicators::NetworkState st =
          (everConnected || due(millis(), workerStartedAt, StartupGraceMs))
              ? Indicators::NetworkState::ConnectionLost
              : Indicators::NetworkState::Starting;
      linkState.store(static_cast<uint8_t>(st));
      mqtt.close();
      Serial.println("LAN waiting for Wi-Fi");
      sleepWithBleService(5000);
      continue;
    }
    const uint32_t loopNow = millis();
    if (!timeStarted || (time(nullptr) < MinValidEpochUtc && due(loopNow, ntpRequestedAt, NtpRetryMs))) {
      // Only clock synchronization uses external NTP; measurements stay on LAN.
      configTime(0, 0, NTP_SERVER, "time.google.com", "time.cloudflare.com");
      timeStarted = true;
      ntpRequestedAt = loopNow;
    }
    if (time(nullptr) < MinValidEpochUtc) {
      sessionKnown = false;
      heartbeatAttempted = false;
      examActiveState.store(false);
      tempExamActiveState.store(false);
      const Indicators::NetworkState st =
          (everConnected || due(loopNow, workerStartedAt, StartupGraceMs))
              ? Indicators::NetworkState::ConnectionLost
              : Indicators::NetworkState::Starting;
      linkState.store(static_cast<uint8_t>(st));
      mqtt.close();
      char utcBuf[32]{};
      time_t epochNow = 0;
      formatUtcNow(utcBuf, sizeof(utcBuf), epochNow);
      Serial.printf("LAN waiting for UTC clock (NTP) currentUtc=%s epoch=%ld\n",
                    utcBuf, static_cast<long>(epochNow));
      sleepWithBleService(5000);
      continue;
    }
    if (!tlsBannerPrinted) {
      char utcBuf[32]{};
      time_t epochNow = 0;
      formatUtcNow(utcBuf, sizeof(utcBuf), epochNow);
      uint8_t ipTmp[4]{};
      const bool isIpv4 = TlsVerify::parseIpv4(SERVER_HOST, ipTmp);
      char caFp[96]{};
      computeCaSha256(caFp, sizeof(caFp));
      Serial.printf("LAN TLS config utc=%s (epoch=%ld) host=%s https=5443 mqtt=8883 mode=%s caSha256=%s\n",
                    utcBuf, static_cast<long>(epochNow), SERVER_HOST,
                    isIpv4 ? "ipv4-san" : "dns", caFp);
      tlsBannerPrinted = true;
    }
    mqtt.closeIfIdle(millis());
    const uint32_t hbNow = millis();
    const auto curScaleSnap = BleScaleAdapter::snapshot();
    const bool majorScaleChanged =
        (curScaleSnap.connected != lastReportedScaleConnected) ||
        (curScaleSnap.selectionRequired != lastReportedSelectionRequired) ||
        (curScaleSnap.lifecycleState == BleScale::ScaleLifecycleState::StableMeasurement &&
         lastReportedScaleState != BleScale::ScaleLifecycleState::StableMeasurement);
    const bool minorScaleChanged = (curScaleSnap.lifecycleState != lastReportedScaleState);
    const uint8_t curProximityState = diagProximityState.load();
    const bool idleProximityChanged =
        (!sessionKnown || session.length() == 0) &&
        curProximityState != lastReportedProximityState &&
        (curProximityState == static_cast<uint8_t>(SensorQuality::PositioningStatus::TargetDetected) ||
         curProximityState == static_cast<uint8_t>(SensorQuality::PositioningStatus::Approaching) ||
         curProximityState == static_cast<uint8_t>(SensorQuality::PositioningStatus::InRange) ||
         curProximityState == static_cast<uint8_t>(SensorQuality::PositioningStatus::NoTarget) ||
         curProximityState == static_cast<uint8_t>(SensorQuality::PositioningStatus::SensorFault));
    const bool retryPending = (consecutiveHbFailures > 0 && due(hbNow, heartbeatAt, kTransientRetryMs));
    const uint32_t effectiveHeartbeatMs =
        (sessionKnown && session.length() > 0) ? ActiveExamHeartbeatMs : HeartbeatMs;
    const bool periodicDue = due(hbNow, heartbeatAt, effectiveHeartbeatMs);
    const bool rawHeartbeatDue =
        !heartbeatAttempted ||
        retryPending ||
        periodicDue ||
        (majorScaleChanged && due(hbNow, heartbeatAt, ScaleStateEventMinHeartbeatMs)) ||
        (minorScaleChanged && !(sessionKnown && session.length() > 0 && curScaleSnap.connected) && due(hbNow, heartbeatAt, kMinorScaleStateMinHbMs)) ||
        (idleProximityChanged && due(hbNow, heartbeatAt, kMinorScaleStateMinHbMs));
    // Avoid colliding a full RSA-2048 TLS handshake with active BLE GATT open/discovery/CCCD setup
    // on the shared 2.4 GHz radio + DRAM, bounded so heartbeats are never starved.
    if (curScaleSnap.isMidConnectionSetup) {
      mqtt.close();
    }
    const bool deferForBleSetup =
        curScaleSnap.isMidConnectionSetup &&
        heartbeatAttempted &&
        !due(hbNow, heartbeatAt, effectiveHeartbeatMs + kMaxBleSetupDeferMs);
    const bool deferForActiveScaleMeasure =
        sessionKnown && session.length() > 0 &&
        curScaleSnap.connected &&
        !majorScaleChanged &&
        (curScaleSnap.lifecycleState == BleScale::ScaleLifecycleState::Measuring ||
         curScaleSnap.lifecycleState == BleScale::ScaleLifecycleState::StableMeasurement) &&
        !due(hbNow, heartbeatAt, ActiveExamHeartbeatMs * 2);
    const bool deferForPendingStableWeight =
        sessionKnown && session.length() > 0 &&
        (pendingIsStableWeight || stableDelivery.hasPending()) &&
        !due(hbNow, heartbeatAt, ActiveExamHeartbeatMs * 2);
    if (rawHeartbeatDue && !deferForBleSetup && !deferForActiveScaleMeasure && !deferForPendingStableWeight) {
      // Strictly release persistent MQTT TLS RAM (~42 KB) before opening HTTPS heartbeat TLS!
      mqtt.close();
      heartbeatAttempted = true;
      heartbeatAt = hbNow;
      HeartbeatResult hb;
      sessionKnown = heartbeat(sharedTls, hb);
      if (sessionKnown) {
        consecutiveHbFailures = 0;
        lastReportedScaleConnected = curScaleSnap.connected;
        lastReportedSelectionRequired = curScaleSnap.selectionRequired;
        lastReportedScaleState = curScaleSnap.lifecycleState;
        lastReportedProximityState = curProximityState;
      }
      if (!sessionKnown) {
        if (consecutiveHbFailures < 255) consecutiveHbFailures++;
        const bool transientSoftFail =
            !hb.authRejected &&
            everConnected &&
            WiFi.status() == WL_CONNECTED &&
            consecutiveHbFailures < kMaxTransientHbFailures;
        if (transientSoftFail) {
          // Single transient radio-coexistence drop: keep link indicator steady (no false buzzer),
          // withhold new MQTT publications until next heartbeat succeeds (~1.5s retry).
          Serial.printf("LAN heartbeat transient failure %u/%u; retrying in %lu ms\n",
                        static_cast<unsigned>(consecutiveHbFailures),
                        static_cast<unsigned>(kMaxTransientHbFailures),
                        static_cast<unsigned long>(kTransientRetryMs));
        } else {
          // Confirmed link loss or auth revocation: fail closed immediately.
          examActiveState.store(false);
          tempExamActiveState.store(false);
          linkState.store(static_cast<uint8_t>(Indicators::NetworkState::ConnectionLost));
          mqtt.close();
          if (!hb.authRejected &&
              WiFi.status() == WL_CONNECTED &&
              session.length() == 0 &&
              consecutiveHbFailures >= 4 &&
              ESP.getMaxAllocHeap() < 20000) {
            Serial.printf("LAN heap fragmented (freeHeap=%u maxAlloc=%u); performing safe idle self-recovery restart\n",
                          ESP.getFreeHeap(), ESP.getMaxAllocHeap());
            Serial.flush();
            vTaskDelay(pdMS_TO_TICKS(200));
            ESP.restart();
          }
        }
      } else {
        everConnected = true;
        linkState.store(static_cast<uint8_t>(Indicators::NetworkState::Connected));
        const String& current = hb.activeSession;
        const bool confirmedCompleted = sessionTracker.observeHeartbeat(
            current.c_str(), hb.lastEndedSession.c_str(), hb.lastEndedStatus.c_str());
        if (confirmedCompleted) {
          completedExamSeq.fetch_add(1);
          Serial.printf("LAN exam completed confirmed id=%s\n", hb.lastEndedSession.c_str());
        } else if (session.length() && session != current) {
          Serial.printf("LAN exam ended status=%s (completion alert suppressed)\n",
                        hb.lastEndedStatus.length() ? hb.lastEndedStatus.c_str() : "unknown");
        }
        if (session != current) {
          if (pending.length()) Serial.println("MQTT pending dropped: exam changed");
          mqtt.close();
          pending = "";
          pendingId = "";
          pendingIsStableWeight = false;
          pendingStableGen = 0;
          pendingStableEmitSeq = 0;
          observedAt = millis();
          session = current;
          activeScope = hb.activeExamScope;
          ++sampleGeneration; // require acquisition window reset for the new exam
          stableDelivery.onExamChanged(sampleGeneration.load());
          BleScaleAdapter::setExamContext(sampleGeneration.load(), session.length() > 0, activeScope == "weight" || activeScope == "full");
          publishAttempted = false;
        } else {
          activeScope = hb.activeExamScope;
          BleScaleAdapter::setExamContext(sampleGeneration.load(), session.length() > 0, activeScope == "weight" || activeScope == "full");
        }
        examActiveState.store(session.length() > 0);
        tempExamActiveState.store(session.length() > 0 && (activeScope == "temperature" || activeScope == "full"));
        const auto hbScale = BleScaleAdapter::snapshot();
        Serial.printf("LAN heartbeat OK; exam=%s scope=%s scale=%s(%s) freeHeap=%u maxAlloc=%u\n",
                      session.length() ? "active" : "none",
                      activeScope.length() ? activeScope.c_str() : "none",
                      hbScale.connected ? "connected" : "disconnected",
                      BleScale::lifecycleStateName(hbScale.lifecycleState),
                      ESP.getFreeHeap(),
                      ESP.getMaxAllocHeap());
      }
    }
    if (sessionKnown && session.length()) {
      // Stage any newly confirmed stable BLE scale reading directly from BleScaleAdapter so it is
      // NEVER overwritten or dropped by 1 Hz regular sensor xQueueOverwrite(samples) updates.
      const uint32_t nowStage = millis();
      const auto scaleSnap = BleScaleAdapter::snapshot();
      if (scaleSnap.examActive && scaleSnap.hasStableWeight && scaleSnap.generation == generation()) {
        stableDelivery.stage(
            scaleSnap.generation,
            scaleSnap.stableEmitSequence,
            scaleSnap.stableCycleId,
            scaleSnap.stableCapturedAtMs,
            scaleSnap.stableWeightKg,
            scaleSnap.protocol,
            scaleSnap.hasVerifiedBodyComp,
            scaleSnap.bodyCompProtocol,
            scaleSnap.bodyComp,
            nowStage,
            StableWeightDeliveryMaxMs,
            sequence);
      }

      if (!curScaleSnap.isMidConnectionSetup &&
          (!publishAttempted || due(millis(), publishAt, PublishMs) ||
           (!pending.length() && stableDelivery.hasPending()))) {
        // Bounded live retry: stable weight uses StableWeightDeliveryMaxMs, live telemetry uses PendingMaxMs.
        const uint32_t activePendingMaxMs = pendingIsStableWeight ? StableWeightDeliveryMaxMs : PendingMaxMs;
        if (pending.length() && due(millis(), pendingAt, activePendingMaxMs)) {
          Serial.println("MQTT pending expired; acceptance unknown");
          pending = "";
          pendingIsStableWeight = false;
        }
        if (!pending.length()) {
          // Prioritize unacked confirmed stable weight ahead of regular 1 Hz samples (reusing exact measurementId).
          BleScale::StableDeliveryItem stableItem{};
          if (stableDelivery.peekReady(millis(), StableWeightDeliveryMaxMs, stableItem)) {
            pendingId = String(bootId) + "-" + String(stableItem.measurementSeqId);
            pending = makeStableWeightPayload(stableItem, session, pendingId);
            pendingAt = stableItem.capturedAtMs;
            pendingIsStableWeight = true;
            pendingStableGen = stableItem.generation;
            pendingStableEmitSeq = stableItem.emitSeq;
          } else {
            Sample sample;
            if (xQueuePeek(samples, &sample, 0) == pdTRUE &&
                sample.generation == generation() &&
                !due(millis(), sample.capturedAt, FreshSampleMs) &&
                int32_t(sample.capturedAt - observedAt) >= 0) {
              pendingId = String(bootId) + "-" + String(++sequence);
              pending = makePayload(sample, session, pendingId);
              pendingAt = sample.capturedAt;
              observedAt = sample.capturedAt + 1;
              pendingIsStableWeight = false;
            }
          }
        }
        if (pending.length()) {
          publishAttempted = true;
          publishAt = millis();
          uint8_t reason = 0xFF;
          if (mqtt.publish(pending, reason)) {
            if (reason == 0) {
              if (pendingIsStableWeight) {
                stableDelivery.onMqttAccepted(pendingStableGen, pendingStableEmitSeq);
              }
              Serial.printf("MQTT accepted id=%s ageMs=%lu ackMs=%lu%s\n",
                            pendingId.c_str(), (unsigned long)(millis() - pendingAt),
                            (unsigned long)(millis() - publishAt),
                            pendingIsStableWeight ? " [stable-weight]" : "");
            } else {
              if (pendingIsStableWeight) {
                stableDelivery.onMqttRejected(pendingStableGen, pendingStableEmitSeq);
              }
              Serial.printf("MQTT non-success PUBACK=0x%02X id=%s\n", reason, pendingId.c_str());
              // Reconfirm authorization/session before another submission.
              sessionKnown = false;
              heartbeatAttempted = false;
            }
            pending = "";
            pendingIsStableWeight = false;
          } else {
            Serial.println("MQTT delivery unknown; retry identical payload if still fresh");
          }
        }
      }
    }
    vTaskDelay(pdMS_TO_TICKS(25));
  }
}

inline void begin() {
  samples = xQueueCreate(1, sizeof(Sample));
  if (!samples) { Serial.println("LAN queue allocation failed"); return; }
  if (xTaskCreatePinnedToCore(worker, "medicare-lan", 12288, nullptr, 1, nullptr, 0) != pdPASS)
    Serial.println("LAN task creation failed");
}
}
