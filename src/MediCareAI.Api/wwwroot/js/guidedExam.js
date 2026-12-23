import { assessReading } from './reliability.js';

const steps = [
  { key: 'presence', text: 'اقترب من حساس الأجسام حتى يكتشف وجودك.', fields: ['objectDetected'] },
  { key: 'temperature', text: 'تم رصد وجودك. الآن وجّه الهدف أمام حساس الحرارة وابق ثابتًا قليلًا.', fields: ['temperatureC'] },
  { key: 'pulse', text: 'تم تسجيل حرارة السطح. ضع إصبعك بلطف على حساس النبض وابق ثابتًا حتى تكتمل القراءة.', fields: ['heartRateBpm', 'spo2Percent'] },
];
export function createGuidedExamController({ cooldownMs = 25000 } = {}) {
  let sessionId = null, step = 0, instructed = false, lastCueAt = -Infinity;
  let lastReadingId = null, consecutive = 0, samples = [];
  let results = {}, disconnected = false;
  function reset() {
    sessionId = null; step = 0; instructed = false; lastCueAt = -Infinity;
    lastReadingId = null; consecutive = 0; samples = []; results = {}; disconnected = false;
  }
  function cue(key, text, nowMs) { lastCueAt = nowMs; return { key, text, sessionId }; }
  function evaluate({device, session, latestReading, nowMs = Date.now()}) {
    if (!session || session.status !== 'active') { reset(); return null; }
    if (session.id !== sessionId) { reset(); sessionId = session.id; }
    if (!device || !device.active || device.connectionStatus !== 'online' || session.deviceId !== device.deviceId) {
      consecutive = 0; samples = [];
      if (!disconnected) { disconnected = true; return cue('offline','توقف اتصال جهاز الفحص مؤقتًا. يمكنك متابعة الحديث معي، وسنكمل الفحص عند عودة الاتصال.',nowMs); }
      return null;
    }
    if (disconnected) { disconnected = false; instructed = false; }
    if (step >= steps.length) return null;
    const current = steps[step];
    if (!instructed) {
      instructed = true;
      // Require subsequent distinct sensor observations after requesting the action.
      lastReadingId = latestReading?.id ?? latestReading?.receivedAtUtc ?? null;
      consecutive = 0; samples = [];
      return cue(current.key, current.text, nowMs);
    }
    const r = latestReading;
    const id = r?.id ?? r?.receivedAtUtc;
    const a = assessReading(r ?? null, nowMs, 12000);
    const belongs = r?.deviceId === device.deviceId && r?.sessionId === sessionId;
    if (belongs && Number.isFinite(Date.parse(r.receivedAtUtc)) && !a.isStale && id && id !== lastReadingId) {
      lastReadingId = id;
      const valid = step === 0 ? r.objectDetected === true
        : current.fields.every(f => Number.isFinite(r[f]) && !a.unreliableFields.includes(f)) &&
          (step !== 1 || r.objectDetected === true);
      if (!valid) { consecutive = 0; samples = []; }
      else {
        const previous = samples.at(-1);
        const tolerance = { temperatureC: 1.5, heartRateBpm: 15, spo2Percent: 3 };
        if (previous && step > 0 && current.fields.some(f => Math.abs(r[f] - previous[f]) > tolerance[f])) {
          consecutive = 0; samples = [];
        }
        consecutive++; samples.push(r);
      }
      if (consecutive >= 2) {
        for (const field of current.fields) {
          if (field !== 'objectDetected') results[field] = samples.at(-1)[field];
        }
        step++; consecutive = 0; samples = [];
        if (step === steps.length) {
          return cue('complete','اكتملت القياسات التجريبية. يمكنك الاطلاع على النتائج أو أن تطلب إنهاء الفحص.',nowMs);
        }
        return cue(steps[step].key, steps[step].text, nowMs);
      }
    }
    if (nowMs - lastCueAt >= cooldownMs) {
      const reminders = ['لم يتم تأكيد وجودك بعد. اقترب من حساس الأجسام وحاول ضبط وضعك.', 'لم تثبت قراءة الحرارة بعد. وجّه الهدف أمام حساس الحرارة وابق ثابتًا.', 'لم تكتمل قراءة النبض والأكسجين بعد. ضع إصبعك جيدًا وابق ثابتًا دون ضغط زائد.'];
      return cue(current.key, reminders[step], nowMs);
    }
    return null;
  }
  return { reset, evaluate, progress: () => ({ sessionId, step, results: {...results}, offline: disconnected,
    instruction: disconnected ? 'انتظر عودة اتصال جهاز الفحص.' : step >= steps.length ? 'يمكنك الاطلاع على النتائج أو طلب إنهاء الفحص.' : steps[step].text }) };
}
