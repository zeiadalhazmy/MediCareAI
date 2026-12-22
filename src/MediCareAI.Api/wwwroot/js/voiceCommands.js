/**
 * Deterministic Arabic/English voice command parser & two-step confirmation guard
 * for authorized MediCareAI exam lifecycle operations (start / finish / cancel).
 * Commands execute strictly through existing Cookie-authenticated RBAC endpoints.
 */

export const DEFAULT_CONFIRM_TIMEOUT_MS = 12000;

function normalizeArabic(text) {
  return String(text ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\u064B-\u065F\u0670]/g, '') // strip Arabic diacritics
    .replace(/[أإآ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/[.!?؟،,;:"'()]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const CONFIRM_YES_PATTERNS = [
  /^(?:نعم|ايوه|ايوة|اكيد|موافق|تاكيد|نفذ|تمام|حسنا|yes|confirm|ok|sure|proceed)$/,
  /^(?:نعم\s+(?:اكد|تاكيد|نفذ|ابدا|انهي|الغي))/,
];

const CONFIRM_NO_PATTERNS = [
  /^(?:لا|كلا|تراجع|لا\s+تنفذ|لا\s+تنهي|لا\s+تلغي|الغاء\s+الامر|no|cancel|abort|nevermind|stop)$/,
];

const START_EXAM_PATTERNS = [
  /(?:^|\s)(?:ابدا|ابدء|بدء|شغل|افتح)\s+(?:الفحص|جلسه\s*فحص|فحص|جلسه)(?=\s|$)/,
  /(?:^|\s)(?:start|begin|open)\s+(?:an?\s+|the\s+)?(?:exam|examination|session)(?=\s|$)/,
];

const FINISH_EXAM_PATTERNS = [
  /(?:^|\s)(?:انهي|انه|انهاء|اكمل|اكمال|اختم|خلص)\s+(?:الفحص|الجلسه|جلسه\s*الفحص)(?=\s|$)/,
  /(?:^|\s)(?:finish|complete|end)\s+(?:the\s+)?(?:exam|examination|session)(?=\s|$)/,
];

const CANCEL_EXAM_PATTERNS = [
  /(?:^|\s)(?:الغي|الغ|الغاء|توقف\s+عن)\s+(?:الفحص|الجلسه|جلسه\s*الفحص)(?=\s|$)/,
  /(?:^|\s)(?:cancel|abort)\s+(?:the\s+)?(?:exam|examination|session)(?=\s|$)/,
];

const STOP_SPEAKING_PATTERNS = [
  /^(?:توقف|اسكت|اوقف\s+الصوت|هدوء|stop\s+speaking|quiet)$/,
];

const MUTE_PATTERNS = [
  /^(?:اكتم(?:\s+الصوت)?|كتم\s+الصوت|mute)$/,
];

export function parseVoiceCommand(rawTranscript) {
  const norm = normalizeArabic(rawTranscript);
  if (!norm) return null;

  // Keep command detection scoped to concise utterances so long health questions aren't misrouted.
  const wordCount = norm.split(' ').length;
  if (wordCount <= 4) {
    if (CONFIRM_YES_PATTERNS.some((re) => re.test(norm))) return { type: 'confirm_yes' };
    if (CONFIRM_NO_PATTERNS.some((re) => re.test(norm))) return { type: 'confirm_no' };
    if (STOP_SPEAKING_PATTERNS.some((re) => re.test(norm))) return { type: 'stop_speaking' };
    if (MUTE_PATTERNS.some((re) => re.test(norm))) return { type: 'mute' };
  }

  if (wordCount <= 8) {
    if (CANCEL_EXAM_PATTERNS.some((re) => re.test(norm))) return { type: 'cancel_exam' };
    if (FINISH_EXAM_PATTERNS.some((re) => re.test(norm))) return { type: 'finish_exam' };
    if (START_EXAM_PATTERNS.some((re) => re.test(norm))) return { type: 'start_exam' };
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
