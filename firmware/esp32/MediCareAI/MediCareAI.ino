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

Adafruit_MLX90614 mlx;
PulseOximeter pox;

bool temperatureReady = false;
bool pulseReady = false;
bool objectDetected = false;
uint32_t lastReportAt = 0;
uint32_t lastDiagnosticAt = 0;
uint32_t lastPulseServiceAt = 0;
uint32_t maxPulseGap = 0;
uint32_t sensorGeneration = 0;
uint32_t lastSubmittedStableGen = 0;
uint32_t lastSubmittedStableEmitSeq = 0;
char serialCmdBuf[64] = {};
size_t serialCmdLen = 0;
bool pulseServiced = false;
bool beatPending = false;
SensorQuality::DebouncedObject objectFilter;
SensorQuality::SurfaceFilter surfaceFilter;
SensorQuality::PulseWindow pulseWindow;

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

  // Read latest non-blocking BLE scale snapshot (kg only; never blocks Core 1 MAX30100 loop).
  const auto scaleSnap = BleScaleAdapter::snapshot();
  constexpr uint32_t ScaleFreshMs = 6000;
  const bool stableMatchesExam =
      scaleSnap.examActive &&
      scaleSnap.hasStableWeight &&
      scaleSnap.generation == sensorGeneration &&
      uint32_t(now - scaleSnap.stableCapturedAtMs) <= ScaleFreshMs;
  // Emit each confirmed stable cycle AT MOST ONCE per exam generation (prevents 1 Hz duplicate MQTT frames).
  const bool hasNewStableToSubmit =
      stableMatchesExam &&
      (scaleSnap.generation != lastSubmittedStableGen ||
       scaleSnap.stableEmitSequence != lastSubmittedStableEmitSeq);
  const bool hasFreshLiveWeight =
      !stableMatchesExam &&
      scaleSnap.examActive &&
      scaleSnap.hasLiveWeight &&
      scaleSnap.generation == sensorGeneration &&
      uint32_t(now - scaleSnap.liveCapturedAtMs) <= ScaleFreshMs;
  const bool hasWeightToSubmit = hasNewStableToSubmit || hasFreshLiveWeight;
  const float reportedWeightKg = hasNewStableToSubmit ? scaleSnap.stableWeightKg : scaleSnap.liveWeightKg;
  if (hasNewStableToSubmit) {
    lastSubmittedStableGen = scaleSnap.generation;
    lastSubmittedStableEmitSeq = scaleSnap.stableEmitSequence;
  }

#ifdef MEDICARE_LAN_ENABLED
  Lan::submit({millis(), sensorGeneration, filteredSurface, bpm, spo2,
               surfaceCandidate, hasBpm, hasSpo2, objectDetected,
               reportedWeightKg, hasWeightToSubmit, hasNewStableToSubmit,
               hasNewStableToSubmit ? scaleSnap.stableCycleId : 0u,
               hasNewStableToSubmit ? scaleSnap.stableEmitSequence : 0u,
               scaleSnap.protocol,
               hasNewStableToSubmit && scaleSnap.hasVerifiedBodyComp,
               hasNewStableToSubmit ? scaleSnap.bodyCompProtocol : BleScale::ProtocolKind::Unknown,
               hasNewStableToSubmit ? scaleSnap.bodyComp : BleScale::BodyCompositionReading{}});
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
  Serial.print(",\"hasHeartRate\":");
  Serial.print(hasBpm ? "true" : "false");
  Serial.print(",\"hasSpO2\":");
  Serial.print(hasSpo2 ? "true" : "false");
  Serial.print(",\"pulseCandidate\":");
  Serial.print((hasBpm && hasSpo2) ? "true" : "false");
  Serial.print(",\"scaleConnected\":");
  Serial.print(scaleSnap.connected ? "true" : "false");
  Serial.print(",\"scaleSelectionRequired\":");
  Serial.print(scaleSnap.selectionRequired ? "true" : "false");
  Serial.print(",\"weightKg\":");
  printNumberOrNull(stableMatchesExam ? scaleSnap.stableWeightKg : scaleSnap.liveWeightKg,
                    stableMatchesExam || hasFreshLiveWeight, 2);
  Serial.print(",\"weightStable\":");
  Serial.print(stableMatchesExam ? "true" : "false");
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
    lastSubmittedStableGen = 0;
    lastSubmittedStableEmitSeq = 0;
    surfaceFilter.clear();
    pulseWindow.clear();
    objectFilter.reset(digitalRead(Pins::Object) == LOW, millis());
  }
#endif
  servicePulse();
  const uint32_t now = millis();
  updateIndicators(now);
  updateObject(now);
  if (elapsed(now, lastReportAt, ReportMs)) {
    lastReportAt = now;
    reportSensors(now);
    pollScaleSerialCommands();
  }
}
