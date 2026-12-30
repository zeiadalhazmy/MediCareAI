export const DEFAULT_STALE_THRESHOLD_MS = 5 * 60 * 1000;

export function assessReading(
  reading,
  nowMs = Date.now(),
  staleThresholdMs = DEFAULT_STALE_THRESHOLD_MS,
) {
  if (!reading) {
    return {
      reliability: 'none',
      isStale: false,
      missingFields: ['temperatureC', 'heartRateBpm', 'spo2Percent', 'objectDetected'],
      unreliableFields: [],
      reason: undefined,
    };
  }

  const missingFields = [];
  const unreliableFields = [];

  if (reading.temperatureC === null || reading.temperatureC === undefined) {
    missingFields.push('temperatureC');
  }
  if (reading.heartRateBpm === null || reading.heartRateBpm === undefined) {
    missingFields.push('heartRateBpm');
  }
  if (reading.spo2Percent === null || reading.spo2Percent === undefined) {
    missingFields.push('spo2Percent');
  }
  if (reading.objectDetected === null || reading.objectDetected === undefined) {
    missingFields.push('objectDetected');
  }

  const noObject = reading.objectDetected === false;
  // HW-511 binary IR presence is an auxiliary positioning cue (never a hard blocker for MLX90614).
  // MLX90614 surface temperature, MAX30100 pulse/SpO2, and BLE scale are validated on their own bounds.
  if (
    reading.temperatureC !== null &&
    reading.temperatureC !== undefined &&
    (reading.temperatureC < 25 || reading.temperatureC > 45)
  ) {
    unreliableFields.push('temperatureC');
  }
  if (
    reading.heartRateBpm !== null &&
    reading.heartRateBpm !== undefined &&
    (reading.heartRateBpm < 30 || reading.heartRateBpm > 220)
  ) {
    unreliableFields.push('heartRateBpm');
  }
  if (
    reading.spo2Percent !== null &&
    reading.spo2Percent !== undefined &&
    (reading.spo2Percent < 50 || reading.spo2Percent > 100)
  ) {
    unreliableFields.push('spo2Percent');
  }
  if (
    reading.weightKg !== null &&
    reading.weightKg !== undefined &&
    (reading.weightKg < 2 || reading.weightKg > 300 || reading.weightStable === false)
  ) {
    unreliableFields.push('weightKg');
  }

  const receivedMs = new Date(reading.receivedAtUtc).getTime();
  const isStale = !Number.isNaN(receivedMs) && nowMs - receivedMs > staleThresholdMs;

  let reliability = 'simulation_ok';
  if (isStale || unreliableFields.length > 0) {
    reliability = 'unreliable';
  } else if (missingFields.length > 0) {
    reliability = 'partial';
  }

  let reason;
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
