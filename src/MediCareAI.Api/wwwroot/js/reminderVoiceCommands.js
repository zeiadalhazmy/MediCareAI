import { hasEmergencySymptoms, normalizeArabic } from './voiceCommands.js';

const ARABIC_DIGITS = {
  '٠': '0', '١': '1', '٢': '2', '٣': '3', '٤': '4',
  '٥': '5', '٦': '6', '٧': '7', '٨': '8', '٩': '9',
};

const WEEKDAY_MAP = [
  { day: 0, re: /(?:^|\s)(?:الاحد|احد|sunday)(?=\s|$)/ },
  { day: 1, re: /(?:^|\s)(?:الاثنين|اثنين|monday)(?=\s|$)/ },
  { day: 2, re: /(?:^|\s)(?:الثلاثاء|ثلاثاء|tuesday)(?=\s|$)/ },
  { day: 3, re: /(?:^|\s)(?:الاربعاء|اربعاء|wednesday)(?=\s|$)/ },
  { day: 4, re: /(?:^|\s)(?:الخميس|خميس|thursday)(?=\s|$)/ },
  { day: 5, re: /(?:^|\s)(?:الجمعه|جمعه|friday)(?=\s|$)/ },
  { day: 6, re: /(?:^|\s)(?:السبت|سبت|saturday)(?=\s|$)/ },
];

const LIST_REMINDERS_RE =
  /(?:^|\s)(?:ما\s+هي\s+تذكيراتي|ايش\s+تذكيراتي|وش\s+تذكيراتي|اعرض\s+تذكيراتي|اذكر\s+تذكيراتي|تذكيراتي(?:\s+اليوم)?|هل\s+(?:لدي|عندي)\s+تذكير(?:ات)?|قائمه\s+التذكيرات|my\s+reminders|list\s+reminders|what\s+reminders)(?=\s|$)/;

const COMPLETE_REMINDER_RE =
  /(?:^|\s)(?:اكملت\s+التذكير|انهيت\s+التذكير|تم\s+التذكير|خلصت\s+التذكير|سويت\s+التذكير|نفذت\s+التذكير|complete\s+reminder|mark\s+reminder\s+done)(?=\s|$)/;

const SNOOZE_REMINDER_RE =
  /(?:^|\s)(?:اجل\s+التذكير|تاجيل\s+التذكير|غفوه\s+التذكير|اجله|اخر\s+التذكير|snooze\s+reminder)(?=\s|$)/;

const DISMISS_REMINDER_RE =
  /(?:^|\s)(?:تجاهل\s+التذكير|اغلق\s+التذكير|اخف\s+التذكير|dismiss\s+reminder)(?=\s|$)/;

const CANCEL_REMINDER_RE =
  /(?:^|\s)(?:الغي\s+التذكير|الغ\s+التذكير|الغاء\s+التذكير|احذف\s+التذكير|حذف\s+التذكير|cancel\s+reminder|delete\s+reminder)(?=\s|$)/;

const CREATE_REMINDER_CUE_RE =
  /^(?:من\s+فضلك\s+|لو\s+سمحت\s+)?(?:ذكرني|تذكير|اضف\s+تذكير|سجل\s+تذكير|اعمل\s+تذكير|انشئ\s+تذكير|سوي\s+تذكير|حط\s+تذكير|remind\s+me|add\s+(?:a\s+)?reminder|create\s+(?:a\s+)?reminder)(?=\s|$)/;

const VAGUE_TIME_RE =
  /(?:^|\s)(?:لاحقا|بعدين|قريبا|شويه|شوي|بكره\s+بعدين|later|soon|sometime)(?=\s|$)/;

function toAsciiDigits(text) {
  return String(text ?? '').replace(/[٠-٩]/g, (d) => ARABIC_DIGITS[d] ?? d);
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function formatLocalDateInZone(utcMs, timeZoneId, addDays = 0) {
  const target = new Date(utcMs + addDays * 86_400_000);
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: timeZoneId || 'UTC',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(target);
    const y = parts.find((p) => p.type === 'year')?.value;
    const m = parts.find((p) => p.type === 'month')?.value;
    const d = parts.find((p) => p.type === 'day')?.value;
    if (y && m && d) return `${y}-${m}-${d}`;
  } catch {
    // Fallback to UTC ISO date when an invalid/custom offset timezone is passed in unit tests.
  }
  return target.toISOString().slice(0, 10);
}

function parseClockTime(normAscii) {
  // Match "الساعة 8:30 مساء" or "الساعة 10 صباحا" or "at 9:15 pm" or "20:00"
  const m = normAscii.match(
    /(?:الساعه|ساعه|عند|at)\s*(\d{1,2})(?::(\d{2}))?(?:\s*(صباحا|صباح|مساءا|مساء|بالليل|ليلا|الظهر|العصر|am|pm))?/,
  ) || normAscii.match(/(?:^|\s)(\d{1,2}):(\d{2})(?:\s*(صباحا|صباح|مساءا|مساء|am|pm))?(?=\s|$)/);

  if (!m) return null;
  let hour = Number.parseInt(m[1], 10);
  const minute = m[2] ? Number.parseInt(m[2], 10) : 0;
  const meridiem = m[3] || '';
  if (Number.isNaN(hour) || Number.isNaN(minute) || hour > 23 || minute > 59) return null;

  const isPm = /^(?:مساءا|مساء|بالليل|ليلا|العصر|pm)$/.test(meridiem);
  const isAm = /^(?:صباحا|صباح|am)$/.test(meridiem);
  if (isPm && hour >= 1 && hour <= 11) hour += 12;
  if (isAm && hour === 12) hour = 0;

  // Ambiguous 1..12 without صباحًا/مساءً and without 24h (>12) -> ask user for clarity if hour <= 12 and no meridiem and no explicit 0-prefixed hour!
  const ambiguousMeridiem = !isPm && !isAm && hour >= 1 && hour <= 12 && !/^0\d/.test(m[1]);
  return {
    localTime: `${pad2(hour)}:${pad2(minute)}`,
    matchedText: m[0],
    ambiguousMeridiem,
  };
}

function parseRelativeMinutes(normAscii) {
  const minMatch = normAscii.match(/(?:بعد|خلال|in)\s+(\d{1,3})\s*(?:دقيقه|دقائق|دقايق|min|mins|minute|minutes)(?=\s|$)/);
  if (minMatch) {
    const mins = Number.parseInt(minMatch[1], 10);
    if (mins >= 1 && mins <= 1440) return { minutes: mins, matchedText: minMatch[0] };
  }
  if (/(?:بعد|خلال)\s+نصف\s+ساعه/.test(normAscii)) {
    return { minutes: 30, matchedText: 'بعد نصف ساعه' };
  }
  if (/(?:بعد|خلال)\s+ربع\s+ساعه/.test(normAscii)) {
    return { minutes: 15, matchedText: 'بعد ربع ساعه' };
  }
  if (/(?:بعد|خلال)\s+ساعتين/.test(normAscii)) {
    return { minutes: 120, matchedText: 'بعد ساعتين' };
  }
  if (/(?:بعد|خلال)\s+ساعه(?:\s+واحده)?(?=\s|$)/.test(normAscii)) {
    return { minutes: 60, matchedText: 'بعد ساعه' };
  }
  const hourMatch = normAscii.match(/(?:بعد|خلال|in)\s+(\d{1,2})\s*(?:ساعه|ساعات|hour|hours|hr|hrs)(?=\s|$)/);
  if (hourMatch) {
    const hrs = Number.parseInt(hourMatch[1], 10);
    if (hrs >= 1 && hrs <= 48) return { minutes: hrs * 60, matchedText: hourMatch[0] };
  }
  return null;
}

function detectReminderCategory(norm) {
  if (/(?:حراره|النبض|نبض|الاكسجين|اكسجين|فحص|قياس)/.test(norm)) {
    const hasTemp = /(?:حراره|السخونه)/.test(norm);
    const hasPulse = /(?:نبض|النبض|اكسجين|الاكسجين)/.test(norm);
    const examScope = hasTemp && !hasPulse ? 'temperature' : hasPulse && !hasTemp ? 'pulse' : 'full';
    return { category: 'examination', examScope };
  }
  if (/(?:موعد|عياده|طبيب|دكتور|مستشفي|مراجعه|appointment|doctor)/.test(norm)) {
    return { category: 'appointment', examScope: null };
  }
  if (/(?:متابعه|اعراض|صداع|دوخه|سعال|كحه|تعب|الم|عرض|symptom|follow)/.test(norm)) {
    return { category: 'symptom_followup', examScope: null };
  }
  return { category: 'custom', examScope: null };
}

function cleanReminderTitle(rawNorm, matchedScheduleFragments) {
  let title = rawNorm
    .replace(CREATE_REMINDER_CUE_RE, '')
    .replace(/^(?:ب|ان|بـ|اني|انني|to|about|of)\s+/, '')
    .trim();

  for (const frag of matchedScheduleFragments) {
    if (frag) title = title.replace(frag, ' ');
  }

  title = title
    .replace(/(?:^|\s)(?:كل\s+يوم|يوميا|غدا|بكره|بكرة|اليوم|كل\s+اسبوع|اسبوعيا|tomorrow|today|every\s+day|daily)(?=\s|$)/g, ' ')
    .replace(/(?:^|\s)(?:يوم\s+)?(?:الاحد|الاثنين|الثلاثاء|الاربعاء|الخميس|الجمعه|السبت)(?=\s|$)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (title.startsWith('بقياس ')) title = `قياس ${title.slice(6)}`;
  else if (title.startsWith('بفحص ')) title = `فحص ${title.slice(5)}`;
  else if (title.startsWith('بمتابعه ')) title = `متابعة ${title.slice(8)}`;
  else if (title.startsWith('بموعد ')) title = `موعد ${title.slice(6)}`;

  return title.slice(0, 120).trim();
}

/**
 * Deterministic parser for voice reminder intents (create, review, complete, snooze, dismiss, cancel).
 * - Emergency symptoms ALWAYS preempt reminder commands (returns null).
 * - Ambiguous dates/times/actions return { type: 'clarify_reminder', promptAr } rather than guessing.
 */
export function parseReminderVoiceCommand(rawTranscript, { nowMs = Date.now(), timeZoneId = 'UTC' } = {}) {
  const raw = String(rawTranscript ?? '').trim();
  if (!raw) return null;

  // Deterministic emergency safety ALWAYS wins.
  if (hasEmergencySymptoms(raw)) return null;

  const norm = normalizeArabic(raw);
  if (!norm) return null;
  const normAscii = toAsciiDigits(norm);

  if (LIST_REMINDERS_RE.test(normAscii)) {
    return { type: 'list_reminders' };
  }

  if (COMPLETE_REMINDER_RE.test(normAscii)) {
    return { type: 'complete_reminder' };
  }

  if (SNOOZE_REMINDER_RE.test(normAscii)) {
    const rel = parseRelativeMinutes(normAscii);
    const explicitMin = normAscii.match(/(\d{1,3})\s*(?:دقيقه|دقائق|دقايق|min|minute|minutes)/);
    if (rel) {
      return { type: 'snooze_reminder', minutes: rel.minutes };
    }
    if (explicitMin) {
      const mins = Number.parseInt(explicitMin[1], 10);
      if (mins >= 1 && mins <= 1440) return { type: 'snooze_reminder', minutes: mins };
    }
    if (/(?:نصف\s+ساعه)/.test(normAscii)) return { type: 'snooze_reminder', minutes: 30 };
    if (/(?:ربع\s+ساعه)/.test(normAscii)) return { type: 'snooze_reminder', minutes: 15 };
    if (/(?:ساعه)(?=\s|$)/.test(normAscii)) return { type: 'snooze_reminder', minutes: 60 };
    if (VAGUE_TIME_RE.test(normAscii)) {
      return {
        type: 'clarify_reminder',
        action: 'snooze',
        promptAr: 'لكم دقيقة تود تأجيل التذكير؟ مثلًا 15 دقيقة أو 30 دقيقة أو ساعة.',
      };
    }
    return { type: 'snooze_reminder', minutes: 15 };
  }

  if (DISMISS_REMINDER_RE.test(normAscii)) {
    return { type: 'dismiss_reminder' };
  }

  if (CANCEL_REMINDER_RE.test(normAscii)) {
    return { type: 'cancel_reminder' };
  }

  if (!CREATE_REMINDER_CUE_RE.test(normAscii)) {
    return null;
  }

  const relative = parseRelativeMinutes(normAscii);
  const clock = parseClockTime(normAscii);
  const isDaily = /(?:^|\s)(?:كل\s+يوم|يوميا|every\s+day|daily)(?=\s|$)/.test(normAscii);
  const isTomorrow = /(?:^|\s)(?:غدا|بكره|بكرة|tomorrow)(?=\s|$)/.test(normAscii);
  const isToday = /(?:^|\s)(?:اليوم|today)(?=\s|$)/.test(normAscii);
  const matchedWeekdays = WEEKDAY_MAP.filter((w) => w.re.test(normAscii)).map((w) => w.day);

  const fragments = [];
  if (relative) fragments.push(relative.matchedText);
  if (clock) fragments.push(clock.matchedText);

  const title = cleanReminderTitle(normAscii, fragments);
  if (!title || title.length < 2) {
    return {
      type: 'clarify_reminder',
      action: 'create',
      missing: 'title',
      promptAr: 'بماذا تود أن أذكّرك؟ أخبرني بموضوع التذكير والوقت المحدد.',
    };
  }

  // Reject vague or missing time instead of guessing!
  if (!relative && !clock) {
    return {
      type: 'clarify_reminder',
      action: 'create',
      missing: 'time',
      promptAr: `هل يمكنك تحديد الوقت الدقيق لتذكير «${title}»؟ مثلًا: بعد ساعة، أو غدًا الساعة الثامنة مساءً.`,
    };
  }

  if (clock?.ambiguousMeridiem && !relative) {
    return {
      type: 'clarify_reminder',
      action: 'create',
      missing: 'meridiem',
      promptAr: `هل تقصد الساعة ${clock.localTime} صباحًا أم مساءً لتذكير «${title}»؟`,
    };
  }

  const { category, examScope } = detectReminderCategory(title);
  const tz = timeZoneId || 'UTC';
  let payload;
  let scheduleSummaryAr;

  if (relative) {
    const dueUtc = new Date(nowMs + relative.minutes * 60_000).toISOString();
    payload = {
      title,
      category,
      examScope,
      scheduleType: 'once',
      timeZoneId: tz,
      scheduledAtUtc: dueUtc,
    };
    scheduleSummaryAr =
      relative.minutes === 60
        ? 'بعد ساعة واحدة'
        : relative.minutes === 30
          ? 'بعد نصف ساعة'
          : `بعد ${relative.minutes} دقيقة`;
  } else if (isDaily) {
    payload = {
      title,
      category,
      examScope,
      scheduleType: 'daily',
      timeZoneId: tz,
      localTime: clock.localTime,
    };
    scheduleSummaryAr = `يوميًا الساعة ${clock.localTime}`;
  } else if (matchedWeekdays.length > 0) {
    payload = {
      title,
      category,
      examScope,
      scheduleType: 'weekly',
      timeZoneId: tz,
      localTime: clock.localTime,
      daysOfWeek: matchedWeekdays,
    };
    scheduleSummaryAr = `أسبوعيًا الساعة ${clock.localTime}`;
  } else {
    const addDays = isTomorrow ? 1 : 0;
    const localDate = formatLocalDateInZone(nowMs, tz, addDays);
    payload = {
      title,
      category,
      examScope,
      scheduleType: 'once',
      timeZoneId: tz,
      localDate,
      localTime: clock.localTime,
    };
    scheduleSummaryAr = isTomorrow
      ? `غدًا الساعة ${clock.localTime}`
      : isToday
        ? `اليوم الساعة ${clock.localTime}`
        : `بتاريخ ${localDate} الساعة ${clock.localTime}`;
  }

  return {
    type: 'create_reminder',
    payload,
    scheduleSummaryAr,
    confirmationPromptAr: `هل أؤكد حفظ تذكير «${title}» ${scheduleSummaryAr}؟ قل نعم للتأكيد أو لا للإلغاء.`,
  };
}

export const ACTIVE_CONVERSATION_STATUSES = Object.freeze([
  'thinking',
  'processing',
  'speaking',
  'confirming',
  'listening_user',
]);

/**
 * Single authoritative conversation-activity predicate (P26-G0).
 * Covers BOTH 'thinking' and 'processing' states plus in-flight voice WS turns,
 * active TTS playback, chat submissions, and pending exam launches.
 */
export function isConversationActive({
  voiceStatus = null,
  voiceThinking = false,
  voiceSpeaking = false,
  hasActiveRequest = false,
  activeWsTurnId = null,
  activeTtsOp = null,
  pendingWsSpeakToken = null,
} = {}) {
  if (voiceThinking || voiceSpeaking || hasActiveRequest) return true;
  if (activeWsTurnId != null || activeTtsOp != null || pendingWsSpeakToken != null) return true;
  if (typeof voiceStatus === 'string' && ACTIVE_CONVERSATION_STATUSES.includes(voiceStatus)) return true;
  return false;
}

/**
 * Deterministic priority gate for proactive due-reminder voice announcements (P25 G3 + P26 G0).
 * Emergency, active examination, suspended exam microphone, active conversation (thinking OR processing),
 * mute, or disabled preference ALWAYS suppress routine reminder announcements.
 */
export function canAnnounceProactiveReminders({
  proactiveEnabled = false,
  voiceActive = false,
  voiceMuted = false,
  emergencyActive = false,
  activeExam = false,
  micExamSuspended = false,
  voiceStatus = null,
  voiceThinking = false,
  voiceSpeaking = false,
  hasActiveRequest = false,
  activeWsTurnId = null,
  activeTtsOp = null,
  pendingWsSpeakToken = null,
} = {}) {
  if (!proactiveEnabled) return false;
  if (!voiceActive || voiceMuted) return false;
  if (emergencyActive) return false;
  if (activeExam || micExamSuspended) return false;
  if (
    isConversationActive({
      voiceStatus,
      voiceThinking,
      voiceSpeaking,
      hasActiveRequest,
      activeWsTurnId,
      activeTtsOp,
      pendingWsSpeakToken,
    })
  ) {
    return false;
  }
  return true;
}

export function formatDueRemindersAnnouncementAr(claimedReminders) {
  if (!Array.isArray(claimedReminders) || claimedReminders.length === 0) return '';
  if (claimedReminders.length === 1) {
    const r = claimedReminders[0];
    return `تذكير مستحق الآن: ${r.title}. يمكنك قول تم التذكير أو أجّل التذكير 15 دقيقة.`;
  }
  const firstTwo = claimedReminders.slice(0, 2).map((r) => r.title).join('، و');
  const extra = claimedReminders.length > 2 ? `، وغيرها (${claimedReminders.length} تذكيرات مستحقة)` : '';
  return `لديك تذكيرات مستحقة الآن: ${firstTwo}${extra}. يمكنك قول تم التذكير أو مراجعتها من الصفحة الرئيسية.`;
}

/**
 * Privacy-preserving browser notification payload builder (P25 G5).
 * NEVER exposes sensitive health reminder details unless the user explicitly enabled sensitiveNotificationPreview.
 */
export function buildSafeBrowserNotificationPayload(reminder, { sensitivePreview = false } = {}) {
  if (!sensitivePreview) {
    return {
      title: 'تذكير من يرعاني',
      body: 'لديك تذكير صحي مستحق الآن. افتح تطبيق يرعاني لعرض التفاصيل.',
    };
  }
  return {
    title: 'تذكير من يرعاني',
    body: reminder?.title ? `مستحق الآن: ${reminder.title}` : 'لديك تذكير صحي مستحق الآن.',
  };
}
