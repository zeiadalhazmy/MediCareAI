#pragma once
#include <stddef.h>
#include <stdint.h>
#include <string.h>

#ifdef ARDUINO
#include <Arduino.h>
#endif

// P11 Local Indicators & Alerts (non-blocking, millis()-based).
// Hardware mapping:
//   Blue LED   -> GPIO 23 (blinking startup, steady connected & ready)
//   Yellow LED -> GPIO 19 (blinking during active exam session)
//   Red LED    -> GPIO 18 (blinking on connection loss, steady on sensor init failure)
//   Buzzer     -> GPIO 25 (short one-time alert on confirmed exam completion or technical failure;
//                          configurable Active/Passive mode and polarity; disabled by default)
// Never triggers medical alarms from uncalibrated sensor readings.
namespace Indicators {

constexpr uint8_t DefaultBluePin = 23;
constexpr uint8_t DefaultYellowPin = 19;
constexpr uint8_t DefaultRedPin = 18;
constexpr uint8_t DefaultBuzzerPin = 25;

constexpr uint32_t StartupBlinkMs = 500;
constexpr uint32_t ExamBlinkMs = 500;
constexpr uint32_t ConnectionLostBlinkMs = 300;
constexpr uint32_t CompletionBeepMs = 180;
constexpr uint32_t FailureBeepOnMs = 120;
constexpr uint32_t FailureBeepGapMs = 100;
constexpr uint32_t FailureTotalMs = FailureBeepOnMs + FailureBeepGapMs + FailureBeepOnMs; // 340 ms
constexpr uint32_t FaultCooldownMs = 15000;

inline bool elapsed(uint32_t now, uint32_t since, uint32_t period) {
  return static_cast<uint32_t>(now - since) >= period;
}

enum class NetworkState : uint8_t {
  LocalOnly = 0,
  Starting = 1,
  Connected = 2,
  ConnectionLost = 3
};

enum class BuzzerMode : uint8_t {
  Active = 0,
  Passive = 1
};

enum class BuzzerEvent : uint8_t {
  None = 0,
  ExamCompleted = 1,
  TechnicalFailure = 2
};

struct HardwareConfig {
  uint8_t bluePin = DefaultBluePin;
  uint8_t yellowPin = DefaultYellowPin;
  uint8_t redPin = DefaultRedPin;
  uint8_t buzzerPin = DefaultBuzzerPin;
  bool ledActiveHigh = true;        // LEDs verified Active-HIGH
  bool buzzerEnabled = false;       // Disabled by default until physical buzzer type/driver is verified
  BuzzerMode buzzerMode = BuzzerMode::Active;
  bool buzzerActiveHigh = true;     // Configurable output polarity
  uint8_t buzzerLedcChannel = 0;    // ESP32 Core 2.0.17 LEDC channel for Passive mode
  uint16_t completionFreqHz = 2400;
  uint16_t failureFreqHz = 1800;
};

struct Input {
  NetworkState network = NetworkState::Starting;
  bool sensorInitFailed = false;
  bool examActive = false;
  uint32_t completedExamSeq = 0; // Incremented once per server-confirmed completed session
};

struct Outputs {
  bool blueOn = false;
  bool yellowOn = false;
  bool redOn = false;
  bool buzzerLogicalOn = false;     // Logical alert active (for diagnostics & tests)
  bool buzzerDriveOn = false;       // Actual physical drive active (false when buzzerEnabled == false)
  uint16_t buzzerFreqHz = 0;        // Non-zero when Passive tone is active
  BuzzerEvent activeEvent = BuzzerEvent::None;
  BuzzerEvent triggeredEvent = BuzzerEvent::None; // Non-None on the exact tick a new alert starts
};

inline bool physicalLevel(bool logicalOn, bool activeHigh) {
  return activeHigh ? logicalOn : !logicalOn;
}

// Tracks active -> ended session transitions from heartbeat responses and confirms
// ONLY server-verified "completed" sessions (never "cancelled" or pre-boot sessions).
class SessionEventTracker {
 public:
  void reset() {
    trackedActive_[0] = '\0';
    lastNotifiedCompleted_[0] = '\0';
    completedCount_ = 0;
  }

  // Returns true once when a previously active session transitions to confirmed "completed".
  bool observeHeartbeat(const char* activeSessionId,
                        const char* lastEndedSessionId,
                        const char* lastEndedStatus) {
    const bool hasActive = activeSessionId && activeSessionId[0] != '\0';
    const bool hasTracked = trackedActive_[0] != '\0';
    bool confirmedCompleted = false;

    if (hasTracked && (!hasActive || strcmp(trackedActive_, activeSessionId) != 0)) {
      const bool endedMatchesTracked =
          lastEndedSessionId && lastEndedSessionId[0] != '\0' &&
          strcmp(lastEndedSessionId, trackedActive_) == 0;
      const bool statusCompleted =
          lastEndedStatus && strcmp(lastEndedStatus, "completed") == 0;
      const bool notAlreadyNotified =
          strcmp(lastNotifiedCompleted_, trackedActive_) != 0;

      if (endedMatchesTracked && statusCompleted && notAlreadyNotified) {
        copyId(lastNotifiedCompleted_, trackedActive_);
        ++completedCount_;
        confirmedCompleted = true;
      }
    }

    if (hasActive) {
      copyId(trackedActive_, activeSessionId);
    } else {
      trackedActive_[0] = '\0';
    }
    return confirmedCompleted;
  }

  uint32_t completedCount() const { return completedCount_; }
  const char* trackedActiveSession() const { return trackedActive_; }
  const char* lastNotifiedCompletedSession() const { return lastNotifiedCompleted_; }

 private:
  static constexpr size_t IdBufSize = 40;
  char trackedActive_[IdBufSize]{};
  char lastNotifiedCompleted_[IdBufSize]{};
  uint32_t completedCount_ = 0;

  static void copyId(char (&dst)[IdBufSize], const char* src) {
    if (!src) {
      dst[0] = '\0';
      return;
    }
    strncpy(dst, src, IdBufSize - 1);
    dst[IdBufSize - 1] = '\0';
  }
};

// Pure, deterministic, non-blocking state & timing controller driven by millis().
class Controller {
 public:
  explicit Controller(const HardwareConfig& config = HardwareConfig{}) : config_(config) {}

  void reset(uint32_t nowMs) {
    blueBlinkOn_ = false;
    blueBlinkAt_ = nowMs;
    blueWasBlinking_ = false;

    yellowBlinkOn_ = false;
    yellowBlinkAt_ = nowMs;
    yellowWasBlinking_ = false;

    redBlinkOn_ = false;
    redBlinkAt_ = nowMs;
    redWasBlinking_ = false;

    sensorFaultLatched_ = false;
    connectionFaultArmed_ = true;
    hasFaultAlertTime_ = false;
    lastFaultAlertAt_ = 0;
    lastCompletedSeq_ = 0;
    activeEvent_ = BuzzerEvent::None;
    buzzerStartedAt_ = nowMs;
  }

  const HardwareConfig& config() const { return config_; }

  Outputs update(const Input& in, uint32_t nowMs) {
    Outputs out{};

    // 1. Blue LED (GPIO 23): blinking during startup, steady when connected & ready.
    const bool blueBlinking = (in.network == NetworkState::Starting);
    if (blueBlinking) {
      if (!blueWasBlinking_) {
        blueWasBlinking_ = true;
        blueBlinkOn_ = true;
        blueBlinkAt_ = nowMs;
      } else if (elapsed(nowMs, blueBlinkAt_, StartupBlinkMs)) {
        blueBlinkOn_ = !blueBlinkOn_;
        blueBlinkAt_ = nowMs;
      }
      out.blueOn = blueBlinkOn_;
    } else {
      blueWasBlinking_ = false;
      blueBlinkOn_ = false;
      const bool readyNetwork =
          (in.network == NetworkState::Connected || in.network == NetworkState::LocalOnly);
      out.blueOn = readyNetwork && !in.sensorInitFailed;
    }

    // 2. Yellow LED (GPIO 19): blinking during an active examination session.
    const bool yellowBlinking = (in.network == NetworkState::Connected && in.examActive);
    if (yellowBlinking) {
      if (!yellowWasBlinking_) {
        yellowWasBlinking_ = true;
        yellowBlinkOn_ = true;
        yellowBlinkAt_ = nowMs;
      } else if (elapsed(nowMs, yellowBlinkAt_, ExamBlinkMs)) {
        yellowBlinkOn_ = !yellowBlinkOn_;
        yellowBlinkAt_ = nowMs;
      }
      out.yellowOn = yellowBlinkOn_;
    } else {
      yellowWasBlinking_ = false;
      yellowBlinkOn_ = false;
      out.yellowOn = false;
    }

    // 3. Red LED (GPIO 18): steady on sensor initialization failure, blinking on connection loss.
    if (in.sensorInitFailed) {
      redWasBlinking_ = false;
      redBlinkOn_ = false;
      out.redOn = true;
    } else if (in.network == NetworkState::ConnectionLost) {
      if (!redWasBlinking_) {
        redWasBlinking_ = true;
        redBlinkOn_ = true;
        redBlinkAt_ = nowMs;
      } else if (elapsed(nowMs, redBlinkAt_, ConnectionLostBlinkMs)) {
        redBlinkOn_ = !redBlinkOn_;
        redBlinkAt_ = nowMs;
      }
      out.redOn = redBlinkOn_;
    } else {
      redWasBlinking_ = false;
      redBlinkOn_ = false;
      out.redOn = false;
    }

    // 4. Buzzer event triggers (one-time, repeated-event suppressed).
    // 4a. Advance or finish any currently playing non-blocking pulse first.
    if (activeEvent_ != BuzzerEvent::None) {
      const uint32_t duration =
          (activeEvent_ == BuzzerEvent::ExamCompleted) ? CompletionBeepMs : FailureTotalMs;
      if (elapsed(nowMs, buzzerStartedAt_, duration)) {
        activeEvent_ = BuzzerEvent::None;
      }
    }

    // 4b. Re-arm connection-loss alert only after connection genuinely recovers.
    if (in.network == NetworkState::Connected) {
      connectionFaultArmed_ = true;
    }

    // 4c. Sensor initialization failure (latched once per boot).
    bool wantFailureAlert = false;
    if (in.sensorInitFailed && !sensorFaultLatched_) {
      sensorFaultLatched_ = true;
      wantFailureAlert = true;
    }

    // 4d. Connection loss (edge-triggered once per outage, with anti-flap cooldown).
    if (in.network == NetworkState::ConnectionLost && connectionFaultArmed_) {
      connectionFaultArmed_ = false;
      if (!hasFaultAlertTime_ || elapsed(nowMs, lastFaultAlertAt_, FaultCooldownMs)) {
        wantFailureAlert = true;
      }
    }

    // 4e. Confirmed examination completion (once per distinct completedExamSeq).
    // Only consume lastCompletedSeq_ when the completion alert actually fires so a completion
    // arriving during the brief 340 ms technical-failure chirp is not silently dropped.
    const bool wantCompletionAlert = (in.completedExamSeq != lastCompletedSeq_);

    // Start new non-blocking pulse if idle (never stack or endlessly restart pulses).
    if (activeEvent_ == BuzzerEvent::None) {
      if (wantFailureAlert) {
        activeEvent_ = BuzzerEvent::TechnicalFailure;
        buzzerStartedAt_ = nowMs;
        hasFaultAlertTime_ = true;
        lastFaultAlertAt_ = nowMs;
        out.triggeredEvent = BuzzerEvent::TechnicalFailure;
      } else if (wantCompletionAlert) {
        lastCompletedSeq_ = in.completedExamSeq;
        activeEvent_ = BuzzerEvent::ExamCompleted;
        buzzerStartedAt_ = nowMs;
        out.triggeredEvent = BuzzerEvent::ExamCompleted;
      }
    }

    // 5. Evaluate instantaneous buzzer output waveform from millis().
    out.activeEvent = activeEvent_;
    if (activeEvent_ == BuzzerEvent::ExamCompleted) {
      out.buzzerLogicalOn = true;
      out.buzzerFreqHz = config_.completionFreqHz;
    } else if (activeEvent_ == BuzzerEvent::TechnicalFailure) {
      const uint32_t dt = static_cast<uint32_t>(nowMs - buzzerStartedAt_);
      const bool firstPulse = dt < FailureBeepOnMs;
      const bool secondPulse =
          dt >= (FailureBeepOnMs + FailureBeepGapMs) && dt < FailureTotalMs;
      out.buzzerLogicalOn = firstPulse || secondPulse;
      out.buzzerFreqHz = out.buzzerLogicalOn ? config_.failureFreqHz : 0;
    } else {
      out.buzzerLogicalOn = false;
      out.buzzerFreqHz = 0;
    }

    out.buzzerDriveOn = config_.buzzerEnabled && out.buzzerLogicalOn;
    if (!out.buzzerDriveOn) {
      out.buzzerFreqHz = 0;
    }
    return out;
  }

 private:
  HardwareConfig config_;

  bool blueBlinkOn_ = false;
  uint32_t blueBlinkAt_ = 0;
  bool blueWasBlinking_ = false;

  bool yellowBlinkOn_ = false;
  uint32_t yellowBlinkAt_ = 0;
  bool yellowWasBlinking_ = false;

  bool redBlinkOn_ = false;
  uint32_t redBlinkAt_ = 0;
  bool redWasBlinking_ = false;

  bool sensorFaultLatched_ = false;
  bool connectionFaultArmed_ = true;
  bool hasFaultAlertTime_ = false;
  uint32_t lastFaultAlertAt_ = 0;
  uint32_t lastCompletedSeq_ = 0;

  BuzzerEvent activeEvent_ = BuzzerEvent::None;
  uint32_t buzzerStartedAt_ = 0;
};

#ifdef ARDUINO
// Safe ESP32 GPIO / LEDC driver for LEDs and configurable Active/Passive buzzer.
class HardwareDriver {
 public:
  void begin(const HardwareConfig& cfg) {
    cfg_ = cfg;
    initialized_ = true;

    const uint8_t ledOff = physicalLevel(false, cfg_.ledActiveHigh) ? HIGH : LOW;
    initDigitalOutput(cfg_.bluePin, ledOff);
    initDigitalOutput(cfg_.yellowPin, ledOff);
    initDigitalOutput(cfg_.redPin, ledOff);

    if (!cfg_.buzzerEnabled) {
      // Keep GPIO 25 safely high-impedance until physical buzzer type/driver is verified.
      pinMode(cfg_.buzzerPin, INPUT);
    } else if (cfg_.buzzerMode == BuzzerMode::Active) {
      const uint8_t buzOff = physicalLevel(false, cfg_.buzzerActiveHigh) ? HIGH : LOW;
      initDigitalOutput(cfg_.buzzerPin, buzOff);
    } else {
      // Passive buzzer via ESP32 Arduino Core 2.0.17 LEDC PWM (10-bit matches ledcWriteTone).
      ledcSetup(cfg_.buzzerLedcChannel, cfg_.completionFreqHz, 10);
      stopPassiveTone();
    }

    applied_ = false;
  }

  void apply(const Outputs& out) {
    if (!initialized_) return;

    if (!applied_ || out.blueOn != last_.blueOn) {
      digitalWrite(cfg_.bluePin, physicalLevel(out.blueOn, cfg_.ledActiveHigh) ? HIGH : LOW);
    }
    if (!applied_ || out.yellowOn != last_.yellowOn) {
      digitalWrite(cfg_.yellowPin, physicalLevel(out.yellowOn, cfg_.ledActiveHigh) ? HIGH : LOW);
    }
    if (!applied_ || out.redOn != last_.redOn) {
      digitalWrite(cfg_.redPin, physicalLevel(out.redOn, cfg_.ledActiveHigh) ? HIGH : LOW);
    }

    if (cfg_.buzzerEnabled) {
      if (cfg_.buzzerMode == BuzzerMode::Active) {
        if (!applied_ || out.buzzerDriveOn != last_.buzzerDriveOn) {
          digitalWrite(cfg_.buzzerPin,
                       physicalLevel(out.buzzerDriveOn, cfg_.buzzerActiveHigh) ? HIGH : LOW);
        }
      } else {
        if (!applied_ || out.buzzerDriveOn != last_.buzzerDriveOn ||
            out.buzzerFreqHz != last_.buzzerFreqHz) {
          if (out.buzzerDriveOn && out.buzzerFreqHz > 0) {
            if (!passiveAttached_) {
              ledcAttachPin(cfg_.buzzerPin, cfg_.buzzerLedcChannel);
              passiveAttached_ = true;
            }
            ledcWriteTone(cfg_.buzzerLedcChannel, out.buzzerFreqHz);
          } else {
            stopPassiveTone();
          }
        }
      }
    }

    if (out.triggeredEvent != BuzzerEvent::None) {
      const char* name = (out.triggeredEvent == BuzzerEvent::ExamCompleted)
                             ? "exam_completed"
                             : "technical_failure";
      Serial.printf("IND buzzer event=%s enabled=%d mode=%s polarity=%s\n",
                    name,
                    cfg_.buzzerEnabled ? 1 : 0,
                    cfg_.buzzerMode == BuzzerMode::Passive ? "passive" : "active",
                    cfg_.buzzerActiveHigh ? "active-high" : "active-low");
    }

    last_ = out;
    applied_ = true;
  }

 private:
  HardwareConfig cfg_{};
  Outputs last_{};
  bool initialized_ = false;
  bool applied_ = false;
  bool passiveAttached_ = false;

  static void initDigitalOutput(uint8_t pin, uint8_t inactiveLevel) {
    digitalWrite(pin, inactiveLevel);
    pinMode(pin, OUTPUT);
    digitalWrite(pin, inactiveLevel);
  }

  void stopPassiveTone() {
    if (passiveAttached_) {
      ledcWriteTone(cfg_.buzzerLedcChannel, 0);
      ledcDetachPin(cfg_.buzzerPin);
      passiveAttached_ = false;
    }
    const uint8_t buzOff = physicalLevel(false, cfg_.buzzerActiveHigh) ? HIGH : LOW;
    initDigitalOutput(cfg_.buzzerPin, buzOff);
  }
};
#endif

} // namespace Indicators
