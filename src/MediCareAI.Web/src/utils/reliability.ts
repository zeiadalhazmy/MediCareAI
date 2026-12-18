import type { Reading, ReadingReliability } from '../types/api';

export const DEFAULT_STALE_THRESHOLD_MS = 5 * 60 * 1000;

export interface ReadingAssessment {
  reliability: ReadingReliability;
  isStale: boolean;
  missingFields: string[];
  unreliableFields: string[];
  reason?: string;
}

export function assessReading(
  reading: Reading | null,
  nowMs: number = Date.now(),
  staleThresholdMs: number = DEFAULT_STALE_THRESHOLD_MS,
): ReadingAssessment {
  if (!reading) {
    return {
      reliability: 'none',
      isStale: false,
      missingFields: ['temperatureC', 'heartRateBpm', 'spo2Percent', 'objectDetected'],
      unreliableFields: [],
    };
  }

  const missingFields: string[] = [];
  const unreliableFields: string[] = [];

  if (reading.temperatureC === null) missingFields.push('temperatureC');
  if (reading.heartRateBpm === null) missingFields.push('heartRateBpm');
  if (reading.spo2Percent === null) missingFields.push('spo2Percent');
  if (reading.objectDetected === null) missingFields.push('objectDetected');

  const noObject = reading.objectDetected === false;
  if (
    reading.temperatureC !== null &&
    (noObject || reading.temperatureC < 25 || reading.temperatureC > 45)
  ) {
    unreliableFields.push('temperatureC');
  }
  if (
    reading.heartRateBpm !== null &&
    (noObject || reading.heartRateBpm < 30 || reading.heartRateBpm > 220)
  ) {
    unreliableFields.push('heartRateBpm');
  }
  if (reading.spo2Percent !== null && (noObject || reading.spo2Percent < 50)) {
    unreliableFields.push('spo2Percent');
  }

  const receivedMs = new Date(reading.receivedAtUtc).getTime();
  const isStale = !Number.isNaN(receivedMs) && nowMs - receivedMs > staleThresholdMs;

  let reliability: ReadingReliability = 'simulation_ok';
  if (isStale || unreliableFields.length > 0) {
    reliability = 'unreliable';
  } else if (missingFields.length > 0) {
    reliability = 'partial';
  }

  let reason: string | undefined;
  if (noObject && unreliableFields.length > 0) {
    reason = 'حساس الأجسام يشير إلى عدم وجود جسم في موضع القياس — أعد التموضع والقياس.';
  } else if (unreliableFields.length > 0) {
    reason = 'بعض القيم خارج النطاق المعقول لإشارة الحساس — لا تُعد طبيعية ويُنصح بإعادة القياس.';
  } else if (isStale) {
    reason = 'آخر قراءة قديمة نسبيًا وقد لا تعكس الحالة اللحظية.';
  }

  return {
    reliability,
    isStale,
    missingFields,
    unreliableFields,
    reason,
  };
}
