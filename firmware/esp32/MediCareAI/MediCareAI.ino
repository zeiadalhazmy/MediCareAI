#include <Arduino.h>
#include <Wire.h>
#include <Adafruit_MLX90614.h>
#include <MAX30100_PulseOximeter.h>
#include <math.h>
#include "SensorQuality.h"

// P11-03: live experimental acquisition plus optional provisioned LAN transport.
#if __has_include("DeviceSecrets.h")
#include "LanTransport.h"
#define MEDICARE_LAN_ENABLED 1
#endif
namespace Pins {
constexpr uint8_t I2cSda = 21;
constexpr uint8_t I2cScl = 22;
constexpr uint8_t Object = 27;
constexpr uint8_t Red = 18;
constexpr uint8_t Yellow = 19;
constexpr uint8_t Blue = 23;
constexpr uint8_t Buzzer = 25;
}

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
bool pulseServiced = false;
bool beatPending = false;
SensorQuality::DebouncedObject objectFilter;
SensorQuality::Window<3> surfaceWindow;
SensorQuality::PulseWindow pulseWindow;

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
  if (!objectDetected) surfaceWindow.clear();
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
  const bool pulseCandidate = pulseReady && pulseWindow.estimate(millis(), bpm, spo2);
  const bool surfaceRawValid = temperatureReady && isfinite(surface) &&
                               surface >= 0.0 && surface <= 60.0;
  float filteredSurface = NAN;
  if (surfaceRawValid && objectDetected) surfaceWindow.push(static_cast<float>(surface));
  else surfaceWindow.clear();
  // Three reports, median only after a steady target; no clamping or invented offset.
  const bool surfaceCandidate = surfaceWindow.estimate(1.5f, filteredSurface);

#ifdef MEDICARE_LAN_ENABLED
  Lan::submit({millis(), sensorGeneration, filteredSurface, bpm, spo2, surfaceCandidate, pulseCandidate,
               objectDetected});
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
  printNumberOrNull(ambient, temperatureReady, 2);
  Serial.print(",\"surfaceC\":");
  printNumberOrNull(surface, surfaceRawValid, 2);
  Serial.print(",\"filteredSurfaceC\":");
  printNumberOrNull(filteredSurface, surfaceCandidate, 2);
  Serial.print(",\"rawBpm\":");
  printNumberOrNull(rawBpm, pulseReady && rawBpm > 0, 1);
  Serial.print(",\"rawSpO2\":");
  printNumberOrNull(rawSpO2, pulseReady && rawSpO2 > 0, 0);
  Serial.print(",\"heartRateBpm\":");
  printNumberOrNull(bpm, pulseCandidate, 1);
  Serial.print(",\"spo2Percent\":");
  printNumberOrNull(spo2, pulseCandidate, 0);
  Serial.print(",\"objectDetected\":");
  Serial.print(objectDetected ? "true" : "false");
  Serial.print(",\"pulseCandidate\":");
  Serial.print(pulseCandidate ? "true" : "false");
  Serial.print(",\"maxPulseGapMs\":");
  Serial.print(maxPulseGap);
  maxPulseGap = 0;
  Serial.println("}");
}

void setup() {
  Serial.begin(115200);

  // Outputs intentionally inactive until LED resistors and buzzer
  // voltage/current/driver suitability have been verified.
  pinMode(Pins::Red, INPUT);
  pinMode(Pins::Yellow, INPUT);
  pinMode(Pins::Blue, INPUT);
  pinMode(Pins::Buzzer, INPUT);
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

#ifdef MEDICARE_LAN_ENABLED
  Serial.println("MediCareAI P11-03 LIVE SENSOR TEST");
  Lan::begin();
#else
  Serial.println("MediCareAI P11-01 LOCAL SENSOR TEST");
#endif
  Serial.println("Educational prototype; no clinical interpretation.");
}

void loop() {
#ifdef MEDICARE_LAN_ENABLED
  const uint32_t currentGeneration = Lan::generation();
  if (sensorGeneration != currentGeneration) {
    sensorGeneration = currentGeneration;
    surfaceWindow.clear();
    pulseWindow.clear();
    objectFilter.reset(digitalRead(Pins::Object) == LOW, millis());
  }
#endif
  servicePulse();
  const uint32_t now = millis();
  updateObject(now);
  if (elapsed(now, lastReportAt, ReportMs)) {
    lastReportAt = now;
    reportSensors(now);
  }
}
