import { assessReading } from './reliability.js';

export const DEFAULT_GUIDANCE_COOLDOWN_MS = 15000;

/**
 * Deterministic local exam guidance engine.
 * Driven purely by actual device/session/sensor state — never invokes Groq on sensor updates,
 * never infers exact distance or movement from the binary IR sensor, and suppresses repeated cues.
 */
export function createExamGuidanceController({ cooldownMs = DEFAULT_GUIDANCE_COOLDOWN_MS } = {}) {
  let trackedSessionId = null;
  let lastCueKey = null;
  let lastPromptAt = -Infinity;
  let stableAnnouncedForSession = null;

  function reset() {
    trackedSessionId = null;
    lastCueKey = null;
    lastPromptAt = -Infinity;
    stableAnnouncedForSession = null;
  }

  function evaluate({ device, session, latestReading, nowMs = Date.now() }) {
    if (!session || session.status !== 'active') {
      trackedSessionId = null;
      lastCueKey = null;
      return null;
    }

    if (trackedSessionId !== session.id) {
      trackedSessionId = session.id;
      lastCueKey = null;
      lastPromptAt = -Infinity;
      stableAnnouncedForSession = null;
    }

    let cueKey = null;
    let text = null;

    if (!device || device.connectionStatus !== 'online') {
      cueKey = 'device_offline';
      text = 'انقطع اتصال الجهاز حاليًا؛ يرجى التحقق من اتصاله قبل متابعة القياس.';
    } else if (!latestReading) {
      cueKey = 'awaiting_first_reading';
      text = 'الفحص نشط الآن. يرجى وضع الإصبع بلطف وثبات على حساس النبض ووضع الهدف أمام حساس الحرارة، ثم الانتظار لاستقرار القراءات.';
    } else {
      const assessment = assessReading(latestReading, nowMs);
      const missing = new Set(assessment.missingFields);
      const unreliable = assessment.unreliableFields;

      if (latestReading.objectDetected === false) {
        // Binary IR sensor only reports presence/absence — never infer exact distance or movement.
        cueKey = 'position_target';
        text = 'لا يرصد حساس الأجسام وجود هدف أمامه حاليًا؛ يرجى ضبط التموضع أمام الحساس وانتظار قراءة مستقرة.';
      } else if (assessment.isStale) {
        cueKey = 'stale_reading';
        text = 'القراءة الحالية قديمة؛ يرجى البقاء ثابتًا لالتقاط قراءة جديدة.';
      } else if (unreliable.length > 0) {
        cueKey = 'unreliable_reading';
        text = 'القراءة الحالية غير مستقرة؛ يرجى إبقاء الإصبع ثابتًا وضبط التموضع وانتظار استقرار الإشارة.';
      } else if (missing.has('heartRateBpm') || missing.has('spo2Percent')) {
        cueKey = 'missing_pulse';
        text = 'قراءة النبض أو تشبع الأكسجين غير متاحة بعد؛ يرجى وضع الإصبع بثبات على حساس النبض والانتظار قليلًا.';
      } else if (missing.has('temperatureC')) {
        cueKey = 'missing_temp';
        text = 'قراءة حرارة السطح غير متاحة بعد؛ يرجى وضع الهدف أمام حساس الحرارة والانتظار قليلًا.';
      } else if (assessment.reliability === 'simulation_ok') {
        if (stableAnnouncedForSession === session.id) {
          return null;
        }
        cueKey = 'readings_stable';
        text = 'استقرت القراءات التجريبية الحالية. يمكنك سؤالي عن تفاصيلها أو طلب إنهاء الفحص عند الانتهاء.';
      }
    }

    if (!cueKey || !text) return null;

    // Suppress repeated identical cues and enforce cooldown between distinct prompts.
    if (cueKey === lastCueKey) return null;
    if (nowMs - lastPromptAt < cooldownMs && cueKey !== 'awaiting_first_reading') {
      return null;
    }

    lastCueKey = cueKey;
    lastPromptAt = nowMs;
    if (cueKey === 'readings_stable') {
      stableAnnouncedForSession = session.id;
    }

    return {
      key: cueKey,
      text,
      sessionId: session.id,
      atMs: nowMs,
    };
  }

  return {
    reset,
    evaluate,
  };
}
