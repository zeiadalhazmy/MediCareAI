/**
 * Deterministic Arabic (MSA + Yemeni/Gulf/Levantine/Egyptian dialects) and English voice
 * intent classifier, emergency priority detector, & confirmation guard for authorized
 * MediCareAI exam lifecycle operations.
 *
 * Security & Safety invariants:
 * - Emergency symptoms ALWAYS take priority over any exam command so urgent care is never delayed.
 * - Commands execute strictly through deterministic client/server logic and Cookie-authenticated RBAC APIs.
 * - Distinguishes explicit measurement requests from treatment/explanation/symptom-lowering requests.
 * - Rejects MSA + Yemeni/colloquial negations ("ما أريدش أقيس الحرارة", "لا أريد أن أبدأ الفحص"),
 *   questions ("هل أبدأ الفحص؟"), casual mentions, and robot self-speech echoes.
 * - Supports explicit full-exam requests, single-metric targeted requests (temperature / pulse),
 *   and contextual short affirmatives ("نعم" / "أيوه" / "تمام") ONLY when answering an active offer.
 */

export const DEFAULT_CONFIRM_TIMEOUT_MS = 12000;

export function normalizeArabic(text) {
  return String(text ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '') // strip Arabic diacritics & tatweel
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/[.!?؟،,;:"'()\-—_]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Mirrors AssistantPolicy.EmergencyMarkers plus normalized Arabic/Yemeni urgent variants.
const EMERGENCY_SYMPTOM_PATTERNS = [
  /(?:^|\s)(?:الم|وجع|ثقل|ضغط)\s+(?:شديد\s+)?(?:في\s+|علي\s+)?(?:ال)?صدر(?:ي)?(?=\s|$)/,
  /(?:^|\s)صدري\s+(?:يوجعني|يؤلمني|يعورني|مشدود|يحرقني)(?=\s|$)/,
  /(?:^|\s)(?:ضيق\s+(?:شديد\s+)?(?:في\s+)?(?:ال)?(?:تنفس|نفس)|لا\s+استطيع\s+التنفس|ما\s+(?:اقدر|استطيع|قدرش|اقدرش)\s+اتنفس|مخنوق|اختناق|انقطاع\s+النفس)(?=\s|$)/,
  /(?:^|\s)(?:فقدان\s+الوعي|فقد\s+الوعي|اغماء|اغمي\s+علي|مغمي\s+عليه|نزيف\s+شديد|تشنج|تشنجات|جلطه|سكته|تسمم|انتحار|شلل\s+مفاجئ|تلعثم\s+مفاجئ)(?=\s|$)/,
  /(?:^|\s)(?:chest\s+pain|cannot\s+breathe|can\s*t\s+breathe|shortness\s+of\s+breath|difficulty\s+breathing|unconscious|severe\s+bleeding|stroke|heart\s+attack|emergency)(?=\s|$)/,
];

export function hasEmergencySymptoms(rawTranscript) {
  const norm = normalizeArabic(rawTranscript);
  if (!norm) return false;
  return EMERGENCY_SYMPTOM_PATTERNS.some((re) => re.test(norm));
}

const CONFIRM_YES_PATTERNS = [
  /^(?:نعم|ايوه|ايوة|ايوا|اي|اكيد|موافق|تاكيد|نفذ|تمام|حسنا|طيب|حاضر|يلا|يللا|ماشي|زين|ابشر|yes|confirm|ok|okay|sure|proceed)$/,
  /^(?:نعم|ايوه|تمام|اكيد)\s+(?:اكد|تاكيد|نفذ|ابدا|انهي|الغي|افحص|فحص|تفضل|يلا|يللا)(?:\s+الفحص)?$/,
  /^(?:تفضل|بالتاكيد|موافق\s+ابدا)$/,
];

const CONFIRM_NO_PATTERNS = [
  /^(?:لا|كلا|تراجع|لا\s+تنفذ|لا\s+تنهي|لا\s+تلغي|لا\s+تبدا|الغاء\s+الامر|مش\s+الحين|مو\s+الحين|ليس\s+الان|no|cancel|abort|nevermind|stop)$/,
];

// MSA + Yemeni/Gulf/Levantine/Egyptian negation forms (including -ش suffix negations)
const NEGATION_PATTERN =
  /(?:^|\s)(?:لا\s+(?:اريد|ابغي|ابي|اشتي|ارغب|تبدا|تبدء|تعمل|تفحص|تقيس|تشغل|تفتح|احتاج|داعي)|ما\s+(?:اريد|اريدش|ابغي|ابغاش|ابي|ابيش|اشتي|اشتيش|بدي|بديش|عايز|عايزش|ودي|حابب|محتاج|اقيس|اقيسش|افحص|افحصش|في\s+داعي|داعي)|مشتي|مشتيش|مابغي|مابغاش|مابي|مابيش|ماريدش|مااريدش|ما\s+\S+ش|مش\s+(?:عايز|محتاج|حابب|اريد|ناوي|الان|الحين|هقيس|حاقيس|هفحص|حافحص)|مو\s+(?:حابب|محتاج|ناوي|الان|الحين|لازم)|لست\s+(?:اريد|راغبا)|بدون\s+(?:فحص|قياس)|بلا\s+(?:فحص|قياس)|لا\s+اريد\s+ان|don\s*t|do\s+not|not\s+now|no\s+exam|dont\s+start)(?=\s|$)/;

const QUESTION_LEAD_PATTERN =
  /^(?:هل|كيف|ليش|لماذا|ايش|وش|شو|ما\s+هو|ما\s+هي|متي|كم|وين|اين|ايه\s+هو|should\s+i|do\s+i|how|what|why|when|can\s+you\s+explain|is\s+the\s+exam)(?=\s|$)/;

const QUESTION_ABOUT_EXAM_PATTERN =
  /(?:^|\s)(?:هل\s+(?:ابدا|افحص|احتاج|يوجد|يمكنني\s+ان\s+اعرف|الفحص)|كيف\s+(?:ابدا|افحص|الفحص|يتم|يعمل)|ايش\s+(?:الفحص|هو\s+الفحص)|ما\s+(?:هو\s+الفحص|فائده\s+الفحص)|ليش\s+الفحص|لماذا\s+الفحص|كم\s+يستغرق)(?=\s|$)/;

// Non-measurement health consultation intents (treatment, explanation, lowering fever, symptom cause)
// MUST NEVER be mistaken for a sensor measurement command.
const NON_MEASUREMENT_INTENT_PATTERN =
  /(?:^|\s)(?:علاج|اعالج|تعالج|دواء|ادويه|وصفه|مسكن|خافض|اخفض|خفض|تخفيض|انزل|تنزيل|تهدئه|تخفيف|سبب|اسباب|لماذا|ليش|كيف\s+(?:اخفض|انزل|اعالج|اتعامل)|ما\s+سبب|ايش\s+سبب|وش\s+سبب|treat|treatment|cure|lower|reduce|medicine|medication|why\s+do\s+i\s+have|cause\s+of)(?=\s|$)/;

const FINISH_EXAM_PATTERNS = [
  /(?:^|\s)(?:انهي|انه|انهاء|اكمل|اكمال|اختم|خلص)\s+(?:الفحص|الجلسه|جلسه\s*الفحص)(?=\s|$)/,
  /(?:^|\s)(?:finish|complete|end)\s+(?:the\s+)?(?:exam|examination|session)(?=\s|$)/,
];

const CANCEL_EXAM_PATTERNS = [
  /(?:^|\s)(?:الغي|الغ|الغاء|توقف\s+عن|اوقف)\s+(?:الفحص|الجلسه|جلسه\s*الفحص)(?=\s|$)/,
  /(?:^|\s)(?:cancel|abort|stop)\s+(?:the\s+)?(?:exam|examination|session)(?=\s|$)/,
];

const STOP_SPEAKING_PATTERNS = [
  /^(?:توقف|اسكت|اوقف\s+الصوت|هدوء|stop\s+speaking|quiet)$/,
];

const MUTE_PATTERNS = [
  /^(?:اكتم(?:\s+الصوت)?|كتم\s+الصوت|mute)$/,
];

// Explicit full-exam start phrases (MSA + Yemeni/Gulf/Levantine/Egyptian + English)
const FULL_EXAM_PATTERNS = [
  /^(?:فحص|الفحص|افحصني|فحصني|افحص|فحص\s+صحي|فحص\s+كامل|فحص\s+شامل|جلسه\s+فحص|exam|examination|checkup)$/,
  /(?:^|\s)(?:ابدا|ابدء|بدء|شغل|افتح|نبد[اأ]|لنبدا)\s+(?:لي\s+)?(?:الفحص|جلسه\s*فحص|فحص(?:\s+(?:صحي|كامل|شامل|جديد))?|جلسه)(?=\s|$)/,
  /(?:^|\s)(?:اشتي|ابغي|ابي|بدي|عايز|اريد|ارغب\s+في|ودي|حابب|حابه|محتاج|محتاجه)\s+(?:ان\s+)?(?:افحص|فحص(?:\s+(?:صحي|كامل|شامل))?|اجراء\s+فحص|اجري\s+فحص|عمل\s+فحص|اعمل\s+فحص|ابدا\s+(?:الفحص|فحص|جلسه\s*فحص))(?=\s|$)/,
  /(?:^|\s)(?:اعمل|سوي|سو|اجري|جري|قم\s+ب)\s*(?:لي\s+)?(?:فحص|الفحص|فحص\s+صحي|فحص\s+كامل|جلسه\s+فحص)(?=\s|$)/,
  /(?:^|\s)(?:خلينا|يلا|يللا|هيا|تعال)\s+(?:نفحص|نبدا\s+الفحص|نعمل\s+فحص|نسوي\s+فحص)(?=\s|$)/,
  /(?:^|\s)(?:start|begin|open|run|do)\s+(?:an?\s+|the\s+|my\s+)?(?:health\s+)?(?:exam|examination|session|checkup)(?=\s|$)/,
];

// Targeted single-metric measurement requests REQUIRE an explicit measurement action verb
// (never bare "أريد + حرارة" which would falsely match "أريد علاج السخونة" or "أريد أخفض الحرارة").
const EXPLICIT_MEASURE_VERB =
  /(?:^|\s)(?:قيس|اقيس|نقيس|قس|قياس|افحص|فحص|اخذ\s+قياس|عمل\s+قياس|اعمل\s+قياس|سوي\s+قياس|ابدا\s+قياس|measure|check\s+(?:my|the)|test\s+(?:my|the))(?=\s|$)/;
const TEMP_METRIC_NOUN =
  /(?:^|\s)(?:الحراره|حراره|حرارتي|حراره\s+السطح|درجه\s+الحراره|السخونه|سخونتي|temperature|temp)(?=\s|$)/;
const PULSE_METRIC_NOUN =
  /(?:^|\s)(?:النبض|نبض|نبضي|نبض\s+القلب|دقات\s+القلب|ضربات\s+القلب|الاكسجين|اكسجين|تشبع\s+الاكسجين|النبض\s+والاكسجين|pulse|heart\s*rate|spo2|oxygen)(?=\s|$)/;

// Robot self-utterance phrases that must NEVER be re-parsed as user commands if echoed
const ROBOT_SELF_PHRASES = [
  'مرحبا بك انا يرعاني رفيقك الصحي الذكي',
  'هل ترغب في اجراء فحص صحي ام لديك مشكله صحيه',
  'بالتاكيد لنبدا الفحص سارشدك خطوه بخطوه',
  'يمكننا اخذ بعض القياسات الاوليه هل ترغب في بدء جلسه فحص',
  'اقترب من حساس الاجسام حتي يكتشف وجودك',
  'وجه الهدف امام حساس الحراره وابق ثابتا',
  'ضع اصبعك علي الحساس وابق ثابتا',
];

const EXAM_OFFER_PATTERNS = [
  /هل\s+(?:ترغب|تود|تحب|تريد)\s+(?:في\s+|ان\s+)?(?:اجراء\s+فحص|بدء\s+(?:جلسه\s+)?فحص|بدء\s+قياس|قياس\s+|نقيس\s+|نفحص|عمل\s+فحص|اخذ\s+(?:بعض\s+)?القياسات)/,
  /هل\s+(?:نبدا|نقيس|نعمل)\s+(?:الفحص|جلسه\s+فحص|قياس\s+|حراره|الحراره|النبض|نبض|الاكسجين)/,
  /تود\s+البدء\s+ب(?:فحص|قياس)/,
  /would\s+you\s+like\s+to\s+(?:start|begin|run|measure|check)\s+(?:an?\s+|your\s+)?(?:exam|examination|checkup|temperature|pulse|oxygen)/,
];

/**
 * Returns the offered exam scope ('temperature' | 'pulse' | 'full') if the assistant reply
 * contains an explicit exam/measurement offer, or null otherwise.
 */
export function detectOfferedExamScope(replyText) {
  const norm = normalizeArabic(replyText);
  if (!norm) return null;
  if (!EXAM_OFFER_PATTERNS.some((re) => re.test(norm))) return null;
  const offersTemp = /(?:حراره|الحراره|temperature)/.test(norm);
  const offersPulse = /(?:النبض|نبض|الاكسجين|اكسجين|pulse|oxygen|spo2)/.test(norm);
  const offersFull = /(?:فحص\s+(?:شامل|كامل|صحي)|جلسه\s+فحص|القياسات\s+الاوليه)/.test(norm);
  if (offersFull || (offersTemp && offersPulse)) return 'full';
  if (offersTemp) return 'temperature';
  if (offersPulse) return 'pulse';
  return 'full';
}

export function isExamOfferText(replyText) {
  return detectOfferedExamScope(replyText) !== null;
}

export function isLikelyRobotEcho(transcript, lastSpokenText = '') {
  const norm = normalizeArabic(transcript);
  if (!norm) return false;
  if (ROBOT_SELF_PHRASES.some((phrase) => norm.includes(phrase))) {
    return true;
  }
  const spokenNorm = normalizeArabic(lastSpokenText);
  if (spokenNorm && norm.length >= 16 && spokenNorm.includes(norm)) {
    return true;
  }
  return false;
}

export function parseVoiceCommand(rawTranscript, { lastSpokenText = '' } = {}) {
  const raw = String(rawTranscript ?? '').trim();
  const norm = normalizeArabic(raw);
  if (!norm) return null;

  if (isLikelyRobotEcho(norm, lastSpokenText)) {
    return null;
  }

  // Emergency symptoms ALWAYS preempt any exam command or confirmation.
  if (hasEmergencySymptoms(norm)) {
    return null;
  }

  const wordCount = norm.split(' ').length;

  // Short direct controls & confirmations (always safe & concise)
  if (wordCount <= 4) {
    if (CONFIRM_YES_PATTERNS.some((re) => re.test(norm))) return { type: 'confirm_yes' };
    if (CONFIRM_NO_PATTERNS.some((re) => re.test(norm))) return { type: 'confirm_no' };
    if (STOP_SPEAKING_PATTERNS.some((re) => re.test(norm))) return { type: 'stop_speaking' };
    if (MUTE_PATTERNS.some((re) => re.test(norm))) return { type: 'mute' };
  }

  // Never trigger exam actions on negations, questions/inquiries, or treatment/explanation requests
  if (NEGATION_PATTERN.test(norm)) return null;
  if (QUESTION_LEAD_PATTERN.test(norm) || QUESTION_ABOUT_EXAM_PATTERN.test(norm)) return null;
  if (NON_MEASUREMENT_INTENT_PATTERN.test(norm)) return null;
  if (/[?؟]\s*$/.test(raw)) return null;

  // Keep command detection scoped to concise utterances so long symptom stories aren't hijacked.
  if (wordCount <= 8) {
    if (CANCEL_EXAM_PATTERNS.some((re) => re.test(norm))) return { type: 'cancel_exam' };
    if (FINISH_EXAM_PATTERNS.some((re) => re.test(norm))) return { type: 'finish_exam' };

    // Targeted single-metric requests require an explicit measurement verb + metric noun
    const hasMeasureVerb = EXPLICIT_MEASURE_VERB.test(norm);
    const asksTemp = TEMP_METRIC_NOUN.test(norm);
    const asksPulse = PULSE_METRIC_NOUN.test(norm);
    if (hasMeasureVerb && (asksTemp || asksPulse)) {
      if (asksTemp && asksPulse) {
        return { type: 'start_exam', scope: 'full', direct: true };
      }
      if (asksTemp) {
        return { type: 'start_exam', scope: 'temperature', direct: true };
      }
      if (asksPulse) {
        return { type: 'start_exam', scope: 'pulse', direct: true };
      }
    }

    if (FULL_EXAM_PATTERNS.some((re) => re.test(norm))) {
      return { type: 'start_exam', scope: 'full', direct: true };
    }
  }

  return null;
}

export function getConfirmationPrompt(actionType) {
  switch (actionType) {
    case 'start_exam':
      return 'هل تريد تأكيد بدء جلسة فحص جديدة للجهاز المختار؟ قل نعم للتأكيد أو لا للتراجع.';
    case 'finish_exam':
      return 'هل تريد تأكيد إنهاء جلسة الفحص الحالية؟ قل نعم للتأكيد أو لا للتراجع.';
    case 'cancel_exam':
      return 'هل تريد تأكيد إلغاء جلسة الفحص الحالية؟ قل نعم للتأكيد أو لا للتراجع.';
    default:
      return '';
  }
}

export function createConfirmationGuard({ timeoutMs = DEFAULT_CONFIRM_TIMEOUT_MS } = {}) {
  let pending = null;

  function clear() {
    pending = null;
  }

  function getPending(nowMs = Date.now()) {
    if (!pending) return null;
    if (nowMs - pending.requestedAtMs > timeoutMs) {
      pending = null;
      return null;
    }
    return { ...pending };
  }

  function request(actionType, targetId, nowMs = Date.now()) {
    pending = {
      actionType,
      targetId,
      requestedAtMs: nowMs,
      prompt: getConfirmationPrompt(actionType),
    };
    return { ...pending };
  }

  function resolve(commandType, nowMs = Date.now()) {
    const active = getPending(nowMs);
    if (!active) return { status: 'none' };
    if (commandType === 'confirm_yes') {
      pending = null;
      return { status: 'confirmed', action: active };
    }
    if (commandType === 'confirm_no') {
      pending = null;
      return { status: 'cancelled', action: active };
    }
    return { status: 'pending', action: active };
  }

  return {
    clear,
    getPending,
    request,
    resolve,
  };
}
