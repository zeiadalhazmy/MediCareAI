#include <Arduino.h>
#include <Wire.h>
#include <Adafruit_MLX90614.h>
#include <MAX30100_PulseOximeter.h>
#include <math.h>
#include "SensorQuality.h"
#include "Indicators.h"
#include "BleScaleProtocol.h"
#include "BleScaleAdapter.h"

// P11: live experimental acquisition, local indicators, plus optional provisioned LAN transport.
#if __has_include("DeviceSecrets.h")
#include "LanTransport.h"
#define MEDICARE_LAN_ENABLED 1
#endif
namespace Pins {
constexpr uint8_t I2cSda = 21;
constexpr uint8_t I2cScl = 22;
constexpr uint8_t Object = 27;
constexpr uint8_t Red = Indicators::DefaultRedPin;       // GPIO 18
constexpr uint8_t Yellow = Indicators::DefaultYellowPin; // GPIO 19
constexpr uint8_t Blue = Indicators::DefaultBluePin;     // GPIO 23
constexpr uint8_t Buzzer = Indicators::DefaultBuzzerPin; // GPIO 25
// HC-SR04 positioning sensor (complementary to HW-511 on GPIO 27):
// - TRIG on GPIO 32 (safe push-pull output, non-strapping).
// - ECHO on GPIO 35 (input-only, non-strapping) — MANDATORY 5V->3.3V voltage divider (e.g. 1k + 2k ohm)!
#ifndef YARAANI_HCSR04_TRIG_PIN
#define YARAANI_HCSR04_TRIG_PIN 32
#endif
#ifndef YARAANI_HCSR04_ECHO_PIN
#define YARAANI_HCSR04_ECHO_PIN 35
#endif
constexpr uint8_t DistanceTrig = YARAANI_HCSR04_TRIG_PIN;
constexpr uint8_t DistanceEcho = YARAANI_HCSR04_ECHO_PIN;
}

// Indicator hardware configuration:
// - LEDs are verified Active-HIGH.
// - Buzzer on GPIO 25 is disabled by default until Active/Passive type and polarity are verified.
constexpr bool LedActiveHigh = true;
constexpr bool BuzzerEnabled = true;
constexpr Indicators::BuzzerMode BuzzerType = Indicators::BuzzerMode::Active;
constexpr bool BuzzerActiveHigh = true;

constexpr uint32_t ReportMs = 1000;
constexpr uint32_t DiagnosticMs = 2000;
constexpr uint32_t MaxPulseServiceGapMs = 120;
constexpr uint32_t DistanceTriggerMs = 250;
constexpr uint32_t DistanceEchoTimeoutUs = 25000;

Adafruit_MLX90614 mlx;
PulseOximeter pox;

bool temperatureReady = false;
bool pulseReady = false;
bool objectDetected = false;
bool distanceSensorSeen = false;
uint32_t lastReportAt = 0;
uint32_t lastDiagnosticAt = 0;
uint32_t lastPulseServiceAt = 0;
uint32_t lastDistanceTriggerAt = 0;
uint32_t maxPulseGap = 0;
uint32_t sensorGeneration = 0;
char serialCmdBuf[64] = {};
size_t serialCmdLen = 0;
bool pulseServiced = false;
bool beatPending = false;
SensorQuality::DebouncedObject objectFilter;
SensorQuality::SurfaceFilter surfaceFilter;
SensorQuality::PulseWindow pulseWindow;
SensorQuality::DistanceFilter distanceFilter;

// Non-blocking ISR state for HC-SR04 ECHO pulse capture (never uses blocking pulseIn()).
portMUX_TYPE gEchoMux = portMUX_INITIALIZER_UNLOCKED;
volatile int64_t gEchoRiseUs = 0;
volatile uint32_t gEchoDurationUs = 0;
volatile bool gEchoMeasuring = false;
volatile bool gEchoCompleted = false;
bool distancePingInFlight = false;
int64_t distancePingTriggeredUs = 0;

void IRAM_ATTR onDistanceEchoChange() {
  const int64_t nowUs = esp_timer_get_time();
  const bool high = digitalRead(Pins::DistanceEcho) == HIGH;
  portENTER_CRITICAL_ISR(&gEchoMux);
  if (high) {
    gEchoRiseUs = nowUs;
    gEchoMeasuring = true;
  } else if (gEchoMeasuring) {
    const int64_t diff = nowUs - gEchoRiseUs;
    gEchoMeasuring = false;
    if (diff > 0 && diff <= 60000) {
      gEchoDurationUs = static_cast<uint32_t>(diff);
      gEchoCompleted = true;
    }
  }
  portEXIT_CRITICAL_ISR(&gEchoMux);
}

void serviceDistance(uint32_t nowMs) {
  bool completed = false;
  uint32_t durationUs = 0;
  portENTER_CRITICAL(&gEchoMux);
  if (gEchoCompleted) {
    completed = true;
    durationUs = gEchoDurationUs;
    gEchoCompleted = false;
  }
  portEXIT_CRITICAL(&gEchoMux);

  if (completed) {
    distancePingInFlight = false;
    distanceSensorSeen = true;
    distanceFilter.observeEchoUs(nowMs, durationUs, true);
  } else if (distancePingInFlight && (esp_timer_get_time() - distancePingTriggeredUs) > DistanceEchoTimeoutUs) {
    distancePingInFlight = false;
    portENTER_CRITICAL(&gEchoMux);
    gEchoMeasuring = false;
    portEXIT_CRITICAL(&gEchoMux);
    distanceFilter.observeEchoUs(nowMs, 0, false);
  }

  if (!distancePingInFlight && elapsed(nowMs, lastDistanceTriggerAt, DistanceTriggerMs)) {
    lastDistanceTriggerAt = nowMs;
    portENTER_CRITICAL(&gEchoMux);
    gEchoCompleted = false;
    gEchoMeasuring = false;
    portEXIT_CRITICAL(&gEchoMux);
    digitalWrite(Pins::DistanceTrig, LOW);
    delayMicroseconds(2);
    digitalWrite(Pins::DistanceTrig, HIGH);
    delayMicroseconds(10);
    digitalWrite(Pins::DistanceTrig, LOW);
    distancePingInFlight = true;
    distancePingTriggeredUs = esp_timer_get_time();
  }
}

Indicators::HardwareConfig makeIndicatorConfig() {
  Indicators::HardwareConfig cfg{};
  cfg.bluePin = Pins::Blue;
  cfg.yellowPin = Pins::Yellow;
  cfg.redPin = Pins::Red;
  cfg.buzzerPin = Pins::Buzzer;
  cfg.ledActiveHigh = LedActiveHigh;
  cfg.buzzerEnabled = BuzzerEnabled;
  cfg.buzzerMode = BuzzerType;
  cfg.buzzerActiveHigh = BuzzerActiveHigh;
  return cfg;
}

Indicators::Controller indicatorController(makeIndicatorConfig());
Indicators::HardwareDriver indicatorDriver;

void updateIndicators(uint32_t now) {
  Indicators::Input in{};
  in.sensorInitFailed = !temperatureReady || !pulseReady;
#ifdef MEDICARE_LAN_ENABLED
  in.network = Lan::networkState();
  in.examActive = Lan::examActive();
  in.completedExamSeq = Lan::completedExamCount();
#else
  in.network = Indicators::NetworkState::LocalOnly;
  in.examActive = false;
  in.completedExamSeq = 0;
#endif
  indicatorDriver.apply(indicatorController.update(in, now));
}

bool elapsed(uint32_t now, uint32_t since, uint32_t interval) {
  return SensorQuality::elapsed(now, since, interval);
}

void onBeatDetected() { beatPending = true; }

void servicePulse() {
  if (!pulseReady) return;
  const uint32_t now = millis();
  if (pulseServiced) {
    const uint32_t gap = now - lastPulseServiceAt;
    if (gap > maxPulseGap) maxPulseGap = gap;
    if (gap > MaxPulseServiceGapMs) pulseWindow.clear();
  }
  pulseServiced = true;
  lastPulseServiceAt = now;
  beatPending = false;
  pox.update();
  // Read estimates AFTER update; do not count repeated report ticks as new beats.
  if (beatPending) pulseWindow.onBeat(millis(), pox.getHeartRate(), pox.getSpO2());
}

void updateObject(uint32_t now) {
  objectDetected = objectFilter.update(digitalRead(Pins::Object) == LOW, now);
  // Never carry surface values from a previous target.
  if (!objectDetected) surfaceFilter.clear();
}

void printNumberOrNull(double value, bool valid, uint8_t decimals) {
  if (valid && isfinite(value)) {
    Serial.print(value, decimals);
  } else {
    Serial.print("null");
  }
}

void reportSensors(uint32_t now) {
  const double ambient = temperatureReady ? mlx.readAmbientTempC() : NAN;
  const double surface = temperatureReady ? mlx.readObjectTempC() : NAN;

  // Keep servicing the optical sensor around the other I2C reads.
  servicePulse();
  const float rawBpm = pulseReady ? pox.getHeartRate() : NAN;
  const uint8_t rawSpO2 = pulseReady ? pox.getSpO2() : 0;
  float bpm = NAN;
  uint8_t spo2 = 0;
  bool hasBpm = false;
  bool hasSpo2 = false;
  if (pulseReady) {
    pulseWindow.estimatePartial(millis(), bpm, hasBpm, spo2, hasSpo2);
  }
  const bool ambientRawValid = temperatureReady && isfinite(ambient) &&
                               ambient >= -10.0 && ambient <= 60.0;
  const bool surfaceRawValid = temperatureReady && isfinite(surface) &&
                               surface >= 0.0 && surface <= 60.0;
  float filteredSurface = NAN;
  if (temperatureReady) {
    surfaceFilter.observe(objectDetected, ambient, surface);
  } else {
    surfaceFilter.clear();
  }
  // Median from up to five reports, requiring three consistent recent values.
  const bool surfaceCandidate = surfaceFilter.estimate(1.5f, filteredSurface);

  // Non-blocking HC-SR04 positioning estimate (complementary to HW-511; never replaces objectDetected).
  int16_t filteredDistanceMm = 0;
  SensorQuality::PositioningStatus positioningStatus = SensorQuality::PositioningStatus::Unavailable;
  const bool hasDistance = distanceFilter.estimate(now, filteredDistanceMm, positioningStatus);

  // Read latest non-blocking BLE scale snapshot (kg only; never blocks Core 1 MAX30100 loop).
  // Confirmed stable weight delivery is owned durably by Lan::worker()'s StableDeliveryBuffer
  // until MQTT PUBACK == 0x00, so regular 1 Hz xQueueOverwrite(samples) NEVER drops or loses it!
  const auto scaleSnap = BleScaleAdapter::snapshot();
  constexpr uint32_t ScaleFreshMs = 6000;
  const bool stableMatchesExam =
      scaleSnap.examActive &&
      scaleSnap.hasStableWeight &&
      scaleSnap.generation == sensorGeneration &&
      uint32_t(now - scaleSnap.stableCapturedAtMs) <= ScaleFreshMs;
  const bool hasFreshLiveWeight =
      !stableMatchesExam &&
      scaleSnap.examActive &&
      scaleSnap.hasLiveWeight &&
      scaleSnap.generation == sensorGeneration &&
      uint32_t(now - scaleSnap.liveCapturedAtMs) <= ScaleFreshMs;

#ifdef MEDICARE_LAN_ENABLED
  Lan::updateSensorDiagnostics(temperatureReady, pulseReady, distanceSensorSeen && distanceFilter.hasRecentEcho(now), maxPulseGap);
  Lan::submit({millis(), sensorGeneration, filteredSurface, bpm, spo2,
               surfaceCandidate, hasBpm, hasSpo2, objectDetected,
               filteredDistanceMm, hasDistance, positioningStatus,
               scaleSnap.liveWeightKg, hasFreshLiveWeight, false,
               0u, 0u,
               scaleSnap.protocol,
               false,
               BleScale::ProtocolKind::Unknown,
               BleScale::BodyCompositionReading{}});
#else
  BleScaleAdapter::service(now);
#endif

  if (!elapsed(now, lastDiagnosticAt, DiagnosticMs)) return;
  lastDiagnosticAt = now;

  // Diagnostic-only JSON. Not an API payload or a clinical assessment.
  Serial.print("{\"uptimeMs\":");
  Serial.print(now);
  Serial.print(",\"mlxReady\":");
  Serial.print(temperatureReady ? "true" : "false");
  Serial.print(",\"maxReady\":");
  Serial.print(pulseReady ? "true" : "false");
  Serial.print(",\"ambientC\":");
  printNumberOrNull(ambient, ambientRawValid, 2);
  Serial.print(",\"surfaceC\":");
  printNumberOrNull(surface, surfaceRawValid, 2);
  Serial.print(",\"filteredSurfaceC\":");
  printNumberOrNull(filteredSurface, surfaceCandidate, 2);
  Serial.print(",\"rawBpm\":");
  printNumberOrNull(rawBpm, pulseReady && rawBpm > 0, 1);
  Serial.print(",\"rawSpO2\":");
  printNumberOrNull(rawSpO2, pulseReady && rawSpO2 > 0, 0);
  Serial.print(",\"heartRateBpm\":");
  printNumberOrNull(bpm, hasBpm, 1);
  Serial.print(",\"spo2Percent\":");
  printNumberOrNull(spo2, hasSpo2, 0);
  Serial.print(",\"objectDetected\":");
  Serial.print(objectDetected ? "true" : "false");
  Serial.print(",\"distanceReady\":");
  Serial.print((distanceSensorSeen && distanceFilter.hasRecentEcho(now)) ? "true" : "false");
  Serial.print(",\"distanceMm\":");
  printNumberOrNull(filteredDistanceMm, hasDistance, 0);
  Serial.print(",\"positioningStatus\":\"");
  Serial.print(SensorQuality::positioningStatusName(positioningStatus));
  Serial.print("\"");
  Serial.print(",\"hasHeartRate\":");
  Serial.print(hasBpm ? "true" : "false");
  Serial.print(",\"hasSpO2\":");
  Serial.print(hasSpo2 ? "true" : "false");
  Serial.print(",\"pulseCandidate\":");
  Serial.print((hasBpm && hasSpo2) ? "true" : "false");
  Serial.print(",\"scaleConnected\":");
  Serial.print(scaleSnap.connected ? "true" : "false");
  Serial.print(",\"scaleState\":\"");
  Serial.print(BleScale::lifecycleStateName(scaleSnap.lifecycleState));
  Serial.print("\"");
  Serial.print(",\"scaleSelectionRequired\":");
  Serial.print(scaleSnap.selectionRequired ? "true" : "false");
  Serial.print(",\"scaleAdvToReadyMs\":");
  Serial.print(scaleSnap.lastAdvToReadyMs);
  Serial.print(",\"weightKg\":");
  const bool hasAnyDisplayWeight = stableMatchesExam || hasFreshLiveWeight || scaleSnap.hasPassiveStable || scaleSnap.hasPassiveLive;
  const float displayWeight = stableMatchesExam
      ? scaleSnap.stableWeightKg
      : (hasFreshLiveWeight ? scaleSnap.liveWeightKg
                            : (scaleSnap.hasPassiveStable ? scaleSnap.passiveStableWeightKg : scaleSnap.passiveLiveWeightKg));
  printNumberOrNull(displayWeight, hasAnyDisplayWeight, 2);
  Serial.print(",\"weightStable\":");
  Serial.print((stableMatchesExam || scaleSnap.hasPassiveStable) ? "true" : "false");
  Serial.print(",\"freeHeap\":");
  Serial.print(ESP.getFreeHeap());
  Serial.print(",\"maxPulseGapMs\":");
  Serial.print(maxPulseGap);
  maxPulseGap = 0;
  Serial.println("}");
}

void setup() {
  Serial.begin(115200);

  // Initialize indicator outputs safely OFF before sensor or network startup.
  // Buzzer GPIO 25 remains INPUT (disabled) unless BuzzerEnabled is explicitly true.
  indicatorDriver.begin(makeIndicatorConfig());
  indicatorController.reset(millis());
  pinMode(Pins::Object, INPUT);
  pinMode(Pins::DistanceTrig, OUTPUT);
  digitalWrite(Pins::DistanceTrig, LOW);
  pinMode(Pins::DistanceEcho, INPUT);
  attachInterrupt(digitalPinToInterrupt(Pins::DistanceEcho), onDistanceEchoChange, CHANGE);

  Wire.begin(Pins::I2cSda, Pins::I2cScl);
  Wire.setClock(100000);
  temperatureReady = mlx.begin();
  pulseReady = pox.begin();
  if (pulseReady) {
    pox.setIRLedCurrent(MAX30100_LED_CURR_7_6MA);
    pox.setOnBeatDetectedCallback(onBeatDetected);
  }
  // MAX30100 initialization may select a different bus clock.
  Wire.setClock(100000);
  objectFilter.reset(digitalRead(Pins::Object) == LOW, millis());
  lastReportAt = millis();
  updateIndicators(lastReportAt);
  BleScaleAdapter::begin();

#ifdef MEDICARE_LAN_ENABLED
  Serial.println("MediCareAI P11 LIVE SENSOR & INDICATORS");
  Lan::begin();
#else
  Serial.println("MediCareAI P11 LOCAL SENSOR & INDICATORS");
#endif
  Serial.printf("Indicators: Blue=%u Yellow=%u Red=%u Buzzer=%u (%s, %s, %s)\n",
                Pins::Blue, Pins::Yellow, Pins::Red, Pins::Buzzer,
                BuzzerEnabled ? "enabled" : "disabled-by-default",
                BuzzerType == Indicators::BuzzerMode::Passive ? "passive" : "active",
                BuzzerActiveHigh ? "active-high" : "active-low");
  Serial.println("Educational prototype; no clinical interpretation.");
}

void pollScaleSerialCommands() {
  while (Serial.available() > 0) {
    const char ch = static_cast<char>(Serial.read());
    if (ch == '\r' || ch == '\n') {
      if (serialCmdLen == 0) continue;
      serialCmdBuf[serialCmdLen] = '\0';
      if (strcmp(serialCmdBuf, "scale status") == 0 || strcmp(serialCmdBuf, "scale list") == 0) {
        BleScaleAdapter::printDiagnostics();
      } else if (strcmp(serialCmdBuf, "scale rescan") == 0) {
        BleScaleAdapter::requestImmediateRescan();
        Serial.println("BLE scale: immediate rescan requested");
      } else if (strcmp(serialCmdBuf, "scale forget") == 0) {
        BleScaleAdapter::forgetBoundScale();
      } else if (strncmp(serialCmdBuf, "scale select ", 13) == 0) {
        const char* arg = serialCmdBuf + 13;
        if (strlen(arg) == 17 && BleScaleAdapter::selectScaleByMac(arg)) {
          Serial.printf("BLE scale: selected MAC %s for one-time binding\n", arg);
        } else {
          const int idx = atoi(arg);
          if (idx > 0 && BleScaleAdapter::selectCandidateByIndex(static_cast<size_t>(idx))) {
            Serial.printf("BLE scale: selected candidate #%d for one-time binding\n", idx);
          } else {
            Serial.println("BLE scale: invalid selection (use 'scale list', then 'scale select <1..N>' or 'scale select <AA:BB:CC:DD:EE:FF>')");
          }
        }
      }
      serialCmdLen = 0;
    } else if (serialCmdLen < sizeof(serialCmdBuf) - 1) {
      serialCmdBuf[serialCmdLen++] = ch;
    }
  }
}

void loop() {
#ifdef MEDICARE_LAN_ENABLED
  const uint32_t currentGeneration = Lan::generation();
  if (sensorGeneration != currentGeneration) {
    sensorGeneration = currentGeneration;
    surfaceFilter.clear();
    pulseWindow.clear();
    distanceFilter.clear();
    objectFilter.reset(digitalRead(Pins::Object) == LOW, millis());
  }
#endif
  servicePulse();
  const uint32_t now = millis();
  serviceDistance(now);
  updateIndicators(now);
  updateObject(now);
  if (elapsed(now, lastReportAt, ReportMs)) {
    lastReportAt = now;
    reportSensors(now);
    pollScaleSerialCommands();
  }
}
