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
constexpr uint32_t SurfaceSampleMs = 500;
constexpr uint32_t DiagnosticMs = 2000;
constexpr uint32_t MaxPulseServiceGapMs = 120;
constexpr uint32_t DistanceTriggerMs = 120;
constexpr uint32_t DistanceEchoTimeoutUs = 32000;

Adafruit_MLX90614 mlx;
PulseOximeter pox;

bool temperatureReady = false;
bool pulseReady = false;
bool objectDetected = false;
bool distanceSensorSeen = false;
uint32_t lastReportAt = 0;
uint32_t lastSurfaceSampleAt = 0;
uint32_t lastDiagnosticAt = 0;
uint32_t lastPulseServiceAt = 0;
uint32_t lastDistanceTriggerAt = 0;
uint32_t maxPulseGap = 0;
uint32_t sensorGeneration = 0;
char serialCmdBuf[64] = {};
size_t serialCmdLen = 0;
bool pulseServiced = false;
bool beatPending = false;
uint32_t totalBeatsDetected = 0;
uint32_t fifoOvfRecoveries = 0;
uint32_t lastFifoWatchdogAt = 0;
uint32_t hw511LowEdges = 0;
bool hw511PrevRaw = false;
const char* currentIrLedLabel = "14.2mA";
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
    if (diff > 0 && diff <= 40000) {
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
    distanceFilter.observeEchoUs(nowMs, durationUs, true, false);
  } else if (distancePingInFlight && (esp_timer_get_time() - distancePingTriggeredUs) > DistanceEchoTimeoutUs) {
    distancePingInFlight = false;
    portENTER_CRITICAL(&gEchoMux);
    gEchoMeasuring = false;
    portEXIT_CRITICAL(&gEchoMux);
    // Real HC-SR04 clones hold ECHO HIGH ~38 ms on normal open-room/angled No-Echo;
    // treat 32 ms timeout as No-Echo here, and only classify stuck-HIGH if ECHO is STILL
    // latched HIGH 120 ms later at the next trigger cycle.
    distanceFilter.observeEchoUs(nowMs, 0, false, false);
  }

  if (!distancePingInFlight && elapsed(nowMs, lastDistanceTriggerAt, DistanceTriggerMs)) {
    lastDistanceTriggerAt = nowMs;
    // Guard against HC-SR04 clone ECHO latch-HIGH: if ECHO is still HIGH 120 ms after last trigger,
    // record stuckHigh; every 4th stuck tick, send one unlatch trigger pulse to help clones recover.
    if (digitalRead(Pins::DistanceEcho) == HIGH) {
      distanceFilter.observeEchoUs(nowMs, 0, false, true);
      static uint8_t unlatchDiv = 0;
      if ((++unlatchDiv % 4u) == 0u) {
        digitalWrite(Pins::DistanceTrig, LOW);
        delayMicroseconds(2);
        digitalWrite(Pins::DistanceTrig, HIGH);
        delayMicroseconds(10);
        digitalWrite(Pins::DistanceTrig, LOW);
      }
      return;
    }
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

void onBeatDetected() {
  beatPending = true;
  ++totalBeatsDetected;
}

bool max30100ReadReg(uint8_t reg, uint8_t& val, uint8_t& i2cErr);

void max30100ResetFifo() {
  Wire.beginTransmission(0x57); Wire.write(0x02); Wire.write(0); Wire.endTransmission();
  Wire.beginTransmission(0x57); Wire.write(0x03); Wire.write(0); Wire.endTransmission();
  Wire.beginTransmission(0x57); Wire.write(0x04); Wire.write(0); Wire.endTransmission();
}

void servicePulse() {
  if (!pulseReady) return;
  const uint32_t now = millis();
  bool forceFifoCheck = false;
  if (pulseServiced) {
    const uint32_t gap = now - lastPulseServiceAt;
    if (gap > maxPulseGap) maxPulseGap = gap;
    if (gap > MaxPulseServiceGapMs) {
      pulseWindow.clear();
      forceFifoCheck = true;
    }
  }
  pulseServiced = true;
  lastPulseServiceAt = now;
  // Guard against oxullo/MAX30100 FIFO overflow deadlock ((wr - rd) & 15 == 0 when ovf == 15):
  // inspect FIFO_OVF (0x03) periodically and immediately clear pointers if overflow occurred.
  if (forceFifoCheck || elapsed(now, lastFifoWatchdogAt, 1000)) {
    lastFifoWatchdogAt = now;
    uint8_t ovf = 0, err = 0;
    if (max30100ReadReg(0x03, ovf, err) && ovf > 0) {
      max30100ResetFifo();
      pulseWindow.clear();
      ++fifoOvfRecoveries;
    }
  }
  beatPending = false;
  pox.update();
  // Read estimates AFTER update; do not count repeated report ticks as new beats.
  if (beatPending) pulseWindow.onBeat(millis(), pox.getHeartRate(), pox.getSpO2());
}

void updateObject(uint32_t now) {
  const bool rawLow = digitalRead(Pins::Object) == LOW;
  if (rawLow && !hw511PrevRaw) ++hw511LowEdges;
  hw511PrevRaw = rawLow;
  const bool prevDetected = objectDetected;
  objectDetected = objectFilter.update(rawLow, now);
  // HW-511 is an independent auxiliary proximity signal: never wipe an active MLX90614
  // measurement on every loop tick when HW-511 is idle. SurfaceFilter::observe() clears
  // automatically when the target leaves MLX90614 or when no temperature exam is active.
#ifdef MEDICARE_LAN_ENABLED
  const bool allowIndependentSurface = Lan::isTemperatureExamActive();
#else
  const bool allowIndependentSurface = false;
#endif
  if (prevDetected && !objectDetected && !allowIndependentSurface) {
    surfaceFilter.clear();
  }
}

// Read a single MAX30100 (0x57) register with I2C error status.
bool max30100ReadReg(uint8_t reg, uint8_t& val, uint8_t& i2cErr) {
  Wire.beginTransmission(0x57);
  Wire.write(reg);
  i2cErr = Wire.endTransmission(false);
  if (i2cErr != 0) return false;
  if (Wire.requestFrom(static_cast<uint8_t>(0x57), static_cast<uint8_t>(1)) != 1) {
    i2cErr = 99;
    return false;
  }
  val = static_cast<uint8_t>(Wire.read());
  return true;
}

void printPulseStatus() {
  uint8_t partId = 0, revId = 0, modeCfg = 0, spo2Cfg = 0, ledCfg = 0;
  uint8_t fifoWr = 0, fifoOvf = 0, fifoRd = 0;
  uint8_t e1 = 0, e2 = 0, e3 = 0, e4 = 0, e5 = 0, e6 = 0, e7 = 0, e8 = 0;
  max30100ReadReg(0xFF, partId, e1);
  max30100ReadReg(0xFE, revId, e2);
  max30100ReadReg(0x06, modeCfg, e3);
  max30100ReadReg(0x07, spo2Cfg, e4);
  max30100ReadReg(0x09, ledCfg, e5);
  max30100ReadReg(0x02, fifoWr, e6);
  max30100ReadReg(0x03, fifoOvf, e7);
  max30100ReadReg(0x04, fifoRd, e8);
  const uint8_t anyErr = e1 | e2 | e3 | e4 | e5 | e6 | e7 | e8;
  Serial.printf(
      "MAX30100 status: ready=%d partId=0x%02X rev=0x%02X mode=0x%02X spo2Cfg=0x%02X ledCfg=0x%02X "
      "(redNib=0x%X irNib=0x%X cfgIr=%s redBias=%u) fifoWr=%u fifoRd=%u fifoOvf=%u ovfRec=%lu "
      "i2cErr=%u beats=%lu rawBpm=%.1f rawSpO2=%u maxGapMs=%lu\n",
      pulseReady ? 1 : 0, partId, revId, modeCfg, spo2Cfg, ledCfg,
      (ledCfg >> 4) & 0x0F, ledCfg & 0x0F, currentIrLedLabel,
      pulseReady ? static_cast<unsigned>(pox.getRedLedCurrentBias()) : 0u,
      fifoWr, fifoRd, fifoOvf, static_cast<unsigned long>(fifoOvfRecoveries), anyErr,
      static_cast<unsigned long>(totalBeatsDetected),
      pulseReady ? pox.getHeartRate() : 0.0f,
      pulseReady ? static_cast<unsigned>(pox.getSpO2()) : 0u,
      static_cast<unsigned long>(maxPulseGap));
}

// On-demand 2.0-second raw MAX30100 FIFO capture (diagnostic only; does not modify normal exam path).
void runPulseRawSample() {
  if (!pulseReady) {
    Serial.println("MAX30100 sample: sensor not ready");
    return;
  }
  // Reset FIFO pointers/overflow cleanly before 2s capture.
  Wire.beginTransmission(0x57); Wire.write(0x02); Wire.write(0); Wire.endTransmission();
  Wire.beginTransmission(0x57); Wire.write(0x03); Wire.write(0); Wire.endTransmission();
  Wire.beginTransmission(0x57); Wire.write(0x04); Wire.write(0); Wire.endTransmission();

  uint32_t samples = 0, i2cErrs = 0, irSat = 0, redSat = 0, irZero = 0, redZero = 0;
  uint64_t irSum = 0, redSum = 0;
  uint16_t irMin = 65535, irMax = 0, redMin = 65535, redMax = 0;
  uint8_t maxOvf = 0;
  const uint32_t startMs = millis();
  while (uint32_t(millis() - startMs) < 2000u) {
    uint8_t wr = 0, rd = 0, ovf = 0, e1 = 0, e2 = 0, e3 = 0;
    if (!max30100ReadReg(0x02, wr, e1) || !max30100ReadReg(0x04, rd, e2) || !max30100ReadReg(0x03, ovf, e3)) {
      ++i2cErrs;
      delay(5);
      continue;
    }
    if (ovf > maxOvf) maxOvf = ovf;
    const uint8_t toRead = static_cast<uint8_t>((wr - rd) & 0x0F);
    if (toRead > 0) {
      Wire.beginTransmission(0x57);
      Wire.write(0x05);
      const uint8_t e = Wire.endTransmission(false);
      if (e != 0) {
        ++i2cErrs;
      } else {
        const uint8_t want = static_cast<uint8_t>(toRead * 4u);
        const uint8_t got = Wire.requestFrom(static_cast<uint8_t>(0x57), want);
        if (got != want) {
          ++i2cErrs;
          while (Wire.available()) Wire.read();
        } else {
          for (uint8_t i = 0; i < toRead; ++i) {
            const uint8_t b0 = static_cast<uint8_t>(Wire.read());
            const uint8_t b1 = static_cast<uint8_t>(Wire.read());
            const uint8_t b2 = static_cast<uint8_t>(Wire.read());
            const uint8_t b3 = static_cast<uint8_t>(Wire.read());
            const uint16_t ir = static_cast<uint16_t>((b0 << 8) | b1);
            const uint16_t red = static_cast<uint16_t>((b2 << 8) | b3);
            ++samples;
            irSum += ir;
            redSum += red;
            if (ir < irMin) irMin = ir;
            if (ir > irMax) irMax = ir;
            if (red < redMin) redMin = red;
            if (red > redMax) redMax = red;
            if (ir >= 65000u) ++irSat;
            if (red >= 65000u) ++redSat;
            if (ir == 0u) ++irZero;
            if (red == 0u) ++redZero;
          }
        }
      }
    }
    delay(5);
  }
  uint8_t ledCfg = 0, eLed = 0;
  max30100ReadReg(0x09, ledCfg, eLed);
  const uint32_t irDc = samples ? static_cast<uint32_t>(irSum / samples) : 0u;
  const uint32_t redDc = samples ? static_cast<uint32_t>(redSum / samples) : 0u;
  const uint16_t irP2p = samples ? static_cast<uint16_t>(irMax - irMin) : 0u;
  const uint16_t redP2p = samples ? static_cast<uint16_t>(redMax - redMin) : 0u;
  Serial.printf(
      "MAX30100 sample(2s): cfgIr=%s ledCfg=0x%02X samples=%lu fifoOvf=%u i2cErr=%lu | "
      "IR dc=%lu p2p=%u [%u..%u] sat=%lu zero=%lu | "
      "RED dc=%lu p2p=%u [%u..%u] sat=%lu zero=%lu\n",
      currentIrLedLabel, ledCfg,
      static_cast<unsigned long>(samples), static_cast<unsigned>(maxOvf),
      static_cast<unsigned long>(i2cErrs),
      static_cast<unsigned long>(irDc), static_cast<unsigned>(irP2p),
      static_cast<unsigned>(samples ? irMin : 0u), static_cast<unsigned>(irMax),
      static_cast<unsigned long>(irSat), static_cast<unsigned long>(irZero),
      static_cast<unsigned long>(redDc), static_cast<unsigned>(redP2p),
      static_cast<unsigned>(samples ? redMin : 0u), static_cast<unsigned>(redMax),
      static_cast<unsigned long>(redSat), static_cast<unsigned long>(redZero));
  // Clear pulse window so post-diagnostic beats start cleanly.
  pulseWindow.clear();
  lastPulseServiceAt = millis();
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
#ifdef MEDICARE_LAN_ENABLED
    const bool allowIndependentSurface = Lan::isTemperatureExamActive();
#else
    const bool allowIndependentSurface = false;
#endif
    surfaceFilter.observe(objectDetected, ambient, surface, allowIndependentSurface);
  } else {
    surfaceFilter.clear();
  }
  // Median from up to five reports, requiring three consistent recent values.
  const bool surfaceCandidate = surfaceFilter.estimate(1.5f, filteredSurface);

  // Non-blocking HC-SR04 positioning & proximity estimate (complementary to HW-511; never replaces objectDetected).
  SensorQuality::DistanceEstimate distEst{};
  distanceFilter.estimateDetailed(now, distEst);
  const int16_t filteredDistanceMm = distEst.distanceMm;
  const bool hasDistance = distEst.hasDistance;
  const SensorQuality::PositioningStatus positioningStatus = distEst.positioningStatus;
  const SensorQuality::PositioningStatus proximityState = distEst.proximityState;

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
  Lan::updateSensorDiagnostics(temperatureReady, pulseReady, distEst.ready, maxPulseGap,
                               filteredDistanceMm, hasDistance, positioningStatus,
                               proximityState, distEst.noEchoStreak);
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
  Serial.print(distEst.ready ? "true" : "false");
  Serial.print(",\"distanceMm\":");
  printNumberOrNull(filteredDistanceMm, hasDistance, 0);
  Serial.print(",\"positioningStatus\":\"");
  Serial.print(SensorQuality::positioningStatusName(positioningStatus));
  servicePulse();
  Serial.print("\",\"proximityState\":\"");
  Serial.print(SensorQuality::positioningStatusName(proximityState));
  Serial.print("\",\"distanceEchoUs\":");
  Serial.print(distEst.lastEchoUs);
  Serial.print(",\"distanceNoEcho\":");
  Serial.print(distEst.noEchoStreak);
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
    // Empirically selected lowest optimal IR current on COM5 (7.6/14.2/20.8/27.1 mA sweep):
    // balanced ~19k IR / ~15k RED DC, zero saturation, 13 beats/8s, half the power of 27.1 mA.
    pox.setIRLedCurrent(MAX30100_LED_CURR_14_2MA);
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
  // Flush MAX30100 FIFO AFTER BleScaleAdapter::begin() and Lan::begin() so boot latency (>160 ms)
  // never leaves the 16-sample FIFO deadlocked with fifoWr==fifoRd==0 and fifoOvf==15!
  if (pulseReady) {
    max30100ResetFifo();
    lastFifoWatchdogAt = millis();
  }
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
      } else if (strcmp(serialCmdBuf, "pulse status") == 0) {
        printPulseStatus();
      } else if (strcmp(serialCmdBuf, "pulse sample") == 0) {
        runPulseRawSample();
      } else if (strncmp(serialCmdBuf, "pulse curr ", 11) == 0) {
        const char* arg = serialCmdBuf + 11;
        if (!pulseReady) {
          Serial.println("MAX30100: sensor not ready");
        } else if (strcmp(arg, "7.6") == 0) {
          pox.setIRLedCurrent(MAX30100_LED_CURR_7_6MA);
          currentIrLedLabel = "7.6mA";
          totalBeatsDetected = 0; pulseWindow.clear();
          printPulseStatus();
        } else if (strcmp(arg, "14.2") == 0) {
          pox.setIRLedCurrent(MAX30100_LED_CURR_14_2MA);
          currentIrLedLabel = "14.2mA";
          totalBeatsDetected = 0; pulseWindow.clear();
          printPulseStatus();
        } else if (strcmp(arg, "20.8") == 0) {
          pox.setIRLedCurrent(MAX30100_LED_CURR_20_8MA);
          currentIrLedLabel = "20.8mA";
          totalBeatsDetected = 0; pulseWindow.clear();
          printPulseStatus();
        } else if (strcmp(arg, "27.1") == 0) {
          pox.setIRLedCurrent(MAX30100_LED_CURR_27_1MA);
          currentIrLedLabel = "27.1mA";
          totalBeatsDetected = 0; pulseWindow.clear();
          printPulseStatus();
        } else {
          Serial.println("MAX30100: usage 'pulse curr <7.6|14.2|20.8|27.1>'");
        }
      } else if (strcmp(serialCmdBuf, "hw511 status") == 0) {
        const bool rawLow = digitalRead(Pins::Object) == LOW;
        const double surfC = temperatureReady ? mlx.readObjectTempC() : NAN;
        const double ambC = temperatureReady ? mlx.readAmbientTempC() : NAN;
        SensorQuality::DistanceEstimate de{};
        distanceFilter.estimateDetailed(millis(), de);
        float filtC = NAN;
        const bool hasFilt = surfaceFilter.estimate(1.5f, filtC);
        Serial.printf("HW-511: pin27=%s rawDetected=%d debounced=%d lowEdges=%lu ambC=%.2f surfC=%.2f baseC=%.2f(has=%d) filtC=%.2f(ok=%d) tempExam=%d distMm=%d pos=%s\n",
                      rawLow ? "LOW(active)" : "HIGH(idle)", rawLow ? 1 : 0,
                      objectDetected ? 1 : 0, static_cast<unsigned long>(hw511LowEdges),
                      ambC, surfC,
                      surfaceFilter.baselineC(), surfaceFilter.hasBaseline() ? 1 : 0,
                      hasFilt ? filtC : NAN, hasFilt ? 1 : 0,
#ifdef MEDICARE_LAN_ENABLED
                      Lan::isTemperatureExamActive() ? 1 : 0,
#else
                      0,
#endif
                      static_cast<int>(de.distanceMm),
                      SensorQuality::positioningStatusName(de.positioningStatus));
      } else if (strcmp(serialCmdBuf, "dist status") == 0) {
        SensorQuality::DistanceEstimate de{};
        distanceFilter.estimateDetailed(millis(), de);
        const auto& c = distanceFilter.config();
        Serial.printf("HC-SR04: ready=%d fault=%d hasDist=%d mm=%d pos=%s prox=%s echoUs=%lu ok=%lu noEcho=%lu streak=%u outliers=%lu stuckHigh=%lu band=%d..%dmm presMax=%dmm echoPin=%d\n",
                      de.ready ? 1 : 0, de.fault ? 1 : 0, de.hasDistance ? 1 : 0,
                      static_cast<int>(de.distanceMm),
                      SensorQuality::positioningStatusName(de.positioningStatus),
                      SensorQuality::positioningStatusName(de.proximityState),
                      static_cast<unsigned long>(de.lastEchoUs),
                      static_cast<unsigned long>(de.echoOkCount),
                      static_cast<unsigned long>(de.noEchoCount),
                      static_cast<unsigned>(de.noEchoStreak),
                      static_cast<unsigned long>(de.outlierCount),
                      static_cast<unsigned long>(de.stuckHighCount),
                      static_cast<int>(c.measureMinMm), static_cast<int>(c.measureMaxMm),
                      static_cast<int>(c.presenceMaxMm),
                      digitalRead(Pins::DistanceEcho));
      } else if (strncmp(serialCmdBuf, "dist range ", 11) == 0) {
        int minVal = 0, maxVal = 0;
        if (sscanf(serialCmdBuf + 11, "%d %d", &minVal, &maxVal) == 2 &&
            minVal >= 20 && maxVal > minVal + 40 && maxVal <= 4000) {
          auto cfg = distanceFilter.config();
          cfg.measureMinMm = static_cast<int16_t>(minVal);
          cfg.measureMaxMm = static_cast<int16_t>(maxVal);
          distanceFilter.setConfig(cfg);
          Serial.printf("HC-SR04: updated measurement band to %d..%d mm\n", minVal, maxVal);
        } else {
          Serial.println("HC-SR04: usage 'dist range <minMm> <maxMm>' (20..4000, span > 40)");
        }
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

void serviceSurfaceTemp(uint32_t now) {
  if (!temperatureReady || !elapsed(now, lastSurfaceSampleAt, SurfaceSampleMs)) return;
  lastSurfaceSampleAt = now;
  const double ambient = mlx.readAmbientTempC();
  const double surface = mlx.readObjectTempC();
  servicePulse();
#ifdef MEDICARE_LAN_ENABLED
  const bool allowIndependentSurface = Lan::isTemperatureExamActive();
#else
  const bool allowIndependentSurface = false;
#endif
  surfaceFilter.observe(objectDetected, ambient, surface, allowIndependentSurface);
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
  serviceSurfaceTemp(now);
  updateIndicators(now);
  updateObject(now);
  if (elapsed(now, lastReportAt, ReportMs)) {
    lastReportAt = now;
    reportSensors(now);
    pollScaleSerialCommands();
  }
}
