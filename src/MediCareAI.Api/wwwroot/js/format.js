export function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function formatUtcTimestamp(iso) {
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
export function formatMetricValue(value, unit, decimals) {
  if (value === null || value === undefined || Number.isNaN(value)) {
    return 'غير متاح';
  }
  const formatted = decimals !== undefined ? Number(value).toFixed(decimals) : String(value);
  return `${formatted} ${unit}`;
}

export function formatObjectDetected(value) {
  if (value === null || value === undefined) return 'غير متاح';
  return value ? 'تم رصد جسم' : 'لا يوجد جسم';
}

export function formatSessionStatus(status) {
  switch (status) {
    case 'active':
      return 'نشطة';
    case 'completed':
      return 'مكتملة';
    case 'cancelled':
      return 'ملغاة';
    default:
      return String(status ?? '');
  }
}

export function formatRealtimeStatus(status) {
  switch (status) {
    case 'connected':
      return 'متصل لحظيًا (SignalR)';
    case 'connecting':
      return 'جارٍ الاتصال اللحظي...';
    case 'reconnecting':
      return 'إعادة الاتصال بالبث...';
    default:
      return 'البث اللحظي منقطع';
  }
}

export function formatDeviceConnectionStatus(status) {
  switch (status) {
    case 'online':
      return 'متصل الآن';
    case 'offline':
      return 'غير متصل';
    case 'never_seen':
    default:
      return 'لم يتصل بعد';
  }
}

export function formatReliability(reliability) {
  switch (reliability) {
    case 'none':
      return 'لا توجد قراءات';
    case 'unreliable':
      return 'قراءة غير موثوقة أو قديمة';
    case 'partial':
      return 'قياسات جزئية (توجد حقول ناقصة)';
    case 'simulation_ok':
      return 'محاكاة مكتملة (غير معايرة طبيًا)';
    default:
      return String(reliability ?? '');
  }
}

export function formatFieldName(field) {
  switch (field) {
    case 'temperatureC':
      return 'حرارة السطح';
    case 'heartRateBpm':
      return 'معدل النبض';
    case 'spo2Percent':
      return 'تشبع الأكسجين';
    case 'objectDetected':
      return 'كشف الأجسام';
    case 'weightKg':
      return 'الوزن (كجم)';
    case 'bmi':
      return 'مؤشر كتلة الجسم';
    default:
      return String(field ?? '');
  }
}

export function shortId(id) {
  const text = String(id ?? '');
  return text.length > 8 ? `${text.slice(0, 8)}…` : text;
}
