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

// 40 ms audio frame @ 8000 Hz = 320 int16 samples (640 B); @ 16000 Hz = 640 samples (1280 B).
#ifndef YARAANI_AUDIO_SAMPLE_RATE
#define YARAANI_AUDIO_SAMPLE_RATE 8000
#endif
constexpr size_t MaxFrameSamples = (YARAANI_AUDIO_SAMPLE_RATE > 8000) ? 640 : 320;
constexpr size_t UplinkQueueDepth = (YARAANI_AUDIO_SAMPLE_RATE > 8000) ? 16 : 24;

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
  uint32_t playedSamples;
  bool playbackCompleted;
  int16_t samples[MaxFrameSamples];
};

constexpr uint32_t HeartbeatMs = 10000; // Server online window is 30 s; deferred during active audio!
constexpr uint32_t NtpRetryMs = 60000;
constexpr uint32_t WsPingIntervalMs = 15000;
constexpr time_t MinValidEpochUtc = 1700000000;

static QueueHandle_t uplinkQueue = nullptr;
// 32 KB wait-free SPSC signed 8-bit normalized PCM ring buffer (~4.09 s @ 8 kHz, ~2.04 s @ 16 kHz).
// Producer: Core 0 WebSocket receiver. Consumer: Core 1 32 kHz hardware timer DAC ISR. Zero heap churn!
static AudioDsp::SpscInt8RingBuffer<32768> pcmRing;
static std::atomic<bool> wsConnected{false};
static std::atomic<bool> serverMicSuspended{true};
static std::atomic<bool> serverDeviceMicAllowed{false};
static std::atomic<bool> micSpeechActive{false};
static std::atomic<bool> playbackActiveFlag{false};
static std::atomic<bool> playbackStreamEnded{true};
static std::atomic<bool> playbackAbortRequested{false};
static std::atomic<uint32_t> activeTurnId{0};
static std::atomic<uint32_t> configuredSampleRate{8000};
static std::atomic<uint32_t> configuredPlaybackRate{16000};
static std::atomic<uint32_t> activeStreamPlaybackRate{16000};
static std::atomic<bool> helloResyncPending{false};
static std::atomic<bool> conditioningVerifiedFlag{false};
static std::atomic<uint32_t> uplinkPcmSentCount{0};
static std::atomic<uint32_t> uplinkDroppedCount{0};
static std::atomic<bool> workerPaused{false};

inline bool isWsConnected() { return wsConnected.load(std::memory_order_relaxed); }
inline bool isServerMicSuspended() { return !isWsConnected() || !serverDeviceMicAllowed.load(std::memory_order_relaxed) || serverMicSuspended.load(std::memory_order_relaxed); }
inline bool isPlaybackActive() { return playbackActiveFlag.load(std::memory_order_acquire); }
inline bool isPlaybackStreamEnded() { return playbackStreamEnded.load(std::memory_order_acquire); }
inline bool isPlaybackAbortRequested() { return playbackAbortRequested.load(std::memory_order_acquire); }
inline uint32_t currentTurnId() { return activeTurnId.load(std::memory_order_acquire); }
inline uint32_t currentPlaybackRateHz() { return activeStreamPlaybackRate.load(std::memory_order_acquire); }
inline uint32_t configuredPlaybackRateHz() { return configuredPlaybackRate.load(std::memory_order_acquire); }
inline void setPlaybackRateHz(uint32_t rateHz) {
  if (rateHz != 8000 && rateHz != 12000 && rateHz != 16000) return;
  configuredPlaybackRate.store(rateHz, std::memory_order_release);
  activeStreamPlaybackRate.store(rateHz, std::memory_order_release);
  helloResyncPending.store(true, std::memory_order_release);
}
inline uint32_t uplinkPcmFramesSent() { return uplinkPcmSentCount.load(std::memory_order_relaxed); }
inline uint32_t uplinkFramesDropped() { return uplinkDroppedCount.load(std::memory_order_relaxed); }
inline void setMicSpeechActive(bool active) { micSpeechActive.store(active, std::memory_order_relaxed); }
inline void setWorkerPaused(bool paused) { workerPaused.store(paused, std::memory_order_release); }

// Wait-free SPSC pop inlined directly into the 32 kHz hardware timer DAC ISR.
inline __attribute__((always_inline)) bool popPlaybackPcmSample(int8_t& outSample) {
  return pcmRing.pop(outSample);
}

inline size_t playbackBufferedSamples() {
  return pcmRing.size();
}

// Called ONLY when DAC timer ISR is stopped (or before playback starts).
inline void clearPlaybackRingStopped() {
  pcmRing.clear();
}

inline void clearPlaybackBuffer() {
  playbackAbortRequested.store(true, std::memory_order_release);
  playbackActiveFlag.store(false, std::memory_order_release);
  playbackStreamEnded.store(true, std::memory_order_release);
}

inline void finishPlaybackTurn(uint32_t finishedTurnId) {
  // Only clear active flag if no newer audio_start has already replaced this turn!
  if (activeTurnId.load(std::memory_order_acquire) == finishedTurnId) {
    pcmRing.clear();
    playbackAbortRequested.store(false, std::memory_order_release);
    playbackActiveFlag.store(false, std::memory_order_release);
    playbackStreamEnded.store(true, std::memory_order_release);
  }
}

inline bool enqueueUplink(const UplinkMessage& msg, uint32_t waitMs = 0) {
  if (!uplinkQueue || !wsConnected.load(std::memory_order_relaxed)) {
    if (msg.kind == MicEventKind::PcmFrame) uplinkDroppedCount.fetch_add(1, std::memory_order_relaxed);
    return false;
  }
  const bool ok = xQueueSend(uplinkQueue, &msg, pdMS_TO_TICKS(waitMs)) == pdTRUE;
  if (!ok) {
    uplinkDroppedCount.fetch_add(1, std::memory_order_relaxed);
  }
  return ok;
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
  body["firmwareVersion"] = "0.16.1-p27b08-audio-led";
  body["micReady"] = serverDeviceMicAllowed.load(std::memory_order_relaxed);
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

inline bool sendHelloFrame(WiFiClientSecure& wsClient) {
  JsonDocument hello;
  hello["type"] = "hello";
  hello["deviceId"] = DEVICE_ID;
  hello["stationId"] = STATION_ID;
  hello["sampleRateHz"] = configuredSampleRate.load(std::memory_order_acquire);
  hello["playbackSampleRateHz"] = configuredPlaybackRate.load(std::memory_order_acquire);
  hello["halfDuplex"] = true;
  hello["audioOutputSafetyMode"] = conditioningVerifiedFlag.load() ? "conditioned" : "bench_limited";
  hello["firmwareVersion"] = "0.16.1-p27b08-audio-led";
  String helloJson;
  serializeJson(hello, helloJson);
  return wsSendText(wsClient, helloJson);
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

  // Send initial hello describing verified uplink rate, playback rate, and LM386 safety mode
  if (!sendHelloFrame(wsClient)) {
    wsClient.stop();
    return false;
  }

  Serial.printf("Audio WSS connected (/ws/device-audio) mic=%uHz play=%uHz safety=%s freeHeap=%u\n",
                (unsigned)configuredSampleRate.load(),
                (unsigned)configuredPlaybackRate.load(),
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
    const uint32_t srvRate = doc["sampleRateHz"] | configuredPlaybackRate.load(std::memory_order_acquire);
    // Wait briefly if previous playback ISR is still finishing ramp-down before resetting ring.
    if (playbackActiveFlag.load(std::memory_order_acquire)) {
      playbackAbortRequested.store(true, std::memory_order_release);
      const uint32_t waitStop = millis();
      while (playbackActiveFlag.load(std::memory_order_acquire) && !due(millis(), waitStop, 300)) {
        vTaskDelay(pdMS_TO_TICKS(5));
      }
    }
    pcmRing.clear();
    if (srvRate == 8000 || srvRate == 12000 || srvRate == 16000) {
      activeStreamPlaybackRate.store(srvRate, std::memory_order_release);
    }
    activeTurnId.store(tid, std::memory_order_release);
    playbackAbortRequested.store(false, std::memory_order_release);
    playbackStreamEnded.store(false, std::memory_order_release);
    playbackActiveFlag.store(true, std::memory_order_release);
  } else if (strcmp(type, "audio_end") == 0) {
    playbackStreamEnded.store(true, std::memory_order_release);
  } else if (strcmp(type, "audio_stop") == 0) {
    clearPlaybackBuffer();
  } else if (strcmp(type, "ready") == 0) {
    const bool suspended = doc["micSuspended"] | false;
    const char* owner = doc["activeAudioOwner"] | "";
    serverDeviceMicAllowed.store((doc["bound"] | false) && strcmp(owner, "physical_device") == 0);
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
  static uint8_t rxBuf[4096];
  static int8_t pcmChunk[2048];

  bool timeStarted = false;
  uint32_t ntpRequestedAt = 0;
  uint32_t heartbeatAt = 0;
  bool heartbeatAttempted = false;
  uint32_t wsRetryAt = 0;
  uint32_t wsBackoffMs = 2000;
  uint32_t lastPingAt = 0;

  for (;;) {
    if (workerPaused.load(std::memory_order_acquire)) {
      vTaskDelay(pdMS_TO_TICKS(25));
      continue;
    }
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

    // Defer blocking TLS heartbeat whenever speaker playback or speech uplink is active so
    // Core 0 NEVER stalls WebSocket audio streaming (server online timeout is 30 s).
    const bool audioBusy = playbackActiveFlag.load(std::memory_order_acquire) ||
                           micSpeechActive.load(std::memory_order_relaxed) ||
                           (uplinkQueue && uxQueueMessagesWaiting(uplinkQueue) > 0);
    if (!audioBusy && (!heartbeatAttempted || due(now, heartbeatAt, HeartbeatMs))) {
      heartbeatAttempted = true;
      heartbeatAt = now;
      sendHeartbeat();
    }

    if (!wsConnected.load() || !wsClient.connected()) {
      const bool wasConnected = wsConnected.exchange(false, std::memory_order_acq_rel);
      if (wasConnected || playbackActiveFlag.load(std::memory_order_acquire)) {
        clearPlaybackBuffer();
      }
      if (wsRetryAt == 0 || due(now, wsRetryAt, wsBackoffMs)) {
        wsRetryAt = now;
        serverDeviceMicAllowed.store(false);
        serverMicSuspended.store(true);
        // Discard queued mic/playback messages belonging to the previous connection.
        xQueueReset(uplinkQueue);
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
        // Server streams little-endian signed normalized PCM16 mono at configuredSampleRate.
        // Store 8-bit signed PCM (256 levels) into the wait-free 32 KB SPSC ring buffer; Core 1's
        // 32 kHz hardware timer ISR performs 4x linear interpolation + Q12 noise shaping strictly
        // clamped to MAX_DAC=16 (bench_limited) for clear speech with zero voltage overshoot!
        const size_t sampleCount = parsed.payloadLen / 2;
        size_t offset = 0;
        while (offset < sampleCount) {
          const size_t batch = (sampleCount - offset) < sizeof(pcmChunk) ? (sampleCount - offset) : sizeof(pcmChunk);
          for (size_t i = 0; i < batch; ++i) {
            const size_t bi = (offset + i) * 2;
            const int16_t s = static_cast<int16_t>(
                static_cast<uint16_t>(rxBuf[bi]) | (static_cast<uint16_t>(rxBuf[bi + 1]) << 8));
            pcmChunk[i] = AudioDsp::quantizePcm16ToInt8(s);
          }
          size_t written = 0;
          const uint32_t waitStart = millis();
          while (written < batch &&
                 playbackActiveFlag.load(std::memory_order_acquire) &&
                 !playbackAbortRequested.load(std::memory_order_acquire) &&
                 !due(millis(), waitStart, 4000)) {
            written += pcmRing.write(pcmChunk + written, batch - written);
            if (written < batch) vTaskDelay(pdMS_TO_TICKS(5));
          }
          offset += batch;
        }
      } else if (parsed.opcode == AudioDsp::WsCodec::OpPing) {
        wsSendFrame(wsClient, AudioDsp::WsCodec::OpPong, rxBuf, parsed.payloadLen);
      } else if (parsed.opcode == AudioDsp::WsCodec::OpClose) {
        wsClient.stop();
        wsConnected.store(false);
        clearPlaybackBuffer();
        break;
      }
    }

    // 2. Live hello resync if playback sample rate was changed on the fly
    if (wsConnected.load() && helloResyncPending.exchange(false, std::memory_order_acq_rel)) {
      if (!sendHelloFrame(wsClient)) {
        wsClient.stop();
        wsConnected.store(false);
      } else {
        Serial.printf("Audio WSS re-negotiated playbackSampleRateHz=%u\n",
                      (unsigned)configuredPlaybackRate.load());
      }
    }

    // 3. Drain queued uplink mic / playback events -> server
    UplinkMessage msg;
    while (wsConnected.load() && xQueueReceive(uplinkQueue, &msg, 0) == pdTRUE) {
      bool ok = true;
      if (msg.kind == MicEventKind::SpeechStart) {
        ok = wsSendText(wsClient, "{\"type\":\"speech_start\"}");
      } else if (msg.kind == MicEventKind::PcmFrame && msg.sampleCount > 0 && msg.sampleCount <= MaxFrameSamples) {
        ok = wsSendFrame(wsClient, AudioDsp::WsCodec::OpBinary,
                         reinterpret_cast<const uint8_t*>(msg.samples), msg.sampleCount * sizeof(int16_t));
        if (ok) uplinkPcmSentCount.fetch_add(1, std::memory_order_relaxed);
      } else if (msg.kind == MicEventKind::SpeechEnd) {
        ok = wsSendText(wsClient, "{\"type\":\"speech_end\"}");
      } else if (msg.kind == MicEventKind::PlaybackStarted) {
        ok = wsSendText(wsClient, String("{\"type\":\"playback_started\",\"turnId\":") + msg.turnId + "}");
      } else if (msg.kind == MicEventKind::PlaybackEnded) {
        ok = wsSendText(wsClient, String("{\"type\":\"playback_ended\",\"turnId\":") + msg.turnId +
                        ",\"completed\":" + (msg.playbackCompleted ? "true" : "false") +
                        ",\"playedSamples\":" + msg.playedSamples + "}");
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

inline void begin(uint32_t sampleRateHz, bool conditioningVerified, uint32_t playbackRateHz = 16000) {
  configuredSampleRate.store(sampleRateHz);
  configuredPlaybackRate.store(playbackRateHz);
  activeStreamPlaybackRate.store(playbackRateHz);
  conditioningVerifiedFlag.store(conditioningVerified);
  uplinkQueue = xQueueCreate(UplinkQueueDepth, sizeof(UplinkMessage));
  if (!uplinkQueue) {
    Serial.println("Audio uplink queue allocation failed");
    return;
  }
  if (xTaskCreatePinnedToCore(worker, "yaraani-audio", 14336, nullptr, 1, nullptr, 0) != pdPASS) {
    Serial.println("Audio LAN task creation failed");
  }
}

}  // namespace AudioLan
