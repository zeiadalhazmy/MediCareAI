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
  // without emitting until 3 consistent valid SpO2 samples arrive.
  pulse.onBeat(13000, 74, 0);
  pulse.onBeat(13800, 75, 0);
  assert(!pulse.estimate(13900, bpm, spo2));
  pulse.onBeat(14600, 74, 97);
  assert(!pulse.estimate(14700, bpm, spo2));
  pulse.onBeat(15400, 75, 98);
  assert(!pulse.estimate(15500, bpm, spo2));
  pulse.onBeat(16200, 74, 97);
  assert(pulse.estimate(16300, bpm, spo2) && bpm == 74 && spo2 == 97);
  // Stale gap still expires the window cleanly.
  assert(!pulse.estimate(19500, bpm, spo2));
  std::cout << "PASS sensor stability, debounce, invalidation, expiry, warm-up and rollover\n";
}
