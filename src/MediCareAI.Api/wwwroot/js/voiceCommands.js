/**
 * Deterministic Arabic (MSA + Yemeni/Gulf dialects) and English voice intent classifier
 * & confirmation guard for authorized MediCareAI exam lifecycle operations.
 *
 * Security & Safety invariants:
 * - Commands execute strictly through deterministic client/server logic and Cookie-authenticated RBAC APIs.
 * - Rejects negations ("لا أريد أن أبدأ الفحص"), questions ("هل أبدأ الفحص؟"), casual mentions,
 *   and robot self-speech echoes so exams NEVER start unintentionally.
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

const CONFIRM_YES_PATTERNS = [
  /^(?:نعم|ايوه|ايوة|ايوا|اي|اكيد|موافق|تاكيد|نفذ|تمام|حسنا|طيب|حاضر|يلا|يللا|ماشي|زين|ابشر|yes|confirm|ok|okay|sure|proceed)$/,
  /^(?:نعم|ايوه|تمام|اكيد)\s+(?:اكد|تاكيد|نفذ|ابدا|انهي|الغي|افحص|فحص|تفضل|يلا|يللا)(?:\s+الفحص)?$/,
  /^(?:تفضل|بالتاكيد|موافق\s+ابدا)$/,
];

const CONFIRM_NO_PATTERNS = [
  /^(?:لا|كلا|تراجع|لا\s+تنفذ|لا\s+تنهي|لا\s+تلغي|لا\s+تبدا|الغاء\s+الامر|مش\s+الحين|مو\s+الحين|ليس\s+الان|no|cancel|abort|nevermind|stop)$/,
];

const NEGATION_PATTERN =
  /(?:^|\s)(?:لا\s+(?:اريد|ابغي|ابي|اشتي|ارغب|تبدا|تبدء|تعمل|تفحص|تشغل|تفتح|احتاج|داعي)|ما\s+(?:اريد|ابغي|ابي|اشتي|بدي|عايز|احتاج|في\s+داعي|داعي)|مشتي|مابغي|مابي|مش\s+(?:عايز|محتاج|حابب|اريد|الان|الحين)|مو\s+(?:حابب|محتاج|الان|الحين|لازم)|لست\s+(?:اريد|راغبا)|بدون\s+(?:فحص|قياس)|بلا\s+(?:فحص|قياس)|لا\s+اريد\s+ان|don\s*t|do\s+not|not\s+now|no\s+exam|dont\s+start)(?=\s|$)/;

const QUESTION_LEAD_PATTERN =
  /^(?:هل|كيف|ليش|لماذا|ايش|وش|شو|ما\s+هو|ما\s+هي|متي|كم|وين|اين|ايه\s+هو|should\s+i|do\s+i|how|what|why|when|can\s+you\s+explain|is\s+the\s+exam)(?=\s|$)/;

const QUESTION_ABOUT_EXAM_PATTERN =
  /(?:^|\s)(?:هل\s+(?:ابدا|افحص|احتاج|يوجد|يمكنني\s+ان\s+اعرف|الفحص)|كيف\s+(?:ابدا|افحص|الفحص|يتم|يعمل)|ايش\s+(?:الفحص|هو\s+الفحص)|ما\s+(?:هو\s+الفحص|فائده\s+الفحص)|ليش\s+الفحص|لماذا\s+الفحص|كم\s+يستغرق)(?=\s|$)/;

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

// Targeted single-metric measurement requests (temperature OR pulse/SpO2)
const METRIC_ACTION_LEAD =
  /(?:^|\s)(?:اريد|اشتي|ابغي|ابي|بدي|عايز|ودي|حابب|قيس|اقيس|قس|قياس|افحص|فحص|شوف|اعرف|ابدا\s+قياس|اعمل\s+قياس|سوي\s+قياس|check|measure|test)(?=\s|$)/;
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
  /هل\s+(?:ترغب|تود|تحب|تريد)\s+(?:في\s+)?(?:اجراء\s+فحص|بدء\s+(?:جلسه\s+)?فحص|عمل\s+فحص|اخذ\s+(?:بعض\s+)?القياسات)/,
  /هل\s+نبدا\s+(?:الفحص|جلسه\s+فحص)/,
  /تود\s+البدء\s+بفحص/,
  /would\s+you\s+like\s+to\s+(?:start|begin|run)\s+(?:an?\s+)?(?:exam|examination|checkup)/,
];

export function isExamOfferText(replyText) {
  const norm = normalizeArabic(replyText);
  if (!norm) return false;
  return EXAM_OFFER_PATTERNS.some((re) => re.test(norm));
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

  const wordCount = norm.split(' ').length;

  // Short direct controls & confirmations (always safe & concise)
  if (wordCount <= 4) {
    if (CONFIRM_YES_PATTERNS.some((re) => re.test(norm))) return { type: 'confirm_yes' };
    if (CONFIRM_NO_PATTERNS.some((re) => re.test(norm))) return { type: 'confirm_no' };
    if (STOP_SPEAKING_PATTERNS.some((re) => re.test(norm))) return { type: 'stop_speaking' };
    if (MUTE_PATTERNS.some((re) => re.test(norm))) return { type: 'mute' };
  }

  // Never trigger exam actions on negations or questions/inquiries about exams
  if (NEGATION_PATTERN.test(norm)) return null;
  if (QUESTION_LEAD_PATTERN.test(norm) || QUESTION_ABOUT_EXAM_PATTERN.test(norm)) return null;
  if (/[?؟]\s*$/.test(raw)) return null;

  // Keep command detection scoped to concise utterances so long symptom stories aren't hijacked.
  if (wordCount <= 8) {
    if (CANCEL_EXAM_PATTERNS.some((re) => re.test(norm))) return { type: 'cancel_exam' };
    if (FINISH_EXAM_PATTERNS.some((re) => re.test(norm))) return { type: 'finish_exam' };

    // Targeted single-metric requests checked before generic full-exam patterns
    const hasActionLead = METRIC_ACTION_LEAD.test(norm);
    const asksTemp = TEMP_METRIC_NOUN.test(norm);
    const asksPulse = PULSE_METRIC_NOUN.test(norm);
    if (hasActionLead && (asksTemp || asksPulse)) {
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
