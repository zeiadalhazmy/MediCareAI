#pragma once
#include <Arduino.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <ArduinoJson.h>
#include <time.h>
#include <esp_system.h>
#include <freertos/FreeRTOS.h>
#include <freertos/task.h>
#include <freertos/queue.h>
#include <math.h>
#include "Mqtt5Packet.h"
#include "DeviceSecrets.h"

namespace Lan {
struct Sample {
  uint32_t capturedAt;
  double surface;
  float bpm;
  uint8_t spo2;
  bool hasSurface;
  bool hasPulse;
  bool objectDetected;
};

static QueueHandle_t samples = nullptr;
constexpr uint32_t IntervalMs = 10000;
constexpr uint32_t FreshSampleMs = 3000;
constexpr uint32_t PendingMaxMs = 45000;

inline bool due(uint32_t now, uint32_t before, uint32_t ms) {
  return uint32_t(now - before) >= ms;
}
inline String origin() { return String("https://") + SERVER_HOST + ":5443"; }
inline String topic() { return String("medicare/v1/simulation/devices/") + DEVICE_ID + "/readings"; }
inline void submit(const Sample& s) {
  if (samples) xQueueOverwrite(samples, &s);
}

inline bool heartbeat(String& session) {
  WiFiClientSecure secure;
  secure.setCACert(ROOT_CA);
  secure.setHandshakeTimeout(5);
  HTTPClient http;
  http.setConnectTimeout(5000);
  http.setTimeout(5000);
  http.setReuse(false);
  const String url = origin() + "/api/v1/simulation/devices/" + DEVICE_ID + "/heartbeat";
  if (!http.begin(secure, url)) return false;
  http.addHeader("X-Device-Key", DEVICE_KEY);
  const int status = http.POST("");
  if (status != 200) {
    Serial.printf("LAN heartbeat HTTP=%d\n", status);
    http.end();
    return false;
  }
  JsonDocument doc;
  const auto error = deserializeJson(doc, http.getString());
  http.end();
  if (error || doc["deviceId"].as<String>() != DEVICE_ID || !doc["active"].is<bool>() || !doc["active"].as<bool>()) {
    Serial.println("LAN heartbeat response invalid");
    return false;
  }
  session = "";
  if (!doc["activeSession"].isNull()) {
    if (doc["activeSession"]["status"].as<String>() != "active" ||
        doc["activeSession"]["deviceId"].as<String>() != DEVICE_ID) return false;
    session = doc["activeSession"]["id"].as<String>();
    if (session.length() != 36) return false;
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

// True = received explicit PUBACK; false = delivery unknown or connect failure.
// Non-success reason codes are returned to caller; never silently accepted.
inline bool publish(const String& json, uint8_t& reason) {
  WiFiClientSecure secure;
  secure.setCACert(ROOT_CA);
  secure.setHandshakeTimeout(5);
  if (!secure.connect(SERVER_HOST, 8883, 5000)) {
    Serial.println("MQTT TLS connect failed");
    return false;
  }
  Mqtt5::Body request, response;
  uint8_t connReason = 0xFF;
  if (!Mqtt5::connectBody(request, DEVICE_ID, DEVICE_KEY) ||
      !sendPacket(secure, 0x10, request) ||
      !readPacket(secure, 0x20, response) ||
      !Mqtt5::connack(response, connReason) || connReason != 0) {
    Serial.printf("MQTT CONNACK unavailable/rejected: 0x%02X\n", connReason);
    secure.stop();
    return false;
  }
  request.size = response.size = 0;
  const String target = topic();
  const bool ack = Mqtt5::publishBody(request, target.c_str(), json.c_str()) &&
                   sendPacket(secure, 0x32, request) &&
                   readPacket(secure, 0x40, response) &&
                   Mqtt5::puback(response, reason);
  if (ack) {
    request.size = 0;
    sendPacket(secure, 0xE0, request);
  }
  secure.stop();
  return ack;
}

inline String makePayload(const Sample& s, const String& session, const String& id) {
  JsonDocument doc;
  doc["deviceId"] = DEVICE_ID;
  doc["sessionId"] = session;
  doc["measurementId"] = id;
  doc["objectDetected"] = s.objectDetected;
  // HW-511 is a separate reflective detector, not a medical contact check.
  if (s.hasSurface && s.objectDetected) doc["temperatureC"] = s.surface;
  else doc["temperatureC"] = nullptr;
  if (s.hasPulse) {
    doc["heartRateBpm"] = static_cast<int>(lroundf(s.bpm));
    doc["spo2Percent"] = s.spo2;
  } else {
    doc["heartRateBpm"] = nullptr;
    doc["spo2Percent"] = nullptr;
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
  uint32_t sequence = 0, observedAt = 0, pendingAt = 0;
  bool timeStarted = false;
  String session, pending, pendingId;
  for (;;) {
    if (WiFi.status() != WL_CONNECTED) {
      Serial.println("LAN waiting for Wi-Fi");
      vTaskDelay(pdMS_TO_TICKS(5000));
      continue;
    }
    if (!timeStarted) {
      // Only clock synchronization uses external NTP; measurements stay on LAN.
      configTime(0, 0, NTP_SERVER);
      timeStarted = true;
    }
    if (time(nullptr) < 1700000000) {
      Serial.println("LAN waiting for UTC clock (NTP)");
      vTaskDelay(pdMS_TO_TICKS(5000));
      continue;
    }
    String current;
    if (heartbeat(current)) {
      if (session != current) {
        if (pending.length()) Serial.println("MQTT pending dropped: exam changed");
        pending = "";
        pendingId = "";
        observedAt = millis();
        session = current;
      }
      Serial.printf("LAN heartbeat OK; exam=%s\n", session.length() ? "active" : "none");
      if (session.length()) {
        const uint32_t now = millis();
        if (pending.length() && due(now, pendingAt, PendingMaxMs)) {
          Serial.println("MQTT pending expired; acceptance unknown");
          pending = "";
        }
        if (!pending.length()) {
          Sample s;
          if (xQueuePeek(samples, &s, 0) == pdTRUE &&
              !due(now, s.capturedAt, FreshSampleMs) &&
              int32_t(s.capturedAt - observedAt) >= 0) {
            pendingId = String(bootId) + "-" + String(++sequence);
            pending = makePayload(s, session, pendingId);
            pendingAt = now;
            observedAt = s.capturedAt + 1; // avoid reusing one sample
          }
        }
        if (pending.length()) {
          uint8_t reason = 0xFF;
          if (publish(pending, reason)) {
            if (reason == 0) Serial.printf("MQTT accepted id=%s\n", pendingId.c_str());
            else Serial.printf("MQTT non-success PUBACK=0x%02X id=%s\n", reason, pendingId.c_str());
            pending = "";
          } else {
            Serial.println("MQTT delivery unknown; retry identical payload");
          }
        }
      }
    }
    vTaskDelay(pdMS_TO_TICKS(IntervalMs));
  }
}

inline void begin() {
  samples = xQueueCreate(1, sizeof(Sample));
  if (!samples) { Serial.println("LAN queue allocation failed"); return; }
  if (xTaskCreatePinnedToCore(worker, "medicare-lan", 12288, nullptr, 1, nullptr, 0) != pdPASS)
    Serial.println("LAN task creation failed");
}
}
