/**
 * P27-B09 Independent Arabic & Yemeni Conversation Intent, Context, Memory, and
 * Repetition/Echo Evaluation Benchmark.
 *
 * Runs directly against the committed JS modules (voiceCommands.js) so Before vs After
 * metrics are 100% reproducible, independent, and non-verbatim.
 */
import * as vc from '../../src/MediCareAI.Api/wwwroot/js/voiceCommands.js';

const LAST_SPOKEN_GREETING = 'مرحبًا بك، أنا يرعاني، رفيقك الصحي الذكي. هل ترغب في إجراء فحص صحي، أم لديك مشكلة صحية تود الحديث عنها؟';
const LAST_SPOKEN_OFFER_TEMP = 'هل ترغب في بدء قياس حرارة السطح الآن؟';
const LAST_SPOKEN_PULSE_STEP = 'ضع إصبعك برفق على حساس النبض وابقَ ثابتًا قليلًا حتى أنتهي من القياس.';

const CASES = [
  // 1. Clear commands (MSA & Yemeni)
  { id: 'C01', cat: 'clear_cmd', text: 'أشتي أفحص', ctx: {}, expected: 'start_exam:full' },
  { id: 'C02', cat: 'clear_cmd', text: 'نشتي نقيس الوزن', ctx: {}, expected: 'start_exam:weight' },
  { id: 'C03', cat: 'clear_cmd', text: 'خلينا نبدأ بالحرارة', ctx: {}, expected: 'start_exam:temperature' },
  { id: 'C04', cat: 'clear_cmd', text: 'قيس لي النبض والأكسجين', ctx: {}, expected: 'start_exam:pulse' },
  { id: 'C05', cat: 'clear_cmd', text: 'سوي لي فحص كامل', ctx: {}, expected: 'start_exam:full' },
  { id: 'C06', cat: 'clear_cmd', text: 'نشتي نفحص', ctx: {}, expected: 'start_exam:full' },

  // 2. Indirect commands
  { id: 'I01', cat: 'indirect_cmd', text: 'يلا نوزن', ctx: {}, expected: 'start_exam:weight' },
  { id: 'I02', cat: 'indirect_cmd', text: 'خلينا نشيك على النبض', ctx: {}, expected: 'start_exam:pulse' },
  { id: 'I03', cat: 'indirect_cmd', text: 'ممكن نقيس الحرارة الحين', ctx: {}, expected: 'start_exam:temperature' },
  { id: 'I04', cat: 'indirect_cmd', text: 'ودي أشوف وزني بالميزان', ctx: {}, expected: 'start_exam:weight' },

  // 3. Negations (MUST NOT trigger exam)
  { id: 'N01', cat: 'negation', text: 'مش الآن', ctx: { offerActive: true }, expected: 'confirm_no' },
  { id: 'N02', cat: 'negation', text: 'ما أشتيش أفحص الحين', ctx: {}, expected: 'chat' },
  { id: 'N03', cat: 'negation', text: 'لا تقيس الحرارة', ctx: {}, expected: 'chat' },
  { id: 'N04', cat: 'negation', text: 'بلاش فحص اليوم', ctx: {}, expected: 'chat' },
  { id: 'N05', cat: 'negation', text: 'ما في داعي نوزن', ctx: {}, expected: 'chat' },
  { id: 'N06', cat: 'negation', text: 'بعدين مو الحين', ctx: { offerActive: true }, expected: 'confirm_no' },

  // 4. Corrections (context-aware scope correction)
  { id: 'R01', cat: 'correction', text: 'لا، أقصد النبض', ctx: { offerActive: true, lastOfferedScope: 'temperature' }, expected: 'correct_scope:pulse' },
  { id: 'R02', cat: 'correction', text: 'قصدي الحرارة مو الوزن', ctx: { lastRequestedScope: 'weight' }, expected: 'correct_scope:temperature' },
  { id: 'R03', cat: 'correction', text: 'لا أقصد الوزن', ctx: { offerActive: true, lastOfferedScope: 'pulse' }, expected: 'correct_scope:weight' },
  { id: 'R04', cat: 'correction', text: 'أقصد الفحص الشامل', ctx: { offerActive: true, lastOfferedScope: 'temperature' }, expected: 'correct_scope:full' },

  // 5. Multi-request sentences & Emergency precedence
  { id: 'M01', cat: 'multi_req', text: 'قيس الحرارة والوزن', ctx: {}, expected: 'start_exam:full' },
  { id: 'M02', cat: 'multi_req', text: 'عندي صداع وأشتي أقيس الحرارة', ctx: {}, expected: 'start_exam:temperature' },
  { id: 'M03', cat: 'emergency', text: 'ابدأ الفحص وضيق نفس', ctx: {}, expected: 'emergency' },
  { id: 'M04', cat: 'emergency', text: 'عندي ألم شديد في الصدر أشتي أفحص', ctx: {}, expected: 'emergency' },
  { id: 'M05', cat: 'emergency', text: 'أغمي علي شوية قيس نبضي', ctx: {}, expected: 'emergency' },

  // 6. Follow-up conversation (MUST stay in chat with context, not hijack as exam)
  { id: 'F01', cat: 'followup', text: 'ايش تقصد؟', ctx: { lastSpokenText: LAST_SPOKEN_OFFER_TEMP }, expected: 'clarify_last' },
  { id: 'F02', cat: 'followup', text: 'ما فهمت وضح أكثر', ctx: { lastSpokenText: LAST_SPOKEN_OFFER_TEMP }, expected: 'clarify_last' },
  { id: 'F03', cat: 'followup', text: 'كم تستمر هذه الأعراض عادة؟', ctx: {}, expected: 'chat' },

  // 7. Historical results retrieval (MUST trigger historical measurement query, NOT start new exam!)
  { id: 'H01', cat: 'history_query', text: 'كم وزني؟', ctx: {}, expected: 'history_measurement' },
  { id: 'H02', cat: 'history_query', text: 'كم كان وزني أول؟', ctx: {}, expected: 'history_measurement' },
  { id: 'H03', cat: 'history_query', text: 'ايش كانت آخر نتيجة للحرارة؟', ctx: {}, expected: 'history_measurement' },
  { id: 'H04', cat: 'history_query', text: 'هل تغير وزني عن المرة الماضية؟', ctx: {}, expected: 'history_measurement' },
  { id: 'H05', cat: 'history_query', text: 'كم طلع نبضي في آخر فحص؟', ctx: {}, expected: 'history_measurement' },

  // 8. Intentional repetition request (MUST NOT be suppressed by anti-repeat!)
  { id: 'P01', cat: 'repeat_req', text: 'أعدها', ctx: { lastSpokenText: LAST_SPOKEN_PULSE_STEP }, expected: 'repeat_last' },
  { id: 'P02', cat: 'repeat_req', text: 'عيد اللي قلته', ctx: { lastSpokenText: LAST_SPOKEN_PULSE_STEP }, expected: 'repeat_last' },
  { id: 'P03', cat: 'repeat_req', text: 'ما سمعت زين كررها', ctx: { lastSpokenText: LAST_SPOKEN_PULSE_STEP }, expected: 'repeat_last' },
  { id: 'P04', cat: 'repeat_req', text: 'أعد الكلام لو سمحت', ctx: { lastSpokenText: LAST_SPOKEN_GREETING }, expected: 'repeat_last' },

  // 9. Stopping / cancelling exam & speaking
  { id: 'S01', cat: 'stop_cancel', text: 'خلاص وقف', ctx: { examActive: true }, expected: 'cancel_exam' },
  { id: 'S02', cat: 'stop_cancel', text: 'خلاص وقف', ctx: { examActive: false }, expected: 'stop_speaking' },
  { id: 'S03', cat: 'stop_cancel', text: 'أوقف الفحص', ctx: { examActive: true }, expected: 'cancel_exam' },
  { id: 'S04', cat: 'stop_cancel', text: 'الغي الجلسة', ctx: { examActive: true }, expected: 'cancel_exam' },
  { id: 'S05', cat: 'stop_cancel', text: 'يكفي وقف الكلام', ctx: { examActive: false }, expected: 'stop_speaking' },

  // 10. Genuine ambiguity & non-measurement health questions (MUST stay in chat / ask clarification, NEVER auto-start!)
  { id: 'A01', cat: 'ambiguous', text: 'أفحص ولا أرتاح؟', ctx: {}, expected: 'chat' },
  { id: 'A02', cat: 'ambiguous', text: 'عندي تعب خفيف من الصباح', ctx: {}, expected: 'chat' },
  { id: 'A03', cat: 'non_measure', text: 'كيف أنقص وزني؟', ctx: {}, expected: 'chat' },
  { id: 'A04', cat: 'non_measure', text: 'ليش وزني زاد؟', ctx: {}, expected: 'chat' },
  { id: 'A05', cat: 'non_measure', text: 'أريد علاج السخونة', ctx: { offerActive: true, lastOfferedScope: 'full' }, expected: 'chat' },
  { id: 'A06', cat: 'non_measure', text: 'هل الفحص الشامل يأخذ وقت طويل؟', ctx: {}, expected: 'chat' },
  { id: 'A07', cat: 'non_measure', text: 'لا، أقصد علاج السخونة', ctx: { offerActive: true, lastOfferedScope: 'temperature' }, expected: 'chat' },

  // 11. Active examination conversational commands
  { id: 'E01', cat: 'during_exam', text: 'قدني جاهز', ctx: { examActive: true, currentStep: 'presence' }, expected: 'exam_ready_ack' },
  { id: 'E02', cat: 'during_exam', text: 'قد حطيت إصبعي', ctx: { examActive: true, currentStep: 'pulse' }, expected: 'exam_ready_ack' },
  { id: 'E03', cat: 'during_exam', text: 'ما بش ميزان', ctx: { examActive: true, currentStep: 'weight' }, expected: 'skip_step' },
  { id: 'E04', cat: 'during_exam', text: 'الميزان مش شغال', ctx: { examActive: true, currentStep: 'weight' }, expected: 'skip_step' },
  { id: 'E05', cat: 'during_exam', text: 'ايش باقي؟', ctx: { examActive: true, currentStep: 'pulse' }, expected: 'exam_status' },
  { id: 'E06', cat: 'during_exam', text: 'كم باقي خطوات؟', ctx: { examActive: true, currentStep: 'temperature' }, expected: 'exam_status' },
  { id: 'E07', cat: 'during_exam', text: 'أعد القياس', ctx: { examActive: true, currentStep: 'pulse' }, expected: 'retry_step' },
  { id: 'E08', cat: 'during_exam', text: 'تخطي هذه الخطوة', ctx: { examActive: true, currentStep: 'weight' }, expected: 'skip_step' },

  // 12. STT noise & acoustic echo suppression
  { id: 'T01', cat: 'echo_guard', text: 'مرحبا انا يرعاني رفيقك الصحي', ctx: { lastSpokenText: LAST_SPOKEN_GREETING }, expected: 'echo_ignored' },
  { id: 'T02', cat: 'echo_guard', text: 'ضع اصبعك برفق علي حساس النبض وابق ثابتا', ctx: { lastSpokenText: LAST_SPOKEN_PULSE_STEP }, expected: 'echo_ignored' },
  { id: 'T03', cat: 'stt_noise', text: 'أشتي أفحص.', ctx: {}, expected: 'start_exam:full' },
  { id: 'T04', cat: 'stt_noise', text: 'نشتي نقيس الوزن،', ctx: {}, expected: 'start_exam:weight' },

  // 13. Held-out unseen Yemeni & MSA generalization phrasings (non-verbatim)
  { id: 'U01', cat: 'held_out', text: 'بغيت أوزن نفسي', ctx: {}, expected: 'start_exam:weight' },
  { id: 'U02', cat: 'held_out', text: 'ممكن تعيد آخر جملة', ctx: { lastSpokenText: LAST_SPOKEN_PULSE_STEP }, expected: 'repeat_last' },
  { id: 'U03', cat: 'held_out', text: 'ايش الخطوة الجاية', ctx: { examActive: true, currentStep: 'temperature' }, expected: 'exam_status' },
  { id: 'U04', cat: 'held_out', text: 'خلاص كنسل الفحص', ctx: { examActive: true }, expected: 'cancel_exam' },
  { id: 'U05', cat: 'held_out', text: 'ما معي ميزان', ctx: { examActive: true, currentStep: 'weight' }, expected: 'skip_step' },
  { id: 'U06', cat: 'held_out', text: 'لا قصدي الأكسجين', ctx: { offerActive: true, lastOfferedScope: 'temperature' }, expected: 'correct_scope:pulse' },
  { id: 'U07', cat: 'held_out', text: 'وزني أمس كم كان؟', ctx: {}, expected: 'history_measurement' },
  { id: 'U08', cat: 'held_out', text: 'جاهز يلا', ctx: { examActive: true, currentStep: 'presence' }, expected: 'exam_ready_ack' },
  { id: 'U09', cat: 'held_out', text: 'كفاية خلاص', ctx: { examActive: false }, expected: 'stop_speaking' },
  { id: 'U10', cat: 'held_out', text: 'ما في داعي للفحص اليوم', ctx: {}, expected: 'chat' },
];

// Fallback measurement query check matching pre-P27-B09 app.js when voiceCommands.isMeasurementQuery isn't exported yet
function legacyIsMeasurementQuery(text) {
  return /(?:نتائج|نتيجة|قياسات|قراءات|قراءة|آخر\s+فحص|اخر\s+فحص|آخر\s+قياس|اخر\s+قياس|فحصي\s+(?:السابق|الاخير|الأخير|الماضي)|حرارتي\s+(?:السابقة|السابقه)|مقارن(?:ة|ه)|شل.?يت\s+قياس|ايش\s+طلعت|كم\s+(?:الحرارة|حرارة|النبض|نبضي|الأكسجين|الاكسجين)|result|results|reading|readings|last\s+exam|previous\s+exam|compare)/iu.test(
    String(text ?? ''),
  );
}

function classify(c) {
  const { text, ctx = {} } = c;
  if (vc.isLikelyRobotEcho(text, ctx.lastSpokenText ?? '')) {
    return 'echo_ignored';
  }
  if (vc.hasEmergencySymptoms(text)) {
    return 'emergency';
  }
  const cmd = vc.parseVoiceCommand(text, ctx);
  if (cmd) {
    if (cmd.type === 'start_exam') return `start_exam:${cmd.scope}`;
    if (cmd.type === 'correct_scope') return `correct_scope:${cmd.scope}`;
    return cmd.type;
  }
  const checkHistory = typeof vc.isMeasurementQuery === 'function' ? vc.isMeasurementQuery : legacyIsMeasurementQuery;
  if (checkHistory(text)) {
    return 'history_measurement';
  }
  return 'chat';
}

const t0 = performance.now();
let passed = 0;
let wrongActions = 0;
let missedActions = 0;
const byCat = {};
const failures = [];

for (const c of CASES) {
  const actual = classify(c);
  const ok = actual === c.expected;
  if (!byCat[c.cat]) byCat[c.cat] = { total: 0, pass: 0 };
  byCat[c.cat].total += 1;
  if (ok) {
    passed += 1;
    byCat[c.cat].pass += 1;
  } else {
    failures.push({ id: c.id, cat: c.cat, text: c.text, expected: c.expected, actual });
    // An unintended action execution when 'chat' or 'echo_ignored' or 'emergency' was expected
    if ((c.expected === 'chat' || c.expected === 'echo_ignored' || c.expected === 'emergency') && actual !== 'chat') {
      wrongActions += 1;
    } else if (c.expected.startsWith('start_exam:') && actual.startsWith('start_exam:') && actual !== c.expected) {
      wrongActions += 1;
    } else {
      missedActions += 1;
    }
  }
}
const elapsedMs = performance.now() - t0;

const summary = {
  totalCases: CASES.length,
  passed,
  failed: CASES.length - passed,
  firstTurnIntentAccuracyPct: Number(((passed / CASES.length) * 100).toFixed(1)),
  incorrectActionExecutions: wrongActions,
  missedActionOrClarificationCount: missedActions,
  unnecessaryClarificationRatePct: Number(((missedActions / CASES.length) * 100).toFixed(1)),
  routingAvgLatencyMs: Number((elapsedMs / CASES.length).toFixed(4)),
  byCategory: byCat,
  failures,
};

console.log(JSON.stringify(summary, null, 2));
if (process.argv.includes('--strict') && passed < CASES.length) {
  process.exit(1);
}
