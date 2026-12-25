#include "../MediCareAI/Indicators.h"
#include <cassert>
#include <iostream>

int main() {
  using namespace Indicators;

  // 1. Default safety configuration & polarity mapping
  {
    HardwareConfig def{};
    assert(def.bluePin == 23);
    assert(def.yellowPin == 19);
    assert(def.redPin == 18);
    assert(def.buzzerPin == 25);
    assert(def.ledActiveHigh == true);
    assert(def.buzzerEnabled == false); // Disabled by default until physical verification
    assert(def.buzzerMode == BuzzerMode::Active);
    assert(def.buzzerActiveHigh == true);

    assert(physicalLevel(true, true) == true);
    assert(physicalLevel(false, true) == false);
    assert(physicalLevel(true, false) == false);
    assert(physicalLevel(false, false) == true);
  }

  // 2. Startup Blue blink -> Connected steady -> Active exam Yellow blink -> Idle
  {
    HardwareConfig cfg{};
    cfg.buzzerEnabled = false;
    Controller ctrl(cfg);
    ctrl.reset(0);

    Input in{};
    in.network = NetworkState::Starting;
    auto o0 = ctrl.update(in, 0);
    assert(o0.blueOn && !o0.yellowOn && !o0.redOn && !o0.buzzerLogicalOn && !o0.buzzerDriveOn);

    auto o499 = ctrl.update(in, 499);
    assert(o499.blueOn);
    auto o500 = ctrl.update(in, 500);
    assert(!o500.blueOn);
    auto o1000 = ctrl.update(in, 1000);
    assert(o1000.blueOn);

    // Connected & ready (no exam): Blue steady, Yellow off, Red off
    in.network = NetworkState::Connected;
    auto c0 = ctrl.update(in, 1200);
    assert(c0.blueOn && !c0.yellowOn && !c0.redOn);
    auto c2000 = ctrl.update(in, 3200);
    assert(c2000.blueOn && !c2000.yellowOn && !c2000.redOn);

    // Active examination: Blue stays steady, Yellow blinks every 500 ms
    in.examActive = true;
    auto e0 = ctrl.update(in, 4000);
    assert(e0.blueOn && e0.yellowOn && !e0.redOn);
    auto e499 = ctrl.update(in, 4499);
    assert(e499.blueOn && e499.yellowOn);
    auto e500 = ctrl.update(in, 4500);
    assert(e500.blueOn && !e500.yellowOn);
    auto e1000 = ctrl.update(in, 5000);
    assert(e1000.blueOn && e1000.yellowOn);

    // Session ends -> Yellow off, Blue steady
    in.examActive = false;
    auto idle = ctrl.update(in, 5200);
    assert(idle.blueOn && !idle.yellowOn && !idle.redOn);
  }

  // 3. Buzzer disabled by default suppresses physical drive while tracking logical events
  {
    HardwareConfig cfg{};
    assert(!cfg.buzzerEnabled);
    Controller ctrl(cfg);
    ctrl.reset(1000);

    Input in{};
    in.network = NetworkState::Connected;
    in.completedExamSeq = 1;
    auto o = ctrl.update(in, 1000);
    assert(o.triggeredEvent == BuzzerEvent::ExamCompleted);
    assert(o.buzzerLogicalOn == true);
    assert(o.buzzerDriveOn == false);
    assert(o.buzzerFreqHz == 0);

    // Must not re-trigger on repeated ticks
    auto o2 = ctrl.update(in, 1050);
    assert(o2.triggeredEvent == BuzzerEvent::None);
    assert(o2.buzzerLogicalOn == true);
    assert(o2.buzzerDriveOn == false);

    // Completes after CompletionBeepMs (180 ms)
    auto oDone = ctrl.update(in, 1180);
    assert(!oDone.buzzerLogicalOn && !oDone.buzzerDriveOn && oDone.activeEvent == BuzzerEvent::None);
  }

  // 4. Enabled Passive & Active buzzer waveforms, timing, and repeated-event suppression
  {
    HardwareConfig cfg{};
    cfg.buzzerEnabled = true;
    cfg.buzzerMode = BuzzerMode::Passive;
    cfg.buzzerActiveHigh = false;
    Controller ctrl(cfg);
    ctrl.reset(0);

    Input in{};
    in.network = NetworkState::Connected;
    ctrl.update(in, 100);

    // Confirmed completion: single short pulse [1000, 1180) at completionFreqHz
    in.completedExamSeq = 1;
    auto b0 = ctrl.update(in, 1000);
    assert(b0.triggeredEvent == BuzzerEvent::ExamCompleted);
    assert(b0.buzzerDriveOn && b0.buzzerFreqHz == cfg.completionFreqHz);

    auto bMid = ctrl.update(in, 1179);
    assert(bMid.triggeredEvent == BuzzerEvent::None);
    assert(bMid.buzzerDriveOn && bMid.buzzerFreqHz == cfg.completionFreqHz);

    auto bEnd = ctrl.update(in, 1180);
    assert(!bEnd.buzzerDriveOn && bEnd.buzzerFreqHz == 0 && bEnd.activeEvent == BuzzerEvent::None);

    // Staying at completedExamSeq == 1 must never buzz again
    auto bLater = ctrl.update(in, 5000);
    assert(!bLater.buzzerDriveOn && bLater.triggeredEvent == BuzzerEvent::None);

    // Connection loss: Red blinks at 300 ms, Blue & Yellow off, one-time double-chirp technical failure
    in.network = NetworkState::ConnectionLost;
    in.examActive = true; // Must not blink Yellow when connection is lost
    auto f0 = ctrl.update(in, 10000);
    assert(!f0.blueOn && !f0.yellowOn && f0.redOn);
    assert(f0.triggeredEvent == BuzzerEvent::TechnicalFailure);
    assert(f0.buzzerDriveOn && f0.buzzerFreqHz == cfg.failureFreqHz);

    // Gap [10120, 10220)
    auto fGap = ctrl.update(in, 10120);
    assert(!fGap.buzzerDriveOn && fGap.buzzerFreqHz == 0 && fGap.activeEvent == BuzzerEvent::TechnicalFailure);

    // Second chirp [10220, 10340) + Red blink toggle at 10300
    auto fSecond = ctrl.update(in, 10220);
    assert(fSecond.buzzerDriveOn && fSecond.buzzerFreqHz == cfg.failureFreqHz && fSecond.redOn);

    auto fRedOff = ctrl.update(in, 10300);
    assert(!fRedOff.redOn && fRedOff.buzzerDriveOn);

    // Failure pulse finished at 10340
    auto fDone = ctrl.update(in, 10340);
    assert(!fDone.buzzerDriveOn && fDone.activeEvent == BuzzerEvent::None);

    // Staying disconnected for 60s must NEVER re-trigger buzzer
    for (uint32_t t = 11000; t <= 70000; t += 1000) {
      auto stay = ctrl.update(in, t);
      assert(stay.triggeredEvent == BuzzerEvent::None);
      assert(!stay.buzzerDriveOn);
    }

    // Brief flap within FaultCooldownMs (15s) after recovery must be suppressed
    in.network = NetworkState::Connected;
    ctrl.update(in, 71000);
    in.network = NetworkState::ConnectionLost;
    // Note: lastFaultAlertAt_ was 10000, so 72000 - 10000 > 15000 -> legitimate new outage triggers once
    auto newOutage = ctrl.update(in, 72000);
    assert(newOutage.triggeredEvent == BuzzerEvent::TechnicalFailure && newOutage.buzzerDriveOn);

    // Now flap quickly at 73000 -> 74000 (only 2s since last alert at 72000) -> suppressed by cooldown!
    in.network = NetworkState::Connected;
    ctrl.update(in, 73000);
    in.network = NetworkState::ConnectionLost;
    auto flap = ctrl.update(in, 74000);
    assert(flap.triggeredEvent == BuzzerEvent::None && !flap.buzzerDriveOn);
  }

  // 5. Sensor initialization failure: Red steady (overrides blink), Blue off, one-time alert
  {
    HardwareConfig cfg{};
    cfg.buzzerEnabled = true;
    cfg.buzzerMode = BuzzerMode::Active;
    Controller ctrl(cfg);
    ctrl.reset(0);

    Input in{};
    in.network = NetworkState::Connected;
    in.sensorInitFailed = true;
    auto s0 = ctrl.update(in, 500);
    assert(!s0.blueOn && !s0.yellowOn && s0.redOn);
    assert(s0.triggeredEvent == BuzzerEvent::TechnicalFailure && s0.buzzerDriveOn);

    // Even if connection is also lost, Red remains STEADY (not blinking) and buzzer does not repeat
    in.network = NetworkState::ConnectionLost;
    for (uint32_t t = 900; t <= 5000; t += 100) {
      auto s = ctrl.update(in, t);
      assert(s.redOn == true);
      assert(!s.blueOn);
      assert(s.triggeredEvent == BuzzerEvent::None);
      assert(!s.buzzerDriveOn);
    }
  }

  // 6. Unsigned millis() 32-bit wrap-around safety
  {
    HardwareConfig cfg{};
    cfg.buzzerEnabled = true;
    Controller ctrl(cfg);
    const uint32_t start = 0xFFFFFF50u;
    ctrl.reset(start);

    Input in{};
    in.network = NetworkState::Starting;
    assert(ctrl.update(in, start).blueOn);
    assert(ctrl.update(in, start + 499u).blueOn);
    assert(!ctrl.update(in, start + 500u).blueOn); // wrapped past 0 cleanly

    in.network = NetworkState::Connected;
    in.completedExamSeq = 1;
    const uint32_t bStart = 0xFFFFFFA0u;
    assert(ctrl.update(in, bStart).buzzerDriveOn);
    assert(ctrl.update(in, bStart + 179u).buzzerDriveOn); // wrapped past 0
    assert(!ctrl.update(in, bStart + 180u).buzzerDriveOn);
  }

  // 7. SessionEventTracker: distinguish completed vs cancelled & suppress boot/duplicate alerts
  {
    SessionEventTracker tracker;
    const char* s0 = "00000000-0000-0000-0000-000000000000";
    const char* s1 = "11111111-1111-1111-1111-111111111111";
    const char* s2 = "22222222-2222-2222-2222-222222222222";
    const char* s3 = "33333333-3333-3333-3333-333333333333";
    const char* s4 = "44444444-4444-4444-4444-444444444444";

    // Cold boot with an already-completed historical session must NOT fire
    assert(!tracker.observeHeartbeat("", s0, "completed"));
    assert(tracker.completedCount() == 0);

    // Session S1 starts -> active
    assert(!tracker.observeHeartbeat(s1, s0, "completed"));
    // Repeated heartbeat while S1 is active -> no alert
    assert(!tracker.observeHeartbeat(s1, s0, "completed"));

    // Session S1 finishes -> confirmed completed -> fires ONCE
    assert(tracker.observeHeartbeat("", s1, "completed"));
    assert(tracker.completedCount() == 1);
    // Repeated heartbeats after S1 completion -> suppressed
    assert(!tracker.observeHeartbeat("", s1, "completed"));
    assert(!tracker.observeHeartbeat("", s1, "completed"));
    assert(tracker.completedCount() == 1);

    // Session S2 starts, then is CANCELLED -> MUST NOT fire completion alert
    assert(!tracker.observeHeartbeat(s2, s1, "completed"));
    assert(!tracker.observeHeartbeat("", s2, "cancelled"));
    assert(tracker.completedCount() == 1);

    // Session S3 starts, finishes, and S4 immediately starts before next heartbeat -> confirms S3 once!
    assert(!tracker.observeHeartbeat(s3, s2, "cancelled"));
    assert(tracker.observeHeartbeat(s4, s3, "completed"));
    assert(tracker.completedCount() == 2);

    // Session S4 cancelled and replaced by empty -> suppressed
    assert(!tracker.observeHeartbeat("", s4, "cancelled"));
    assert(tracker.completedCount() == 2);

    // Session S4 re-started / ended with missing lastEndedSession -> unconfirmed, suppressed
    assert(!tracker.observeHeartbeat(s4, "", ""));
    assert(!tracker.observeHeartbeat("", "", ""));
    assert(tracker.completedCount() == 2);

    // P16: Session ended due to timeout -> MUST NOT fire completion alert
    assert(!tracker.observeHeartbeat(s4, "", ""));
    assert(!tracker.observeHeartbeat("", s4, "timed_out"));
    assert(tracker.completedCount() == 2);
  }

  // 8. P16: Confirmed completion arriving while technical-failure chirp is active is queued (not silently dropped)
  {
    HardwareConfig cfg{};
    cfg.buzzerEnabled = true;
    cfg.buzzerMode = BuzzerMode::Active;
    Controller ctrl(cfg);
    ctrl.reset(0);

    Input in{};
    in.network = NetworkState::ConnectionLost;
    auto failStart = ctrl.update(in, 1000);
    assert(failStart.triggeredEvent == BuzzerEvent::TechnicalFailure && failStart.buzzerDriveOn);

    // Connection recovers and reports confirmed completion mid-chirp (at t=1150, failure ends at 1340)
    in.network = NetworkState::Connected;
    in.completedExamSeq = 1;
    auto midChirp = ctrl.update(in, 1150);
    assert(midChirp.activeEvent == BuzzerEvent::TechnicalFailure);
    assert(midChirp.triggeredEvent == BuzzerEvent::None);

    // Once failure chirp finishes at t=1340, confirmed completion fires cleanly once
    auto compStart = ctrl.update(in, 1340);
    assert(compStart.triggeredEvent == BuzzerEvent::ExamCompleted && compStart.buzzerDriveOn);

    // Finishes cleanly at t=1520 and never repeats
    auto compDone = ctrl.update(in, 1520);
    assert(!compDone.buzzerDriveOn && compDone.activeEvent == BuzzerEvent::None);
    auto later = ctrl.update(in, 2500);
    assert(!later.buzzerDriveOn && later.triggeredEvent == BuzzerEvent::None);
  }

  std::cout << "PASS Indicators state transitions, timing, wrap-around, polarity, timeout suppression, and completion recovery\n";
  return 0;
}
