import { assessReading } from './reliability.js';

const STEP_DEFS = {
  presence: {
    key: 'presence',
    text: 'اقترب من حساس الأجسام حتى يكتشف وجودك.',
    reminder: 'لم يتم تأكيد وجودك بعد. اقترب من حساس الأجسام وحاول ضبط وضعك.',
    timeout: 'استغرق كشف الوجود وقتًا أطول من المعتاد. يمكنك إعادة المحاولة بعد ضبط التموضع أمام الحساس.',
    fields: ['objectDetected'],
  },
  temperature: {
    key: 'temperature',
    text: 'تم رصد وجودك. وجّه الهدف أمام حساس الحرارة وابقَ ثابتًا قليلًا حتى أنتهي من القياس.',
    reminder: 'لم تثبت قراءة الحرارة بعد. وجّه الهدف أمام حساس الحرارة وابقَ ثابتًا.',
    timeout: 'لم تثبت قراءة حرارة السطح خلال المهلة المحددة. يمكنك إعادة المحاولة أو إلغاء الفحص.',
    fields: ['temperatureC'],
  },
  pulse: {
    key: 'pulse',
    text: 'تم قياس حرارة السطح بنجاح. ضع إصبعك برفق على حساس النبض وابقَ ثابتًا قليلًا حتى أنتهي من القياس.',
    standaloneText: 'ضع إصبعك برفق على حساس النبض وابقَ ثابتًا قليلًا حتى أنتهي من القياس.',
    reminder: 'لم تكتمل قراءة النبض والأكسجين بعد. ضع إصبعك برفق وابقَ ثابتًا دون ضغط زائد.',
    timeout: 'لم تكتمل قراءة النبض أو الأكسجين خلال المهلة. يمكنك إعادة المحاولة أو إنهاء الفحص بالنتائج المتاحة.',
    fields: ['heartRateBpm', 'spo2Percent'],
  },
  weight: {
    key: 'weight',
    text: 'تفضل بالوقوف على الميزان وانتظر حتى تستقر القراءة.',
    waitingScaleText: 'الميزان بانتظار الإيقاظ. قف عليه لحظة لإيقاظه وانتظر حتى تستقر القراءة.',
    reminder: 'لم تثبت قراءة الوزن بعد. قف ثابتًا على الميزان وانتظر حتى تستقر القراءة.',
    timeout: 'لم تثبت قراءة الوزن خلال المهلة المحددة. تأكد من إيقاظ الميزان ثم أعد المحاولة أو ألغِ الفحص.',
    fields: ['weightKg'],
  },
};

function buildStepList(scope) {
  if (scope === 'temperature') {
    return [STEP_DEFS.presence, STEP_DEFS.temperature];
  }
  if (scope === 'pulse') {
    return [{ ...STEP_DEFS.pulse, text: STEP_DEFS.pulse.standaloneText }];
  }
  if (scope === 'weight') {
    return [STEP_DEFS.weight];
  }
  return [STEP_DEFS.presence, STEP_DEFS.temperature, STEP_DEFS.pulse];
}

function requiredFieldsForScope(scope) {
  if (scope === 'temperature') return ['temperatureC'];
  if (scope === 'pulse') return ['heartRateBpm', 'spo2Percent'];
  if (scope === 'weight') return ['weightKg'];
  return ['temperatureC', 'heartRateBpm', 'spo2Percent'];
}

export function createGuidedExamController({ cooldownMs = 25000, stepTimeoutMs = 45000 } = {}) {
  let scope = 'full';
  let activeSteps = buildStepList('full');
  let sessionId = null;
  let step = 0;
  let instructed = false;
  let instructionSpeaking = false;
  let stepStartedAt = -Infinity;
  // Chronological acquisition window boundary: readings captured BEFORE this timestamp
  // (e.g. captured while Yaraani was still speaking the step instruction or before a retry)
  // are strictly rejected even if they arrive late over the network after TTS ends.
  let acquisitionFloorTsMs = -Infinity;
  let lastCueAt = -Infinity;
  let lastReadingId = null;
  let lastReadingTsMs = -Infinity;
  const seenIds = new Set();

  // Independent stability windows so valid heart rate is preserved even while SpO2 is still locking.
  let presenceConsecutive = 0;
  let tempSamples = [];
  let hrSamples = [];
  let spo2Samples = [];

  let results = {};
  let disconnected = false;
  let timedOut = false;
  let timeoutAnnounced = false;
  let lastObservedUnstable = new Set();

  function clearStepWindows() {
    presenceConsecutive = 0;
    tempSamples = [];
    hrSamples = [];
    spo2Samples = [];
    lastObservedUnstable = new Set();
  }

  function recordSeenId(idKey) {
    if (!idKey) return;
    seenIds.add(idKey);
    if (seenIds.size > 400) {
      const oldest = seenIds.values().next().value;
      seenIds.delete(oldest);
    }
  }

  function reset({ keepScope = false } = {}) {
    if (!keepScope) {
      scope = 'full';
      activeSteps = buildStepList('full');
    }
    sessionId = null;
    step = 0;
    instructed = false;
    instructionSpeaking = false;
    stepStartedAt = -Infinity;
    acquisitionFloorTsMs = -Infinity;
    lastCueAt = -Infinity;
    lastReadingId = null;
    lastReadingTsMs = -Infinity;
    seenIds.clear();
    clearStepWindows();
    results = {};
    disconnected = false;
    timedOut = false;
    timeoutAnnounced = false;
  }

  function setScope(nextScope = 'full') {
    const normalized =
      nextScope === 'temperature' || nextScope === 'pulse' || nextScope === 'weight'
        ? nextScope
        : 'full';
    scope = normalized;
    activeSteps = buildStepList(normalized);
    // Reset step progress cleanly when switching scope before/at start of a session
    step = 0;
    instructed = false;
    instructionSpeaking = false;
    acquisitionFloorTsMs = -Infinity;
    clearStepWindows();
    results = {};
    timedOut = false;
    timeoutAnnounced = false;
  }

  function setInstructionSpeaking(speaking, nowMs = Date.now()) {
    const next = Boolean(speaking);
    if (instructionSpeaking && !next) {
      // Instruction finished playing: anchor the acquisition floor to nowMs so any delayed
      // sensor reading captured while Yaraani was speaking can NEVER complete this step.
      stepStartedAt = nowMs;
      lastCueAt = nowMs;
      acquisitionFloorTsMs = Math.max(acquisitionFloorTsMs, nowMs);
      clearStepWindows();
    }
    instructionSpeaking = next;
  }

  function cue(key, text, nowMs) {
    lastCueAt = nowMs;
    return { key, text, sessionId, scope };
  }

  function pushStableSample(samples, value, tolerance) {
    const prev = samples.at(-1);
    if (prev !== undefined && Math.abs(value - prev) > tolerance) {
      samples.length = 0;
    }
    samples.push(value);
    return samples.length >= 2;
  }

  function retryStep(nowMs = Date.now()) {
    if (!sessionId || step >= activeSteps.length) return null;
    clearStepWindows();
    timedOut = false;
    timeoutAnnounced = false;
    instructionSpeaking = false;
    stepStartedAt = nowMs;
    acquisitionFloorTsMs = nowMs;
    instructed = true;
    const current = activeSteps[step];
    return cue(current.key, `حسنًا، لنُعد المحاولة: ${current.text}`, nowMs);
  }

  function evaluate({ device, session, latestReading, nowMs = Date.now() }) {
    if (!session || session.status !== 'active') {
      reset();
      return null;
    }
    if (session.id !== sessionId) {
      reset({ keepScope: true });
      sessionId = session.id;
    }
    if (!device || !device.active || device.connectionStatus !== 'online' || session.deviceId !== device.deviceId) {
      // Preserve previously accepted measurements across temporary disconnections; only clear in-flight windows.
      clearStepWindows();
      instructionSpeaking = false;
      if (!disconnected) {
        disconnected = true;
        return cue(
          'offline',
          'توقف اتصال جهاز الفحص مؤقتًا. يمكنك متابعة الحديث معي، وسنكمل الفحص عند عودة الاتصال.',
          nowMs,
        );
      }
      return null;
    }
    if (disconnected) {
      disconnected = false;
      instructed = false;
      instructionSpeaking = false;
      timedOut = false;
      timeoutAnnounced = false;
    }
    if (step >= activeSteps.length) return null;

    const current = activeSteps[step];
    if (!instructed) {
      instructed = true;
      stepStartedAt = nowMs;
      acquisitionFloorTsMs = nowMs;
      timedOut = false;
      timeoutAnnounced = false;
      // Require subsequent distinct fresh observations after requesting the physical action.
      const rId = latestReading?.id ?? latestReading?.receivedAtUtc ?? null;
      lastReadingId = rId;
      if (rId) recordSeenId(String(rId));
      const rTs = Date.parse(latestReading?.receivedAtUtc ?? '');
      if (Number.isFinite(rTs)) lastReadingTsMs = rTs;
      clearStepWindows();
      const promptText =
        current.key === 'weight' && device?.scaleConnected === false && current.waitingScaleText
          ? current.waitingScaleText
          : current.text;
      return cue(current.key, promptText, nowMs);
    }

    // Timeout state is strictly sticky until explicit retryStep(), partial finish, or cancellation.
    // Incoming readings MUST NEVER silently clear timed_out or advance the step automatically.
    if (timedOut) {
      return null;
    }

    const r = latestReading;
    const id = r?.id ?? r?.receivedAtUtc;
    const idKey = id != null ? String(id) : null;
    const readingTsMs = Date.parse(r?.receivedAtUtc ?? '');
    const a = assessReading(r ?? null, nowMs, 12000);
    const belongs = r?.deviceId === device.deviceId && r?.sessionId === sessionId;
    const isUnseen = idKey !== null && idKey !== String(lastReadingId) && !seenIds.has(idKey);

    // Reject delayed readings captured before the current acquisition window started (e.g. during TTS).
    if (belongs && isUnseen && Number.isFinite(readingTsMs) && readingTsMs < acquisitionFloorTsMs) {
      recordSeenId(idKey);
      return null;
    }

    const isFreshChronological =
      Number.isFinite(readingTsMs) &&
      !a.isStale &&
      isUnseen &&
      readingTsMs >= acquisitionFloorTsMs &&
      readingTsMs >= lastReadingTsMs;

    // Never skip or advance a step while Yaraani is still speaking the current step instruction.
    // Mark incoming reading IDs as observed so stale mid-speech frames don't retroactively skip steps.
    if (instructionSpeaking) {
      if (belongs && isFreshChronological) {
        lastReadingId = idKey;
        lastReadingTsMs = readingTsMs;
        recordSeenId(idKey);
      }
      return null;
    }

    if (belongs && isFreshChronological) {
      lastReadingId = idKey;
      lastReadingTsMs = readingTsMs;
      recordSeenId(idKey);
      lastObservedUnstable = new Set(a.unreliableFields);

      let stepCompleted = false;

      if (current.key === 'presence') {
        if (r.objectDetected === true) {
          presenceConsecutive += 1;
          if (presenceConsecutive >= 2) {
            stepCompleted = true;
          }
        } else {
          presenceConsecutive = 0;
        }
      } else if (current.key === 'temperature') {
        const tempValid =
          r.objectDetected === true &&
          Number.isFinite(r.temperatureC) &&
          !a.unreliableFields.includes('temperatureC');
        if (tempValid) {
          if (pushStableSample(tempSamples, r.temperatureC, 1.5)) {
            results.temperatureC = tempSamples.at(-1);
            stepCompleted = true;
          }
        } else {
          tempSamples = [];
        }
      } else if (current.key === 'pulse') {
        // Independent MAX30100 heart rate & SpO2 acceptance (never coupled to binary IR sensor).
        if (results.heartRateBpm == null) {
          const hrValid = Number.isFinite(r.heartRateBpm) && !a.unreliableFields.includes('heartRateBpm');
          if (hrValid) {
            if (pushStableSample(hrSamples, r.heartRateBpm, 15)) {
              results.heartRateBpm = hrSamples.at(-1);
              // Reset timeout grace when HR locks so SpO2 gets a fair window to stabilize.
              stepStartedAt = nowMs;
              timedOut = false;
              timeoutAnnounced = false;
            }
          } else {
            hrSamples = [];
          }
        }

        if (results.spo2Percent == null) {
          const spo2Valid = Number.isFinite(r.spo2Percent) && !a.unreliableFields.includes('spo2Percent');
          if (spo2Valid) {
            if (pushStableSample(spo2Samples, r.spo2Percent, 4)) {
              results.spo2Percent = spo2Samples.at(-1);
            }
          } else {
            spo2Samples = [];
          }
        }

        if (results.heartRateBpm != null && results.spo2Percent != null) {
          stepCompleted = true;
        }
      } else if (current.key === 'weight') {
        // Kilograms ONLY (2..300 kg). Require hardware-locked stable weight (weightStable === true);
        // zero-weight frames and unstable live (0xA0) frames never complete the examination.
        const w = Number(r.weightKg);
        const weightPlausible = Number.isFinite(w) && w >= 2 && w <= 300;
        if (weightPlausible && r.weightStable === true) {
          results.weightKg = Math.round(w * 100) / 100;
          const bc = r.bodyComposition && typeof r.bodyComposition === 'object' ? r.bodyComposition : null;
          const cycleMatch =
            !r.measurementCycleId ||
            !bc?.measurementCycleId ||
            r.measurementCycleId === bc.measurementCycleId;
          if (bc && bc.source === 'ble_scale_sig_181b' && cycleMatch) {
            results.bodyComposition = bc;
          } else {
            delete results.bodyComposition;
          }
          stepCompleted = true;
        } else if (weightPlausible && r.weightStable === false) {
          lastObservedUnstable.add('weightKg');
        }
      }

      if (stepCompleted) {
        step += 1;
        clearStepWindows();
        timedOut = false;
        timeoutAnnounced = false;
        stepStartedAt = nowMs;
        acquisitionFloorTsMs = nowMs;
        if (step === activeSteps.length) {
          return cue(
            'complete',
            'تم القياس بنجاح. جارٍ إنهاء الفحص وقراءة النتائج.',
            nowMs,
          );
        }
        return cue(activeSteps[step].key, activeSteps[step].text, nowMs);
      }
    }

    // Never advance a step merely because time elapsed; enter sticky timeout state with retry/partial options.
    if (nowMs - stepStartedAt >= stepTimeoutMs) {
      timedOut = true;
      clearStepWindows();
      if (!timeoutAnnounced) {
        timeoutAnnounced = true;
        return cue('timeout', current.timeout, nowMs);
      }
      return null;
    }

    if (nowMs - lastCueAt >= cooldownMs) {
      if (current.key === 'pulse' && results.heartRateBpm != null && results.spo2Percent == null) {
        return cue(
          current.key,
          'تم تثبيت معدل النبض وبانتظار استقرار قراءة الأكسجين؛ أبقِ إصبعك ثابتًا قليلًا أو أنهِ الفحص بالنتائج الجزئية.',
          nowMs,
        );
      }
      return cue(current.key, current.reminder, nowMs);
    }
    return null;
  }

  function progress() {
    const reqFields = requiredFieldsForScope(scope);
    const acceptedCount = reqFields.filter((f) => results[f] != null).length;
    const missingFields = reqFields.filter((f) => results[f] == null);

    const currentStepDef = step < activeSteps.length ? activeSteps[step] : null;
    const status = !sessionId
      ? 'idle'
      : disconnected
        ? 'offline'
        : step >= activeSteps.length
          ? 'complete'
          : timedOut
            ? 'timed_out'
            : currentStepDef.key;

    const metricState = (field, stepKey) => {
      if (results[field] != null) return 'accepted';
      if (disconnected) return 'unavailable';
      if (timedOut && currentStepDef?.key === stepKey) return 'timed_out';
      if (lastObservedUnstable.has(field)) return 'unstable';
      if (currentStepDef?.key === stepKey) return 'acquiring';
      return 'unavailable';
    };

    const isAcquiringMeasurement = Boolean(
      sessionId &&
      !disconnected &&
      !timedOut &&
      currentStepDef &&
      (currentStepDef.key === 'temperature' || currentStepDef.key === 'pulse' || currentStepDef.key === 'weight'),
    );

    // Full exam cycle active across presence -> temperature -> pulse -> completion handoff
    const isExamCycleActive = Boolean(
      sessionId &&
      !disconnected &&
      !timedOut,
    );

    return {
      sessionId,
      scope,
      step,
      totalSteps: activeSteps.length,
      currentStepKey: currentStepDef?.key ?? (step >= activeSteps.length ? 'complete' : null),
      status,
      instructionSpeaking,
      acquisitionFloorTsMs,
      isAcquiringMeasurement,
      isExamCycleActive,
      acquiringBanner: isAcquiringMeasurement ? 'جارٍ القياس، يرجى الثبات.' : null,
      results: { ...results },
      offline: disconnected,
      timedOut,
      partialResultsAvailable: acceptedCount > 0 && acceptedCount < reqFields.length,
      completionStatus:
        acceptedCount === reqFields.length
          ? 'complete'
          : acceptedCount > 0
            ? 'partial'
            : 'empty',
      missingFields,
      metricStates: {
        temperatureC: metricState('temperatureC', 'temperature'),
        heartRateBpm: metricState('heartRateBpm', 'pulse'),
        spo2Percent: metricState('spo2Percent', 'pulse'),
        weightKg: metricState('weightKg', 'weight'),
      },
      instruction: disconnected
        ? 'انتظر عودة اتصال جهاز الفحص.'
        : step >= activeSteps.length
          ? 'تم القياس بنجاح. جارٍ إنهاء الفحص وعرض النتائج.'
          : timedOut
            ? currentStepDef.timeout
            : currentStepDef.key === 'pulse' && results.heartRateBpm != null && results.spo2Percent == null
              ? 'تم تثبيت النبض وبانتظار استقرار الأكسجين؛ ابقَ ثابتًا قليلًا أو أعد المحاولة أو أنهِ بالنتائج الجزئية.'
              : currentStepDef.text,
    };
  }

  return {
    reset,
    setScope,
    getScope: () => scope,
    setInstructionSpeaking,
    retryStep,
    evaluate,
    progress,
  };
}
