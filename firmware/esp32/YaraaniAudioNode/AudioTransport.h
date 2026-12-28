#pragma once
#include <Arduino.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <ArduinoJson.h>
#include <mbedtls/base64.h>
#include <mbedtls/sha1.h>
#include <mbedtls/sha256.h>
#include <mbedtls/x509_crt.h>
#include <esp_system.h>
#include <time.h>
#include <atomic>
#include <freertos/FreeRTOS.h>
#include <freertos/task.h>
#include <freertos/queue.h>
#include "TlsVerify.h"
#include "AudioDsp.h"
#include "AudioSecrets.h"

#ifndef STATION_ID
#define STATION_ID "station-01"
#endif

namespace AudioLan {

static_assert(TlsVerify::BadCertCnMismatch == MBEDTLS_X509_BADCERT_CN_MISMATCH,
              "BadCertCnMismatch constant must match mbedTLS");

// 40 ms audio frame @ 8000 Hz = 320 int16 samples = 640 bytes; @ 16000 Hz = 640 samples = 1280 bytes.
constexpr size_t MaxFrameSamples = 640;

enum class MicEventKind : uint8_t {
  SpeechStart = 1,
  PcmFrame = 2,
  SpeechEnd = 3,
  PlaybackStarted = 4,
  PlaybackEnded = 5
};

struct UplinkMessage {
  MicEventKind kind;
  uint16_t sampleCount;
  uint32_t turnId;
  int16_t samples[MaxFrameSamples];
};

constexpr uint32_t HeartbeatMs = 5000;
constexpr uint32_t NtpRetryMs = 60000;
constexpr uint32_t WsPingIntervalMs = 15000;
constexpr time_t MinValidEpochUtc = 1700000000;

static QueueHandle_t uplinkQueue = nullptr;
static portMUX_TYPE playbackMux = portMUX_INITIALIZER_UNLOCKED;
// 16 KB static DAC playback ring buffer (~2.04 seconds @ 8 kHz, ~1.02 seconds @ 16 kHz), zero heap churn!
static AudioDsp::ByteRingBuffer<16384> dacRing;
static std::atomic<bool> wsConnected{false};
static std::atomic<bool> serverMicSuspended{false};
static std::atomic<bool> playbackActiveFlag{false};
static std::atomic<bool> playbackStreamEnded{true};
static std::atomic<uint32_t> activeTurnId{0};
static std::atomic<uint32_t> configuredSampleRate{8000};
static std::atomic<bool> conditioningVerifiedFlag{false};

inline bool isWsConnected() { return wsConnected.load(); }
inline bool isServerMicSuspended() { return serverMicSuspended.load(); }
inline bool isPlaybackActive() { return playbackActiveFlag.load(); }
inline bool isPlaybackStreamEnded() { return playbackStreamEnded.load(); }
inline uint32_t currentTurnId() { return activeTurnId.load(); }

inline bool popPlaybackSample(uint8_t& outDac) {
  portENTER_CRITICAL(&playbackMux);
  const bool ok = dacRing.pop(outDac);
  portEXIT_CRITICAL(&playbackMux);
  return ok;
}

inline size_t playbackBufferedBytes() {
  portENTER_CRITICAL(&playbackMux);
  const size_t n = dacRing.size();
  portEXIT_CRITICAL(&playbackMux);
  return n;
}

inline void clearPlaybackBuffer() {
  portENTER_CRITICAL(&playbackMux);
  dacRing.clear();
  portEXIT_CRITICAL(&playbackMux);
  playbackActiveFlag.store(false);
  playbackStreamEnded.store(true);
}

inline bool enqueueUplink(const UplinkMessage& msg) {
  if (!uplinkQueue || !wsConnected.load()) return false;
  return xQueueSend(uplinkQueue, &msg, 0) == pdTRUE;
}

inline bool due(uint32_t now, uint32_t before, uint32_t ms) {
  return uint32_t(now - before) >= ms;
}

// Strict TLS client preserving MBEDTLS_SSL_VERIFY_REQUIRED + RFC 5280 IPv4 SAN (NEVER setInsecure!).
class AudioTlsClient : public WiFiClientSecure {
 public:
  struct VerifyState {
    uint8_t expectedIp[4]{};
    bool hasExpectedIp = false;
    bool ipSanMatched = false;
    uint32_t leafFinalFlags = 0;
  };

  int connect(const char* host, uint16_t port) override {
    prepareVerify(host);
    return WiFiClientSecure::connect(host, port);
  }
  int connect(const char* host, uint16_t port, int32_t timeout) override {
    prepareVerify(host);
    return WiFiClientSecure::connect(host, port, timeout);
  }

  const VerifyState& verifyState() const { return _verify; }

 private:
  VerifyState _verify{};

  void prepareVerify(const char* host) {
    _verify = VerifyState{};
    if (host) {
      _verify.hasExpectedIp = TlsVerify::parseIpv4(host, _verify.expectedIp);
    }
    if (sslclient) {
      mbedtls_ssl_set_verify(&sslclient->ssl_ctx, &AudioTlsClient::verifyCallback, &_verify);
    }
  }

  static int verifyCallback(void* data, mbedtls_x509_crt* crt, int depth, uint32_t* flags) {
    auto* st = static_cast<VerifyState*>(data);
    if (!st || !crt || !flags) return 0;
    if (depth > 0) return 0;
    *flags = TlsVerify::applyIpv4SanVerification(
        depth, *flags, crt->raw.p, crt->raw.len,
        st->hasExpectedIp, st->expectedIp, st->ipSanMatched);
    st->leafFinalFlags = *flags;
    return 0;
  }
};

inline bool sendHeartbeat() {
  AudioTlsClient secure;
  secure.setCACert(ROOT_CA);
  secure.setHandshakeTimeout(5);
  HTTPClient http;
  http.setConnectTimeout(5000);
  http.setTimeout(5000);
  http.setReuse(false);
  const String url = String("https://") + SERVER_HOST + ":5443/api/v1/simulation/devices/" + DEVICE_ID + "/heartbeat";
  if (!http.begin(secure, url)) return false;
  http.addHeader("X-Device-Key", DEVICE_KEY);
  http.addHeader("Content-Type", "application/json");
  JsonDocument body;
  body["nodeRole"] = "audio";
  body["stationId"] = STATION_ID;
  body["firmwareVersion"] = "0.14.2-p27b02-audio";
  body["micReady"] = true;
  body["speakerReady"] = true;
  body["audioOutputSafetyMode"] = conditioningVerifiedFlag.load() ? "conditioned" : "bench_limited";
  body["sampleRateHz"] = configuredSampleRate.load();
  body["freeHeapBytes"] = ESP.getFreeHeap();
  String json;
  serializeJson(body, json);
  const int status = http.POST(json);
  http.end();
  if (status != 200) {
    Serial.printf("Audio heartbeat HTTP=%d\n", status);
    return false;
  }
  return true;
}

inline void generateMask(uint8_t mask[4]) {
  const uint32_t r = esp_random();
  mask[0] = static_cast<uint8_t>(r & 0xFFu);
  mask[1] = static_cast<uint8_t>((r >> 8) & 0xFFu);
  mask[2] = static_cast<uint8_t>((r >> 16) & 0xFFu);
  mask[3] = static_cast<uint8_t>((r >> 24) & 0xFFu);
}

inline bool wsSendFrame(WiFiClientSecure& client, uint8_t opcode, const uint8_t* payload, size_t len) {
  static uint8_t txBuf[1500];
  uint8_t mask[4];
  generateMask(mask);
  const size_t total = AudioDsp::WsCodec::encodeClientFrame(opcode, payload, len, mask, txBuf, sizeof(txBuf));
  if (total == 0) return false;
  return client.write(txBuf, total) == total;
}

inline bool wsSendText(WiFiClientSecure& client, const String& text) {
  return wsSendFrame(client, AudioDsp::WsCodec::OpText,
                     reinterpret_cast<const uint8_t*>(text.c_str()), text.length());
}

inline bool connectDeviceAudioWs(AudioTlsClient& wsClient) {
  wsClient.stop();
  wsClient.setCACert(ROOT_CA);
  wsClient.setHandshakeTimeout(5);
  if (!wsClient.connect(SERVER_HOST, 5443, 5000)) {
    Serial.println("Audio WSS TLS connect failed");
    return false;
  }

  uint8_t nonce[16];
  for (size_t i = 0; i < 16; i += 4) {
    const uint32_t r = esp_random();
    memcpy(nonce + i, &r, 4);
  }
  unsigned char keyB64[32]{};
  size_t keyB64Len = 0;
  mbedtls_base64_encode(keyB64, sizeof(keyB64), &keyB64Len, nonce, sizeof(nonce));
  keyB64[keyB64Len] = '\0';

  String req;
  req.reserve(320);
  req += "GET /ws/device-audio HTTP/1.1\r\n";
  req += String("Host: ") + SERVER_HOST + ":5443\r\n";
  req += "Upgrade: websocket\r\n";
  req += "Connection: Upgrade\r\n";
  req += "Sec-WebSocket-Version: 13\r\n";
  req += String("Sec-WebSocket-Key: ") + reinterpret_cast<const char*>(keyB64) + "\r\n";
  req += String("X-Device-Id: ") + DEVICE_ID + "\r\n";
  req += String("X-Device-Key: ") + DEVICE_KEY + "\r\n";
  req += String("X-Station-Id: ") + STATION_ID + "\r\n\r\n";

  if (wsClient.print(req) == 0) {
    wsClient.stop();
    return false;
  }

  const uint32_t started = millis();
  String statusLine;
  while (wsClient.connected() && !due(millis(), started, 5000)) {
    if (wsClient.available()) {
      statusLine = wsClient.readStringUntil('\n');
      break;
    }
    vTaskDelay(pdMS_TO_TICKS(10));
  }
  if (statusLine.indexOf(" 101 ") < 0) {
    Serial.printf("Audio WSS upgrade rejected: %s\n", statusLine.c_str());
    wsClient.stop();
    return false;
  }

  // Drain HTTP response headers
  while (wsClient.connected() && !due(millis(), started, 5000)) {
    if (wsClient.available()) {
      const String line = wsClient.readStringUntil('\n');
      if (line == "\r" || line.length() == 0) break;
    } else {
      vTaskDelay(pdMS_TO_TICKS(5));
    }
  }

  // Send initial hello describing verified audio rate and LM386 safety mode
  JsonDocument hello;
  hello["type"] = "hello";
  hello["deviceId"] = DEVICE_ID;
  hello["stationId"] = STATION_ID;
  hello["sampleRateHz"] = configuredSampleRate.load();
  hello["playbackSampleRateHz"] = configuredSampleRate.load();
  hello["halfDuplex"] = true;
  hello["audioOutputSafetyMode"] = conditioningVerifiedFlag.load() ? "conditioned" : "bench_limited";
  hello["firmwareVersion"] = "0.14.2-p27b02-audio";
  String helloJson;
  serializeJson(hello, helloJson);
  if (!wsSendText(wsClient, helloJson)) {
    wsClient.stop();
    return false;
  }

  Serial.printf("Audio WSS connected (/ws/device-audio) rate=%uHz safety=%s freeHeap=%u\n",
                (unsigned)configuredSampleRate.load(),
                conditioningVerifiedFlag.load() ? "conditioned" : "bench_limited",
                ESP.getFreeHeap());
  return true;
}

inline bool readExact(WiFiClientSecure& c, uint8_t* dst, size_t n, uint32_t timeoutMs) {
  size_t got = 0;
  const uint32_t started = millis();
  while (got < n && !due(millis(), started, timeoutMs)) {
    const int avail = c.available();
    if (avail > 0) {
      const int r = c.read(dst + got, (n - got) < static_cast<size_t>(avail) ? (n - got) : static_cast<size_t>(avail));
      if (r > 0) got += static_cast<size_t>(r);
    } else if (!c.connected()) {
      return false;
    } else {
      vTaskDelay(pdMS_TO_TICKS(2));
    }
  }
  return got == n;
}

inline void handleServerText(const uint8_t* data, size_t len) {
  JsonDocument doc;
  if (deserializeJson(doc, data, len)) return;
  const char* type = doc["type"] | "";
  if (strcmp(type, "suspend_mic") == 0) {
    serverMicSuspended.store(true);
    Serial.printf("Audio WSS: mic suspended (%s)\n", doc["reason"] | "exam_measurement");
  } else if (strcmp(type, "resume_mic") == 0) {
    serverMicSuspended.store(false);
    Serial.println("Audio WSS: mic resumed");
  } else if (strcmp(type, "audio_start") == 0) {
    const uint32_t tid = doc["turnId"] | 0u;
    activeTurnId.store(tid);
    clearPlaybackBuffer();
    playbackStreamEnded.store(false);
    playbackActiveFlag.store(true);
  } else if (strcmp(type, "audio_end") == 0) {
    playbackStreamEnded.store(true);
  } else if (strcmp(type, "audio_stop") == 0) {
    clearPlaybackBuffer();
  } else if (strcmp(type, "ready") == 0) {
    const bool suspended = doc["micSuspended"] | false;
    serverMicSuspended.store(suspended);
    Serial.printf("Audio WSS ready: bound=%s audioOwner=%s\n",
                  (doc["bound"] | false) ? "yes" : "no",
                  doc["activeAudioOwner"] | "unknown");
  }
}

inline void worker(void*) {
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);

  AudioTlsClient wsClient;
  AudioDsp::SafeDacMapper dacMapper(conditioningVerifiedFlag.load());
  static uint8_t rxBuf[4096];
  static uint8_t dacChunk[2048];

  bool timeStarted = false;
  uint32_t ntpRequestedAt = 0;
  uint32_t heartbeatAt = 0;
  bool heartbeatAttempted = false;
  uint32_t wsRetryAt = 0;
  uint32_t wsBackoffMs = 2000;
  uint32_t lastPingAt = 0;

  for (;;) {
    if (WiFi.status() != WL_CONNECTED) {
      wsClient.stop();
      wsConnected.store(false);
      clearPlaybackBuffer();
      timeStarted = false;
      heartbeatAttempted = false;
      Serial.println("Audio LAN waiting for Wi-Fi");
      vTaskDelay(pdMS_TO_TICKS(3000));
      continue;
    }

    const uint32_t now = millis();
    if (!timeStarted || (time(nullptr) < MinValidEpochUtc && due(now, ntpRequestedAt, NtpRetryMs))) {
      configTime(0, 0, NTP_SERVER, "time.google.com", "time.cloudflare.com");
      timeStarted = true;
      ntpRequestedAt = now;
    }
    if (time(nullptr) < MinValidEpochUtc) {
      vTaskDelay(pdMS_TO_TICKS(2000));
      continue;
    }

    if (!heartbeatAttempted || due(now, heartbeatAt, HeartbeatMs)) {
      heartbeatAttempted = true;
      heartbeatAt = now;
      sendHeartbeat();
    }

    if (!wsConnected.load() || !wsClient.connected()) {
      wsConnected.store(false);
      if (wsRetryAt == 0 || due(now, wsRetryAt, wsBackoffMs)) {
        wsRetryAt = now;
        if (connectDeviceAudioWs(wsClient)) {
          wsConnected.store(true);
          wsBackoffMs = 2000;
          lastPingAt = now;
        } else {
          wsBackoffMs = wsBackoffMs < 15000 ? (wsBackoffMs * 2) : 15000;
        }
      }
      vTaskDelay(pdMS_TO_TICKS(50));
      continue;
    }

    // 1. Drain incoming WebSocket frames from server (control JSON + progressive PCM16 playback)
    while (wsClient.available() >= 2) {
      uint8_t hdr[8]{};
      if (!readExact(wsClient, hdr, 2, 1000)) { wsClient.stop(); wsConnected.store(false); break; }
      size_t hdrLen = 2;
      const uint8_t len7 = hdr[1] & 0x7Fu;
      if (len7 == 126) {
        if (!readExact(wsClient, hdr + 2, 2, 1000)) { wsClient.stop(); wsConnected.store(false); break; }
        hdrLen = 4;
      }
      const bool masked = (hdr[1] & 0x80u) != 0;
      if (masked) {
        if (!readExact(wsClient, hdr + hdrLen, 4, 1000)) { wsClient.stop(); wsConnected.store(false); break; }
        hdrLen += 4;
      }
      const auto parsed = AudioDsp::WsCodec::parseServerFrameHeader(hdr, hdrLen, sizeof(rxBuf));
      if (!parsed.valid) {
        wsClient.stop();
        wsConnected.store(false);
        break;
      }
      if (parsed.payloadLen > 0 && !readExact(wsClient, rxBuf, parsed.payloadLen, 2000)) {
        wsClient.stop();
        wsConnected.store(false);
        break;
      }
      if (parsed.masked) {
        for (uint32_t i = 0; i < parsed.payloadLen; ++i) {
          rxBuf[i] ^= parsed.maskKey[i & 3u];
        }
      }

      if (parsed.opcode == AudioDsp::WsCodec::OpText) {
        handleServerText(rxBuf, parsed.payloadLen);
      } else if (parsed.opcode == AudioDsp::WsCodec::OpBinary) {
        // Server streams little-endian signed PCM16 mono at configuredSampleRate.
        // Map immediately through SafeDacMapper (strictly clamped to MAX_DAC=16 in bench mode!)
        // and write into static DAC ring buffer without heap allocation.
        const size_t sampleCount = parsed.payloadLen / 2;
        size_t offset = 0;
        while (offset < sampleCount) {
          const size_t batch = (sampleCount - offset) < sizeof(dacChunk) ? (sampleCount - offset) : sizeof(dacChunk);
          for (size_t i = 0; i < batch; ++i) {
            const size_t bi = (offset + i) * 2;
            const int16_t s = static_cast<int16_t>(
                static_cast<uint16_t>(rxBuf[bi]) | (static_cast<uint16_t>(rxBuf[bi + 1]) << 8));
            dacChunk[i] = dacMapper.mapPcm16(s);
          }
          size_t written = 0;
          const uint32_t waitStart = millis();
          while (written < batch && playbackActiveFlag.load() && !due(millis(), waitStart, 1500)) {
            portENTER_CRITICAL(&playbackMux);
            written += dacRing.write(dacChunk + written, batch - written);
            portEXIT_CRITICAL(&playbackMux);
            if (written < batch) vTaskDelay(pdMS_TO_TICKS(5));
          }
          offset += batch;
        }
      } else if (parsed.opcode == AudioDsp::WsCodec::OpPing) {
        wsSendFrame(wsClient, AudioDsp::WsCodec::OpPong, rxBuf, parsed.payloadLen);
      } else if (parsed.opcode == AudioDsp::WsCodec::OpClose) {
        wsClient.stop();
        wsConnected.store(false);
        break;
      }
    }

    // 2. Drain queued uplink mic / playback events -> server
    UplinkMessage msg;
    while (wsConnected.load() && xQueueReceive(uplinkQueue, &msg, 0) == pdTRUE) {
      bool ok = true;
      if (msg.kind == MicEventKind::SpeechStart) {
        ok = wsSendText(wsClient, "{\"type\":\"speech_start\"}");
      } else if (msg.kind == MicEventKind::PcmFrame && msg.sampleCount > 0 && msg.sampleCount <= MaxFrameSamples) {
        ok = wsSendFrame(wsClient, AudioDsp::WsCodec::OpBinary,
                         reinterpret_cast<const uint8_t*>(msg.samples), msg.sampleCount * sizeof(int16_t));
      } else if (msg.kind == MicEventKind::SpeechEnd) {
        ok = wsSendText(wsClient, "{\"type\":\"speech_end\"}");
      } else if (msg.kind == MicEventKind::PlaybackStarted) {
        ok = wsSendText(wsClient, String("{\"type\":\"playback_started\",\"turnId\":") + msg.turnId + "}");
      } else if (msg.kind == MicEventKind::PlaybackEnded) {
        ok = wsSendText(wsClient, String("{\"type\":\"playback_ended\",\"turnId\":") + msg.turnId + "}");
      }
      if (!ok) {
        wsClient.stop();
        wsConnected.store(false);
        break;
      }
    }

    // 3. Keepalive ping
    if (wsConnected.load() && due(millis(), lastPingAt, WsPingIntervalMs)) {
      lastPingAt = millis();
      if (!wsSendText(wsClient, "{\"type\":\"ping\"}")) {
        wsClient.stop();
        wsConnected.store(false);
      }
    }

    vTaskDelay(pdMS_TO_TICKS(5));
  }
}

inline void begin(uint32_t sampleRateHz, bool conditioningVerified) {
  configuredSampleRate.store(sampleRateHz);
  conditioningVerifiedFlag.store(conditioningVerified);
  uplinkQueue = xQueueCreate(8, sizeof(UplinkMessage));
  if (!uplinkQueue) {
    Serial.println("Audio uplink queue allocation failed");
    return;
  }
  if (xTaskCreatePinnedToCore(worker, "yaraani-audio", 14336, nullptr, 1, nullptr, 0) != pdPASS) {
    Serial.println("Audio LAN task creation failed");
  }
}

}  // namespace AudioLan
