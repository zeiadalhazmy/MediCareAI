/**
 * Deterministic Arabic result narrator & scoped authoritative snapshot projector driven
 * strictly by the backend ExamResultSnapshot (never LLM memory, hardcoded numbers, or
 * unconfirmed single readings).
 *
 * Medical safety & honesty rules:
 * - Reads ONLY confirmed-stable values (`provenance === 'confirmed_stable'`) within the
 *   requested examination scope (`full` | `temperature` | `pulse`).
 * - Distinguishes missing required metrics from unrequested metrics cleanly.
 * - Explicitly distinguishes MLX90614 surface temperature from core body temperature.
 * - Explicitly distinguishes engineering stability from clinical diagnostic accuracy.
 * - Never treats missing or unconfirmed values as normal, never diagnoses, never guarantees wellness.
 * - Extracts ONLY positively reported (non-negated, non-interrogative) pre-exam user symptoms.
 */

import { normalizeArabic } from './voiceCommands.js';

const AR_PREFIX = '(?:و|ف|ب|ال|وال|بال|وب|لل)?';

const SYMPTOM_MATCHERS = [
  { label: 'الصداع', re: new RegExp(`(?:^|\\s)${AR_PREFIX}(?:صداع|مصدع|راسي\\s+(?:يوجعني|يؤلمني|يعورني|ثقيل)|الم\\s+في\\s+الراس|وجع\\s+في\\s+الراس|headache)(?=\\s|$)`) },
  { label: 'الشعور بالسخونة', re: new RegExp(`(?:^|\\s)${AR_PREFIX}(?:سخونه|سخانه|حمي|حروره|حراره\\s+مرتفعه|برده|قشعريره|fever|chills)(?=\\s|$)`) },
  { label: 'الدوخة', re: new RegExp(`(?:^|\\s)${AR_PREFIX}(?:دوخه|دوار|دايخ|دائخ|مدوخ|راسي\\s+يدور|dizzy|dizziness)(?=\\s|$)`) },
  { label: 'السعال', re: new RegExp(`(?:^|\\s)${AR_PREFIX}(?:سعال|كحه|بلغم|اكح|cough)(?=\\s|$)`) },
  { label: 'ألم الحلق', re: new RegExp(`(?:^|\\s)${AR_PREFIX}(?:الم\\s+في\\s+الحلق|حلق(?:ي)?\\s+(?:يحرقني|يوجعني|يؤلمني|يعورني|ملتهب)|احتقان\\s+الحلق|لوز|sore\\s+throat)(?=\\s|$)`) },
  { label: 'الإرهاق والتعب', re: new RegExp(`(?:^|\\s)${AR_PREFIX}(?:تعب|تعبان|ارهاق|خمول|هزل|هلكان|فيني\\s+تعب|مالي\\s+حيل|ما\\s+لي\\s+حيل|جسمي\\s+مكسر|fatigue|tired)(?=\\s|$)`) },
  { label: 'ألم البطن أو المعدة', re: new RegExp(`(?:^|\\s)${AR_PREFIX}(?:بطني\\s+(?:تمغصني|توجعني|يوجعني|تؤلمني|يعورني)|معدتي\\s+(?:توجعني|تؤلمني)|مغص|تمغصني|غثيان|لوعه|استفراغ|nausea|stomach\\s+pain)(?=\\s|$)`) },
  { label: 'الخفقان', re: new RegExp(`(?:^|\\s)${AR_PREFIX}(?:خفقان|نبضي\\s+سريع|دقات\\s+قلبي\\s+سريعه|قلبي\\s+يدق\\s+بسرعه|palpitation)(?=\\s|$)`) },
];

// Clause-level negation & resolution markers (MSA + Yemeni/Gulf/Levantine/Egyptian + English).
// Coordinated negations like "ما عندي صداع ولا دوخة" apply across the entire negated clause
// until a contrastive conjunction ("لكن" / "بس" / "إلا") or sentence break starts a new clause.
const CLAUSE_NEGATION_PREFIX =
  /(?:^|\s)(?:و|ف)?(?:ما\s+(?:عندي|فيني|احس|اشعر|في|يوجد|فيش|عنديش|حاسس|معي|بقاش|عاد|صار)|لا\s+(?:عندي|يوجد|اشعر|احس|اعاني|اصاب)|ليس\s+(?:لدي|عندي|هناك)|لست\s+(?:مصدع|دايخ|تعبان|اشعر)|مش\s+(?:عندي|حاسس|مصدع|دايخ|تعبان)|مو\s+(?:عندي|حاسس|مصدع|دايخ|تعبان)|مفيش|مافيش|ما\s+فيش|ماعنديش|راحت|راح|اختفي|اختفت|زالت|زال|تحسنت|انتهي|انتهت|بدون|بلا|ولا\s+(?:عندي|فيني|احس|اشعر)?|no\s+(?:longer\s+)?(?:have\s+)?|don\s*t\s+have|do\s+not\s+have|not\s+feeling|without|gone)(?=\s|$)/;

const PURE_QUESTION_CLAUSE =
  /^(?:و|ف)?(?:هل|ايش|وش|شو|ما\s+(?:هو|هي|اسباب|سبب)|ليش|لماذا|كيف|what\s+(?:is|are|causes)|why\s+does|can\s+a?)\s+/;

const SELF_ASSERTION_HINT =
  /(?:^|\s)(?:عندي|فيني|اشعر|احس|اعاني|راسي|بطني|معدتي|حلقي|نبضي|مصدع|دايخ|دائخ|تعبان|هلكان|i\s+have|i\s+feel|my\s+head|my\s+stomach)(?=\s|$)/;

function splitIntoClauses(rawText) {
  return String(rawText ?? '')
    .split(/(?:[.!؟?،,;]+|(?:^|\s)(?:لكن|ولكن|بس|غير\s+ان|إلا\s+أن|الا\s+ان|however|but)(?=\s|$))/iu)
    .map((c) => c.trim())
    .filter(Boolean);
}

function isTokenNegatedInClause(normClause, matchIndex) {
  const before = normClause.slice(0, matchIndex).trim();
  if (!before) return false;
  // Direct negation anywhere in the same non-contrastive clause before the symptom
  // (handles "ما عندي صداع ولا دوخة", "لا أشعر بأي دوخة", "بدون سخونة").
  if (CLAUSE_NEGATION_PREFIX.test(before)) return true;
  // Trailing standalone "ولا" right before a symptom (e.g. "ولا دوخة")
  if (/(?:^|\s)ولا$/.test(before)) return true;
  return false;
}

export function extractRecentSymptomsAr(history = []) {
  const found = [];
  for (const turn of history ?? []) {
    if (turn?.role !== 'user' || !turn?.content) continue;
    const rawTurn = String(turn.content);
    const clauses = splitIntoClauses(rawTurn);
    for (const rawClause of clauses) {
      const norm = normalizeArabic(rawClause);
      if (!norm) continue;
      // Ignore pure general educational questions without self-reporting ("هل الصداع خطير؟", "ما أسباب الدوخة؟")
      const looksLikeGeneralQuestion =
        (PURE_QUESTION_CLAUSE.test(norm) || /[?؟]\s*$/.test(rawClause)) &&
        !SELF_ASSERTION_HINT.test(norm);
      if (looksLikeGeneralQuestion) continue;

      for (const item of SYMPTOM_MATCHERS) {
        const m = item.re.exec(norm);
        if (!m) continue;
        if (isTokenNegatedInClause(norm, m.index)) {
          // Newer user correction/negation overrides any earlier turn.
          const existingIdx = found.indexOf(item.label);
          if (existingIdx >= 0) found.splice(existingIdx, 1);
          continue;
        }
        if (!found.includes(item.label)) {
          found.push(item.label);
        }
      }
    }
  }
  return found.slice(0, 3);
}

export function isConfirmedMetric(metric) {
  return (
    metric != null &&
    Number.isFinite(Number(metric.value)) &&
    metric.provenance === 'confirmed_stable'
  );
}

export function scopeRequiredMetrics(scope = 'full') {
  if (scope === 'temperature') return ['temperatureC'];
  if (scope === 'pulse') return ['heartRateBpm', 'spo2Percent'];
  if (scope === 'weight') return ['weightKg'];
  return ['temperatureC', 'heartRateBpm', 'spo2Percent'];
}

/**
 * Single authoritative scoped projection used by BOTH the result card UI and spoken narration
 * so displayed results and spoken results NEVER conflict and unconfirmed single readings
 * are NEVER presented as confirmed completed results.
 */
export function extractAuthoritativeScopedMetrics(snapshot, scope = 'full') {
  const normalizedScope =
    scope === 'temperature' || scope === 'pulse' || scope === 'weight' ? scope : 'full';
  const requiredFields = scopeRequiredMetrics(normalizedScope);

  const values =
    normalizedScope === 'weight'
      ? {
          temperatureC: null,
          heartRateBpm: null,
          spo2Percent: null,
          weightKg: null,
          bmi: null,
          heightCmUsedForBmi: null,
          bodyComposition: null,
        }
      : {
          temperatureC: null,
          heartRateBpm: null,
          spo2Percent: null,
        };
  const confirmedFields = [];
  const missingRequired = [];
  const unconfirmedRequired = [];

  const checkField = (field, metric) => {
    if (!requiredFields.includes(field)) return;
    if (isConfirmedMetric(metric)) {
      values[field] = Number(metric.value);
      confirmedFields.push(field);
    } else if (metric != null && Number.isFinite(Number(metric.value))) {
      unconfirmedRequired.push(field);
      missingRequired.push(field);
    } else {
      missingRequired.push(field);
    }
  };

  checkField('temperatureC', snapshot?.surfaceTemperatureC);
  checkField('heartRateBpm', snapshot?.heartRateBpm);
  checkField('spo2Percent', snapshot?.spo2Percent);
  checkField('weightKg', snapshot?.weightKg);

  if (normalizedScope === 'weight' && values.weightKg !== null) {
    if (
      snapshot?.bmi != null &&
      Number.isFinite(Number(snapshot.bmi.value)) &&
      snapshot.bmi.provenance === 'server_calculated'
    ) {
      values.bmi = Number(snapshot.bmi.value);
      values.heightCmUsedForBmi = Number.isFinite(Number(snapshot.heightCmUsedForBmi))
        ? Number(snapshot.heightCmUsedForBmi)
        : null;
    }
    if (snapshot?.bodyComposition && typeof snapshot.bodyComposition === 'object') {
      const bc = snapshot.bodyComposition;
      const hasAny = [
        bc.bodyFatPercent,
        bc.bodyFatMassKg,
        bc.musclePercent,
        bc.muscleMassKg,
        bc.bodyWaterPercent,
        bc.bodyWaterMassKg,
        bc.boneMassKg,
        bc.fatFreeMassKg,
        bc.visceralFatIndicator,
        bc.basalMetabolicRateKcal,
        bc.metabolicAgeYears,
      ].some((v) => v !== null && v !== undefined && Number.isFinite(Number(v)));
      if (hasAny) values.bodyComposition = bc;
    }
  }

  return {
    scope: normalizedScope,
    requiredFields,
    values,
    confirmedFields,
    missingRequired,
    unconfirmedRequired,
    hasConfirmedResults: confirmedFields.length > 0,
    allRequiredConfirmed: missingRequired.length === 0 && confirmedFields.length === requiredFields.length,
    isPartial: confirmedFields.length > 0 && missingRequired.length > 0,
  };
}

function formatArabicDecimal(num, maxDecimals = 1) {
  const fixed = Number(num).toFixed(maxDecimals);
  const [whole, fracRaw] = fixed.split('.');
  const frac = fracRaw.replace(/0+$/, '');
  if (!frac) return whole;
  if (frac.length > 1 && frac[0] === '0') {
    let z = 0;
    while (z < frac.length && frac[z] === '0') z += 1;
    const zerosPart = Array(z).fill('صفر').join(' ');
    const tail = frac.slice(z);
    return tail ? `${whole} فاصلة ${zerosPart} ${tail}` : `${whole} فاصلة ${zerosPart}`;
  }
  return `${whole} فاصلة ${frac}`;
}

function examScopeIntroAr(scope, allConfirmed) {
  if (scope === 'temperature') {
    return allConfirmed
      ? 'انتهى قياس حرارة السطح، وهذه نتيجتك المثبتة'
      : 'انتهت جلسة قياس حرارة السطح';
  }
  if (scope === 'pulse') {
    return allConfirmed
      ? 'انتهى قياس النبض والأكسجين، وهذه نتائجك المثبتة'
      : 'انتهت جلسة قياس النبض والأكسجين بالنتائج المثبتة المتاحة';
  }
  if (scope === 'weight') {
    return allConfirmed
      ? 'انتهى قياس الوزن بنجاح، وهذه نتيجتك المثبتة'
      : 'انتهت جلسة قياس الوزن';
  }
  return allConfirmed
    ? 'انتهى الفحص، وهذه نتائجك المثبتة'
    : 'انتهى الفحص بالنتائج المثبتة المتاحة';
}

export function buildAuthoritativeResultNarration(
  snapshot,
  { scope = 'full', reportedSymptoms = [] } = {},
) {
  const projected = extractAuthoritativeScopedMetrics(snapshot, scope);
  const {
    scope: normalizedScope,
    values,
    confirmedFields,
    missingRequired,
    hasConfirmedResults,
    allRequiredConfirmed,
  } = projected;

  const spokenParts = [];
  if (values.temperatureC != null) {
    spokenParts.push(`حرارة السطح ${formatArabicDecimal(values.temperatureC)} درجة مئوية`);
  }
  if (values.heartRateBpm != null) {
    spokenParts.push(`معدل النبض ${Math.round(values.heartRateBpm)} نبضة في الدقيقة`);
  }
  if (values.spo2Percent != null) {
    spokenParts.push(`نسبة الأكسجين ${Math.round(values.spo2Percent)} بالمئة`);
  }
  if (values.weightKg != null) {
    // Kilograms ONLY — never pronounce pounds.
    spokenParts.push(`الوزن ${formatArabicDecimal(values.weightKg, 2)} كيلوغرام`);
    if (values.bmi != null) {
      spokenParts.push(`ومؤشر كتلة الجسم المحسوب ${formatArabicDecimal(values.bmi, 1)}`);
    }
    if (values.bodyComposition) {
      const bc = values.bodyComposition;
      const estParts = [];
      if (bc.bodyFatPercent != null) estParts.push(`تقدير دهون الجسم ${formatArabicDecimal(bc.bodyFatPercent, 1)} بالمئة`);
      if (bc.muscleMassKg != null) estParts.push(`تقدير كتلة العضلات ${formatArabicDecimal(bc.muscleMassKg, 1)} كيلوغرام`);
      if (bc.bodyWaterPercent != null) estParts.push(`تقدير ماء الجسم ${formatArabicDecimal(bc.bodyWaterPercent, 1)} بالمئة`);
      if (estParts.length > 0) {
        spokenParts.push(`مع تقديرات الميزان غير السريرية: ${estParts.join('، و')}`);
      }
    }
  }

  const labelByField = {
    temperatureC: 'حرارة السطح',
    heartRateBpm: 'معدل النبض',
    spo2Percent: 'نسبة الأكسجين',
    weightKg: 'الوزن',
  };
  const missingLabels = missingRequired.map((f) => labelByField[f]).filter(Boolean);

  if (!hasConfirmedResults) {
    return {
      hasConfirmedResults: false,
      allRequiredConfirmed: false,
      confirmedFields: [],
      missingRequired,
      values,
      spokenText:
        'انتهت جلسة الفحص دون تثبيت قراءات مستقرة كافية للمؤشرات المطلوبة. يمكنك إعادة المحاولة بهدوء، أو أخبرني بالأعراض التي تشعر بها الآن لأساعدك.',
    };
  }

  const sentences = [];
  sentences.push(`${examScopeIntroAr(normalizedScope, allRequiredConfirmed)}: ${spokenParts.join('، و')}.`);

  if (missingLabels.length > 0) {
    sentences.push(`لم تكتمل قراءة ${missingLabels.join(' و')} بشكل مستقر في هذه الجلسة، ولا يمكن افتراض أنها طبيعية دون قياس فعلي.`);
  }

  // Concise, objective educational framing (distinguishes surface temp & engineering stability;
  // NEVER offers unjustified medical reassurance or clinical diagnosis of body composition).
  if (values.temperatureC !== null) {
    sentences.push(
      'تُعد هذه القراءات مستقرة هندسيًا لأغراض التوعية الأولية، مع التذكير بأن حرارة السطح لا تعادل حرارة الجسم الأساسية، ولا تُغني عن التحقق بجهاز طبي معاير أو استشارة طبيب.',
    );
  } else if (values.weightKg !== null) {
    sentences.push(
      values.bodyComposition
        ? 'تم تسجيل الوزن بالكيلوغرام، وتبقى تقديرات تركيب الجسم ومؤشر كتلة الجسم للمتابعة التوعوية الأولية فقط وليست تشخيصًا طبيًا.'
        : 'تم تسجيل الوزن بالكيلوغرام للمتابعة الشخصية والتوعوية الأولية، ويمكنك مقارنته بقراءاتك السابقة أو سؤالي عنه.',
    );
  } else {
    sentences.push(
      'تُعد هذه القياسات مستقرة هندسيًا لأغراض التوعية الأولية، ولا تُغني عن جهاز طبي معاير أو تقييم الطبيب المختص.',
    );
  }

  const symptoms = Array.isArray(reportedSymptoms) ? reportedSymptoms.filter(Boolean) : [];
  if (symptoms.length > 0) {
    const joined = symptoms.join(' و');
    sentences.push(
      `وبالربط مع ما ذكرته قبل الفحص من ${joined}، كيف تشعر الآن؟ وهل استمرت هذه الأعراض أو ظهرت معها علامات أخرى؟`,
    );
  } else {
    sentences.push('هل تشعر بأي أعراض معينة الآن، أم لديك سؤال حول هذه النتائج؟');
  }

  return {
    hasConfirmedResults: true,
    allRequiredConfirmed,
    confirmedFields,
    missingRequired,
    values,
    spokenText: sentences.join(' '),
  };
}

/**
 * Authoritatively validates that an ExamResultSnapshot belongs to the selected device,
 * comes from a genuinely completed session with a valid completion timestamp, and contains
 * at least one confirmed-stable measurement (never active, cancelled, or unconfirmed data).
 */
export function validateConfirmedCompletedSnapshot(snapshot, expectedDeviceId, expectedSession = null) {
  if (!snapshot || typeof snapshot !== 'object') return { valid: false, record: null };
  if (!expectedDeviceId || typeof expectedDeviceId !== 'string') return { valid: false, record: null };

  const sessionId = typeof snapshot.sessionId === 'string' ? snapshot.sessionId : '';
  const deviceId = typeof snapshot.deviceId === 'string' ? snapshot.deviceId : '';
  const sessionStatus = typeof snapshot.sessionStatus === 'string' ? snapshot.sessionStatus : '';

  if (!sessionId || deviceId !== expectedDeviceId || sessionStatus !== 'completed') {
    return { valid: false, record: null };
  }

  if (expectedSession) {
    if (
      expectedSession.id !== sessionId ||
      expectedSession.deviceId !== expectedDeviceId ||
      expectedSession.status !== 'completed'
    ) {
      return { valid: false, record: null };
    }
  }

  const endedAtUtc = snapshot.endedAtUtc ?? expectedSession?.endedAtUtc ?? null;
  const endedAtMs = endedAtUtc ? Date.parse(endedAtUtc) : NaN;
  if (!Number.isFinite(endedAtMs)) {
    return { valid: false, record: null };
  }

  const scope = snapshot.examScope ?? expectedSession?.examScope ?? 'full';
  const projected = extractAuthoritativeScopedMetrics(snapshot, scope);
  if (!projected.hasConfirmedResults) {
    return { valid: false, record: null };
  }

  return {
    valid: true,
    record: {
      sessionId,
      deviceId,
      examScope: projected.scope,
      sessionStatus: 'completed',
      startedAtUtc: snapshot.startedAtUtc ?? expectedSession?.startedAtUtc ?? null,
      endedAtUtc,
      endedAtMs,
      values: projected.values,
      confirmedFields: projected.confirmedFields,
      missingFields: projected.missingRequired,
      unrequestedFields: Array.isArray(snapshot.unrequestedFields)
        ? snapshot.unrequestedFields
        : projected.scope === 'temperature'
          ? ['heartRateBpm', 'spo2Percent']
          : projected.scope === 'pulse'
            ? ['temperatureC']
            : projected.scope === 'weight'
              ? ['temperatureC', 'heartRateBpm', 'spo2Percent']
              : [],
      snapshot,
    },
  };
}

/**
 * Filters and sorts completed examination sessions for a specific device from newest to oldest,
 * bounded to a small maximum so client resolution never issues unbounded snapshot requests.
 */
export function getCompletedSessionCandidates(sessions, deviceId, maxCandidates = 6) {
  if (!deviceId || !Array.isArray(sessions) || maxCandidates <= 0) return [];
  const cap = Math.max(1, Math.min(20, Number(maxCandidates) || 6));
  return sessions
    .filter(
      (s) =>
        s &&
        typeof s.id === 'string' &&
        s.id.length > 0 &&
        s.deviceId === deviceId &&
        s.status === 'completed' &&
        Number.isFinite(Date.parse(s.endedAtUtc ?? '')),
    )
    .sort((a, b) => {
      const endDiff = Date.parse(b.endedAtUtc) - Date.parse(a.endedAtUtc);
      if (endDiff !== 0) return endDiff;
      const startA = Date.parse(a.startedAtUtc ?? '') || 0;
      const startB = Date.parse(b.startedAtUtc ?? '') || 0;
      return startB - startA;
    })
    .slice(0, cap);
}

/**
 * Resolves the newest authoritative completed examination with confirmed-stable results
 * for `deviceId`, completely independent of whichever session is selected in History.
 * Distinguishes `'ready'`, `'empty'`, `'error'`, and `'stale'` (superseded by device switch/logout).
 */
export async function resolveLatestConfirmedExam(
  deviceId,
  sessions,
  fetchSnapshot,
  { maxCandidates = 6, isStale = () => false } = {},
) {
  if (isStale()) return { status: 'stale', record: null, error: null, verificationComplete: false };
  if (!deviceId || typeof fetchSnapshot !== 'function') {
    return { status: 'empty', record: null, error: null, verificationComplete: true };
  }

  const allCompleted = getCompletedSessionCandidates(sessions, deviceId, 100);
  const cap = Math.max(1, Math.min(20, Number(maxCandidates) || 6));
  const candidates = allCompleted.slice(0, cap);
  const hasMoreUnchecked = allCompleted.length > candidates.length;

  if (candidates.length === 0) {
    return { status: 'empty', record: null, error: null, verificationComplete: true };
  }

  let hadErrorOnNewer = false;
  for (const candidate of candidates) {
    if (isStale()) return { status: 'stale', record: null, error: null, verificationComplete: false };
    let snap = null;
    try {
      snap = await fetchSnapshot(candidate.id);
    } catch (err) {
      if (err?.status === 401) throw err;
      hadErrorOnNewer = true;
      continue;
    }
    if (isStale()) return { status: 'stale', record: null, error: null, verificationComplete: false };
    const validated = validateConfirmedCompletedSnapshot(snap, deviceId, candidate);
    if (validated.valid) {
      // Never present an older session as the verified latest when a newer session failed to load!
      if (hadErrorOnNewer) {
        return {
          status: 'incomplete_verification',
          record: validated.record,
          error: 'تعذر التحقق من أحدث جلسة مكتملة؛ النتيجة المعروضة من جلسة أقدم وقد لا تكون الأحدث.',
          verificationComplete: false,
        };
      }
      return { status: 'ready', record: validated.record, error: null, verificationComplete: true };
    }
  }

  if (hadErrorOnNewer) {
    return {
      status: 'error',
      record: null,
      error: 'تعذر تحميل آخر نتائج الفحص المؤكدة حاليًا. تحقق من الاتصال ثم أعد المحاولة.',
      verificationComplete: false,
    };
  }
  if (hasMoreUnchecked) {
    // Never falsely report empty when older completed sessions were not inspected due to the client cap!
    return {
      status: 'incomplete_scan',
      record: null,
      error: null,
      verificationComplete: false,
      hasMore: true,
      inspectedCount: candidates.length,
      totalCompletedCount: allCompleted.length,
    };
  }
  return { status: 'empty', record: null, error: null, verificationComplete: true };
}
