#include <Arduino.h>
#include <Wire.h>
#include <Adafruit_MLX90614.h>
#include <MAX30100_PulseOximeter.h>
#include <math.h>

// P11-02B: local acquisition plus optional provisioned LAN transport.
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
constexpr uint32_t ObjectDebounceMs = 40;
constexpr uint32_t BeatTimeoutMs = 3000;
constexpr uint8_t StableReportsRequired = 3;

// Experimental candidate ranges, not clinical reference ranges.
constexpr float MinCandidateBpm = 30.0f;
constexpr float MaxCandidateBpm = 220.0f;
constexpr uint8_t MinCandidateSpO2 = 50;

Adafruit_MLX90614 mlx;
PulseOximeter pox;

bool temperatureReady = false;
bool pulseReady = false;
bool rawObject = false;
bool objectDetected = false;
uint32_t objectChangedAt = 0;
uint32_t lastReportAt = 0;
uint32_t lastBeatAt = 0;
bool beatSeen = false;
uint8_t beatsInRun = 0;
uint8_t stableReports = 0;

bool elapsed(uint32_t now, uint32_t since, uint32_t interval) {
  return static_cast<uint32_t>(now - since) >= interval;
}

void onBeatDetected() {
  const uint32_t now = millis();
  if (!beatSeen || elapsed(now, lastBeatAt, BeatTimeoutMs)) {
    beatsInRun = 0;
    stableReports = 0;
  }
  beatSeen = true;
  lastBeatAt = now;
  if (beatsInRun < 255) {
    ++beatsInRun;
  }
}

void updateObject(uint32_t now) {
  const bool current = digitalRead(Pins::Object) == LOW;
  if (current != rawObject) {
    rawObject = current;
    objectChangedAt = now;
  }
  if (elapsed(now, objectChangedAt, ObjectDebounceMs)) {
    objectDetected = rawObject;
  }
}

bool validPulseCandidate(uint32_t now, float bpm, uint8_t spo2) {
  if (!pulseReady || !beatSeen || elapsed(now, lastBeatAt, BeatTimeoutMs)) {
    beatSeen = false;
    beatsInRun = 0;
    stableReports = 0;
    return false;
  }
  if (beatsInRun < 3 || !isfinite(bpm) || bpm < MinCandidateBpm ||
      bpm > MaxCandidateBpm || spo2 < MinCandidateSpO2 || spo2 > 100) {
    stableReports = 0;
    return false;
  }
  if (stableReports < StableReportsRequired) {
    ++stableReports;
  }
  return stableReports >= StableReportsRequired;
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

  // Keep the optical sensor serviced around the other I2C reads.
  if (pulseReady) {
    pox.update();
  }
  const float bpm = pulseReady ? pox.getHeartRate() : NAN;
  const uint8_t spo2 = pulseReady ? pox.getSpO2() : 0;
  const bool pulseCandidate = validPulseCandidate(millis(), bpm, spo2);
  const bool surfaceCandidate = temperatureReady && isfinite(surface) &&
                                surface >= 0.0 && surface <= 60.0;

#ifdef MEDICARE_LAN_ENABLED
  Lan::submit({millis(), surface, bpm, spo2, surfaceCandidate, pulseCandidate,
               objectDetected});
#endif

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
  printNumberOrNull(surface, surfaceCandidate, 2);
  Serial.print(",\"rawBpm\":");
  printNumberOrNull(bpm, pulseReady && bpm > 0, 1);
  Serial.print(",\"rawSpO2\":");
  printNumberOrNull(spo2, pulseReady && spo2 > 0, 0);
  Serial.print(",\"heartRateBpm\":");
  printNumberOrNull(bpm, pulseCandidate, 1);
  Serial.print(",\"spo2Percent\":");
  printNumberOrNull(spo2, pulseCandidate, 0);
  Serial.print(",\"objectDetected\":");
  Serial.print(objectDetected ? "true" : "false");
  Serial.print(",\"pulseCandidate\":");
  Serial.print(pulseCandidate ? "true" : "false");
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
  rawObject = digitalRead(Pins::Object) == LOW;
  objectDetected = rawObject;
  objectChangedAt = millis();
  lastReportAt = millis();

#ifdef MEDICARE_LAN_ENABLED
  Serial.println("MediCareAI P11-02B LAN SENSOR TEST");
  Lan::begin();
#else
  Serial.println("MediCareAI P11-01 LOCAL SENSOR TEST");
#endif
  Serial.println("Educational prototype; no clinical interpretation.");
}

void loop() {
  if (pulseReady) {
    pox.update();
  }
  const uint32_t now = millis();
  updateObject(now);
  if (elapsed(now, lastReportAt, ReportMs)) {
    lastReportAt = now;
    reportSensors(now);
  }
}
