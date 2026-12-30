#pragma once
#include <Arduino.h>
#include <esp32-hal-bt.h>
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

// Thread-safe, non-blocking raw ESP-IDF BLE GAP + GATTC scale adapter (P27-B01-R01).
//
// Concurrency & Safety Guarantees:
// - All shared state between Bluedroid callbacks (BTC task) and medicare-lan / Core 1
//   is strictly synchronized under gMux (never holding gMux across ESP-IDF or NVS calls).
// - Every transitional phase (Scanning, StoppingScan, OpeningGatt, DiscoveringServices,
//   SubscribingCccd) has a bounded watchdog timeout enforced by BleScale::ConnectionWatchdog.
// - Ready state (connected=true) is entered ONLY after GATT service discovery AND actual
//   CCCD 0x2902 subscription confirmation (ESP_GATTC_WRITE_DESCR_EVT == ESP_GATT_OK).
// - All GATTC events verify conn_id == gConnId to reject stale callbacks from closed links.
// - BindingSelector preserves any NVS-bound scale strictly (never silently replaced),
//   auto-binds a single verified scale, and requires explicit one-time selection when
//   multiple compatible scales are detected.

namespace BleScaleAdapter {

struct Snapshot {
  bool bleInitialized = false;
  bool connected = false;
  bool scanning = false;
  bool isMidConnectionSetup = false;
  bool selectionRequired = false;
  uint8_t candidateCount = 0;
  char deviceName[24]{};
  BleScale::ConnectionPhase phase = BleScale::ConnectionPhase::Idle;
  BleScale::ScaleLifecycleState lifecycleState = BleScale::ScaleLifecycleState::Disconnected;
  BleScale::ProtocolKind protocol = BleScale::ProtocolKind::Unknown;
  bool supportsWeight = false;
  bool supportsBodyComp = false;
  bool examActive = false;
  uint32_t generation = 0;
  uint32_t connectionEpoch = 0;
  bool hasLiveWeight = false;
  float liveWeightKg = NAN;
  uint32_t liveCapturedAtMs = 0;
  bool hasStableWeight = false;
  float stableWeightKg = NAN;
  uint32_t stableCapturedAtMs = 0;
  uint32_t stableCycleId = 0;
  uint32_t stableEmitSequence = 0;
  bool hasVerifiedBodyComp = false;
  BleScale::ProtocolKind bodyCompProtocol = BleScale::ProtocolKind::Unknown;
  BleScale::BodyCompositionReading bodyComp{};
  bool hasPassiveLive = false;
  float passiveLiveWeightKg = NAN;
  bool hasPassiveStable = false;
  float passiveStableWeightKg = NAN;
  uint32_t lastScanStartToAdvMs = 0;
  uint32_t lastAdvToReadyMs = 0;
  uint32_t scanCount = 0;
  uint32_t connectCount = 0;
  uint32_t disconnectCount = 0;
};

namespace detail {

constexpr uint32_t kPassiveLiveFreshMs = 4000;
constexpr uint32_t kPassiveStableFreshMs = 6000;

struct ServiceRange {
  bool found = false;
  uint16_t startHandle = 0;
  uint16_t endHandle = 0;
};

static portMUX_TYPE gMux = portMUX_INITIALIZER_UNLOCKED;

static BleScale::MeasurementTracker gTracker;
static BleScale::BindingSelector gSelector;
static BleScale::ConnectionWatchdog gWatchdog;

static std::atomic<bool> gBleReady{false};
static std::atomic<bool> gWeightExamActive{false};
static std::atomic<bool> gScanParamsReady{false};

// All variables below are protected by gMux.
static esp_gatt_if_t gGattcIf = ESP_GATT_IF_NONE;
static uint16_t gConnId = 0xFFFF;
static BleScale::PeerAddress gPendingConnect{};
static BleScale::PeerAddress gActivePeer{};
static char gBoundName[24]{};
static uint32_t gLastScanStartMs = 0;
static uint32_t gLastActivityOrBootMs = 0;
static uint32_t gLastAdvDetectedAtMs = 0;
static uint32_t gLastScanStartToAdvMs = 0;
static uint32_t gLastAdvToReadyMs = 0;
static uint32_t gScanCount = 0;
static uint32_t gConnectCount = 0;
static std::atomic<bool> gTlsBusy{false};
static uint32_t gDisconnectCount = 0;
static uint32_t gFailureCount = 0;

static bool gPendingSaveBound = false;
static BleScale::PeerAddress gSaveBoundCopy{};
static bool gPendingClearBound = false;
static bool gPendingMultiScaleLog = false;

static ServiceRange gSvcWeight181D{};
static ServiceRange gSvcBodyComp181B{};
static ServiceRange gSvcIfFFF0{};

static uint16_t gCharWeight2A9D = 0;
static uint16_t gCharBodyComp2A9C = 0;
static uint16_t gCharIfFFF1 = 0;
static uint8_t gPendingCccdAcks = 0;
static bool gPendingSupportsWeight = false;
static bool gPendingSupportsBodyComp = false;
static BleScale::ProtocolKind gPendingProtocol = BleScale::ProtocolKind::Unknown;

static bool gSupportsWeight = false;
static bool gSupportsBodyComp = false;
static BleScale::ProtocolKind gProtocol = BleScale::ProtocolKind::Unknown;
static BleScale::ProtocolKind gBoundProtocolHint = BleScale::ProtocolKind::Unknown;
static bool gUsedTargetedIfSearch = false;
static bool gScanParamsPriorityMode = false;

inline void formatMac(const uint8_t mac[6], char out[18]) {
  snprintf(out, 18, "%02X:%02X:%02X:%02X:%02X:%02X",
           mac[0], mac[1], mac[2], mac[3], mac[4], mac[5]);
}

inline void resetDiscoveryStateLocked() {
  gSvcWeight181D = ServiceRange{};
  gSvcBodyComp181B = ServiceRange{};
  gSvcIfFFF0 = ServiceRange{};
  gCharWeight2A9D = 0;
  gCharBodyComp2A9C = 0;
  gCharIfFFF1 = 0;
  gPendingCccdAcks = 0;
  gPendingSupportsWeight = false;
  gPendingSupportsBodyComp = false;
  gPendingProtocol = BleScale::ProtocolKind::Unknown;
}

inline void loadBoundPeerFromNvs() {
  Preferences prefs;
  if (!prefs.begin("yaraani-scale", true)) return;
  if (prefs.getBytesLength("mac") == 6) {
    uint8_t mac[6]{};
    prefs.getBytes("mac", mac, 6);
    const uint8_t addrType = prefs.getUChar("type", static_cast<uint8_t>(BLE_ADDR_TYPE_PUBLIC));
    const uint8_t protoRaw = prefs.getUChar("proto", 0);
    String savedName = prefs.getString("name", "");
    portENTER_CRITICAL(&gMux);
    gSelector.loadBound(mac, addrType);
    if (protoRaw <= static_cast<uint8_t>(BleScale::ProtocolKind::VerifiedIfFff0)) {
      gBoundProtocolHint = static_cast<BleScale::ProtocolKind>(protoRaw);
    }
    if (savedName.length() > 0) {
      strncpy(gBoundName, savedName.c_str(), sizeof(gBoundName) - 1);
      gBoundName[sizeof(gBoundName) - 1] = '\0';
    }
    portEXIT_CRITICAL(&gMux);
    char macStr[18];
    formatMac(mac, macStr);
    Serial.printf("BLE scale: loaded bound peer %s name=\"%s\" (type=%u)\n",
                  macStr, savedName.length() ? savedName.c_str() : "", static_cast<unsigned>(addrType));
  }
  prefs.end();
}

inline void persistBoundPeerIfPending() {
  bool doClear = false;
  bool doSave = false;
  BleScale::PeerAddress toSave{};
  bool logMulti = false;
  BleScale::CandidatePeer cands[BleScale::BindingSelector::MaxCandidates]{};
  size_t candCount = 0;

  portENTER_CRITICAL(&gMux);
  if (gPendingClearBound) {
    gPendingClearBound = false;
    doClear = true;
  }
  if (gPendingSaveBound) {
    gPendingSaveBound = false;
    doSave = true;
    toSave = gSaveBoundCopy;
  }
  if (gPendingMultiScaleLog) {
    gPendingMultiScaleLog = false;
    logMulti = true;
    candCount = gSelector.candidateCount();
    for (size_t i = 0; i < candCount; ++i) {
      cands[i] = gSelector.candidate(i);
    }
  }
  portEXIT_CRITICAL(&gMux);

  if (doClear) {
    Preferences prefs;
    if (prefs.begin("yaraani-scale", false)) {
      prefs.clear();
      prefs.end();
    }
    Serial.println("BLE scale: cleared saved scale binding in NVS");
  }
  if (doSave && toSave.valid) {
    char nameCopy[24]{};
    BleScale::ProtocolKind protoCopy = BleScale::ProtocolKind::Unknown;
    portENTER_CRITICAL(&gMux);
    strncpy(nameCopy, gBoundName, sizeof(nameCopy) - 1);
    nameCopy[sizeof(nameCopy) - 1] = '\0';
    protoCopy = gBoundProtocolHint;
    portEXIT_CRITICAL(&gMux);
    Preferences prefs;
    if (prefs.begin("yaraani-scale", false)) {
      prefs.putBytes("mac", toSave.mac, 6);
      prefs.putUChar("type", toSave.addrType);
      if (protoCopy != BleScale::ProtocolKind::Unknown) {
        prefs.putUChar("proto", static_cast<uint8_t>(protoCopy));
      }
      if (nameCopy[0]) prefs.putString("name", nameCopy);
      prefs.end();
      char macStr[18];
      formatMac(toSave.mac, macStr);
      Serial.printf("BLE scale: persisted verified scale binding %s name=\"%s\"\n", macStr, nameCopy);
    }
  }
  if (logMulti && candCount >= 2) {
    Serial.printf("BLE scale: %u compatible scales detected — one-time selection required:\n",
                  static_cast<unsigned>(candCount));
    for (size_t i = 0; i < candCount; ++i) {
      char macStr[18];
      formatMac(cands[i].mac, macStr);
      Serial.printf("  [%u] %s name=\"%s\" rssi=%d\n",
                    static_cast<unsigned>(i + 1),
                    macStr,
                    cands[i].name[0] ? cands[i].name : "<none>",
                    cands[i].rssi);
    }
    Serial.println("  Run 'scale select <number>' or 'scale select <MAC>' in Serial Monitor.");
  }
}

struct SubRequest {
  bool valid = false;
  uint16_t charHandle = 0;
  uint16_t cccdHandle = 0;
  uint8_t cccdVal[2] = {0x01, 0x00};
};

inline SubRequest prepareSubscription(esp_gatt_if_t gattcIf,
                                      uint16_t connId,
                                      uint16_t startHandle,
                                      uint16_t endHandle,
                                      uint16_t charUuid16,
                                      bool preferIndicate) {
  SubRequest req{};
  esp_bt_uuid_t cUuid{};
  cUuid.len = ESP_UUID_LEN_16;
  cUuid.uuid.uuid16 = charUuid16;

  uint16_t count = 0;
  if (esp_ble_gattc_get_attr_count(gattcIf, connId, ESP_GATT_DB_CHARACTERISTIC,
                                   startHandle, endHandle, 0, &count) != ESP_GATT_OK || count == 0) {
    return req;
  }

  esp_gattc_char_elem_t elem{};
  uint16_t elemCount = 1;
  if (esp_ble_gattc_get_char_by_uuid(gattcIf, connId, startHandle, endHandle,
                                     cUuid, &elem, &elemCount) != ESP_GATT_OK || elemCount == 0) {
    return req;
  }

  const bool canNotify = (elem.properties & ESP_GATT_CHAR_PROP_BIT_NOTIFY) != 0;
  const bool canIndicate = (elem.properties & ESP_GATT_CHAR_PROP_BIT_INDICATE) != 0;
  if (!canNotify && !canIndicate) return req;

  req.valid = true;
  req.charHandle = elem.char_handle;

  esp_bt_uuid_t descrUuid{};
  descrUuid.len = ESP_UUID_LEN_16;
  descrUuid.uuid.uuid16 = BleScale::UuidCccdDescriptor;
  esp_gattc_descr_elem_t descr{};
  uint16_t descrCount = 1;
  if (esp_ble_gattc_get_descr_by_char_handle(gattcIf, connId, req.charHandle,
                                             descrUuid, &descr, &descrCount) == ESP_GATT_OK &&
      descrCount > 0) {
    req.cccdHandle = descr.handle;
    req.cccdVal[0] = static_cast<uint8_t>((preferIndicate && canIndicate) || !canNotify ? 0x02 : 0x01);
    req.cccdVal[1] = 0x00;
  }
  return req;
}

inline void initiateGattOpen(const BleScale::PeerAddress& target, uint32_t nowMs) {
  esp_gatt_if_t gattcIf = ESP_GATT_IF_NONE;
  portENTER_CRITICAL(&gMux);
  gattcIf = gGattcIf;
  if (gattcIf == ESP_GATT_IF_NONE || !target.valid) {
    gWatchdog.enter(BleScale::ConnectionPhase::Idle, nowMs);
    portEXIT_CRITICAL(&gMux);
    return;
  }
  gActivePeer = target;
  gPendingConnect = BleScale::PeerAddress{};
  gWatchdog.enter(BleScale::ConnectionPhase::OpeningGatt, nowMs);
  portEXIT_CRITICAL(&gMux);

  // Wait briefly (Core 0 BTC task, non-blocking to Core 1 MAX30100) for Lan::worker()
  // to release the 42 KB MQTT/HTTPS mbedTLS context BEFORE allocating BLE GATT buffers,
  // preventing DRAM fragmentation (maxAlloc dropping from ~37 KB to ~17 KB / -32512 OOM).
  const uint32_t waitStart = millis();
  while (gTlsBusy.load() && uint32_t(millis() - waitStart) < 400u) {
    vTaskDelay(pdMS_TO_TICKS(10));
  }

  char macStr[18];
  formatMac(target.mac, macStr);
  Serial.printf("BLE scale: opening GATT to %s (freeHeap=%u)\n", macStr, ESP.getFreeHeap());
  const esp_err_t err = esp_ble_gattc_open(
      gattcIf,
      const_cast<uint8_t*>(target.mac),
      static_cast<esp_ble_addr_type_t>(target.addrType),
      true);
  if (err != ESP_OK) {
    portENTER_CRITICAL(&gMux);
    gWatchdog.onFailureOrDisconnect(millis(), /*countAsFailure=*/true);
    portEXIT_CRITICAL(&gMux);
    Serial.printf("BLE scale: esp_ble_gattc_open error=%d\n", static_cast<int>(err));
  }
}

inline void finalizeReadyIfAllSubscribed(esp_gatt_if_t gattcIf, uint16_t connId, uint32_t nowMs) {
  bool shouldClose = false;
  bool becameReady = false;
  bool wSup = false;
  bool bcSup = false;
  BleScale::ProtocolKind proto = BleScale::ProtocolKind::Unknown;

  portENTER_CRITICAL(&gMux);
  if (gConnId == connId &&
      gWatchdog.phase() == BleScale::ConnectionPhase::SubscribingCccd &&
      gPendingCccdAcks == 0) {
    bool persistNvs = false;
    if (!gSelector.confirmVerifiedPeer(gActivePeer.mac, gActivePeer.addrType, persistNvs)) {
      // Never accept or overwrite an existing bound scale with an unauthorized peer!
      shouldClose = true;
      gWatchdog.onFailureOrDisconnect(nowMs, /*countAsFailure=*/false);
    } else {
      if (persistNvs || (gPendingProtocol != BleScale::ProtocolKind::Unknown && gBoundProtocolHint != gPendingProtocol)) {
        gBoundProtocolHint = gPendingProtocol;
        gSaveBoundCopy = gActivePeer;
        gPendingSaveBound = true;
      }
      gSupportsWeight = gPendingSupportsWeight;
      gSupportsBodyComp = gPendingSupportsBodyComp;
      gProtocol = gPendingProtocol;
      wSup = gSupportsWeight;
      bcSup = gSupportsBodyComp;
      proto = gProtocol;
      gWatchdog.enter(BleScale::ConnectionPhase::Ready, nowMs);
      gTracker.onConnected(nowMs);
      gLastActivityOrBootMs = nowMs;
      gConnectCount++;
      if (gLastAdvDetectedAtMs != 0) {
        gLastAdvToReadyMs = static_cast<uint32_t>(nowMs - gLastAdvDetectedAtMs);
      }
      becameReady = true;
    }
  }
  portEXIT_CRITICAL(&gMux);

  if (shouldClose) {
    Serial.println("BLE scale: peer rejected to preserve existing NVS scale binding");
    esp_ble_gattc_close(gattcIf, connId);
  } else if (becameReady) {
    uint32_t scanToAdv = 0, advToReady = 0, connects = 0;
    portENTER_CRITICAL(&gMux);
    scanToAdv = gLastScanStartToAdvMs;
    advToReady = gLastAdvToReadyMs;
    connects = gConnectCount;
    portEXIT_CRITICAL(&gMux);
    Serial.printf("BLE scale: READY protocol=%s weight=%d bodyComp=%d scanToAdvMs=%lu advToReadyMs=%lu connects=%lu freeHeap=%u\n",
                  BleScale::protocolName(proto),
                  wSup ? 1 : 0,
                  bcSup ? 1 : 0,
                  static_cast<unsigned long>(scanToAdv),
                  static_cast<unsigned long>(advToReady),
                  static_cast<unsigned long>(connects),
                  ESP.getFreeHeap());
  }
}

inline void applyAdaptiveScanParams(bool priorityMode) {
  static esp_ble_scan_params_t scanParams{};
  scanParams.scan_type = BLE_SCAN_TYPE_ACTIVE;
  scanParams.own_addr_type = BLE_ADDR_TYPE_PUBLIC;
  scanParams.scan_filter_policy = BLE_SCAN_FILTER_ALLOW_ALL;
  if (priorityMode) {
    // Priority weight exam: 50 ms interval / 25 ms window (50% duty -> catches IF_B2A adv in ~0.3-0.7 s
    // so CCCD subscribes BEFORE 0xAA locks, capturing 0xA0 live ramp on the very first step-on!).
    scanParams.scan_interval = 0x50;
    scanParams.scan_window = 0x28;
  } else {
    // Background adaptive discovery: 60 ms interval / 20 ms window (33% duty -> 67% free for Wi-Fi/MQTT).
    scanParams.scan_interval = 0x60;
    scanParams.scan_window = 0x20;
  }
  scanParams.scan_duplicate = BLE_SCAN_DUPLICATE_DISABLE;
  gScanParamsPriorityMode = priorityMode;
  esp_ble_gap_set_scan_params(&scanParams);
}

inline void startScanIfAllowed(uint32_t nowMs) {
  if (!gBleReady.load() || !gScanParamsReady.load()) return;

  bool shouldStart = false;
  bool shouldUpdateParams = false;
  const bool wantPriority = gWeightExamActive.load();

  portENTER_CRITICAL(&gMux);
  const uint32_t interval = BleScale::AdaptiveScanPolicy::selectScanIntervalMs(
      nowMs, gLastActivityOrBootMs, wantPriority);
  if (!gSelector.selectionRequired() &&
      gWatchdog.canStartScan(nowMs, gLastScanStartMs, interval)) {
    if (wantPriority != gScanParamsPriorityMode) {
      gScanParamsReady.store(false);
      shouldUpdateParams = true;
    } else {
      gLastScanStartMs = nowMs;
      gScanCount++;
      gSelector.beginScan();
      gPendingConnect = BleScale::PeerAddress{};
      gWatchdog.enter(BleScale::ConnectionPhase::Scanning, nowMs);
      shouldStart = true;
    }
  }
  portEXIT_CRITICAL(&gMux);

  if (shouldUpdateParams) {
    applyAdaptiveScanParams(wantPriority);
    return;
  }

  if (shouldStart) {
    const esp_err_t err = esp_ble_gap_start_scanning(BleScale::AdaptiveScanPolicy::ScanDurationSec);
    if (err != ESP_OK) {
      portENTER_CRITICAL(&gMux);
      gFailureCount++;
      gWatchdog.onFailureOrDisconnect(millis(), /*countAsFailure=*/true);
      portEXIT_CRITICAL(&gMux);
    }
  }
}

inline void gapCallback(esp_gap_ble_cb_event_t event, esp_ble_gap_cb_param_t* param) {
  if (!param) return;
  const uint32_t nowMs = millis();

  switch (event) {
    case ESP_GAP_BLE_SCAN_PARAM_SET_COMPLETE_EVT:
      gScanParamsReady.store(param->scan_param_cmpl.status == ESP_BT_STATUS_SUCCESS);
      break;

    case ESP_GAP_BLE_SCAN_START_COMPLETE_EVT:
      if (param->scan_start_cmpl.status != ESP_BT_STATUS_SUCCESS) {
        portENTER_CRITICAL(&gMux);
        if (gWatchdog.phase() == BleScale::ConnectionPhase::Scanning) {
          gWatchdog.onFailureOrDisconnect(nowMs, /*countAsFailure=*/true);
        }
        portEXIT_CRITICAL(&gMux);
      }
      break;

    case ESP_GAP_BLE_SCAN_RESULT_EVT: {
      const auto& rst = param->scan_rst;
      if (rst.search_evt == ESP_GAP_SEARCH_INQ_CMPL_EVT) {
        BleScale::PeerAddress target{};
        BleScale::ScanDecision decision = BleScale::ScanDecision::None;
        portENTER_CRITICAL(&gMux);
        if (gWatchdog.phase() == BleScale::ConnectionPhase::Scanning) {
          decision = gSelector.finishScan(target);
          if (decision == BleScale::ScanDecision::SelectionRequired) {
            gPendingMultiScaleLog = true;
            gWatchdog.enter(BleScale::ConnectionPhase::Idle, nowMs);
          } else if (decision == BleScale::ScanDecision::None) {
            gWatchdog.enter(BleScale::ConnectionPhase::Idle, nowMs);
          } else {
            gLastAdvDetectedAtMs = nowMs;
            gLastActivityOrBootMs = nowMs;
            if (gLastScanStartMs != 0) {
              gLastScanStartToAdvMs = static_cast<uint32_t>(nowMs - gLastScanStartMs);
            }
          }
        }
        portEXIT_CRITICAL(&gMux);

        if (decision == BleScale::ScanDecision::ConnectBound ||
            decision == BleScale::ScanDecision::AutoConnectSingle ||
            decision == BleScale::ScanDecision::ConnectSelected) {
          initiateGattOpen(target, nowMs);
        }
        break;
      }

      if (rst.search_evt != ESP_GAP_SEARCH_INQ_RES_EVT) break;

      const size_t advLen = static_cast<size_t>(rst.adv_data_len) + static_cast<size_t>(rst.scan_rsp_len);
      const auto info = BleScale::parseAdvertisement(rst.ble_adv, advLen);

      bool stopNow = false;
      uint32_t detectedScanToAdvMs = 0;
      portENTER_CRITICAL(&gMux);
      if (gWatchdog.phase() == BleScale::ConnectionPhase::Scanning) {
        if (info.name[0] && gSelector.bound().valid &&
            memcmp(gSelector.bound().mac, rst.bda, 6) == 0 &&
            gBoundName[0] == '\0') {
          strncpy(gBoundName, info.name, sizeof(gBoundName) - 1);
          gBoundName[sizeof(gBoundName) - 1] = '\0';
          gSaveBoundCopy = gSelector.bound();
          gPendingSaveBound = true;
        }
        if (gSelector.onAdvertisement(rst.bda, static_cast<uint8_t>(rst.ble_addr_type), rst.rssi, info)) {
          BleScale::PeerAddress target{};
          const auto dec = gSelector.finishScan(target);
          if (dec == BleScale::ScanDecision::ConnectBound || dec == BleScale::ScanDecision::ConnectSelected) {
            if (info.name[0]) {
              strncpy(gBoundName, info.name, sizeof(gBoundName) - 1);
              gBoundName[sizeof(gBoundName) - 1] = '\0';
            }
            gPendingConnect = target;
            gLastAdvDetectedAtMs = nowMs;
            gLastActivityOrBootMs = nowMs;
            gLastScanStartToAdvMs = gLastScanStartMs != 0 ? static_cast<uint32_t>(nowMs - gLastScanStartMs) : 0;
            detectedScanToAdvMs = gLastScanStartToAdvMs;
            gWatchdog.enter(BleScale::ConnectionPhase::StoppingScan, nowMs);
            stopNow = true;
          }
        }
      }
      portEXIT_CRITICAL(&gMux);

      if (stopNow) {
        Serial.printf("BLE scale: known peer adv detected in %lu ms (rssi=%d); stopping scan to connect immediately\n",
                      static_cast<unsigned long>(detectedScanToAdvMs), rst.rssi);
        esp_ble_gap_stop_scanning();
      }
      break;
    }

    case ESP_GAP_BLE_SCAN_STOP_COMPLETE_EVT: {
      BleScale::PeerAddress target{};
      bool shouldOpen = false;
      portENTER_CRITICAL(&gMux);
      if (gWatchdog.phase() == BleScale::ConnectionPhase::StoppingScan && gPendingConnect.valid) {
        target = gPendingConnect;
        shouldOpen = true;
      } else if (gWatchdog.phase() == BleScale::ConnectionPhase::Scanning ||
                 gWatchdog.phase() == BleScale::ConnectionPhase::StoppingScan) {
        gWatchdog.enter(BleScale::ConnectionPhase::Idle, nowMs);
      }
      portEXIT_CRITICAL(&gMux);

      if (shouldOpen) {
        initiateGattOpen(target, nowMs);
      }
      break;
    }

    default:
      break;
  }
}

inline void gattcCallback(esp_gattc_cb_event_t event, esp_gatt_if_t gattcIf, esp_ble_gattc_cb_param_t* param) {
  if (!param) return;
  const uint32_t nowMs = millis();

  switch (event) {
    case ESP_GATTC_REG_EVT:
      if (param->reg.status == ESP_GATT_OK) {
        portENTER_CRITICAL(&gMux);
        gGattcIf = gattcIf;
        portEXIT_CRITICAL(&gMux);
        applyAdaptiveScanParams(gWeightExamActive.load());
      }
      break;

    case ESP_GATTC_OPEN_EVT: {
      if (param->open.status != ESP_GATT_OK) {
        uint32_t backoff = 0;
        portENTER_CRITICAL(&gMux);
        gConnId = 0xFFFF;
        resetDiscoveryStateLocked();
        gFailureCount++;
        gLastActivityOrBootMs = nowMs;
        gWatchdog.onFailureOrDisconnect(nowMs, /*countAsFailure=*/true);
        backoff = gWatchdog.currentBackoffMs();
        portEXIT_CRITICAL(&gMux);
        Serial.printf("BLE scale: open failed status=%d backoffMs=%lu\n",
                      param->open.status, static_cast<unsigned long>(backoff));
        break;
      }

      const uint16_t connId = param->open.conn_id;
      bool useTargetedIf = false;
      portENTER_CRITICAL(&gMux);
      gConnId = connId;
      resetDiscoveryStateLocked();
      useTargetedIf = (gBoundProtocolHint == BleScale::ProtocolKind::VerifiedIfFff0 &&
                       gSelector.bound().valid &&
                       BleScale::macEqual6(gSelector.bound().mac, gActivePeer.mac));
      gUsedTargetedIfSearch = useTargetedIf;
      gWatchdog.enter(BleScale::ConnectionPhase::DiscoveringServices, nowMs);
      portEXIT_CRITICAL(&gMux);

      esp_ble_gattc_send_mtu_req(gattcIf, connId);
      esp_err_t srchErr = ESP_OK;
      if (useTargetedIf) {
        esp_bt_uuid_t fff0Uuid{};
        fff0Uuid.len = ESP_UUID_LEN_16;
        fff0Uuid.uuid.uuid16 = BleScale::UuidIfVendorService;
        srchErr = esp_ble_gattc_search_service(gattcIf, connId, &fff0Uuid);
      } else {
        srchErr = esp_ble_gattc_search_service(gattcIf, connId, nullptr);
      }
      if (srchErr != ESP_OK) {
        esp_ble_gattc_close(gattcIf, connId);
      }
      break;
    }

    case ESP_GATTC_SEARCH_RES_EVT: {
      const auto& srvc = param->search_res.srvc_id;
      if (srvc.uuid.len != ESP_UUID_LEN_16) break;
      const uint16_t u16 = srvc.uuid.uuid.uuid16;

      portENTER_CRITICAL(&gMux);
      if (param->search_res.conn_id == gConnId &&
          gWatchdog.phase() == BleScale::ConnectionPhase::DiscoveringServices) {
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
      portEXIT_CRITICAL(&gMux);
      break;
    }

    case ESP_GATTC_SEARCH_CMPL_EVT: {
      const uint16_t connId = param->search_cmpl.conn_id;
      ServiceRange s181d{}, s181b{}, sfff0{};
      BleScale::PeerAddress peer{};
      bool validPhase = false;

      portENTER_CRITICAL(&gMux);
      if (connId == gConnId && gWatchdog.phase() == BleScale::ConnectionPhase::DiscoveringServices) {
        validPhase = true;
        s181d = gSvcWeight181D;
        s181b = gSvcBodyComp181B;
        sfff0 = gSvcIfFFF0;
        peer = gActivePeer;
      }
      portEXIT_CRITICAL(&gMux);

      if (!validPhase) break;
      if (param->search_cmpl.status != ESP_GATT_OK) {
        esp_ble_gattc_close(gattcIf, connId);
        break;
      }

      SubRequest subWeight = s181d.found
          ? prepareSubscription(gattcIf, connId, s181d.startHandle, s181d.endHandle,
                                BleScale::UuidWeightMeasurementChar, /*preferIndicate=*/true)
          : SubRequest{};
      SubRequest subBody = s181b.found
          ? prepareSubscription(gattcIf, connId, s181b.startHandle, s181b.endHandle,
                                BleScale::UuidBodyCompMeasurementChar, /*preferIndicate=*/true)
          : SubRequest{};
      SubRequest subIf = sfff0.found
          ? prepareSubscription(gattcIf, connId, sfff0.startHandle, sfff0.endHandle,
                                BleScale::UuidIfVendorNotifyChar, /*preferIndicate=*/false)
          : SubRequest{};

      const bool anyWeight = subWeight.valid || subIf.valid;
      const bool anyBodyComp = subBody.valid;
      if (!anyWeight && !anyBodyComp) {
        bool fallbackFullSearch = false;
        portENTER_CRITICAL(&gMux);
        if (gUsedTargetedIfSearch) {
          gUsedTargetedIfSearch = false;
          gBoundProtocolHint = BleScale::ProtocolKind::Unknown;
          fallbackFullSearch = true;
        } else if (!gSelector.bound().valid || !BleScale::macEqual6(gSelector.bound().mac, peer.mac)) {
          gSelector.addNegativeCache(peer.mac);
        }
        portEXIT_CRITICAL(&gMux);
        if (fallbackFullSearch) {
          if (esp_ble_gattc_search_service(gattcIf, connId, nullptr) != ESP_OK) {
            esp_ble_gattc_close(gattcIf, connId);
          }
          break;
        }
        Serial.println("BLE scale: peer lacks verified weight characteristic; closing");
        esp_ble_gattc_close(gattcIf, connId);
        break;
      }

      BleScale::ProtocolKind detectedProto = BleScale::ProtocolKind::Unknown;
      if (subWeight.valid) detectedProto = BleScale::ProtocolKind::StandardWeight181D;
      else if (subBody.valid) detectedProto = BleScale::ProtocolKind::StandardBodyComp181B;
      else if (subIf.valid) detectedProto = BleScale::ProtocolKind::VerifiedIfFff0;

      uint8_t cccdWriteCount = 0;
      if (subWeight.valid && subWeight.cccdHandle != 0) cccdWriteCount++;
      if (subBody.valid && subBody.cccdHandle != 0) cccdWriteCount++;
      if (subIf.valid && subIf.cccdHandle != 0) cccdWriteCount++;

      portENTER_CRITICAL(&gMux);
      gCharWeight2A9D = subWeight.valid ? subWeight.charHandle : 0;
      gCharBodyComp2A9C = subBody.valid ? subBody.charHandle : 0;
      gCharIfFFF1 = subIf.valid ? subIf.charHandle : 0;
      gPendingSupportsWeight = anyWeight;
      gPendingSupportsBodyComp = anyBodyComp;
      gPendingProtocol = detectedProto;
      gPendingCccdAcks = cccdWriteCount;
      gWatchdog.enter(BleScale::ConnectionPhase::SubscribingCccd, nowMs);
      portEXIT_CRITICAL(&gMux);

      auto dispatchSub = [&](const SubRequest& r) {
        if (!r.valid) return true;
        esp_ble_gattc_register_for_notify(gattcIf, peer.mac, r.charHandle);
        if (r.cccdHandle != 0) {
          uint8_t val[2] = {r.cccdVal[0], r.cccdVal[1]};
          return esp_ble_gattc_write_char_descr(
                     gattcIf, connId, r.cccdHandle, sizeof(val), val,
                     ESP_GATT_WRITE_TYPE_RSP, ESP_GATT_AUTH_REQ_NONE) == ESP_OK;
        }
        return true;
      };

      if (!dispatchSub(subWeight) || !dispatchSub(subBody) || !dispatchSub(subIf)) {
        Serial.println("BLE scale: CCCD subscribe write failed; closing");
        esp_ble_gattc_close(gattcIf, connId);
        break;
      }

      // If peer had no 0x2902 CCCD descriptor at all, finalize immediately.
      if (cccdWriteCount == 0) {
        finalizeReadyIfAllSubscribed(gattcIf, connId, nowMs);
      }
      break;
    }

    case ESP_GATTC_WRITE_DESCR_EVT: {
      const uint16_t connId = param->write.conn_id;
      if (param->write.status != ESP_GATT_OK) {
        Serial.printf("BLE scale: CCCD write rejected status=%d; closing\n", param->write.status);
        esp_ble_gattc_close(gattcIf, connId);
        break;
      }
      bool checkReady = false;
      portENTER_CRITICAL(&gMux);
      if (connId == gConnId && gWatchdog.phase() == BleScale::ConnectionPhase::SubscribingCccd) {
        if (gPendingCccdAcks > 0) gPendingCccdAcks--;
        checkReady = (gPendingCccdAcks == 0);
      }
      portEXIT_CRITICAL(&gMux);
      if (checkReady) {
        finalizeReadyIfAllSubscribed(gattcIf, connId, nowMs);
      }
      break;
    }

    case ESP_GATTC_NOTIFY_EVT: {
      const uint16_t connId = param->notify.conn_id;
      const uint16_t h = param->notify.handle;
      const uint8_t* val = param->notify.value;
      const size_t len = param->notify.value_len;

      uint16_t hIf = 0, hWeight = 0, hBody = 0;
      bool ready = false;
      portENTER_CRITICAL(&gMux);
      if (connId == gConnId && gWatchdog.phase() == BleScale::ConnectionPhase::Ready) {
        ready = true;
        hIf = gCharIfFFF1;
        hWeight = gCharWeight2A9D;
        hBody = gCharBodyComp2A9C;
      }
      portEXIT_CRITICAL(&gMux);
      if (!ready) break;

      BleScale::DecodedFrame decoded{};
      if (h != 0 && h == hIf) {
        decoded = BleScale::decodeIfVendorWeightFrame(val, len);
      } else if (h != 0 && h == hWeight) {
        decoded = BleScale::decodeStandardWeight2A9D(val, len);
      } else if (h != 0 && h == hBody) {
        decoded = BleScale::decodeStandardBodyComp2A9C(val, len);
      }

      if (decoded.valid || decoded.isZeroUnload) {
        bool newlyStable = false;
        bool newlyPassiveStable = false;
        float acceptedKg = NAN;
        float passiveStableKg = NAN;
        BleScale::ProtocolKind acceptedProto = BleScale::ProtocolKind::Unknown;
        uint32_t acceptedCycle = 0;
        portENTER_CRITICAL(&gMux);
        const bool wasPassive = gTracker.state().hasPassiveStable;
        const float prevPassiveKg = gTracker.state().passiveStableWeightKg;
        const uint32_t prevPassiveAt = gTracker.state().passiveStableAtMs;
        if (gTracker.observe(decoded, nowMs, newlyStable)) {
          acceptedKg = gTracker.state().stableWeightKg;
          acceptedProto = gTracker.state().protocol;
          acceptedCycle = gTracker.state().stableCycleId;
        } else if (!gTracker.state().examActive &&
                   gTracker.state().hasPassiveStable &&
                   decoded.isStable && decoded.hasWeight &&
                   (!wasPassive ||
                    fabsf(gTracker.state().passiveStableWeightKg - prevPassiveKg) >= 0.05f ||
                    BleScale::elapsedMs(nowMs, prevPassiveAt, 4000))) {
          newlyPassiveStable = true;
          passiveStableKg = gTracker.state().passiveStableWeightKg;
        }
        portEXIT_CRITICAL(&gMux);
        if (newlyStable && BleScale::plausibleWeight(acceptedKg)) {
          Serial.printf("BLE scale: confirmed stable weight=%.2f kg cycle=%lu (%s)\n",
                        acceptedKg,
                        static_cast<unsigned long>(acceptedCycle),
                        BleScale::protocolName(acceptedProto));
        } else if (newlyPassiveStable && BleScale::plausibleWeight(passiveStableKg)) {
          Serial.printf("BLE scale: passive stable weight=%.2f kg (outside exam, not persisted)\n",
                        passiveStableKg);
        } else if (decoded.valid && decoded.isStable && decoded.hasWeight &&
                   decoded.protocol == BleScale::ProtocolKind::VerifiedIfFff0) {
          static uint32_t lastGuardLogEpoch = 0;
          const uint32_t curEpoch = gTracker.state().connectionEpoch;
          if (gTracker.state().examActive && !gTracker.state().hasStableWeight && lastGuardLogEpoch != curEpoch) {
            lastGuardLogEpoch = curEpoch;
            Serial.printf("BLE scale: ignored unproven 0xAA frame (%.2f kg) awaiting fresh 0xA0/0.00 cycle\n",
                          decoded.weightKg);
          }
        }
      }
      break;
    }

    case ESP_GATTC_DISCONNECT_EVT: {
      const uint16_t connId = param->disconnect.conn_id;
      bool matched = false;
      bool wasReady = false;
      uint32_t retryMs = 0;
      portENTER_CRITICAL(&gMux);
      if (connId == gConnId || gConnId == 0xFFFF) {
        matched = true;
        wasReady = (gWatchdog.phase() == BleScale::ConnectionPhase::Ready);
        gConnId = 0xFFFF;
        resetDiscoveryStateLocked();
        gTracker.onDisconnected();
        gDisconnectCount++;
        if (!wasReady) gFailureCount++;
        gLastActivityOrBootMs = nowMs;
        gLastScanStartMs = 0; // Resume background discovery immediately after recovery delay!
        gWatchdog.onFailureOrDisconnect(nowMs, /*countAsFailure=*/!wasReady);
        retryMs = gWatchdog.currentBackoffMs();
      }
      portEXIT_CRITICAL(&gMux);
      if (matched) {
        Serial.printf("BLE scale: disconnected reason=0x%02X wasReady=%d retryMs=%lu freeHeap=%u\n",
                      param->disconnect.reason, wasReady ? 1 : 0, static_cast<unsigned long>(retryMs), ESP.getFreeHeap());
      }
      break;
    }

    default:
      break;
  }
}

}  // namespace detail

inline bool begin() {
  using namespace detail;
  if (gBleReady.load()) return true;

  loadBoundPeerFromNvs();

  // Reference btStarted() so ESP32 Arduino Core 2.0.17 links esp32-hal-bt.c (strong btInUse()==true),
  // preventing initArduino() from freeing ALL BT/BLE controller RAM (ESP_BT_MODE_BTDM) before setup()!
  // Then release Classic BT memory ONLY (~35 KB DRAM) so Wi-Fi + mbedTLS + BLE coexist safely.
  if (!btStarted()) {
    esp_bt_controller_mem_release(ESP_BT_MODE_CLASSIC_BT);

    esp_bt_controller_config_t btCfg = BT_CONTROLLER_INIT_CONFIG_DEFAULT();
    btCfg.mode = ESP_BT_MODE_BLE;
    const esp_err_t initErr = esp_bt_controller_init(&btCfg);
    if (initErr != ESP_OK) {
      Serial.printf("BLE scale: controller init failed err=0x%x\n", static_cast<unsigned>(initErr));
      return false;
    }
    const esp_err_t enErr = esp_bt_controller_enable(ESP_BT_MODE_BLE);
    if (enErr != ESP_OK) {
      Serial.printf("BLE scale: controller enable failed err=0x%x\n", static_cast<unsigned>(enErr));
      return false;
    }
  }
  if (esp_bluedroid_init() != ESP_OK || esp_bluedroid_enable() != ESP_OK) {
    Serial.println("BLE scale: bluedroid init/enable failed");
    return false;
  }

  esp_ble_gatt_set_local_mtu(64);
  if (esp_ble_gap_register_callback(gapCallback) != ESP_OK ||
      esp_ble_gattc_register_callback(gattcCallback) != ESP_OK ||
      esp_ble_gattc_app_register(0) != ESP_OK) {
    Serial.println("BLE scale: GAP/GATTC registration failed");
    return false;
  }

  gBleReady.store(true);
  portENTER_CRITICAL(&gMux);
  gLastActivityOrBootMs = millis();
  gLastScanStartMs = 0;
  portEXIT_CRITICAL(&gMux);
  Serial.printf("BLE scale: adapter ready (adaptive background discovery enabled, freeHeap=%u)\n", ESP.getFreeHeap());
  return true;
}

inline void requestImmediateRescan() {
  using namespace detail;
  const uint32_t nowMs = millis();
  portENTER_CRITICAL(&gMux);
  gLastActivityOrBootMs = nowMs;
  gLastScanStartMs = 0;
  gWatchdog.resetBackoff();
  portEXIT_CRITICAL(&gMux);
}

inline void setExamContext(uint32_t generation, bool examActive, bool weightExamActive) {
  using namespace detail;
  const bool wasPriority = gWeightExamActive.exchange(weightExamActive);
  const uint32_t nowMs = millis();
  portENTER_CRITICAL(&gMux);
  if (weightExamActive && !wasPriority) {
    gLastActivityOrBootMs = nowMs;
    gLastScanStartMs = 0; // Immediate scan if scale is not yet connected when exam begins
  }
  gTracker.setExamContext(generation, examActive, nowMs);
  portEXIT_CRITICAL(&gMux);
}

inline void forgetBoundScale() {
  using namespace detail;
  esp_gatt_if_t gattcIf = ESP_GATT_IF_NONE;
  uint16_t connId = 0xFFFF;
  portENTER_CRITICAL(&gMux);
  gSelector.forgetBound();
  gBoundProtocolHint = BleScale::ProtocolKind::Unknown;
  gPendingClearBound = true;
  gPendingSaveBound = false;
  gSupportsWeight = false;
  gSupportsBodyComp = false;
  gProtocol = BleScale::ProtocolKind::Unknown;
  gattcIf = gGattcIf;
  connId = gConnId;
  portEXIT_CRITICAL(&gMux);

  if (gattcIf != ESP_GATT_IF_NONE && connId != 0xFFFF) {
    esp_ble_gattc_close(gattcIf, connId);
  }
}

inline bool selectCandidateByIndex(size_t oneBasedIndex) {
  using namespace detail;
  BleScale::PeerAddress target{};
  bool ok = false;
  esp_gatt_if_t gattcIf = ESP_GATT_IF_NONE;
  uint16_t connId = 0xFFFF;

  portENTER_CRITICAL(&gMux);
  ok = gSelector.selectCandidateByIndex(oneBasedIndex, target);
  if (ok) {
    gattcIf = gGattcIf;
    connId = gConnId;
    gLastScanStartMs = 0;  // trigger immediate scan/connect to selected scale
  }
  portEXIT_CRITICAL(&gMux);

  if (ok && gattcIf != ESP_GATT_IF_NONE && connId != 0xFFFF) {
    esp_ble_gattc_close(gattcIf, connId);
  }
  return ok;
}

inline bool selectScaleByMac(const char* macText) {
  using namespace detail;
  uint8_t mac[6]{};
  if (!BleScale::parseMacString(macText, mac)) return false;
  BleScale::PeerAddress target{};
  esp_gatt_if_t gattcIf = ESP_GATT_IF_NONE;
  uint16_t connId = 0xFFFF;

  portENTER_CRITICAL(&gMux);
  gSelector.selectCandidateByMac(mac, static_cast<uint8_t>(BLE_ADDR_TYPE_PUBLIC), target);
  gattcIf = gGattcIf;
  connId = gConnId;
  gLastScanStartMs = 0;
  portEXIT_CRITICAL(&gMux);

  if (gattcIf != ESP_GATT_IF_NONE && connId != 0xFFFF) {
    esp_ble_gattc_close(gattcIf, connId);
  }
  return true;
}

inline void printDiagnostics() {
  using namespace detail;
  BleScale::PeerAddress bound{};
  bool selReq = false;
  size_t candCount = 0;
  BleScale::CandidatePeer cands[BleScale::BindingSelector::MaxCandidates]{};
  BleScale::ConnectionPhase phase = BleScale::ConnectionPhase::Idle;
  BleScale::ProtocolKind proto = BleScale::ProtocolKind::Unknown;
  uint32_t scans = 0, connects = 0, disconnects = 0, failures = 0, scanToAdv = 0, advToReady = 0;
  const uint32_t nowMs = millis();
  bool inBackoff = false;
  bool freshLive = false, freshStable = false;

  portENTER_CRITICAL(&gMux);
  bound = gSelector.bound();
  selReq = gSelector.selectionRequired();
  candCount = gSelector.candidateCount();
  for (size_t i = 0; i < candCount; ++i) cands[i] = gSelector.candidate(i);
  phase = gWatchdog.phase();
  inBackoff = gWatchdog.isInBackoff(nowMs);
  proto = gProtocol;
  scans = gScanCount;
  connects = gConnectCount;
  disconnects = gDisconnectCount;
  failures = gFailureCount;
  scanToAdv = gLastScanStartToAdvMs;
  advToReady = gLastAdvToReadyMs;
  const auto& st = gTracker.state();
  freshStable = (st.examActive && st.hasStableWeight && !BleScale::elapsedMs(nowMs, st.stableCapturedAtMs, kPassiveStableFreshMs)) ||
                (!st.examActive && st.hasPassiveStable && !BleScale::elapsedMs(nowMs, st.passiveStableAtMs, kPassiveStableFreshMs));
  freshLive = (st.examActive && st.hasLiveWeight && !BleScale::elapsedMs(nowMs, st.lastFrameAtMs, kPassiveLiveFreshMs)) ||
              (!st.examActive && st.hasPassiveLive && !BleScale::elapsedMs(nowMs, st.passiveLiveAtMs, kPassiveLiveFreshMs));
  portEXIT_CRITICAL(&gMux);

  const auto lc = BleScale::resolveLifecycleState(phase, gBleReady.load(), selReq, inBackoff, freshLive, freshStable);
  char macStr[18] = "none";
  if (bound.valid) formatMac(bound.mac, macStr);
  Serial.printf("BLE scale status: state=%s phase=%u bound=%s protocol=%s selectionRequired=%d candidates=%u scans=%lu connects=%lu disconnects=%lu failures=%lu scanToAdvMs=%lu advToReadyMs=%lu freeHeap=%u\n",
                BleScale::lifecycleStateName(lc),
                static_cast<unsigned>(phase), macStr, BleScale::protocolName(proto),
                selReq ? 1 : 0, static_cast<unsigned>(candCount),
                static_cast<unsigned long>(scans),
                static_cast<unsigned long>(connects),
                static_cast<unsigned long>(disconnects),
                static_cast<unsigned long>(failures),
                static_cast<unsigned long>(scanToAdv),
                static_cast<unsigned long>(advToReady),
                ESP.getFreeHeap());
  for (size_t i = 0; i < candCount; ++i) {
    char cMac[18];
    formatMac(cands[i].mac, cMac);
    Serial.printf("  [%u] %s name=\"%s\" rssi=%d\n",
                  static_cast<unsigned>(i + 1), cMac,
                  cands[i].name[0] ? cands[i].name : "<none>", cands[i].rssi);
  }
}

// Non-blocking periodic maintenance called from Core 0 LAN worker (or Core 1 local-only mode).
inline void service(uint32_t nowMs) {
  using namespace detail;
  if (!gBleReady.load()) return;

  persistBoundPeerIfPending();

  bool timedOut = false;
  BleScale::ConnectionPhase timedOutPhase = BleScale::ConnectionPhase::Idle;
  esp_gatt_if_t gattcIf = ESP_GATT_IF_NONE;
  uint16_t connId = 0xFFFF;

  portENTER_CRITICAL(&gMux);
  if (gWatchdog.isTimedOut(nowMs)) {
    timedOut = true;
    timedOutPhase = gWatchdog.phase();
    gattcIf = gGattcIf;
    connId = gConnId;
    gConnId = 0xFFFF;
    resetDiscoveryStateLocked();
    gTracker.onDisconnected();
    gWatchdog.onFailureOrDisconnect(nowMs, /*countAsFailure=*/true);
  }
  portEXIT_CRITICAL(&gMux);

  if (timedOut) {
    Serial.printf("BLE scale: phase=%u timed out; resetting connection\n",
                  static_cast<unsigned>(timedOutPhase));
    if (timedOutPhase == BleScale::ConnectionPhase::Scanning ||
        timedOutPhase == BleScale::ConnectionPhase::StoppingScan) {
      esp_ble_gap_stop_scanning();
    } else if (gattcIf != ESP_GATT_IF_NONE && connId != 0xFFFF) {
      esp_ble_gattc_close(gattcIf, connId);
    }
  }

  startScanIfAllowed(nowMs);
}

inline Snapshot snapshot() {
  using namespace detail;
  Snapshot s{};
  s.bleInitialized = gBleReady.load();
  const uint32_t nowMs = millis();

  portENTER_CRITICAL(&gMux);
  s.phase = gWatchdog.phase();
  s.connected = (s.phase == BleScale::ConnectionPhase::Ready);
  s.scanning = (s.phase == BleScale::ConnectionPhase::Scanning);
  s.isMidConnectionSetup =
      (s.phase == BleScale::ConnectionPhase::StoppingScan ||
       s.phase == BleScale::ConnectionPhase::OpeningGatt ||
       s.phase == BleScale::ConnectionPhase::DiscoveringServices ||
       s.phase == BleScale::ConnectionPhase::SubscribingCccd);
  s.selectionRequired = gSelector.selectionRequired();
  s.candidateCount = static_cast<uint8_t>(gSelector.candidateCount());
  strncpy(s.deviceName, gBoundName, sizeof(s.deviceName) - 1);
  s.deviceName[sizeof(s.deviceName) - 1] = '\0';
  s.protocol = gProtocol;
  s.supportsWeight = gSupportsWeight;
  s.supportsBodyComp = gSupportsBodyComp;

  const auto& st = gTracker.state();
  s.examActive = st.examActive;
  s.generation = st.generation;
  s.connectionEpoch = st.connectionEpoch;
  s.hasLiveWeight = st.hasLiveWeight;
  s.liveWeightKg = st.liveWeightKg;
  s.liveCapturedAtMs = st.lastFrameAtMs;
  s.hasStableWeight = st.hasStableWeight;
  s.stableWeightKg = st.stableWeightKg;
  s.stableCapturedAtMs = st.stableCapturedAtMs;
  s.stableCycleId = st.stableCycleId;
  s.stableEmitSequence = st.stableEmitSequence;
  s.hasVerifiedBodyComp = st.hasVerifiedBodyComp;
  s.bodyCompProtocol = st.bodyCompProtocol;
  s.bodyComp = st.bodyComp;

  const bool freshExamStable = st.examActive && st.hasStableWeight &&
      !BleScale::elapsedMs(nowMs, st.stableCapturedAtMs, kPassiveStableFreshMs);
  const bool freshExamLive = st.examActive && st.hasLiveWeight &&
      !BleScale::elapsedMs(nowMs, st.lastFrameAtMs, kPassiveLiveFreshMs);
  s.hasPassiveStable = !st.examActive && st.hasPassiveStable &&
      !BleScale::elapsedMs(nowMs, st.passiveStableAtMs, kPassiveStableFreshMs);
  s.passiveStableWeightKg = s.hasPassiveStable ? st.passiveStableWeightKg : NAN;
  s.hasPassiveLive = !st.examActive && st.hasPassiveLive &&
      !BleScale::elapsedMs(nowMs, st.passiveLiveAtMs, kPassiveLiveFreshMs);
  s.passiveLiveWeightKg = s.hasPassiveLive ? st.passiveLiveWeightKg : NAN;
  s.lifecycleState = BleScale::resolveLifecycleState(
      s.phase,
      s.bleInitialized,
      s.selectionRequired,
      gWatchdog.isInBackoff(nowMs),
      freshExamLive || s.hasPassiveLive,
      freshExamStable || s.hasPassiveStable);
  s.lastScanStartToAdvMs = gLastScanStartToAdvMs;
  s.lastAdvToReadyMs = gLastAdvToReadyMs;
  s.scanCount = gScanCount;
  s.connectCount = gConnectCount;
  s.disconnectCount = gDisconnectCount;
  portEXIT_CRITICAL(&gMux);
  return s;
}

inline void setTlsBusy(bool busy) { detail::gTlsBusy.store(busy); }

}  // namespace BleScaleAdapter
