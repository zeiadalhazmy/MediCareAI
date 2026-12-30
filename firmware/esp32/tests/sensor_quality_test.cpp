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

  // P27-B07: HC-SR04 DistanceFilter (full 20..4000 mm band, outlier rejection, No-Echo vs
  // sensor_fault, ECHO stuck-HIGH fault + recovery, hysteresis, transition debounce,
  // approaching/moving_away trends, unstable jitter, rapid walk-by rejection, configurable band).
  int16_t rawMm = 0;
  assert(!echoUsToDistanceMm(0, rawMm));          // No-Echo NEVER becomes 0 mm
  assert(!echoUsToDistanceMm(50, rawMm));         // < 20 mm rejected
  assert(!echoUsToDistanceMm(25000, rawMm));      // > 4000 mm / timeout rejected
  assert(echoUsToDistanceMm(1749, rawMm) && rawMm >= 299 && rawMm <= 301);   // ~300 mm
  assert(echoUsToDistanceMm(17493, rawMm) && rawMm >= 2995 && rawMm <= 3005); // ~3000 mm (within 4000 mm)

  DistanceFilter dist;
  DistanceEstimate est{};
  int16_t dMm = 0;
  PositioningStatus pos = PositioningStatus::Unavailable;

  // 1. Boot startup -> Unknown before 12 misses, then SensorFault if never echoed; recovers on valid echoes!
  for (uint32_t i = 0; i < 5; ++i) dist.observeEchoUs(100 + i * 120, 0, false, false);
  dist.estimateDetailed(700, est);
  assert(!est.ready && !est.fault && est.positioningStatus == PositioningStatus::Unknown);
  for (uint32_t i = 5; i < 12; ++i) dist.observeEchoUs(100 + i * 120, 0, false, false);
  dist.estimateDetailed(1600, est);
  assert(!est.ready && est.fault && est.positioningStatus == PositioningStatus::SensorFault);

  // Automatic recovery once valid echoes arrive (~300 mm -> 1749 us -> InRange)
  dist.observeEchoUs(2000, 1749, true);
  dist.observeEchoUs(2120, 1760, true);
  assert(!dist.estimate(2150, dMm, pos)); // needs 3 consistent samples
  dist.observeEchoUs(2240, 1740, true);
  dist.estimateDetailed(2260, est);
  assert(est.ready && !est.fault && est.hasDistance && est.stable);
  assert(est.distanceMm >= 298 && est.distanceMm <= 303 && est.positioningStatus == PositioningStatus::InRange);

  // 2. Single multipath outlier spike (11000 us -> ~1886 mm) rejected without blanking steady reading
  dist.observeEchoUs(2360, 11000, true);
  dist.estimateDetailed(2380, est);
  assert(est.hasDistance && est.positioningStatus == PositioningStatus::InRange && est.outlierCount >= 1);

  // 3. Hysteresis & debounce at calibrated 80 mm boundary: 70 mm (within 20 mm hysteresis band) stays InRange!
  //    Even dropping to 52 mm (< 80 - 20 = 60 mm) does NOT flip immediately until held >= 300 ms!
  dist.observeEchoUs(2480, 408, true); // ~70 mm
  dist.observeEchoUs(2600, 408, true);
  dist.observeEchoUs(2720, 408, true);
  dist.estimateDetailed(2740, est);
  assert(est.hasDistance && est.positioningStatus == PositioningStatus::InRange); // hysteresis holds!

  dist.observeEchoUs(2840, 303, true); // ~52 mm (< 80 - 20 = 60 mm)
  dist.observeEchoUs(2960, 303, true);
  dist.observeEchoUs(3080, 303, true);
  dist.estimateDetailed(3100, est);
  assert(est.positioningStatus == PositioningStatus::InRange); // debounce not yet elapsed (< 300 ms)
  dist.observeEchoUs(3420, 303, true);
  dist.estimateDetailed(3450, est);
  assert(est.positioningStatus == PositioningStatus::TooClose); // committed after >= 300 ms!

  // 4. Genuine step move to ~700 mm (4082 us) tracks cleanly after 2nd consistent sample + debounce
  dist.observeEchoUs(3600, 4082, true);
  dist.observeEchoUs(3720, 4090, true);
  dist.observeEchoUs(3840, 4075, true);
  dist.observeEchoUs(4180, 4082, true);
  dist.estimateDetailed(4200, est);
  assert(est.hasDistance && est.distanceMm >= 695 && est.distanceMm <= 705 && est.positioningStatus == PositioningStatus::TooFar);

  // 5. Healthy No-Echo open space (4 consecutive misses on previously working sensor -> NoTarget, ready=true)
  dist.observeEchoUs(4320, 0, false);
  assert(dist.estimate(4350, dMm, pos)); // single miss tolerated
  dist.observeEchoUs(4440, 0, false);
  dist.observeEchoUs(4560, 0, false);
  dist.observeEchoUs(4680, 0, false);
  dist.estimateDetailed(4700, est);
  assert(est.ready && !est.fault && !est.hasDistance && est.positioningStatus == PositioningStatus::NoTarget);
  assert(est.proximityState == PositioningStatus::NoTarget);

  // 6. Rapid walk-by (< 800 ms) must NOT assert sustainedPresence / TargetDetected; sustained (>= 800 ms) DOES!
  dist.observeEchoUs(5000, 4665, true); // ~800 mm (within presenceMax=1500, interactionMax=1000)
  dist.observeEchoUs(5120, 4670, true);
  dist.observeEchoUs(5240, 4660, true);
  dist.estimateDetailed(5300, est);
  assert(est.hasDistance && !est.sustainedPresence && est.proximityState == PositioningStatus::Unknown);
  dist.observeEchoUs(5850, 4665, true);
  dist.estimateDetailed(5900, est);
  assert(est.sustainedPresence && est.proximityState == PositioningStatus::TargetDetected);

  // 7. Approaching and MovingAway trend detection
  dist.clear();
  dist.observeEchoUs(6000, 5248, true); // ~900 mm
  dist.observeEchoUs(6120, 4956, true); // ~850 mm
  dist.observeEchoUs(6240, 4665, true); // ~800 mm
  dist.observeEchoUs(6360, 4373, true); // ~750 mm
  dist.estimateDetailed(6380, est);
  assert(est.proximityState == PositioningStatus::Approaching);

  dist.clear();
  dist.observeEchoUs(7000, 3500, true); // ~600 mm
  dist.observeEchoUs(7120, 3790, true); // ~650 mm
  dist.observeEchoUs(7240, 4082, true); // ~700 mm
  dist.observeEchoUs(7360, 4373, true); // ~750 mm
  dist.estimateDetailed(7380, est);
  assert(est.proximityState == PositioningStatus::MovingAway);

  // 8. Unstable jitter detection (contradictory spread > 50 mm -> Unstable, never false InRange)
  dist.clear();
  dist.observeEchoUs(8000, 1200, true); // ~206 mm
  dist.observeEchoUs(8120, 2400, true); // ~412 mm
  dist.observeEchoUs(8240, 1500, true); // ~257 mm
  dist.observeEchoUs(8360, 2900, true); // ~497 mm
  dist.estimateDetailed(8380, est);
  assert(!est.stable && est.positioningStatus == PositioningStatus::Unstable);

  // 9. ECHO stuck-HIGH fault (8 consecutive stuckHigh ~1s -> SensorFault, ready=false) + automatic recovery
  for (uint32_t i = 0; i < 8; ++i) {
    dist.observeEchoUs(9000 + i * 120, 0, false, true);
  }
  dist.estimateDetailed(9960, est);
  assert(est.fault && !est.ready && est.positioningStatus == PositioningStatus::SensorFault);
  // Recovers once ECHO releases and 3 valid echoes return
  dist.observeEchoUs(10200, 1749, true, false);
  dist.observeEchoUs(10320, 1749, true, false);
  dist.observeEchoUs(10440, 1749, true, false);
  dist.estimateDetailed(10460, est);
  assert(!est.fault && est.ready && est.hasDistance && est.positioningStatus == PositioningStatus::InRange);

  // 10. Stale (> 3000 ms) clears and returns NoTarget with stale=true
  dist.estimateDetailed(13600, est);
  assert(!est.hasDistance && est.stale && est.positioningStatus == PositioningStatus::NoTarget);

  // 11. Configurable measurement thresholds (e.g. 100..250 mm)
  PositioningConfig customCfg{};
  customCfg.measureMinMm = 100;
  customCfg.measureMaxMm = 250;
  dist.resetAll();
  dist.setConfig(customCfg);
  dist.observeEchoUs(14000, 1166, true); // ~200 mm -> InRange under 100..250
  dist.observeEchoUs(14120, 1166, true);
  dist.observeEchoUs(14240, 1166, true);
  dist.estimateDetailed(14260, est);
  assert(est.hasDistance && est.positioningStatus == PositioningStatus::InRange);

  std::cout << "PASS P16/P27-B02/P27-B07 sensor stability, HC-SR04 intelligent positioning engine (hysteresis, debounce, outliers, trends, stuck-HIGH fault, recovery, walk-by filter), independent HR/SpO2, artifact rejection, surface filter, debounce, expiry and rollover\n";
}
