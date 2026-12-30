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

// Arabic attached conjunction/preposition prefixes (و، ف، ب، ل، ك — including double prefixes like "وبضيق")
// attach directly without space (e.g. "وضيق نفس", "وألم صدر", "وصدري يوجعني", "واغمي علي", "وإغماء").
const AR_ATTACH = '(?:و|ف)?(?:ب|ل|ك)?';

// Mirrors AssistantPolicy.EmergencyMarkers plus normalized Arabic/Yemeni urgent variants.
const EMERGENCY_SYMPTOM_PATTERNS = [
  new RegExp(`(?:^|\\s)${AR_ATTACH}(?:ال)?(?:الم|وجع|ثقل|ضغط|كتمه)\\s+(?:شديد(?:ه)?\\s+)?(?:في\\s+|علي\\s+)?(?:ال)?صدر(?:ي)?(?=\\s|$)`),
  new RegExp(`(?:^|\\s)${AR_ATTACH}صدري\\s+(?:يوجعني|يؤلمني|يعورني|مشدود|يحرقني|مكتوم)(?=\\s|$)`),
  new RegExp(`(?:^|\\s)${AR_ATTACH}(?:(?:ضيق|صعوبه|عسر|كتمه)\\s+(?:شديد(?:ه)?\\s+)?(?:في\\s+)?(?:ال)?(?:تنفس|نفس)|لا\\s+استطيع\\s+التنفس|ما\\s+(?:اقدر|استطيع|قدرش|اقدرش)\\s+اتنفس|مخنوق|اختناق|انقطاع\\s+النفس|نفسي\\s+مقطوع|انكتم\\s+نفسي)(?=\\s|$)`),
  new RegExp(`(?:^|\\s)${AR_ATTACH}(?:فقدان\\s+الوعي|فقد\\s+الوعي|اغماء(?:ه)?|اغمي\\s+علي|مغمي\\s+عليه|غيبوبه|نزيف\\s+شديد|استفراغ\\s+دم|قيء\\s+دم|ازرقاق\\s+(?:في\\s+)?الشفاه|تشنج|تشنجات|جلطه|سكته|تسمم|انتحار|شلل\\s+مفاجئ|تلعثم\\s+مفاجئ)(?=\\s|$)`),
  /(?:^|\s)(?:chest\s+pain|cannot\s+breathe|can\s*t\s+breathe|shortness\s+of\s+breath|difficulty\s+breathing|trouble\s+breathing|unconscious|severe\s+bleeding|stroke|heart\s+attack|emergency)(?=\s|$)/,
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
  /^(?:لا|كلا|تراجع|لا\s+تنفذ|لا\s+تنهي|لا\s+تلغي|لا\s+تبدا|الغاء\s+الامر|مش\s+الحين|مش\s+الان|مو\s+الحين|مو\s+الان|ليس\s+الان|بعدين|بعدين\s+(?:مو|مش)\s+(?:الحين|الان)|خليها\s+بعدين|لاحقا|no|cancel|abort|nevermind|stop|not\s+now|later)$/,
];

// MSA + Yemeni/Gulf/Levantine/Egyptian negation forms (including -ش suffix negations)
const NEGATION_PATTERN =
  /(?:^|\s)(?:لا\s+(?:اريد|ابغي|ابي|اشتي|ارغب|تبدا|تبدء|تعمل|تفحص|تقيس|تشغل|تفتح|احتاج|داعي)|ما\s+(?:اريد|اريدش|ابغي|ابغاش|ابي|ابيش|اشتي|اشتيش|بدي|بديش|عايز|عايزش|ودي|حابب|محتاج|اقيس|اقيسش|افحص|افحصش|في\s+داعي|داعي)|مافي\s+داعي|مشتي|مشتيش|مابغي|مابغاش|مابي|مابيش|ماريدش|مااريدش|ما\s+\S+ش|مش\s+(?:عايز|محتاج|حابب|اريد|ناوي|الان|الحين|هقيس|حاقيس|هفحص|حافحص)|مو\s+(?:حابب|محتاج|ناوي|الان|الحين|لازم)|لست\s+(?:اريد|راغبا)|بلاش(?:\s+(?:فحص|قياس|وزن|حراره|نبض))?|بدون\s+(?:فحص|قياس)|بلا\s+(?:فحص|قياس)|لا\s+اريد\s+ان|don\s*t|do\s+not|not\s+now|no\s+exam|dont\s+start)(?=\s|$)/;

const QUESTION_LEAD_PATTERN =
  /^(?:هل|كيف|ليش|لماذا|ايش|وش|شو|ما\s+هو|ما\s+هي|متي|كم|وين|اين|ايه\s+هو|should\s+i|do\s+i|how|what|why|when|can\s+you\s+explain|is\s+the\s+exam)(?=\s|$)/;

const QUESTION_ABOUT_EXAM_PATTERN =
  /(?:^|\s)(?:هل\s+(?:ابدا|افحص|احتاج|يوجد|يمكنني\s+ان\s+اعرف|الفحص)|كيف\s+(?:ابدا|افحص|الفحص|يتم|يعمل)|ايش\s+(?:الفحص|هو\s+الفحص)|ما\s+(?:هو\s+الفحص|فائده\s+الفحص)|ليش\s+الفحص|لماذا\s+الفحص|كم\s+يستغرق)(?=\s|$)/;

// Non-measurement health consultation intents (treatment, explanation, lowering fever, losing weight, symptom cause)
// MUST NEVER be mistaken for a sensor measurement command.
const NON_MEASUREMENT_INTENT_PATTERN =
  /(?:^|\s)(?:علاج|اعالج|تعالج|دواء|ادويه|وصفه|مسكن|خافض|اخفض|خفض|تخفيض|انزل|تنزيل|تهدئه|تخفيف|انقص|انقاص|تنقيص|تخسيس|رجيم|دايت|حميه|زياده\s+الوزن|زاد\s+وزني|وزني\s+زاد|سبب|اسباب|لماذا|ليش|كيف\s+(?:اخفض|انزل|اعالج|اتعامل|انقص|ازيد)|ما\s+سبب|ايش\s+سبب|وش\s+سبب|treat|treatment|cure|lower|reduce|lose\s+weight|diet|medicine|medication|why\s+do\s+i\s+have|cause\s+of)(?=\s|$)/;

// Unclear mixed-intent statements (hesitation, competing conversation/advice requests, or conditional doubt)
// MUST NEVER unsafely trigger exam initiation.
const UNCLEAR_MIXED_INTENT_PATTERN =
  /(?:^|\s)(?:لكن|ولكن|بس\s+(?:عندي|مو|مش|ما|سؤال|اريد|ابغي|ابي)|او\s+(?:اعطني|اخبرني|اشرح|قلي|قول\s+لي|نتكلم|نسولف|نصيحه|ارتاح)|ام\s+(?:اعطني|اخبرني|اشرح|نتكلم|نصيحه|ارتاح)|ولا\s+(?:ادري|ارتاح|نتكلم|اجلس|لاحقا)|مو\s+متاكد|مش\s+متاكد|لست\s+متاكد|متردد|ربما|يمكن\s+بعدين|بعدين|لاحقا|not\s+sure|maybe\s+later|or\s+(?:explain|tell\s+me|advice|just\s+talk|rest))(?=\s|$)/;

const FINISH_EXAM_PATTERNS = [
  /(?:^|\s)(?:انهي|انه|انهاء|اكمل|اكمال|اختم|خلص)\s+(?:الفحص|الجلسه|جلسه\s*الفحص)(?=\s|$)/,
  /(?:^|\s)(?:finish|complete|end)\s+(?:the\s+)?(?:exam|examination|session)(?=\s|$)/,
];

const CANCEL_EXAM_PATTERNS = [
  /(?:^|\s)(?:الغي|الغ|الغاء|كنسل|توقف\s+عن|اوقف|وقف)\s+(?:الفحص|الجلسه|جلسه\s*الفحص)(?=\s|$)/,
  /(?:^|\s)(?:cancel|abort|stop)\s+(?:the\s+)?(?:exam|examination|session)(?=\s|$)/,
];

// Context-sensitive short stop/halt cues ("خلاص وقف", "كفاية", "يكفي وقف الكلام")
const CONTEXTUAL_STOP_PATTERNS = [
  /^(?:خلاص\s+وقف|خلاص\s+كفايه|خلاص\s+يكفي|خلاص\s+توقف|خلاص\s+كنسل|وقف\s+خلاص|كفايه\s+خلاص)$/,
];

const RETRY_STEP_PATTERNS = [
  /^(?:اعد|عيد|اعاده)\s+(?:القياس|المحاوله|الفحص|هذه\s+الخطوه|الخطوه)$/,
  /^(?:جرب|حاول|قيس)\s+(?:مره\s+(?:ثانيه|اخري)|مجددا|من\s+جديد)$/,
  /^(?:retry|try\s+again|remeasure|measure\s+again)$/,
];

const SKIP_STEP_PATTERNS = [
  /^(?:تخطي|تخط|تجاوز|عديها|عدي|اترك)\s*(?:هذه\s+الخطوه|الخطوه|هذا\s+القياس|القياس|الوزن|النبض|الحراره|الاكسجين|الميزان)?$/,
  /^(?:skip|skip\s+(?:this\s+)?(?:step|measurement|weight|pulse|temperature))$/,
];

// Yemeni/Arabic expressions indicating no scale available during a weight examination step
const SCALE_UNAVAILABLE_PATTERNS = [
  /(?:^|\s)(?:ما\s+بش|مابش|ما\s+فيش|مافيش|ما\s+في|مافي|ما\s+معي|ما\s+عندي|ماعندي|لا\s+يوجد|بدون)\s+(?:ال)?ميزان(?=\s|$)/,
  /(?:^|\s)(?:ال)?ميزان\s+(?:مش|مو|ما|غير)\s+(?:شغال|يشتغل|متوفر|موجود|متصل|شابك)(?=\s|$)/,
  /(?:^|\s)(?:no\s+scale|scale\s+(?:is\s+)?(?:not\s+working|unavailable|missing))(?=\s|$)/,
];

const STOP_SPEAKING_PATTERNS = [
  /^(?:توقف|اسكت|اوقف\s+الصوت|وقف\s+الكلام|يكفي\s+وقف(?:\s+الكلام)?|هدوء|كفايه|stop\s+speaking|quiet)$/,
];

const MUTE_PATTERNS = [
  /^(?:اكتم(?:\s+الصوت)?|كتم\s+الصوت|mute)$/,
];

// Intentional repetition requests (MUST bypass anti-repetition dedup and replay last spoken prompt cleanly)
const REPEAT_LAST_PATTERNS = [
  /^(?:اعدها|عيدها|كررها|اعد|عيد|كرر|اعد\s+لي|عيد\s+لي|كرر\s+لي|اعد\s+الكلام|عيد\s+الكلام|كرر\s+الكلام|عيد\s+اللي\s+قلته|اعد\s+ما\s+قلت|ممكن\s+(?:تعيد|تكرر)(?:\s+(?:الكلام|اخر\s+جمله|الجمله))?|اعد\s+الكلام\s+لو\s+سمحت|عيد\s+لو\s+سمحت|ما\s+سمعت(?:\s+زين)?(?:\s+(?:اعدها|عيدها|كررها|عيد|اعد))?|لم\s+اسمع(?:\s+(?:اعد|كرر|جيدا))?|repeat(?:\s+that)?|say\s+that\s+again)$/,
];

// Explicit requests to clarify or explain the immediately preceding assistant response
const CLARIFY_LAST_PATTERNS = [
  /^(?:ايش\s+تقصد|وش\s+تقصد|شو\s+تقصد|ماذا\s+تقصد|ايش\s+يعني(?:\s+هذا)?|وش\s+يعني(?:\s+هذا)?|ما\s+فهمت(?:\s+وضح(?:\s+اكثر)?)?|لم\s+افهم(?:\s+وضح(?:\s+اكثر)?)?|وضح(?:\s+لي)?(?:\s+اكثر)?|اشرح(?:\s+لي)?(?:\s+اكثر)?|what\s+do\s+you\s+mean|clarify|explain\s+that)$/,
];

// Active examination status inquiry ("ايش باقي؟", "كم باقي خطوات؟", "وين وصلنا؟")
const EXAM_STATUS_PATTERNS = [
  /^(?:ايش\s+باقي|وش\s+باقي|شو\s+باقي|ماذا\s+بقي|ما\s+المتبقي|كم\s+باقي(?:\s+(?:خطوات|قياسات|للفحص|علينا))?|ايش\s+الخطوه\s+(?:الجايه|التاليه|الحاليه)|وين\s+وصلنا(?:\s+في\s+الفحص)?|what\s+is\s+left|what\s+next|exam\s+status)$/,
];

// Active examination user readiness / sensor-placement acknowledgements (NEVER restart exam!)
const EXAM_READY_ACK_PATTERNS = [
  /^(?:قدني\s+جاهز|انا\s+جاهز|جاهز(?:\s+يلا|\s+يللا|\s+الان|\s+الحين)?|قد\s+حطيت\s+اصبعي|حطيت\s+اصبعي|وضعت\s+اصبعي|اصبعي\s+(?:علي|فوق)\s+الحساس|قد\s+وقفت\s+علي\s+الميزان|وقفت\s+علي\s+الميزان|قد\s+اقتربت|اقتربت(?:\s+من\s+الحساس)?|انا\s+قريب|i\s*m\s+ready|im\s+ready|ready|finger\s+is\s+on)$/,
];

// Context-aware scope correction ("لا، أقصد النبض", "قصدي الحرارة مو الوزن", "لا أقصد الوزن", "غلط أبي النبض")
// Requires an explicit correction cue ("أقصد/قصدي/أعني" OR "غلط/خطأ/مش كذا/مو كذا") —
// NEVER treats Arabic negations ("لا أريد قياس الحرارة") or bare treatment requests ("أريد علاج السخونة") as corrections.
const CORRECTION_LEAD_PATTERN =
  /^(?:(?:لا\s+)?(?:اقصد|قصدي|اعني)\s+|(?:غلط|خطا|مش\s+كذا|مو\s+كذا)\s+(?:(?:اقصد|قصدي|اعني|ابي|ابغي|اشتي|اريد)\s+)?)(?:قياس\s+)?/;

// Explicit full-exam start phrases (MSA + Yemeni/Gulf/Levantine/Egyptian + English)
const FULL_EXAM_PATTERNS = [
  /^(?:فحص|الفحص|افحصني|فحصني|افحص|فحص\s+صحي|فحص\s+كامل|فحص\s+شامل|جلسه\s+فحص|exam|examination|checkup)$/,
  /(?:^|\s)(?:ابدا|ابدء|بدء|شغل|افتح|نبد[اأ]|لنبدا)\s+(?:لي\s+)?(?:الفحص|جلسه\s*فحص|فحص(?:\s+(?:صحي|كامل|شامل|جديد))?|جلسه)(?=\s|$)/,
  /(?:^|\s)(?:اشتي|نشتي|ابغي|بغيت|ابي|بدي|عايز|اريد|ارغب\s+في|ودي|ودنا|حابب|حابه|محتاج|محتاجه)\s+(?:ان\s+)?(?:افحص|نفحص|فحص(?:\s+(?:صحي|كامل|شامل))?|اجراء\s+فحص|اجري\s+فحص|عمل\s+فحص|اعمل\s+فحص|ابدا\s+(?:الفحص|فحص|جلسه\s*فحص))(?=\s|$)/,
  /(?:^|\s)(?:اعمل|سوي|سو|اجري|جري|قم\s+ب)\s*(?:لي\s+)?(?:فحص|الفحص|فحص\s+صحي|فحص\s+كامل|فحص\s+شامل|جلسه\s+فحص)(?=\s|$)/,
  /(?:^|\s)(?:شيك|شييك|نشيك|اطمئن|طمني)\s+(?:لي\s+)?(?:علي\s+)?(?:صحتي|حالتي|مؤشراتي)(?=\s|$)/,
  /(?:^|\s)(?:خلينا|خلنا|يلا|يللا|هيا|تعال)\s+(?:نفحص|نبدا\s+الفحص|نعمل\s+فحص|نسوي\s+فحص)(?=\s|$)/,
  /(?:^|\s)(?:start|begin|open|run|do)\s+(?:an?\s+|the\s+|my\s+)?(?:health\s+|full\s+)?(?:exam|examination|session|checkup)(?=\s|$)/,
];

// Targeted single-metric measurement requests REQUIRE an explicit measurement action verb or explicit scope-only cue ("الوزن بس" / "الحرارة فقط")
// (never bare "أريد + حرارة" which would falsely match "أريد علاج السخونة" or "أريد أخفض الحرارة").
const EXPLICIT_MEASURE_VERB =
  /(?:^|\s)(?:قيس|اقيس|نقيس|قس|قياس|افحص|نفحص|فحص|اوزن|نوزن|وزن\s+نفسي|شيك|نشيك|(?:نبدا|ابدا)\s+ب(?:\S+)|اخذ\s+قياس|عمل\s+قياس|اعمل\s+قياس|سوي\s+قياس|ابدا\s+قياس|(?:اشوف|نشوف|شوف)\s+(?:وزني|حرارتي|نبضي|اكسجيني)|(?:اشتي|نشتي|ابغي|بغيت|ابي|بدي|اريد)\s+(?:اوزن|نوزن|الميزان)|measure|weigh|check\s+(?:my|the)|test\s+(?:my|the))(?=\s|$)/;
const EXPLICIT_SCOPE_ONLY_SUFFIX = /(?:^|\s)(?:بس|فقط|لحاله|لحالها|لوحده|لوحدها|only)(?=\s|$)/;
const TEMP_METRIC_NOUN =
  /(?:^|\s)(?:و|ب)?(?:الحراره|حراره|حرارتي|حراره\s+السطح|درجه\s+الحراره|السخونه|سخونتي|temperature|temp)(?=\s|$)/;
const PULSE_METRIC_NOUN =
  /(?:^|\s)(?:و|ب)?(?:النبض|نبض|نبضي|نبض\s+القلب|دقات\s+القلب|ضربات\s+القلب|الاكسجين|اكسجين|تشبع\s+الاكسجين|النبض\s+والاكسجين|pulse|heart\s*rate|spo2|oxygen)(?=\s|$)/;
const WEIGHT_METRIC_NOUN =
  /(?:^|\s)(?:و|ب)?(?:الوزن|وزن|وزني|اوزن|نوزن|كتله\s+الجسم|تركيب\s+الجسم|الميزان|weight|body\s+composition|bmi|scale)(?=\s|$)/;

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

const EXAM_OFFER_CUE_PATTERN =
  /(?:هل\s+(?:ترغب|تود|تحب|تريد)\s+(?:في\s+|ان\s+)?(?:اجراء\s+فحص|بدء\s+(?:جلسه\s+)?فحص|بدء\s+قياس|قياس\s+|نقيس\s+|نفحص|عمل\s+فحص|اخذ\s+(?:بعض\s+)?القياسات)|هل\s+(?:نبدا|نقيس|نعمل)\s+(?:الفحص|جلسه\s+فحص|قياس\s+|حراره|الحراره|النبض|نبض|الاكسجين|الوزن|وزنك)|تود\s+البدء\s+ب(?:فحص|قياس)|would\s+you\s+like\s+to\s+(?:start|begin|run|measure|check|weigh)\s+(?:an?\s+|your\s+)?(?:exam|examination|checkup|temperature|pulse|oxygen|weight))/;

// Meta-reference or negation leading into a quoted/example offer phrase MUST NOT arm an exam offer.
const NEGATED_OR_META_OFFER_PREFIX =
  /(?:^|\s)(?:لا\s+(?:انصحك|تقل|تقول|تسال|تكتب|تستخدم|تستعمل|داعي)|ليس\s+عليك\s+قول|تجنب\s+قول|بقول|مثل\s+قول|كمثال|مثال|عباره|جمله|do\s+not\s+say|don\s*t\s+say|for\s+example|such\s+as|avoid\s+saying)(?=\s|$)/;

const OFFER_DISJUNCTION_PATTERN = /(?:^|\s)(?:ام|او|ولا|or)(?=\s|$)/;

/**
 * Inspects ONLY the explicit actionable offer clause (never earlier sentences or quoted/negated
 * examples) and returns the exact offered scope ('temperature' | 'pulse' | 'full'), or null
 * when no actionable offer exists or when the offer presents an ambiguous choice requiring
 * user clarification (e.g. "هل ترغب في قياس الحرارة أم النبض؟").
 */
export function detectOfferedExamScope(replyText) {
  const raw = String(replyText ?? '').trim();
  if (!raw) return null;

  // Split into sentence units while keeping track of raw quotes before normalization strips punctuation.
  const sentences = raw
    .split(/(?:[.!؟?\n]+)/u)
    .map((s) => s.trim())
    .filter(Boolean);

  // Scan from the last sentence backwards because assistant offers naturally appear at the end of replies.
  for (let i = sentences.length - 1; i >= 0; i -= 1) {
    const rawSentence = sentences[i];
    // Reject quoted example sentences (e.g. "هل ترغب في قياس الحرارة" or «هل ترغب...»).
    if (/["'«»“”]/.test(rawSentence)) {
      const strippedQuoted = rawSentence.replace(/["'«»“”][^"'«»“”]*["'«»“”]/g, ' ');
      const normWithoutQuotes = normalizeArabic(strippedQuoted);
      if (!EXAM_OFFER_CUE_PATTERN.test(normWithoutQuotes)) continue;
    }

    const normSentence = normalizeArabic(rawSentence);
    const match = EXAM_OFFER_CUE_PATTERN.exec(normSentence);
    if (!match) continue;

    // Reject negated or meta-referenced offers in the lead-in before the offer cue
    // (e.g. "لا أنصحك الآن بقول هل ترغب في قياس الحرارة").
    const leadBeforeCue = normSentence.slice(0, match.index).trim();
    if (leadBeforeCue && NEGATED_OR_META_OFFER_PREFIX.test(leadBeforeCue)) {
      continue;
    }

    // Isolate ONLY the explicit offer clause from the offer cue onward, excluding trailing disclaimers/exclusions
    // (e.g. "هل ترغب في قياس النبض وليس الحرارة؟" -> keeps only "هل ترغب في قياس النبض").
    const rawOfferClause = normSentence.slice(match.index);
    const offerClause = rawOfferClause
      .split(/(?:^|\s)(?:علما\s+ان|مع\s+العلم|دون|بدون|وليس|وليست|ليس|بدلا\s+من|لا\s+قياس|لا\s+الحراره|لا\s+النبض|لا\s+الوزن|غير\s+الحراره|غير\s+النبض|غير\s+الوزن|مو|مش|rather\s+than|not\s+the|without)(?=\s|$)/)[0]
      .trim();
    const offersTemp = /(?:^|\s)(?:و|ب|ل)?(?:الحراره|حراره|حرارتك|temperature|temp)(?=\s|$)/.test(offerClause);
    const offersPulse = /(?:^|\s)(?:و|ب|ل)?(?:النبض|نبض|نبضك|الاكسجين|اكسجين|تشبع\s+الاكسجين|pulse|heart\s*rate|oxygen|spo2)(?=\s|$)/.test(offerClause);
    const offersWeight = /(?:^|\s)(?:و|ب|ل)?(?:الوزن|وزن|وزنك|تركيب\s+الجسم|weight|scale)(?=\s|$)/.test(offerClause);
    const offersExplicitFull = /(?:فحص\s+(?:شامل|كامل)|القياسات\s+الاوليه|full\s+(?:exam|examination|checkup)|complete\s+(?:exam|examination))/.test(offerClause);
    const offersGenericExam = /(?:اجراء\s+فحص|بدء\s+(?:جلسه\s+)?فحص|جلسه\s+فحص|فحص\s+صحي|الفحص|عمل\s+فحص|exam|examination|checkup)/.test(offerClause);

    // Ambiguous disjunction between distinct exam scopes (e.g. "الحرارة أم النبض", "الوزن أو الحرارة")
    // MUST require explicit clarification and NEVER silently expand to 'full'.
    const hasDisjunction = OFFER_DISJUNCTION_PATTERN.test(offerClause);
    const distinctScopesCount = (offersTemp ? 1 : 0) + (offersPulse ? 1 : 0) + (offersWeight ? 1 : 0);
    if (hasDisjunction && (distinctScopesCount >= 2 || (offersExplicitFull && distinctScopesCount >= 1))) {
      return null;
    }

    // Preserve exact targeted scope even when phrased as "جلسة فحص الوزن" or "جلسة فحص حرارة السطح".
    if (offersWeight && !offersTemp && !offersPulse && !offersExplicitFull) return 'weight';
    if (offersTemp && offersPulse) return 'full';
    if (offersTemp && !offersExplicitFull) return 'temperature';
    if (offersPulse && !offersExplicitFull) return 'pulse';
    if (offersExplicitFull || offersGenericExam) return 'full';
  }

  return null;
}

export function isExamOfferText(replyText) {
  return detectOfferedExamScope(replyText) !== null;
}

/**
 * Detects whether the assistant just asked the user to choose among examination options
 * (e.g. "هل ترغب في قياس الحرارة أم النبض؟" or the welcome greeting), allowing concise
 * 1-3 word follow-up replies ("الوزن" / "الحرارة" / "النبض" / "شامل") to execute directly.
 */
export function isChoiceOfferText(replyText) {
  const norm = normalizeArabic(replyText);
  if (!norm) return false;
  if (!EXAM_OFFER_CUE_PATTERN.test(norm)) return false;
  return OFFER_DISJUNCTION_PATTERN.test(norm);
}

/**
 * Identifies straightforward historical confirmed-exam lookups that can be answered
 * deterministically from server health records (0 ms Groq LLM) without starting an exam.
 * Returns null for trend/comparison/explanation queries ("هل تغير وزني؟", "ليش زاد وزني؟")
 * so those continue through the AI assistant with full server comparison context.
 */
export function parseDirectHistoryQuery(rawText) {
  const norm = normalizeArabic(rawText);
  if (!norm) return null;
  if (hasEmergencySymptoms(norm)) return null;
  if (NON_MEASUREMENT_INTENT_PATTERN.test(norm)) return null;
  // Let comparison / trend / explanation queries go to AI for rich narrative explanation
  if (/(?:^|\s)(?:تغير|زاد|نزل|ارتفع|تحسن|مقارنه|قارن|فرق|الفرق|مقارن|لماذا|ليش|سبب|compare|changed|trend)(?=\s|$)/.test(norm)) {
    return null;
  }
  if (!isMeasurementQuery(norm)) return null;
  const wantsWeight = WEIGHT_METRIC_NOUN.test(norm);
  const wantsTemp = TEMP_METRIC_NOUN.test(norm);
  const wantsPulse = PULSE_METRIC_NOUN.test(norm);
  const count = (wantsWeight ? 1 : 0) + (wantsTemp ? 1 : 0) + (wantsPulse ? 1 : 0);
  if (count === 1) {
    if (wantsWeight) return { type: 'query_last_result', metric: 'weight' };
    if (wantsTemp) return { type: 'query_last_result', metric: 'temperature' };
    if (wantsPulse) return { type: 'query_last_result', metric: 'pulse' };
  }
  return { type: 'query_last_result', metric: 'all' };
}

/**
 * Identifies queries asking about recorded/previous physiological measurements
 * (temperature, pulse, SpO2, weight, BMI) so historical confirmed exams and
 * server comparisons are attached without initiating a new sensor examination.
 */
export function isMeasurementQuery(rawText) {
  const norm = normalizeArabic(rawText);
  if (!norm) return false;
  if (NON_MEASUREMENT_INTENT_PATTERN.test(norm)) return false;
  return /(?:^|\s)(?:نتائج|نتيجه|قياسات|قراءات|قراءه|اخر\s+(?:فحص|قياس|وزن|نتيجه)|فحصي\s+(?:السابق|الاخير|الماضي)|حرارتي\s+(?:السابقه|الاخيره)|وزني\s+(?:السابق|الاخير|اول|امس|كم\s+كان)|الوزن\s+السابق|مقارنه|شليت\s+قياس|ايش\s+(?:طلعت|كانت\s+اخر\s+نتيجه|نتيجه)|كم\s+(?:كان\s+)?(?:الحراره|حراره|حرارتي|النبض|نبضي|الاكسجين|اكسجيني|الوزن|وزني|طلع\s+(?:وزني|نبضي|حرارتي))|هل\s+(?:تغير|زاد|نزل|ارتفع|تحسن)\s+(?:وزني|نبضي|حرارتي|الاكسجين)|result|results|reading|readings|last\s+exam|previous\s+exam|my\s+weight|last\s+weight|compare)(?=\s|$)/.test(
    norm,
  );
}

export function isLikelyRobotEcho(transcript, lastSpokenText = '') {
  const norm = normalizeArabic(transcript);
  if (!norm) return false;
  if (ROBOT_SELF_PHRASES.some((phrase) => norm.includes(phrase))) {
    return true;
  }
  const spokenNorm = normalizeArabic(lastSpokenText);
  if (!spokenNorm) return false;
  if (norm.length >= 16 && spokenNorm.includes(norm)) {
    return true;
  }
  // Catch partial acoustic echoes with 1-2 STT word drops/substitutions (>= 4 tokens & >= 75% overlap).
  const tTokens = norm.split(' ').filter((w) => w.length >= 2);
  if (tTokens.length >= 4) {
    const sSet = new Set(spokenNorm.split(' ').filter((w) => w.length >= 2));
    let matches = 0;
    for (const tok of tTokens) {
      if (sSet.has(tok)) matches += 1;
    }
    if (matches / tTokens.length >= 0.75) {
      return true;
    }
  }
  return false;
}

function parseCorrectionScope(norm) {
  if (!CORRECTION_LEAD_PATTERN.test(norm)) return null;
  // Never treat treatment/explanation/consultation corrections ("لا، أقصد علاج السخونة") as sensor exams.
  if (NON_MEASUREMENT_INTENT_PATTERN.test(norm)) return null;
  // Isolate only the positive target clause before any trailing exclusion ("مو الوزن" / "مش الحرارة" / "وليس ...").
  const positiveClause = norm
    .replace(CORRECTION_LEAD_PATTERN, '')
    .split(/(?:^|\s)(?:مو|مش|وليس|وليست|ليس|لا|بدل|بدلا\s+من|غير|not|rather\s+than)(?=\s|$)/)[0]
    .trim();
  if (!positiveClause) return null;
  if (/(?:فحص\s+(?:شامل|كامل)|الفحص\s+(?:الشامل|الكامل)|كل\s+القياسات|full\s+exam)/.test(positiveClause)) {
    return 'full';
  }
  const wantsTemp = TEMP_METRIC_NOUN.test(positiveClause);
  const wantsPulse = PULSE_METRIC_NOUN.test(positiveClause);
  const wantsWeight = WEIGHT_METRIC_NOUN.test(positiveClause);
  const groups = (wantsTemp ? 1 : 0) + (wantsPulse ? 1 : 0) + (wantsWeight ? 1 : 0);
  if (groups >= 2) return 'full';
  if (wantsWeight) return 'weight';
  if (wantsTemp) return 'temperature';
  if (wantsPulse) return 'pulse';
  return null;
}

export function parseVoiceCommand(rawTranscript, ctx = {}) {
  const {
    lastSpokenText = '',
    examActive = false,
    currentStep = null,
    offerActive = false,
    choiceOfferActive = false,
    lastOfferedScope = null,
    lastRequestedScope = null,
  } = ctx ?? {};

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

  // 1. Intentional repetition & clarification requests (always safe; must NOT be blocked by negation/question guards)
  if (wordCount <= 7 && REPEAT_LAST_PATTERNS.some((re) => re.test(norm))) {
    return { type: 'repeat_last' };
  }
  if (wordCount <= 6 && CLARIFY_LAST_PATTERNS.some((re) => re.test(norm))) {
    return { type: 'clarify_last' };
  }

  // 2. Context-aware scope corrections ("لا، أقصد النبض", "قصدي الحرارة مو الوزن")
  // Checked BEFORE generic negation so leading "لا، أقصد ..." corrects scope cleanly.
  if (wordCount <= 8) {
    const correctedScope = parseCorrectionScope(norm);
    if (correctedScope && (offerActive || lastOfferedScope || lastRequestedScope || examActive || /^(?:لا|غلط|خطا)?\s*(?:اقصد|قصدي)\s+/.test(norm))) {
      return { type: 'correct_scope', scope: correctedScope };
    }
  }

  // 3. Active examination context commands ("ايش باقي؟", "قدني جاهز", "قد حطيت إصبعي", "ما بش ميزان")
  if (examActive) {
    if (wordCount <= 6 && EXAM_STATUS_PATTERNS.some((re) => re.test(norm))) {
      return { type: 'exam_status' };
    }
    if (wordCount <= 6 && EXAM_READY_ACK_PATTERNS.some((re) => re.test(norm))) {
      return { type: 'exam_ready_ack', step: currentStep };
    }
    if (wordCount <= 7 && SCALE_UNAVAILABLE_PATTERNS.some((re) => re.test(norm))) {
      return { type: 'skip_step', reason: 'scale_unavailable' };
    }
  }

  // 4. Short direct controls, contextual stop/cancel, & confirmations (always safe & concise)
  if (wordCount <= 4) {
    if (CONTEXTUAL_STOP_PATTERNS.some((re) => re.test(norm))) {
      return examActive ? { type: 'cancel_exam' } : { type: 'stop_speaking' };
    }
    if (CONFIRM_YES_PATTERNS.some((re) => re.test(norm))) return { type: 'confirm_yes' };
    if (CONFIRM_NO_PATTERNS.some((re) => re.test(norm))) return { type: 'confirm_no' };
    if (STOP_SPEAKING_PATTERNS.some((re) => re.test(norm))) return { type: 'stop_speaking' };
    if (MUTE_PATTERNS.some((re) => re.test(norm))) return { type: 'mute' };
  }

  // Never trigger exam actions on negations, questions/inquiries, treatment/explanation requests, or unclear mixed intent
  if (NEGATION_PATTERN.test(norm)) return null;
  if (QUESTION_LEAD_PATTERN.test(norm) || QUESTION_ABOUT_EXAM_PATTERN.test(norm)) return null;
  if (NON_MEASUREMENT_INTENT_PATTERN.test(norm)) return null;
  if (UNCLEAR_MIXED_INTENT_PATTERN.test(norm)) return null;
  if (/[?؟]\s*$/.test(raw)) return null;

  // Keep command detection scoped to concise utterances so long symptom stories aren't hijacked.
  if (wordCount <= 6) {
    if (RETRY_STEP_PATTERNS.some((re) => re.test(norm))) return { type: 'retry_step' };
    if (SKIP_STEP_PATTERNS.some((re) => re.test(norm))) return { type: 'skip_step' };
  }

  if (wordCount <= 10) {
    if (CANCEL_EXAM_PATTERNS.some((re) => re.test(norm))) return { type: 'cancel_exam' };
    if (FINISH_EXAM_PATTERNS.some((re) => re.test(norm))) return { type: 'finish_exam' };

    // Targeted single-metric or multi-metric measurement requests require an explicit measurement verb,
    // an explicit scope-only cue ("الوزن بس" / "الحرارة فقط"), or a concise answer to an active choice prompt.
    const hasMeasureVerb = EXPLICIT_MEASURE_VERB.test(norm);
    const hasScopeOnlyCue = wordCount <= 5 && EXPLICIT_SCOPE_ONLY_SUFFIX.test(norm);
    const isShortChoiceReply = Boolean(choiceOfferActive) && wordCount <= 3 && !isMeasurementQuery(norm);
    const asksTemp = TEMP_METRIC_NOUN.test(norm);
    const asksPulse = PULSE_METRIC_NOUN.test(norm);
    const asksWeight = WEIGHT_METRIC_NOUN.test(norm);
    const requestedMetricGroups = (asksTemp ? 1 : 0) + (asksPulse ? 1 : 0) + (asksWeight ? 1 : 0);
    if ((hasMeasureVerb || hasScopeOnlyCue || isShortChoiceReply) && requestedMetricGroups >= 1) {
      if (requestedMetricGroups >= 2) {
        return { type: 'start_exam', scope: 'full', direct: true };
      }
      if (asksWeight) {
        return { type: 'start_exam', scope: 'weight', direct: true };
      }
      if (asksTemp) {
        return { type: 'start_exam', scope: 'temperature', direct: true };
      }
      if (asksPulse) {
        return { type: 'start_exam', scope: 'pulse', direct: true };
      }
    }

    if (isShortChoiceReply && /^(?:شامل|كامل|فحص\s+شامل|فحص\s+كامل|الفحص\s+الشامل)$/.test(norm)) {
      return { type: 'start_exam', scope: 'full', direct: true };
    }

    if (wordCount <= 8 && FULL_EXAM_PATTERNS.some((re) => re.test(norm))) {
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
