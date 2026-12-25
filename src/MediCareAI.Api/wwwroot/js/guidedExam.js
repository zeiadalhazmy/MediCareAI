import { assessReading } from './reliability.js';

const steps = [
  { key: 'presence', text: 'اقترب من حساس الأجسام حتى يكتشف وجودك.', fields: ['objectDetected'] },
  { key: 'temperature', text: 'تم رصد وجودك. وجّه الهدف أمام حساس الحرارة وابقَ ثابتًا قليلًا حتى أنتهي من القياس.', fields: ['temperatureC'] },
  { key: 'pulse', text: 'تم قياس حرارة السطح بنجاح. ضع إصبعك على الحساس وابقَ ثابتًا قليلًا حتى أنتهي من القياس.', fields: ['heartRateBpm', 'spo2Percent'] },
];

const REMINDERS = [
  'لم يتم تأكيد وجودك بعد. اقترب من حساس الأجسام وحاول ضبط وضعك.',
  'لم تثبت قراءة الحرارة بعد. وجّه الهدف أمام حساس الحرارة وابق ثابتًا.',
  'لم تكتمل قراءة النبض والأكسجين بعد. ضع إصبعك جيدًا وابق ثابتًا دون ضغط زائد.',
];

const TIMEOUT_PROMPTS = [
  'استغرق كشف الوجود وقتًا أطول من المعتاد. يمكنك إعادة المحاولة بعد ضبط التموضع أمام الحساس.',
  'لم تثبت قراءة حرارة السطح خلال المهلة المحددة. يمكنك إعادة المحاولة أو إلغاء الفحص.',
  'لم تكتمل قراءة النبض أو الأكسجين خلال المهلة. يمكنك إعادة المحاولة أو إنهاء الفحص بالنتائج المتاحة.',
];

export function createGuidedExamController({ cooldownMs = 25000, stepTimeoutMs = 45000 } = {}) {
  let sessionId = null;
  let step = 0;
  let instructed = false;
  let stepStartedAt = -Infinity;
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

  function reset() {
    sessionId = null;
    step = 0;
    instructed = false;
    stepStartedAt = -Infinity;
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

  function cue(key, text, nowMs) {
    lastCueAt = nowMs;
    return { key, text, sessionId };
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
    if (!sessionId || step >= steps.length) return null;
    clearStepWindows();
    timedOut = false;
    timeoutAnnounced = false;
    stepStartedAt = nowMs;
    instructed = true;
    const current = steps[step];
    return cue(current.key, `حسنًا، لنُعد المحاولة: ${current.text}`, nowMs);
  }

  function evaluate({ device, session, latestReading, nowMs = Date.now() }) {
    if (!session || session.status !== 'active') {
      reset();
      return null;
    }
    if (session.id !== sessionId) {
      reset();
      sessionId = session.id;
    }
    if (!device || !device.active || device.connectionStatus !== 'online' || session.deviceId !== device.deviceId) {
      // Preserve previously accepted measurements across temporary disconnections; only clear in-flight windows.
      clearStepWindows();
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
      timedOut = false;
      timeoutAnnounced = false;
    }
    if (step >= steps.length) return null;

    const current = steps[step];
    if (!instructed) {
      instructed = true;
      stepStartedAt = nowMs;
      timedOut = false;
      timeoutAnnounced = false;
      // Require subsequent distinct fresh observations after requesting the physical action.
      const rId = latestReading?.id ?? latestReading?.receivedAtUtc ?? null;
      lastReadingId = rId;
      if (rId) seenIds.add(String(rId));
      const rTs = Date.parse(latestReading?.receivedAtUtc ?? '');
      if (Number.isFinite(rTs)) lastReadingTsMs = rTs;
      clearStepWindows();
      return cue(current.key, current.text, nowMs);
    }

    const r = latestReading;
    const id = r?.id ?? r?.receivedAtUtc;
    const idKey = id != null ? String(id) : null;
    const readingTsMs = Date.parse(r?.receivedAtUtc ?? '');
    const a = assessReading(r ?? null, nowMs, 12000);
    const belongs = r?.deviceId === device.deviceId && r?.sessionId === sessionId;
    const isFreshChronological =
      Number.isFinite(readingTsMs) &&
      !a.isStale &&
      idKey !== null &&
      idKey !== String(lastReadingId) &&
      !seenIds.has(idKey) &&
      readingTsMs >= lastReadingTsMs;

    if (belongs && isFreshChronological) {
      lastReadingId = idKey;
      lastReadingTsMs = readingTsMs;
      seenIds.add(idKey);
      if (seenIds.size > 400) {
        const oldest = seenIds.values().next().value;
        seenIds.delete(oldest);
      }
      lastObservedUnstable = new Set(a.unreliableFields);

      let stepCompleted = false;

      if (step === 0) {
        if (r.objectDetected === true) {
          presenceConsecutive += 1;
          if (presenceConsecutive >= 2) {
            stepCompleted = true;
          }
        } else {
          presenceConsecutive = 0;
        }
      } else if (step === 1) {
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
      } else if (step === 2) {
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
      }

      if (stepCompleted) {
        step += 1;
        clearStepWindows();
        timedOut = false;
        timeoutAnnounced = false;
        stepStartedAt = nowMs;
        if (step === steps.length) {
          return cue(
            'complete',
            'تم القياس بنجاح. يمكنك الاطلاع على النتائج أو التحدث معي حولها.',
            nowMs,
          );
        }
        return cue(steps[step].key, steps[step].text, nowMs);
      }
    }

    // Never advance a step merely because time elapsed; report timeout clearly with retry/partial options.
    if (nowMs - stepStartedAt >= stepTimeoutMs) {
      timedOut = true;
      if (!timeoutAnnounced) {
        timeoutAnnounced = true;
        return cue('timeout', TIMEOUT_PROMPTS[step], nowMs);
      }
      return null;
    }

    if (nowMs - lastCueAt >= cooldownMs) {
      if (step === 2 && results.heartRateBpm != null && results.spo2Percent == null) {
        return cue(
          current.key,
          'تم تثبيت معدل النبض وبانتظار استقرار قراءة الأكسجين؛ أبقِ إصبعك ثابتًا قليلًا أو أنهِ الفحص بالنتائج الجزئية.',
          nowMs,
        );
      }
      return cue(current.key, REMINDERS[step], nowMs);
    }
    return null;
  }

  function progress() {
    const acceptedCount =
      (results.temperatureC != null ? 1 : 0) +
      (results.heartRateBpm != null ? 1 : 0) +
      (results.spo2Percent != null ? 1 : 0);
    const missingFields = [];
    if (results.temperatureC == null) missingFields.push('temperatureC');
    if (results.heartRateBpm == null) missingFields.push('heartRateBpm');
    if (results.spo2Percent == null) missingFields.push('spo2Percent');

    const status = !sessionId
      ? 'idle'
      : disconnected
        ? 'offline'
        : step >= steps.length
          ? 'complete'
          : timedOut
            ? 'timed_out'
            : steps[step].key;

    const metricState = (field, stepIdx) => {
      if (results[field] != null) return 'accepted';
      if (disconnected) return 'unavailable';
      if (timedOut && step === stepIdx) return 'timed_out';
      if (lastObservedUnstable.has(field)) return 'unstable';
      if (step === stepIdx) return 'acquiring';
      return 'unavailable';
    };

    const isAcquiringMeasurement = Boolean(
      sessionId &&
      !disconnected &&
      !timedOut &&
      (step === 1 || step === 2),
    );

    return {
      sessionId,
      step,
      status,
      isAcquiringMeasurement,
      acquiringBanner: isAcquiringMeasurement ? 'جارٍ القياس، يرجى الثبات.' : null,
      results: { ...results },
      offline: disconnected,
      timedOut,
      partialResultsAvailable: acceptedCount > 0 && acceptedCount < 3,
      completionStatus: acceptedCount === 3 ? 'complete' : acceptedCount > 0 ? 'partial' : 'empty',
      missingFields,
      metricStates: {
        temperatureC: metricState('temperatureC', 1),
        heartRateBpm: metricState('heartRateBpm', 2),
        spo2Percent: metricState('spo2Percent', 2),
      },
      instruction: disconnected
        ? 'انتظر عودة اتصال جهاز الفحص.'
        : step >= steps.length
          ? 'تم القياس بنجاح. يمكنك الاطلاع على النتائج أو طلب إنهاء الفحص.'
          : timedOut
            ? TIMEOUT_PROMPTS[step]
            : step === 2 && results.heartRateBpm != null && results.spo2Percent == null
              ? 'تم تثبيت النبض وبانتظار استقرار الأكسجين؛ ابقَ ثابتًا قليلًا أو أعد المحاولة أو أنهِ بالنتائج الجزئية.'
              : steps[step].text,
    };
  }

  return { reset, retryStep, evaluate, progress };
}
