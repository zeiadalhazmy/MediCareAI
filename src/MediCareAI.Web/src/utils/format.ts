import type { ReadingReliability, RealtimeStatus, SessionStatus } from '../types/api';

export function formatUtcTimestamp(iso: string | null | undefined): string {
  if (!iso) return 'غير متاح';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return 'غير متاح';
  try {
    return new Intl.DateTimeFormat('ar-SA', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      day: '2-digit',
      month: 'short',
    }).format(date);
  } catch {
    return date.toISOString();
  }
}

/**
 * Strictly distinguishes numeric 0 from absent null/undefined values.
 */
export function formatMetricValue(
  value: number | null | undefined,
  unit: string,
  decimals?: number,
): string {
  if (value === null || value === undefined || Number.isNaN(value)) {
    return 'غير متاح';
  }
  const formatted = decimals !== undefined ? value.toFixed(decimals) : String(value);
  return `${formatted} ${unit}`;
}

export function formatObjectDetected(value: boolean | null | undefined): string {
  if (value === null || value === undefined) return 'غير متاح';
  return value ? 'تم رصد جسم' : 'لا يوجد جسم';
}

export function formatSessionStatus(status: SessionStatus | string): string {
  switch (status) {
    case 'active':
      return 'نشطة';
    case 'completed':
      return 'مكتملة';
    case 'cancelled':
      return 'ملغاة';
    default:
      return status;
  }
}

export function formatRealtimeStatus(status: RealtimeStatus): string {
  switch (status) {
    case 'connected':
      return 'متصل لحظيًا (SignalR)';
    case 'connecting':
      return 'جارٍ الاتصال اللحظي...';
    case 'reconnecting':
      return 'إعادة الاتصال بالبث...';
    case 'disconnected':
      return 'البث اللحظي منقطع';
  }
}

export function formatReliability(reliability: ReadingReliability): string {
  switch (reliability) {
    case 'none':
      return 'لا توجد قراءات';
    case 'unreliable':
      return 'قراءة غير موثوقة أو قديمة';
    case 'partial':
      return 'قياسات جزئية (توجد حقول ناقصة)';
    case 'simulation_ok':
      return 'محاكاة مكتملة (غير معايرة طبيًا)';
  }
}

export function formatFieldName(field: string): string {
  switch (field) {
    case 'temperatureC':
      return 'حرارة السطح';
    case 'heartRateBpm':
      return 'معدل النبض';
    case 'spo2Percent':
      return 'تشبع الأكسجين';
    case 'objectDetected':
      return 'كشف الأجسام';
    default:
      return field;
  }
}

export function shortId(id: string): string {
  return id.length > 8 ? `${id.slice(0, 8)}…` : id;
}
