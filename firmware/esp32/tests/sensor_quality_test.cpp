#include "../MediCareAI/SensorQuality.h"
#include <cassert>
#include <iostream>
using namespace SensorQuality;
int main() {
  DebouncedObject detector;
  detector.reset(false, 0);
  assert(!detector.update(true, 10));
  assert(!detector.update(false, 100));
  assert(!detector.update(true, 200));
  assert(!detector.update(true, 499));
  assert(detector.update(true, 500));
  assert(detector.update(false, 510));
  assert(detector.update(true, 600));
  assert(detector.update(false, 700));
  assert(!detector.update(false, 1200));
  detector.reset(true, UINT32_MAX - 100);
  assert(detector.update(true, 200));
  Window<5> surface;
  float value = 0;
  surface.push(31); surface.push(31.2f);
  assert(!surface.estimate(1.5, value));
  surface.push(43.7f);
  assert(!surface.estimate(1.5, value));
  surface.push(31.3f); surface.push(31.1f); surface.push(31.2f);
  assert(surface.estimate(1.5, value) && value == 31.2f);
  surface.push(40); surface.push(41);
  // Two changed reports do not yet outweigh the three steady reports.
  assert(surface.estimate(1.5, value) && value == 31.3f);
  surface.push(40.5f);
  assert(surface.estimate(1.5, value) && value == 40);
  surface.clear(); assert(!surface.estimate(1.5, value));
  surface.push(31); surface.push(39); surface.push(43); surface.push(32); surface.push(40);
  assert(!surface.estimate(1.5, value));
  surface.push(NAN); assert(!surface.estimate(1.5, value));

  PulseWindow pulse;
  float bpm = 0; uint8_t spo2 = 0;
  pulse.onBeat(1000, 68, 94);
  assert(!pulse.estimate(1100, bpm, spo2));
  pulse.onBeat(1850, 70, 95);
  assert(!pulse.estimate(1900, bpm, spo2));
  pulse.onBeat(2700, 69, 94);
  assert(pulse.estimate(2800, bpm, spo2) && bpm == 69 && spo2 == 94);
  pulse.onBeat(3500, 39, 94);
  assert(pulse.estimate(3600, bpm, spo2) && bpm == 69);
  pulse.onBeat(4400, 69, 94);
  pulse.onBeat(5300, 68, 95);
  pulse.onBeat(6200, 70, 94);
  assert(pulse.estimate(6300, bpm, spo2) && bpm == 69);
  assert(!pulse.estimate(9200, bpm, spo2));
  pulse.onBeat(10000, 69, 94); // not allowed to reuse expired window
  assert(!pulse.estimate(10001, bpm, spo2));
  pulse.onBeat(10900, 0, 0); // invalid estimate clears window
  pulse.onBeat(11800, 69, 94);
  assert(!pulse.estimate(11801, bpm, spo2));
  pulse.clear();
  assert(!pulse.estimate(12000, bpm, spo2));
  // Preliminary MAX30100 warm-up beats with valid bpm and spo2==0 preserve bpm_
  // and allow heart rate to report independently once 3 consistent beats arrive,
  // while spo2 remains unavailable (false) until 3 consistent valid SpO2 samples arrive.
  bool hasBpm = false, hasSpo2 = false;
  pulse.onBeat(13000, 74, 0);
  pulse.onBeat(13800, 75, 0);
  assert(!pulse.estimatePartial(13900, bpm, hasBpm, spo2, hasSpo2));
  pulse.onBeat(14600, 74, 0);
  assert(pulse.estimatePartial(14700, bpm, hasBpm, spo2, hasSpo2));
  assert(hasBpm && bpm == 74 && !hasSpo2 && spo2 == 0);
  assert(!pulse.estimate(14700, bpm, spo2)); // combined estimate still waits for SpO2

  // Single transient SpO2 glitch (e.g. 42) must NOT wipe steady heart rate window!
  pulse.onBeat(15400, 75, 42);
  assert(pulse.estimatePartial(15500, bpm, hasBpm, spo2, hasSpo2));
  assert(hasBpm && bpm == 75 && !hasSpo2);

  // Single transient BPM motion artifact (e.g. 255) must NOT wipe steady heart rate window!
  pulse.onBeat(16000, 255, 98);
  assert(pulse.estimatePartial(16050, bpm, hasBpm, spo2, hasSpo2));
  assert(hasBpm && bpm == 75);

  // Valid SpO2 samples lock cleanly alongside HR.
  pulse.onBeat(16600, 74, 97);
  pulse.onBeat(17400, 75, 98);
  pulse.onBeat(18200, 74, 97);
  assert(pulse.estimate(18300, bpm, spo2) && bpm == 74 && spo2 == 97);

  // Two consecutive implausible BPM artifacts clear the window (genuine instability).
  pulse.onBeat(19000, 260, 97);
  pulse.onBeat(19600, 270, 97);
  assert(!pulse.estimatePartial(19700, bpm, hasBpm, spo2, hasSpo2));

  // Finger removal (bpm == 0) clears immediately on first beat.
  pulse.onBeat(20500, 72, 98);
  pulse.onBeat(21300, 73, 98);
  pulse.onBeat(22100, 72, 98);
  assert(pulse.estimate(22200, bpm, spo2));
  pulse.onBeat(22900, 0, 0);
  assert(!pulse.estimatePartial(23000, bpm, hasBpm, spo2, hasSpo2));

  // Stale gap > 3000 ms expires the window cleanly.
  pulse.onBeat(24000, 72, 98);
  pulse.onBeat(24800, 73, 98);
  pulse.onBeat(25600, 72, 98);
  assert(!pulse.estimate(28700, bpm, spo2));

  // MLX90614 SurfaceFilter: ambient fault rejection, single I2C glitch tolerance, 2-glitch clear,
  // and immediate clear when object leaves binary IR sensor.
  SurfaceFilter sf;
  float surfOut = 0;
  sf.observe(true, 25.0, 34.2);
  sf.observe(true, 25.0, 34.4);
  sf.observe(true, 25.0, 34.3);
  assert(sf.estimate(1.5f, surfOut) && surfOut > 34.2f && surfOut < 34.4f);
  // Single shared-I2C read glitch (1037.55 C NACK or invalid ambient) does not wipe steady window
  sf.observe(true, 25.0, 1037.55);
  assert(sf.estimate(1.5f, surfOut));
  // Valid read resets glitch counter
  sf.observe(true, 25.1, 34.3);
  assert(sf.estimate(1.5f, surfOut));
  // Two consecutive invalid ambient/surface reads clear window
  sf.observe(true, 1037.55, 34.3);
  sf.observe(true, NAN, 34.3);
  assert(!sf.estimate(1.5f, surfOut));
  // Re-establish and verify target absence clears immediately
  sf.observe(true, 25.0, 34.1);
  sf.observe(true, 25.0, 34.2);
  sf.observe(true, 25.0, 34.1);
  assert(sf.estimate(1.5f, surfOut));
  sf.observe(false, 25.0, 34.1);
  assert(!sf.estimate(1.5f, surfOut));

  // P27-B02: HC-SR04 DistanceFilter (positioning only, non-blocking echo validation, outlier rejection,
  // No-Echo handling, and stale expiry).
  int16_t rawMm = 0;
  assert(!echoUsToDistanceMm(0, rawMm));
  assert(!echoUsToDistanceMm(50, rawMm));       // < 20 mm rejected
  assert(!echoUsToDistanceMm(25000, rawMm));    // > 2000 mm / No-Echo rejected
  assert(echoUsToDistanceMm(1749, rawMm) && rawMm >= 299 && rawMm <= 301); // ~300 mm

  DistanceFilter dist;
  int16_t dMm = 0;
  PositioningStatus pos = PositioningStatus::Unavailable;
  // Build steady ~300 mm target (1749 us) -> in_range
  dist.observeEchoUs(1000, 1749, true);
  dist.observeEchoUs(1250, 1760, true);
  assert(!dist.estimate(1300, dMm, pos)); // needs 3 consistent samples
  dist.observeEchoUs(1500, 1740, true);
  assert(dist.estimate(1600, dMm, pos));
  assert(dMm >= 298 && dMm <= 303 && pos == PositioningStatus::InRange);

  // Single multipath outlier (11000 us -> ~1886 mm) must NOT blank steady reading
  dist.observeEchoUs(1750, 11000, true);
  assert(dist.estimate(1800, dMm, pos) && pos == PositioningStatus::InRange);

  // Single No-Echo glitch tolerated; 3 consecutive No-Echo misses clear cleanly
  dist.observeEchoUs(2000, 0, false);
  assert(dist.estimate(2050, dMm, pos));
  dist.observeEchoUs(2250, 0, false);
  dist.observeEchoUs(2500, 0, false);
  assert(!dist.estimate(2550, dMm, pos) && pos == PositioningStatus::Unavailable);

  // Too close (~100 mm -> 583 us)
  dist.observeEchoUs(3000, 583, true);
  dist.observeEchoUs(3250, 590, true);
  dist.observeEchoUs(3500, 580, true);
  assert(dist.estimate(3600, dMm, pos) && pos == PositioningStatus::TooClose);

  // Too far (~700 mm -> 4082 us)
  dist.clear();
  dist.observeEchoUs(4000, 4082, true);
  dist.observeEchoUs(4250, 4100, true);
  dist.observeEchoUs(4500, 4070, true);
  assert(dist.estimate(4600, dMm, pos) && pos == PositioningStatus::TooFar);

  // Stale (> 3000 ms) clears and returns unavailable
  assert(!dist.estimate(7600, dMm, pos) && pos == PositioningStatus::Unavailable);

  std::cout << "PASS P16/P27-B02 sensor stability, HC-SR04 distance filter, independent HR/SpO2, artifact rejection, surface filter, debounce, expiry and rollover\n";
}
