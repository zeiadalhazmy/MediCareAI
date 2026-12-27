#pragma once
#include <Arduino.h>
#include <Preferences.h>
#include <atomic>
#include <string.h>
#include <esp_bt.h>
#include <esp_bt_main.h>
#include <esp_gap_ble_api.h>
#include <esp_gattc_api.h>
#include <esp_gatt_common_api.h>
#include <freertos/FreeRTOS.h>
#include <freertos/portmacro.h>
#include "BleScaleProtocol.h"

// Lightweight, non-blocking raw ESP-IDF BLE GAP + GATTC scale adapter.
//
// Design goals:
// - Uses raw ESP-IDF C BLE APIs (no Kolban C++ BLE wrapper overhead) and releases
//   Classic BT controller memory (ESP_BT_MODE_CLASSIC_BT) to preserve DRAM for Wi-Fi + TLS.
// - Runs entirely on Core 0 Bluedroid event callbacks; loop() on Core 1 only calls
//   lock-free / microsecond snapshot helpers so MAX30100 <120 ms timing is preserved.
// - Never hardcodes a MAC address or vendor name. Binds to the first verified scale
//   providing standard 0x181D/0x2A9D, 0x181B/0x2A9C, or verified IF 0xFFF0/0xFFF1,
//   persists that MAC in NVS for automatic reconnection, and negative-caches non-scale
//   BLE peripherals so it never repeatedly probes unrelated nearby devices.

namespace BleScaleAdapter {

struct Snapshot {
  bool bleInitialized = false;
  bool connected = false;
  bool scanning = false;
  BleScale::ProtocolKind protocol = BleScale::ProtocolKind::Unknown;
  bool supportsWeight = false;
  bool supportsBodyComp = false;
  bool hasLiveWeight = false;
  float liveWeightKg = NAN;
  bool hasStableWeight = false;
  float stableWeightKg = NAN;
  uint32_t stableCapturedAtMs = 0;
  uint32_t liveCapturedAtMs = 0;
  uint32_t stableEmitSequence = 0;
  uint32_t generation = 0;
  BleScale::BodyCompositionReading bodyComp{};
};

namespace detail {

constexpr uint32_t kIdleScanIntervalMs = 15000;
constexpr uint32_t kActiveWeightScanIntervalMs = 5000;
constexpr uint32_t kScanDurationSec = 4;
constexpr uint32_t kConnectTimeoutMs = 8000;
constexpr uint32_t kReconnectBaseBackoffMs = 4000;
constexpr uint32_t kReconnectMaxBackoffMs = 16000;
constexpr size_t kMaxNegativeCache = 12;

struct ServiceRange {
  bool found = false;
  uint16_t startHandle = 0;
  uint16_t endHandle = 0;
};

struct BoundPeer {
  bool valid = false;
  esp_bd_addr_t addr = {};
  esp_ble_addr_type_t addrType = BLE_ADDR_TYPE_PUBLIC;
};

static portMUX_TYPE gMux = portMUX_INITIALIZER_UNLOCKED;
static BleScale::MeasurementTracker gTracker;
static std::atomic<uint32_t> gActiveGeneration{0};
static std::atomic<bool> gWeightExamActive{false};
static std::atomic<bool> gBleReady{false};
static std::atomic<bool> gConnected{false};
static std::atomic<bool> gConnecting{false};
static std::atomic<bool> gScanning{false};
static std::atomic<bool> gSupportsWeight{false};
static std::atomic<bool> gSupportsBodyComp{false};
static std::atomic<uint8_t> gProtocol{static_cast<uint8_t>(BleScale::ProtocolKind::Unknown)};

static esp_gatt_if_t gGattcIf = ESP_GATT_IF_NONE;
static uint16_t gConnId = 0xFFFF;
static bool gHasPendingCandidate = false;
static esp_bd_addr_t gPendingAddr = {};
static esp_ble_addr_type_t gPendingAddrType = BLE_ADDR_TYPE_PUBLIC;
static uint32_t gLastScanStartMs = 0;
static uint32_t gConnectStartedMs = 0;
static uint32_t gLastDisconnectMs = 0;
static uint8_t gConsecutiveFailures = 0;
static bool gScanParamsReady = false;
static bool gPendingSaveBound = false;
static bool gPendingClearBound = false;

static ServiceRange gSvcWeight181D{};
static ServiceRange gSvcBodyComp181B{};
static ServiceRange gSvcIfFFF0{};

static uint16_t gCharWeight2A9D = 0;
static uint16_t gCharBodyComp2A9C = 0;
static uint16_t gCharIfFFF1 = 0;

static BoundPeer gBound{};
static esp_bd_addr_t gNegCache[kMaxNegativeCache] = {};
static size_t gNegCacheCount = 0;
static size_t gNegCacheCursor = 0;

inline bool macEquals(const esp_bd_addr_t a, const esp_bd_addr_t b) {
  return memcmp(a, b, sizeof(esp_bd_addr_t)) == 0;
}

inline void formatMac(const esp_bd_addr_t mac, char out[18]) {
  snprintf(out, 18, "%02X:%02X:%02X:%02X:%02X:%02X",
           mac[0], mac[1], mac[2], mac[3], mac[4], mac[5]);
}

inline bool isInNegativeCache(const esp_bd_addr_t mac) {
  for (size_t i = 0; i < gNegCacheCount; ++i) {
    if (macEquals(gNegCache[i], mac)) return true;
  }
  return false;
}

inline void addToNegativeCache(const esp_bd_addr_t mac) {
  if (isInNegativeCache(mac)) return;
  memcpy(gNegCache[gNegCacheCursor], mac, sizeof(esp_bd_addr_t));
  gNegCacheCursor = (gNegCacheCursor + 1) % kMaxNegativeCache;
  if (gNegCacheCount < kMaxNegativeCache) gNegCacheCount++;
}

inline void loadBoundPeerFromNvs() {
  Preferences prefs;
  if (!prefs.begin("yaraani-scale", true)) return;
  if (prefs.getBytesLength("mac") == sizeof(esp_bd_addr_t)) {
    prefs.getBytes("mac", gBound.addr, sizeof(esp_bd_addr_t));
    gBound.addrType = static_cast<esp_ble_addr_type_t>(prefs.getUChar("type", BLE_ADDR_TYPE_PUBLIC));
    gBound.valid = true;
    char macStr[18];
    formatMac(gBound.addr, macStr);
    Serial.printf("BLE scale: loaded bound peer %s (type=%u)\n", macStr, static_cast<unsigned>(gBound.addrType));
  }
  prefs.end();
}

inline void persistBoundPeerIfPending() {
  if (gPendingClearBound) {
    gPendingClearBound = false;
    Preferences prefs;
    if (prefs.begin("yaraani-scale", false)) {
      prefs.clear();
      prefs.end();
    }
    Serial.println("BLE scale: cleared saved scale binding");
  }
  if (gPendingSaveBound) {
    gPendingSaveBound = false;
    Preferences prefs;
    if (prefs.begin("yaraani-scale", false)) {
      prefs.putBytes("mac", gBound.addr, sizeof(esp_bd_addr_t));
      prefs.putUChar("type", static_cast<uint8_t>(gBound.addrType));
      prefs.end();
      char macStr[18];
      formatMac(gBound.addr, macStr);
      Serial.printf("BLE scale: bound verified peer %s\n", macStr);
    }
  }
}

inline void resetHandles() {
  gSvcWeight181D = ServiceRange{};
  gSvcBodyComp181B = ServiceRange{};
  gSvcIfFFF0 = ServiceRange{};
  gCharWeight2A9D = 0;
  gCharBodyComp2A9C = 0;
  gCharIfFFF1 = 0;
}

inline bool subscribeCharAndCccd(esp_gatt_if_t gattcIf,
                                 uint16_t connId,
                                 const esp_bd_addr_t remoteBda,
                                 uint16_t startHandle,
                                 uint16_t endHandle,
                                 uint16_t charUuid16,
                                 bool preferIndicate,
                                 uint16_t& outCharHandle) {
  outCharHandle = 0;
  esp_bt_uuid_t cUuid{};
  cUuid.len = ESP_UUID_LEN_16;
  cUuid.uuid.uuid16 = charUuid16;

  uint16_t count = 0;
  if (esp_ble_gattc_get_attr_count(gattcIf, connId, ESP_GATT_DB_CHARACTERISTIC,
                                   startHandle, endHandle, 0, &count) != ESP_GATT_OK || count == 0) {
    return false;
  }

  esp_gattc_char_elem_t elem{};
  uint16_t elemCount = 1;
  if (esp_ble_gattc_get_char_by_uuid(gattcIf, connId, startHandle, endHandle,
                                     cUuid, &elem, &elemCount) != ESP_GATT_OK || elemCount == 0) {
    return false;
  }

  const bool canNotify = (elem.properties & ESP_GATT_CHAR_PROP_BIT_NOTIFY) != 0;
  const bool canIndicate = (elem.properties & ESP_GATT_CHAR_PROP_BIT_INDICATE) != 0;
  if (!canNotify && !canIndicate) return false;

  outCharHandle = elem.char_handle;
  esp_ble_gattc_register_for_notify(gattcIf, const_cast<uint8_t*>(remoteBda), outCharHandle);

  // Write CCCD 0x2902 to enable notifications (0x0001) or indications (0x0002).
  esp_bt_uuid_t descrUuid{};
  descrUuid.len = ESP_UUID_LEN_16;
  descrUuid.uuid.uuid16 = BleScale::UuidCccdDescriptor;
  esp_gattc_descr_elem_t descr{};
  uint16_t descrCount = 1;
  if (esp_ble_gattc_get_descr_by_char_handle(gattcIf, connId, outCharHandle,
                                             descrUuid, &descr, &descrCount) == ESP_GATT_OK &&
      descrCount > 0) {
    uint8_t cccdVal[2] = {
        static_cast<uint8_t>((preferIndicate && canIndicate) || !canNotify ? 0x02 : 0x01),
        0x00
    };
    esp_ble_gattc_write_char_descr(gattcIf, connId, descr.handle,
                                   sizeof(cccdVal), cccdVal,
                                   ESP_GATT_WRITE_TYPE_RSP, ESP_GATT_AUTH_REQ_NONE);
  }
  return true;
}

inline uint32_t currentReconnectBackoffMs() {
  // Exponential bounded backoff (4s -> 8s -> 16s cap) to handle intermittent scale wakeups
  // without thrashing Wi-Fi/TLS or starving MAX30100.
  const uint8_t shift = gConsecutiveFailures > 2 ? 2 : gConsecutiveFailures;
  const uint32_t backoff = kReconnectBaseBackoffMs << shift;
  return backoff > kReconnectMaxBackoffMs ? kReconnectMaxBackoffMs : backoff;
}

inline void startScanIfAllowed() {
  if (!gBleReady.load() || !gScanParamsReady || gConnected.load() || gConnecting.load() || gScanning.load()) {
    return;
  }
  const uint32_t now = millis();
  if (gLastDisconnectMs != 0 && static_cast<uint32_t>(now - gLastDisconnectMs) < currentReconnectBackoffMs()) {
    return;
  }
  const uint32_t interval = gWeightExamActive.load() ? kActiveWeightScanIntervalMs : kIdleScanIntervalMs;
  if (gLastScanStartMs != 0 && static_cast<uint32_t>(now - gLastScanStartMs) < interval) {
    return;
  }
  gLastScanStartMs = now;
  gScanning.store(true);
  esp_ble_gap_start_scanning(kScanDurationSec);
}

inline void gapCallback(esp_gap_ble_cb_event_t event, esp_ble_gap_cb_param_t* param) {
  if (!param) return;
  switch (event) {
    case ESP_GAP_BLE_SCAN_PARAM_SET_COMPLETE_EVT:
      gScanParamsReady = (param->scan_param_cmpl.status == ESP_BT_STATUS_SUCCESS);
      break;

    case ESP_GAP_BLE_SCAN_START_COMPLETE_EVT:
      if (param->scan_start_cmpl.status != ESP_BT_STATUS_SUCCESS) {
        gScanning.store(false);
      }
      break;

    case ESP_GAP_BLE_SCAN_RESULT_EVT: {
      const auto& rst = param->scan_rst;
      if (rst.search_evt == ESP_GAP_SEARCH_INQ_CMPL_EVT) {
        gScanning.store(false);
        break;
      }
      if (rst.search_evt != ESP_GAP_SEARCH_INQ_RES_EVT) break;
      if (gConnected.load() || gConnecting.load() || gHasPendingCandidate) break;

      const bool matchesBound = gBound.valid && macEquals(gBound.addr, rst.bda);
      bool shouldConnect = matchesBound;
      if (!shouldConnect && !isInNegativeCache(rst.bda)) {
        const size_t advLen = static_cast<size_t>(rst.adv_data_len) + static_cast<size_t>(rst.scan_rsp_len);
        const auto info = BleScale::parseAdvertisement(rst.ble_adv, advLen);
        shouldConnect = BleScale::isCandidateScaleAdvertisement(info, rst.rssi);
      }
      if (shouldConnect) {
        memcpy(gPendingAddr, rst.bda, sizeof(esp_bd_addr_t));
        gPendingAddrType = rst.ble_addr_type;
        gHasPendingCandidate = true;
        esp_ble_gap_stop_scanning();
      }
      break;
    }

    case ESP_GAP_BLE_SCAN_STOP_COMPLETE_EVT:
      gScanning.store(false);
      if (gHasPendingCandidate && !gConnected.load() && !gConnecting.load() && gGattcIf != ESP_GATT_IF_NONE) {
        gHasPendingCandidate = false;
        gConnecting.store(true);
        gConnectStartedMs = millis();
        char macStr[18];
        formatMac(gPendingAddr, macStr);
        Serial.printf("BLE scale: connecting to candidate %s (freeHeap=%u)\n", macStr, ESP.getFreeHeap());
        const esp_err_t err = esp_ble_gattc_open(gGattcIf, gPendingAddr, gPendingAddrType, true);
        if (err != ESP_OK) {
          gConnecting.store(false);
          gLastDisconnectMs = millis();
          if (gConsecutiveFailures < 6) gConsecutiveFailures++;
        }
      }
      break;

    default:
      break;
  }
}

inline void gattcCallback(esp_gattc_cb_event_t event, esp_gatt_if_t gattcIf, esp_ble_gattc_cb_param_t* param) {
  if (!param) return;
  switch (event) {
    case ESP_GATTC_REG_EVT:
      if (param->reg.status == ESP_GATT_OK) {
        gGattcIf = gattcIf;
        static esp_ble_scan_params_t scanParams = {
            .scan_type = BLE_SCAN_TYPE_ACTIVE,
            .own_addr_type = BLE_ADDR_TYPE_PUBLIC,
            .scan_filter_policy = BLE_SCAN_FILTER_ALLOW_ALL,
            .scan_interval = 0xA0,  // 100 ms (light Wi-Fi coexistence duty cycle)
            .scan_window = 0x30,    // 30 ms (30% duty so Wi-Fi/MQTT TLS stays responsive)
            .scan_duplicate = BLE_SCAN_DUPLICATE_DISABLE
        };
        esp_ble_gap_set_scan_params(&scanParams);
      }
      break;

    case ESP_GATTC_OPEN_EVT:
      gConnecting.store(false);
      if (param->open.status != ESP_GATT_OK) {
        gConnected.store(false);
        gLastDisconnectMs = millis();
        if (gConsecutiveFailures < 6) gConsecutiveFailures++;
        Serial.printf("BLE scale: connect failed status=%d backoffMs=%lu\n",
                      param->open.status, static_cast<unsigned long>(currentReconnectBackoffMs()));
        break;
      }
      gConnId = param->open.conn_id;
      resetHandles();
      esp_ble_gattc_send_mtu_req(gattcIf, gConnId);
      esp_ble_gattc_search_service(gattcIf, gConnId, nullptr);
      break;

    case ESP_GATTC_SEARCH_RES_EVT: {
      const auto& srvc = param->search_res.srvc_id;
      if (srvc.uuid.len == ESP_UUID_LEN_16) {
        const uint16_t u16 = srvc.uuid.uuid.uuid16;
        if (u16 == BleScale::UuidWeightScaleService) {
          gSvcWeight181D.found = true;
          gSvcWeight181D.startHandle = param->search_res.start_handle;
          gSvcWeight181D.endHandle = param->search_res.end_handle;
        } else if (u16 == BleScale::UuidBodyCompService) {
          gSvcBodyComp181B.found = true;
          gSvcBodyComp181B.startHandle = param->search_res.start_handle;
          gSvcBodyComp181B.endHandle = param->search_res.end_handle;
        } else if (u16 == BleScale::UuidIfVendorService) {
          gSvcIfFFF0.found = true;
          gSvcIfFFF0.startHandle = param->search_res.start_handle;
          gSvcIfFFF0.endHandle = param->search_res.end_handle;
        }
      }
      break;
    }

    case ESP_GATTC_SEARCH_CMPL_EVT: {
      if (param->search_cmpl.status != ESP_GATT_OK) {
        esp_ble_gattc_close(gattcIf, gConnId);
        break;
      }

      bool anyWeight = false;
      bool anyBodyComp = false;
      BleScale::ProtocolKind detectedProto = BleScale::ProtocolKind::Unknown;

      if (gSvcWeight181D.found &&
          subscribeCharAndCccd(gattcIf, gConnId, gPendingAddr,
                               gSvcWeight181D.startHandle, gSvcWeight181D.endHandle,
                               BleScale::UuidWeightMeasurementChar, /*preferIndicate=*/true,
                               gCharWeight2A9D)) {
        anyWeight = true;
        detectedProto = BleScale::ProtocolKind::StandardWeight181D;
      }
      if (gSvcBodyComp181B.found &&
          subscribeCharAndCccd(gattcIf, gConnId, gPendingAddr,
                               gSvcBodyComp181B.startHandle, gSvcBodyComp181B.endHandle,
                               BleScale::UuidBodyCompMeasurementChar, /*preferIndicate=*/true,
                               gCharBodyComp2A9C)) {
        anyBodyComp = true;
        if (detectedProto == BleScale::ProtocolKind::Unknown) {
          detectedProto = BleScale::ProtocolKind::StandardBodyComp181B;
        }
      }
      if (gSvcIfFFF0.found &&
          subscribeCharAndCccd(gattcIf, gConnId, gPendingAddr,
                               gSvcIfFFF0.startHandle, gSvcIfFFF0.endHandle,
                               BleScale::UuidIfVendorNotifyChar, /*preferIndicate=*/false,
                               gCharIfFFF1)) {
        anyWeight = true;
        if (detectedProto == BleScale::ProtocolKind::Unknown) {
          detectedProto = BleScale::ProtocolKind::VerifiedIfFff0;
        }
      }

      if (!anyWeight && !anyBodyComp) {
        // Connected device does not expose a verified scale measurement characteristic:
        // cache as non-scale and disconnect immediately without touching binding.
        addToNegativeCache(gPendingAddr);
        Serial.println("BLE scale: peer lacks verified weight characteristic; ignoring");
        esp_ble_gattc_close(gattcIf, gConnId);
        break;
      }

      gConnected.store(true);
      gConsecutiveFailures = 0;
      gSupportsWeight.store(anyWeight);
      gSupportsBodyComp.store(anyBodyComp);
      gProtocol.store(static_cast<uint8_t>(detectedProto));

      if (!gBound.valid || !macEquals(gBound.addr, gPendingAddr)) {
        memcpy(gBound.addr, gPendingAddr, sizeof(esp_bd_addr_t));
        gBound.addrType = gPendingAddrType;
        gBound.valid = true;
        gPendingSaveBound = true;
      }
      Serial.printf("BLE scale: ready protocol=%s weight=%d bodyComp=%d freeHeap=%u\n",
                    BleScale::protocolName(detectedProto),
                    anyWeight ? 1 : 0,
                    anyBodyComp ? 1 : 0,
                    ESP.getFreeHeap());
      break;
    }

    case ESP_GATTC_NOTIFY_EVT: {
      const uint16_t h = param->notify.handle;
      const uint8_t* val = param->notify.value;
      const size_t len = param->notify.value_len;
      BleScale::DecodedFrame decoded{};

      if (h != 0 && h == gCharIfFFF1) {
        decoded = BleScale::decodeIfVendorWeightFrame(val, len);
      } else if (h != 0 && h == gCharWeight2A9D) {
        decoded = BleScale::decodeStandardWeight2A9D(val, len);
      } else if (h != 0 && h == gCharBodyComp2A9C) {
        decoded = BleScale::decodeStandardBodyComp2A9C(val, len);
      }

      if (decoded.valid) {
        const uint32_t nowMs = millis();
        const uint32_t gen = gActiveGeneration.load();
        bool newlyStable = false;
        portENTER_CRITICAL(&gMux);
        gTracker.observe(decoded, nowMs, gen, newlyStable);
        portEXIT_CRITICAL(&gMux);
        if (newlyStable) {
          Serial.printf("BLE scale: stable weight=%.2f kg (%s)\n",
                        decoded.weightKg,
                        BleScale::protocolName(decoded.protocol));
        }
      }
      break;
    }

    case ESP_GATTC_DISCONNECT_EVT:
      gConnected.store(false);
      gConnecting.store(false);
      gConnId = 0xFFFF;
      gLastDisconnectMs = millis();
      resetHandles();
      Serial.printf("BLE scale: disconnected reason=0x%02X freeHeap=%u\n",
                    param->disconnect.reason, ESP.getFreeHeap());
      break;

    default:
      break;
  }
}

}  // namespace detail

inline bool begin() {
  using namespace detail;
  if (gBleReady.load()) return true;

  loadBoundPeerFromNvs();

  // Release Classic BT memory (~35 KB DRAM) so Wi-Fi + mbedTLS + BLE coexist safely.
  esp_bt_controller_mem_release(ESP_BT_MODE_CLASSIC_BT);

  esp_bt_controller_config_t btCfg = BT_CONTROLLER_INIT_CONFIG_DEFAULT();
  if (esp_bt_controller_init(&btCfg) != ESP_OK) {
    Serial.println("BLE scale: controller init failed");
    return false;
  }
  if (esp_bt_controller_enable(ESP_BT_MODE_BLE) != ESP_OK) {
    Serial.println("BLE scale: controller enable failed");
    return false;
  }
  if (esp_bluedroid_init() != ESP_OK || esp_bluedroid_enable() != ESP_OK) {
    Serial.println("BLE scale: bluedroid init/enable failed");
    return false;
  }

  esp_ble_gatt_set_local_mtu(185);
  if (esp_ble_gap_register_callback(gapCallback) != ESP_OK ||
      esp_ble_gattc_register_callback(gattcCallback) != ESP_OK ||
      esp_ble_gattc_app_register(0) != ESP_OK) {
    Serial.println("BLE scale: GAP/GATTC registration failed");
    return false;
  }

  gBleReady.store(true);
  Serial.printf("BLE scale: adapter ready (freeHeap=%u)\n", ESP.getFreeHeap());
  return true;
}

inline void setExamContext(uint32_t generation, bool weightExamActive) {
  using namespace detail;
  const uint32_t prevGen = gActiveGeneration.exchange(generation);
  gWeightExamActive.store(weightExamActive);
  if (prevGen != generation) {
    portENTER_CRITICAL(&gMux);
    gTracker.resetForGeneration(generation);
    portEXIT_CRITICAL(&gMux);
  }
}

inline void forgetBoundScale() {
  using namespace detail;
  gBound = BoundPeer{};
  gNegCacheCount = 0;
  gNegCacheCursor = 0;
  gPendingClearBound = true;
  if (gConnected.load() && gGattcIf != ESP_GATT_IF_NONE && gConnId != 0xFFFF) {
    esp_ble_gattc_close(gGattcIf, gConnId);
  }
}

// Non-blocking periodic maintenance (called from Core 0 worker or Core 1 every ~1 s; never blocks).
inline void service(uint32_t nowMs) {
  using namespace detail;
  if (!gBleReady.load()) return;

  persistBoundPeerIfPending();

  // Bounded connection timeout so a stale open attempt cannot lock the adapter.
  if (gConnecting.load() && static_cast<uint32_t>(nowMs - gConnectStartedMs) >= kConnectTimeoutMs) {
    Serial.println("BLE scale: connect attempt timed out");
    gConnecting.store(false);
    gLastDisconnectMs = nowMs;
    if (gConsecutiveFailures < 6) gConsecutiveFailures++;
    if (gGattcIf != ESP_GATT_IF_NONE && gConnId != 0xFFFF) {
      esp_ble_gattc_close(gGattcIf, gConnId);
    }
  }

  startScanIfAllowed();
}

inline Snapshot snapshot() {
  using namespace detail;
  Snapshot s{};
  s.bleInitialized = gBleReady.load();
  s.connected = gConnected.load();
  s.scanning = gScanning.load();
  s.protocol = static_cast<BleScale::ProtocolKind>(gProtocol.load());
  s.supportsWeight = gSupportsWeight.load();
  s.supportsBodyComp = gSupportsBodyComp.load();

  portENTER_CRITICAL(&gMux);
  const auto& st = gTracker.state();
  s.generation = st.generation;
  s.hasLiveWeight = st.hasLiveWeight;
  s.liveWeightKg = st.liveWeightKg;
  s.liveCapturedAtMs = st.lastFrameAtMs;
  s.hasStableWeight = st.hasStableWeight;
  s.stableWeightKg = st.stableWeightKg;
  s.stableCapturedAtMs = st.stableCapturedAtMs;
  s.stableEmitSequence = st.stableEmitSequence;
  s.bodyComp = st.bodyComp;
  portEXIT_CRITICAL(&gMux);
  return s;
}

}  // namespace BleScaleAdapter
