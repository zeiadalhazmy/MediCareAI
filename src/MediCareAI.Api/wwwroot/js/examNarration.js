/**
 * Deterministic Arabic result narrator driven strictly by the authoritative backend
 * ExamResultSnapshot (never LLM memory, hardcoded numbers, or trailing raw frames).
 *
 * Medical safety & honesty rules:
 * - Reads confirmed-stable values with exact units.
 * - Explicitly distinguishes MLX90614 surface temperature from core body temperature.
 * - Explicitly distinguishes engineering stability from clinical diagnostic accuracy.
 * - Never treats missing values as normal, never diagnoses, never guarantees wellness.
 * - Connects the post-exam follow-up question back to any user-reported symptoms from
 *   the pre-exam conversation so the health journey remains continuous.
 */

import { normalizeArabic } from './voiceCommands.js';

const SYMPTOM_MATCHERS = [
  { label: 'الصداع', re: /(?:صداع|مصدع|راسي|راس|الم\s+في\s+الراس)/ },
  { label: 'الشعور بالسخونة', re: /(?:سخونه|سخانه|حمي|حروره|حراره\s+مرتفعه|برده|قشعريره)/ },
  { label: 'الدوخة', re: /(?:دوخه|دوار|دايخ|دائخ|مدوخ)/ },
  { label: 'السعال', re: /(?:سعال|كحه|بلغم)/ },
  { label: 'ألم الحلق', re: /(?:حلق|حلقي|لوز)/ },
  { label: 'الإرهاق والتعب', re: /(?:تعب|تعبان|ارهاق|خمول|هزل)/ },
  { label: 'ألم البطن أو المعدة', re: /(?:بطني|معدتي|مغص|تمغصني|غثيان|استفراغ)/ },
  { label: 'الخفقان', re: /(?:خفقان|نبضي\s+سريع|دقات\s+قلبي)/ },
];

export function extractRecentSymptomsAr(history = []) {
  const found = [];
  for (const turn of history ?? []) {
    if (turn?.role !== 'user' || !turn?.content) continue;
    const norm = normalizeArabic(turn.content);
    for (const item of SYMPTOM_MATCHERS) {
      if (item.re.test(norm) && !found.includes(item.label)) {
        found.push(item.label);
      }
    }
  }
  return found.slice(0, 3);
}

function isConfirmedMetric(metric) {
  return (
    metric != null &&
    Number.isFinite(Number(metric.value)) &&
    metric.provenance === 'confirmed_stable'
  );
}

function formatArabicDecimal(num) {
  const fixed = Number(num).toFixed(1);
  return fixed.endsWith('.0') ? fixed.slice(0, -2) : fixed.replace('.', ' فاصلة ');
}

function scopeRequiredMetrics(scope) {
  if (scope === 'temperature') return ['temperatureC'];
  if (scope === 'pulse') return ['heartRateBpm', 'spo2Percent'];
  return ['temperatureC', 'heartRateBpm', 'spo2Percent'];
}

export function buildAuthoritativeResultNarration(
  snapshot,
  { scope = 'full', reportedSymptoms = [] } = {},
) {
  const req = scopeRequiredMetrics(scope);
  const tempOk = isConfirmedMetric(snapshot?.surfaceTemperatureC);
  const hrOk = isConfirmedMetric(snapshot?.heartRateBpm);
  const spo2Ok = isConfirmedMetric(snapshot?.spo2Percent);

  const spokenParts = [];
  const missingLabels = [];

  if (tempOk) {
    spokenParts.push(`حرارة السطح ${formatArabicDecimal(snapshot.surfaceTemperatureC.value)} درجة مئوية`);
  } else if (req.includes('temperatureC')) {
    missingLabels.push('حرارة السطح');
  }

  if (hrOk) {
    spokenParts.push(`معدل النبض ${Math.round(Number(snapshot.heartRateBpm.value))} نبضة في الدقيقة`);
  } else if (req.includes('heartRateBpm')) {
    missingLabels.push('معدل النبض');
  }

  if (spo2Ok) {
    spokenParts.push(`نسبة الأكسجين ${Math.round(Number(snapshot.spo2Percent.value))} بالمئة`);
  } else if (req.includes('spo2Percent')) {
    missingLabels.push('نسبة الأكسجين');
  }

  const hasConfirmed = spokenParts.length > 0;
  if (!hasConfirmed) {
    return {
      hasConfirmedResults: false,
      spokenText:
        'انتهت جلسة الفحص دون تثبيت قراءات مستقرة كافية. يمكنك إعادة المحاولة بهدوء، أو أخبرني بالأعراض التي تشعر بها الآن لأساعدك.',
    };
  }

  const sentences = [];
  sentences.push(`انتهى الفحص، وهذه نتائجك المثبتة: ${spokenParts.join('، و')}.`);

  if (missingLabels.length > 0) {
    sentences.push(`لم تكتمل قراءة ${missingLabels.join(' و')} في هذه الجلسة، ولا يمكن افتراض أنها طبيعية دون قياس فعلي.`);
  }

  // Concise, balanced educational guidance (distinguishes surface temp & engineering stability without robotic repetition).
  if (tempOk) {
    sentences.push(
      'تُعد هذه القراءات مستقرة هندسيًا لأغراض التوعية الأولية، مع التذكير بأن حرارة السطح لا تعادل حرارة الجسم الأساسية، ولأي قرار طبي يُنصح بالتحقق بجهاز طبي معاير أو استشارة طبيب.',
    );
  } else {
    sentences.push(
      'تُعد هذه القياسات مستقرة هندسيًا لأغراض التوعية الأولية، ولا تغني عن جهاز طبي معاير أو تقييم الطبيب المختص.',
    );
  }

  // Context-linked follow-up bridging back to user's prior symptoms when present.
  const symptoms = Array.isArray(reportedSymptoms) ? reportedSymptoms.filter(Boolean) : [];
  if (symptoms.length > 0) {
    const joined = symptoms.join(' و');
    sentences.push(
      `وبالربط مع ما ذكرته قبل الفحص من ${joined}، كيف تشعر الآن؟ وهل زادت هذه الأعراض أو ظهرت معها علامات أخرى؟`,
    );
  } else {
    sentences.push('هل تشعر بأي أعراض معينة الآن، أم لديك سؤال حول هذه النتائج؟');
  }

  return {
    hasConfirmedResults: true,
    spokenText: sentences.join(' '),
  };
}
