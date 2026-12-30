import { escapeHtml, formatMetricValue } from './format.js';
import { PRODUCT_IDENTITY } from './identity.js';

const icons = {
  home: '<path d="m3 10 9-7 9 7v10H3z"/><path d="M9 20v-7h6v7"/>',
  chat: '<path d="M20 11a8 8 0 0 1-8 8H5l-3 2 1-6a8 8 0 1 1 17-4Z"/><path d="M7 10h10M7 14h6"/>',
  voice: '<rect x="4" y="5" width="16" height="15" rx="5"/><path d="M12 2v3M1 11v5M23 11v5M9 15q3 3 6 0"/><circle cx="8.5" cy="11" r=".8"/><circle cx="15.5" cy="11" r=".8"/>',
  history: '<rect x="5" y="3" width="14" height="19" rx="2"/><path d="M9 7h6M8 16l3-4 3 3 3-5"/>',
  devices: '<circle cx="12" cy="12" r="3"/><path d="m9 3 6 0 1 3 3 1 2 5-2 5-3 1-1 3H9l-1-3-3-1-2-5 2-5 3-1z"/>',
  exam: '<path d="M2 13h5l3-8 4 14 3-6h5"/>',
  temperature: '<path d="M14 14.76V5a2 2 0 1 0-4 0v9.76a4 4 0 1 0 4 0Z"/><path d="M12 11v5"/>',
  pulse: '<path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78L12 21.23l8.84-8.84a5.5 5.5 0 0 0 0-7.78Z"/>',
  oxygen: '<path d="M12 2.69l5.66 5.66a8 8 0 1 1-11.31 0z"/><path d="M9.5 14.5a2.5 2.5 0 0 0 5 0"/>',
  presence: '<circle cx="12" cy="12" r="2.2"/><path d="M7.8 7.8a6 6 0 0 0 0 8.4M16.2 7.8a6 6 0 0 1 0 8.4M4.9 4.9a10 10 0 0 0 0 14.2M19.1 4.9a10 10 0 0 1 0 14.2"/>',
  scale: '<rect x="3" y="4" width="18" height="16" rx="3"/><path d="M8 10a4 4 0 0 1 8 0"/><path d="M12 10l2-2"/><path d="M7 16h10"/>',
  about: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 7h.01"/>',
  bell: '<path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/>',
  followup: '<path d="M9 11l3 3L22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/>',
};

const icon = (name) =>
  '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">' +
  (icons[name] ?? icons.exam) +
  '</svg>';

export function sensorIcon(kind) {
  return `<span class="metric-icon" aria-hidden="true">${icon(kind)}</span>`;
}

export function productBrandMark() {
  return `<span class="product-brand-mark" aria-hidden="true">${icon('voice')}</span>`;
}

export function productLoginEmblem() {
  return `<span class="product-login-emblem" aria-hidden="true">${icon('voice')}</span>`;
}

export function productNav(active) {
  return [
    ['home', 'الرئيسية'],
    ['chat', 'الدردشة'],
    ['voice', PRODUCT_IDENTITY.publicNameAr],
    ['history', 'السجل'],
    ['devices', 'الإعدادات'],
  ]
    .map(
      ([tab, label]) =>
        `<button type="button" class="mobile-tab product-nav-${tab} ${active === tab ? 'mobile-tab-active' : ''}" data-action="mobile-tab" data-tab="${tab}" ${active === tab ? 'aria-current="page"' : ''}><span>${icon(tab)}</span>${label}</button>`,
    )
    .join('');
}

const REMINDER_CATEGORY_LABELS = {
  examination: 'تذكير فحص',
  symptom_followup: 'متابعة أعراض',
  appointment: 'موعد',
  custom: 'تذكير شخصي',
};

const REMINDER_SCHEDULE_LABELS = {
  once: 'مرة واحدة',
  daily: 'يوميًا',
  weekly: 'أسبوعيًا',
  custom: 'مخصص',
};

const FOLLOWUP_STATUS_LABELS = {
  pending: 'بانتظار المتابعة',
  improved: 'تحسّن',
  persisted: 'مستمر',
  changed: 'تغيّر',
  worsened: 'ازداد',
};

const WEEKDAY_LABELS_AR = [
  [0, 'الأحد'],
  [1, 'الاثنين'],
  [2, 'الثلاثاء'],
  [3, 'الأربعاء'],
  [4, 'الخميس'],
  [5, 'الجمعة'],
  [6, 'السبت'],
];

function formatReminderTimeAr(isoUtc, timeZoneId) {
  if (!isoUtc) return '—';
  const d = new Date(isoUtc);
  if (Number.isNaN(d.getTime())) return String(isoUtc);
  try {
    return new Intl.DateTimeFormat('ar-SA', {
      timeZone: timeZoneId || undefined,
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(d);
  } catch {
    return d.toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  }
}

function renderReminderFormHtml({ editingReminder, defaultTimeZoneId, reminderBusy, reminderError }) {
  const isEdit = Boolean(editingReminder);
  const sched = editingReminder?.scheduleType || 'once';
  const cat = editingReminder?.category || 'examination';
  const tz = editingReminder?.timeZoneId || defaultTimeZoneId || 'UTC';
  const selectedDays = new Set(editingReminder?.daysOfWeek || [0, 2, 4]);
  const defaultDate = (() => {
    const dt = editingReminder?.nextDueAtUtc ? new Date(editingReminder.nextDueAtUtc) : new Date(Date.now() + 3600_000);
    return Number.isNaN(dt.getTime()) ? '' : dt.toISOString().slice(0, 10);
  })();
  const defaultTime = editingReminder?.localTime || (() => {
    const dt = editingReminder?.nextDueAtUtc ? new Date(editingReminder.nextDueAtUtc) : new Date(Date.now() + 3600_000);
    return Number.isNaN(dt.getTime()) ? '09:00' : dt.toTimeString().slice(0, 5);
  })();

  return `<form id="reminder-form" class="reminder-form" data-edit-id="${isEdit ? escapeHtml(editingReminder.id) : ''}" novalidate>
    <div class="reminder-form-head">
      <strong>${isEdit ? 'تعديل التذكير الشخصي' : 'إنشاء تذكير شخصي جديد'}</strong>
      <button type="button" class="btn btn-secondary btn-sm" data-action="close-reminder-form">إغلاق</button>
    </div>
    ${reminderError ? `<div class="alert alert-danger" role="alert">${escapeHtml(reminderError)}</div>` : ''}
    <div class="reminder-form-grid">
      <label class="field-group">
        <span>عنوان التذكير *</span>
        <input id="reminder-title" name="title" type="text" maxlength="160" required placeholder="مثال: قياس حرارة السطح المسائي" value="${escapeHtml(editingReminder?.title || '')}" />
      </label>
      <label class="field-group">
        <span>التصنيف</span>
        <select id="reminder-category" name="category">
          <option value="examination" ${cat === 'examination' ? 'selected' : ''}>تذكير فحص</option>
          <option value="symptom_followup" ${cat === 'symptom_followup' ? 'selected' : ''}>متابعة أعراض</option>
          <option value="appointment" ${cat === 'appointment' ? 'selected' : ''}>موعد</option>
          <option value="custom" ${cat === 'custom' ? 'selected' : ''}>تذكير شخصي</option>
        </select>
      </label>
      <label class="field-group">
        <span>التكرار</span>
        <select id="reminder-schedule" name="scheduleType">
          <option value="once" ${sched === 'once' ? 'selected' : ''}>مرة واحدة</option>
          <option value="daily" ${sched === 'daily' ? 'selected' : ''}>يوميًا</option>
          <option value="weekly" ${sched === 'weekly' ? 'selected' : ''}>أسبوعيًا</option>
          <option value="custom" ${sched === 'custom' ? 'selected' : ''}>كل مدة مخصصة (دقائق)</option>
        </select>
      </label>
      <label class="field-group">
        <span>التاريخ (لتذكير مرة واحدة)</span>
        <input id="reminder-local-date" name="localDate" type="date" value="${escapeHtml(defaultDate)}" />
      </label>
      <label class="field-group">
        <span>الوقت المحلي (24 ساعة)</span>
        <input id="reminder-local-time" name="localTime" type="time" value="${escapeHtml(defaultTime)}" />
      </label>
      <label class="field-group">
        <span>المنطقة الزمنية</span>
        <input id="reminder-timezone" name="timeZoneId" type="text" dir="ltr" value="${escapeHtml(tz)}" placeholder="Asia/Aden أو UTC" />
      </label>
      <label class="field-group">
        <span>الفاصل بالدقائق (للمخصص: 5–43200)</span>
        <input id="reminder-interval" name="intervalMinutes" type="number" min="5" max="43200" value="${editingReminder?.intervalMinutes ?? 120}" />
      </label>
      <label class="field-group reminder-field-full">
        <span>ملاحظة اختيارية</span>
        <input id="reminder-notes" name="notes" type="text" maxlength="500" placeholder="ملاحظة تنظيمية قصيرة (بدون وصفات دوائية)" value="${escapeHtml(editingReminder?.notes || '')}" />
      </label>
    </div>
    <fieldset class="reminder-days-fieldset">
      <legend>أيام الأسبوع (للتكرار الأسبوعي)</legend>
      <div class="reminder-days-row">
        ${WEEKDAY_LABELS_AR.map(
          ([d, lbl]) => `<label class="reminder-day-chip"><input type="checkbox" name="daysOfWeek" value="${d}" ${selectedDays.has(d) ? 'checked' : ''} /><span>${lbl}</span></label>`,
        ).join('')}
      </div>
    </fieldset>
    <p class="muted-text reminder-safety-hint">للتنظيم الشخصي والتوعية فقط — لا يضع يرعاني جداول أو جرعات أدوية.</p>
    <div class="reminder-form-actions">
      <button type="submit" class="btn btn-primary btn-sm" ${reminderBusy ? 'disabled' : ''}>${reminderBusy ? 'جارٍ الحفظ...' : isEdit ? 'حفظ التعديلات' : 'حفظ التذكير'}</button>
      <button type="button" class="btn btn-secondary btn-sm" data-action="close-reminder-form">إلغاء</button>
    </div>
  </form>`;
}

export function renderReminderPreferencesSection({
  preferences = null,
  notificationPermission = 'default',
  notificationSupported = false,
  notificationError = null,
} = {}) {
  const proactive = Boolean(preferences?.proactiveRemindersEnabled);
  const browserNotif = Boolean(preferences?.browserNotificationsEnabled);
  const sensitivePrev = Boolean(preferences?.sensitiveNotificationPreview);
  const shareAi = Boolean(preferences?.shareRemindersWithAiConsent);
  const permLabel = !notificationSupported
    ? 'المتصفح لا يدعم إشعارات النظام (تعمل التذكيرات داخل التطبيق فقط)'
    : notificationPermission === 'granted'
      ? 'إذن إشعارات المتصفح: مسموح'
      : notificationPermission === 'denied'
        ? 'إذن إشعارات المتصفح: مرفوض — ستستمر التذكيرات داخل التطبيق بشكل طبيعي'
        : 'إذن إشعارات المتصفح: لم يُطلب بعد';

  return `<div class="reminder-prefs-box">
    <label class="voice-toggle">
      <input type="checkbox" id="pref-proactive-reminders" ${proactive ? 'checked' : ''} />
      <span>ذكر التذكيرات المستحقة صوتيًا بشكل طبيعي بعد ترحيب ${PRODUCT_IDENTITY.publicNameAr}.</span>
    </label>
    <label class="voice-toggle">
      <input type="checkbox" id="pref-browser-notifications" ${browserNotif ? 'checked' : ''} ${!notificationSupported ? 'disabled' : ''} />
      <span>تفعيل إشعارات المتصفح أثناء فتح التطبيق واتصال الخادم المحلي.</span>
    </label>
    <label class="voice-toggle">
      <input type="checkbox" id="pref-sensitive-preview" ${sensitivePrev ? 'checked' : ''} />
      <span>إظهار عنوان التذكير داخل معاينة إشعار المتصفح (مغلق افتراضيًا لحماية الخصوصية).</span>
    </label>
    <label class="voice-toggle">
      <input type="checkbox" id="pref-share-reminders-ai" ${shareAi ? 'checked' : ''} />
      <span>السماح بمشاركة التذكيرات مع المساعد الذكي عند الحاجة فقط (مغلق افتراضيًا).</span>
    </label>
    <div class="reminder-perm-row">
      <span class="muted-text" id="notification-permission-status">${escapeHtml(permLabel)}</span>
      ${
        notificationSupported && notificationPermission !== 'granted'
          ? `<button type="button" class="btn btn-secondary btn-sm" id="request-notification-perm-btn" data-action="request-notification-permission">طلب إذن المتصفح</button>`
          : ''
      }
    </div>
    ${notificationError ? `<div class="alert alert-warn" role="alert">${escapeHtml(notificationError)}</div>` : ''}
    <p class="muted-text">تنبيه تشغيلي: تعمل إشعارات المتصفح والتنبيهات داخل التطبيق فقط أثناء تشغيل الخادم المحلي وفتح المتصفح، ولا تُرسل التذكيرات عند إغلاق المتصفح أو توقف الخادم.</p>
  </div>`;
}

export function formatUserScaleStatus({
  deviceOnline = false,
  scaleConnected = null,
  scaleState = null,
} = {}) {
  if (!deviceOnline) {
    return { label: 'الميزان غير متاح حاليًا', tone: 'neutral', connected: false, searching: false };
  }
  const normalized = typeof scaleState === 'string' ? scaleState.trim().toLowerCase() : '';
  if (normalized === 'measuring') {
    return { label: 'جاري قياس الوزن', tone: 'active', connected: true, searching: false };
  }
  if (normalized === 'stable') {
    return { label: 'تم قياس الوزن', tone: 'ok', connected: true, searching: false };
  }
  if (scaleConnected === true || normalized === 'connected') {
    return { label: 'الميزان متصل', tone: 'ok', connected: true, searching: false };
  }
  if (
    normalized === 'searching' ||
    normalized === 'discovered' ||
    normalized === 'connecting' ||
    normalized === 'discovering_services' ||
    normalized === 'subscribing' ||
    normalized === 'recovering'
  ) {
    return { label: 'جاري البحث عن الميزان', tone: 'searching', connected: false, searching: true };
  }
  return { label: 'الميزان غير متاح حاليًا', tone: 'neutral', connected: false, searching: false };
}

export function productHome({
  username = '',
  hasActiveDevice = true,
  deviceOnline = false,
  scaleConnected = null,
  scaleState = null,
  activeExam = false,
  summariesCount = 0,
  latestConfirmed = null,
  latestConfirmedStatus = 'idle',
  latestConfirmedError = null,
  examNotice = null,
  reminders = [],
  reminderFormOpen = false,
  editingReminder = null,
  reminderBusy = false,
  reminderError = null,
  reminderMessage = null,
  defaultTimeZoneId = 'UTC',
  followUp = null,
  followUpError = null,
  followUpMessage = null,
} = {}) {
  const greetingName = username ? `مرحبًا، ${escapeHtml(username)}` : 'مرحبًا بك';
  const latestMetrics = [];
  if (latestConfirmed?.temperatureC != null) {
    latestMetrics.push(
      `<div class="product-home-metric"><span>حرارة السطح</span><strong dir="ltr">${escapeHtml(formatMetricValue(latestConfirmed.temperatureC, '°C', 1))}</strong></div>`,
    );
  }
  if (latestConfirmed?.heartRateBpm != null) {
    latestMetrics.push(
      `<div class="product-home-metric"><span>نبض القلب</span><strong dir="rtl">${escapeHtml(formatMetricValue(latestConfirmed.heartRateBpm, 'نبضة/د', 0))}</strong></div>`,
    );
  }
  if (latestConfirmed?.spo2Percent != null) {
    latestMetrics.push(
      `<div class="product-home-metric"><span>تشبع الأكسجين</span><strong dir="ltr">${escapeHtml(formatMetricValue(latestConfirmed.spo2Percent, '%', 0))}</strong></div>`,
    );
  }
  if (latestConfirmed?.weightKg != null) {
    latestMetrics.push(
      `<div class="product-home-metric"><span>الوزن</span><strong dir="ltr">${escapeHtml(formatMetricValue(latestConfirmed.weightKg, 'kg', 2))}</strong></div>`,
    );
  }
  if (latestConfirmed?.bmi != null) {
    latestMetrics.push(
      `<div class="product-home-metric"><span>مؤشر كتلة الجسم</span><strong dir="ltr">${escapeHtml(formatMetricValue(latestConfirmed.bmi, 'kg/m²', 1))}</strong></div>`,
    );
  }

  const deviceStatusLabel = !hasActiveDevice
    ? 'لا يوجد جهاز مفعّل'
    : deviceOnline
      ? 'جهاز الفحص متصل'
      : 'جهاز الفحص غير متصل';

  const userScaleStatus = formatUserScaleStatus({ deviceOnline, scaleConnected, scaleState });
  const scaleStatusBadge = !deviceOnline
    ? ''
    : `<em class="product-service-tag">${escapeHtml(userScaleStatus.label)}</em>`;

  const offlineHintTag =
    !deviceOnline && !activeExam
      ? '<em class="product-service-tag product-service-tag-warn">يتطلب اتصال الجهاز</em>'
      : '';

  const latestBodyHtml =
    latestMetrics.length > 0
      ? `<div class="product-home-latest-grid">${latestMetrics.join('')}</div>`
      : latestConfirmedStatus === 'error'
        ? `<div class="product-home-latest-error" role="alert">
            <span>${escapeHtml(latestConfirmedError || 'تعذر تحميل آخر نتائج الفحص المؤكدة حاليًا.')}</span>
            <button type="button" class="btn btn-secondary btn-sm" data-action="resync">إعادة المحاولة</button>
          </div>`
        : latestConfirmedStatus === 'loading'
          ? `<p class="product-home-latest-empty">جارٍ تحميل آخر نتائج الفحص المؤكدة...</p>`
          : `<p class="product-home-latest-empty">لا توجد نتائج فحص مؤكدة بعد. عند إتمام أي فحص بحساسات الجهاز ستظهر نتائجه المؤكدة وتاريخه هنا.</p>`;

  const noticeHtml = examNotice?.message
    ? `<div id="home-exam-notice" class="product-home-notice" role="alert">
        <div class="product-home-notice-text">
          <strong>${examNotice.kind === 'no_device' ? 'جهاز الفحص غير مفعّل' : 'جهاز الفحص غير متصل'}</strong>
          <span>${escapeHtml(examNotice.message)}</span>
        </div>
        <div class="product-home-notice-actions">
          <button type="button" class="btn btn-secondary btn-sm" data-action="resync">تحديث الحالة</button>
          <button type="button" class="btn btn-secondary btn-sm" data-action="mobile-tab" data-tab="devices">فحص الإعدادات</button>
          <button type="button" class="product-result-close" data-action="dismiss-home-notice" aria-label="إغلاق التنبيه">×</button>
        </div>
      </div>`
    : '';

  const dueReminders = (reminders || []).filter((r) => r.enabled && r.status === 'due');
  const activeReminders = (reminders || []).filter((r) => r.status !== 'completed' && r.status !== 'dismissed');

  const dueBannerHtml =
    dueReminders.length > 0
      ? `<section id="home-due-reminders" class="product-due-banner" aria-label="تذكيرات مستحقة الآن" role="region">
          <div class="product-due-head">
            <strong>${icon('bell')} لديك ${dueReminders.length === 1 ? 'تذكير مستحق الآن' : `${dueReminders.length} تذكيرات مستحقة الآن`}</strong>
          </div>
          <ul class="product-due-list">
            ${dueReminders
              .slice(0, 3)
              .map(
                (r) => `<li class="product-due-item">
                  <div class="product-due-copy">
                    <strong>${escapeHtml(r.title)}</strong>
                    <small>${escapeHtml(REMINDER_CATEGORY_LABELS[r.category] || 'تذكير')} • ${escapeHtml(formatReminderTimeAr(r.snoozedUntilUtc || r.nextDueAtUtc, r.timeZoneId))}${r.missedCount > 0 ? ` • فاتت ${r.missedCount} مرات سابقة` : ''}</small>
                  </div>
                  <div class="product-due-actions">
                    <button type="button" class="btn btn-primary btn-sm" data-action="complete-reminder" data-reminder-id="${escapeHtml(r.id)}">تم</button>
                    <button type="button" class="btn btn-secondary btn-sm" data-action="snooze-reminder" data-reminder-id="${escapeHtml(r.id)}" data-minutes="15">تأجيل 15 د</button>
                    <button type="button" class="btn btn-secondary btn-sm" data-action="dismiss-reminder" data-reminder-id="${escapeHtml(r.id)}">تجاهل</button>
                  </div>
                </li>`,
              )
              .join('')}
          </ul>
        </section>`
      : '';

  const remindersListHtml =
    activeReminders.length === 0
      ? `<p class="product-home-latest-empty">لا توجد تذكيرات نشطة حاليًا. أضف تذكيرًا للفحص أو لمتابعة الأعراض أو موعدك القادم.</p>`
      : `<ul class="reminder-list">
          ${activeReminders
            .slice(0, 6)
            .map((r) => {
              const effectiveIso = r.snoozedUntilUtc || r.nextDueAtUtc;
              const isDue = r.enabled && r.status === 'due';
              const statusBadge = isDue
                ? '<span class="pill pill-danger">مستحق الآن</span>'
                : r.status === 'snoozed'
                  ? '<span class="pill pill-warn">مؤجّل</span>'
                  : !r.enabled
                    ? '<span class="pill pill-neutral">معطّل</span>'
                    : '<span class="pill pill-ok">مجدول</span>';
              return `<li class="reminder-item ${isDue ? 'reminder-item-due' : ''}">
                <div class="reminder-item-main">
                  <div class="reminder-item-title-row">
                    <strong>${escapeHtml(r.title)}</strong>
                    ${statusBadge}
                  </div>
                  <div class="reminder-item-meta">
                    <span>${escapeHtml(REMINDER_CATEGORY_LABELS[r.category] || r.category)}</span>
                    <span>• ${escapeHtml(REMINDER_SCHEDULE_LABELS[r.scheduleType] || r.scheduleType)}</span>
                    <span>• ${escapeHtml(formatReminderTimeAr(effectiveIso, r.timeZoneId))}</span>
                    <span dir="ltr">(${escapeHtml(r.timeZoneId || 'UTC')})</span>
                  </div>
                  ${r.notes ? `<p class="reminder-item-notes">${escapeHtml(r.notes)}</p>` : ''}
                </div>
                <div class="reminder-item-actions">
                  ${r.enabled ? `<button type="button" class="btn btn-primary btn-sm" data-action="complete-reminder" data-reminder-id="${escapeHtml(r.id)}">تم</button>` : ''}
                  ${r.enabled ? `<button type="button" class="btn btn-secondary btn-sm" data-action="snooze-reminder" data-reminder-id="${escapeHtml(r.id)}" data-minutes="15">تأجيل</button>` : ''}
                  <button type="button" class="btn btn-secondary btn-sm" data-action="toggle-reminder-enabled" data-reminder-id="${escapeHtml(r.id)}" data-enabled="${r.enabled ? 'false' : 'true'}">${r.enabled ? 'تعطيل' : 'تفعيل'}</button>
                  <button type="button" class="btn btn-secondary btn-sm" data-action="edit-reminder" data-reminder-id="${escapeHtml(r.id)}">تعديل</button>
                  <button type="button" class="btn btn-outline-danger btn-sm" data-action="delete-reminder" data-reminder-id="${escapeHtml(r.id)}">حذف</button>
                </div>
              </li>`;
            })
            .join('')}
        </ul>`;

  const recentSymptoms = followUp?.recentSymptoms || [];
  const prevComp = followUp?.previousComparison || null;
  const deltaChips = [];
  if (prevComp?.surfaceTemperatureC?.delta != null) {
    const d = Number(prevComp.surfaceTemperatureC.delta);
    deltaChips.push(`<span>حرارة السطح: <strong dir="ltr">${d >= 0 ? '+' : ''}${d.toFixed(1)} °C</strong></span>`);
  }
  if (prevComp?.heartRateBpm?.delta != null) {
    const d = Number(prevComp.heartRateBpm.delta);
    deltaChips.push(`<span>النبض: <strong dir="ltr">${d >= 0 ? '+' : ''}${Math.round(d)} bpm</strong></span>`);
  }
  if (prevComp?.spo2Percent?.delta != null) {
    const d = Number(prevComp.spo2Percent.delta);
    deltaChips.push(`<span>الأكسجين: <strong dir="ltr">${d >= 0 ? '+' : ''}${Math.round(d)}%</strong></span>`);
  }
  if (prevComp?.weightKg?.delta != null) {
    const d = Number(prevComp.weightKg.delta);
    deltaChips.push(`<span>الوزن: <strong dir="ltr">${d >= 0 ? '+' : ''}${d.toFixed(2)} kg</strong></span>`);
  }
  if (prevComp?.bmi?.delta != null) {
    const d = Number(prevComp.bmi.delta);
    deltaChips.push(`<span>مؤشر كتلة الجسم: <strong dir="ltr">${d >= 0 ? '+' : ''}${d.toFixed(1)}</strong></span>`);
  }

  const followUpBodyHtml =
    recentSymptoms.length === 0 && deltaChips.length === 0
      ? `<p class="product-home-latest-empty">لا توجد متابعات صحية مسجلة بعد. عند حفظ ملخص محادثة يحتوي على أعراض أو إتمام فحصين مؤكدين ستظهر المتابعة هنا دون أي بيانات مختلقة.</p>`
      : `${
          recentSymptoms.length > 0
            ? `<ul class="followup-symptom-list">
                ${recentSymptoms
                  .slice(0, 4)
                  .map(
                    (s) => `<li class="followup-symptom-item">
                      <div class="followup-symptom-copy">
                        <div class="followup-symptom-head">
                          <strong>${escapeHtml(s.symptomLabelAr)}</strong>
                          <span class="pill ${s.latestStatus === 'improved' ? 'pill-ok' : s.latestStatus === 'worsened' ? 'pill-danger' : 'pill-info'}">${escapeHtml(FOLLOWUP_STATUS_LABELS[s.latestStatus] || s.latestStatus)}</span>
                        </div>
                        <small>${escapeHtml(s.followUpPromptAr)}</small>
                        <small class="muted-text">تاريخ التسجيل: ${escapeHtml(formatReminderTimeAr(s.latestCheckInAtUtc || s.reportedAtUtc, defaultTimeZoneId))}</small>
                      </div>
                      <div class="followup-checkin-actions">
                        <button type="button" class="btn btn-secondary btn-sm" data-action="followup-checkin" data-symptom-key="${escapeHtml(s.symptomKey)}" data-symptom-label="${escapeHtml(s.symptomLabelAr)}" data-summary-id="${escapeHtml(s.sourceSummaryId)}" data-status="improved">تحسّن</button>
                        <button type="button" class="btn btn-secondary btn-sm" data-action="followup-checkin" data-symptom-key="${escapeHtml(s.symptomKey)}" data-symptom-label="${escapeHtml(s.symptomLabelAr)}" data-summary-id="${escapeHtml(s.sourceSummaryId)}" data-status="persisted">مستمر</button>
                        <button type="button" class="btn btn-secondary btn-sm" data-action="followup-checkin" data-symptom-key="${escapeHtml(s.symptomKey)}" data-symptom-label="${escapeHtml(s.symptomLabelAr)}" data-summary-id="${escapeHtml(s.sourceSummaryId)}" data-status="changed">تغيّر</button>
                      </div>
                    </li>`,
                  )
                  .join('')}
              </ul>`
            : ''
        }
        ${
          deltaChips.length > 0
            ? `<div class="followup-delta-box">
                <strong>تغيّر القياسات المؤكدة مقارنةً بآخر فحص سابق مماثل:</strong>
                <div class="followup-delta-chips">${deltaChips.join('')}</div>
                <small class="muted-text">قراءات تجريبية للمتابعة الأولية فقط ولا تُعد دليلًا سريريًا أو تشخيصًا طبيًا.</small>
              </div>`
            : ''
        }`;

  return `<section class="product-home" aria-label="الخدمات الرئيسية في ${PRODUCT_IDENTITY.publicNameAr}">
    <div class="product-home-hero">
      <div class="product-home-hero-copy">
        <span class="product-home-slogan">${PRODUCT_IDENTITY.publicNameAr} • ${PRODUCT_IDENTITY.sloganAr}</span>
        <h2>${greetingName} — كيف يمكنني رعايتك اليوم؟</h2>
        <p class="product-home-lead">تحدث مباشرة مع ${PRODUCT_IDENTITY.publicNameAr} أو تابع فحوصاتك وتذكيراتك الشخصية بهدوء ووضوح.</p>
        <div class="product-home-stats" aria-label="ملخص الحالة الحالية">
          <span class="product-home-stat"><i class="product-home-stat-dot ${deviceOnline ? 'online' : ''}"></i>${deviceStatusLabel}</span>
          ${deviceOnline ? `<span class="product-home-stat"><i class="product-home-stat-dot ${userScaleStatus.connected ? 'online' : ''}"></i>${escapeHtml(userScaleStatus.label)}</span>` : ''}
          <span class="product-home-stat">${activeExam ? 'توجد جلسة فحص نشطة' : deviceOnline ? 'جاهز لبدء فحص جديد' : 'الفحص متوقف حتى اتصال الجهاز'}</span>
          <span class="product-home-stat">التذكيرات النشطة: ${activeReminders.length}${dueReminders.length > 0 ? ` (${dueReminders.length} مستحق)` : ''}</span>
          <span class="product-home-stat">الملخصات: ${Number(summariesCount) || 0}</span>
        </div>
        <div class="product-home-cta-row">
          <button type="button" class="btn btn-primary" data-action="mobile-tab" data-tab="voice">التحدث مع ${PRODUCT_IDENTITY.publicNameAr}</button>
          <button type="button" class="btn btn-secondary ${!deviceOnline && !activeExam ? 'is-device-offline' : ''}" data-action="start-scoped-exam" data-exam-scope="full">${activeExam ? 'متابعة الفحص النشط' : 'بدء فحص شامل'}</button>
        </div>
      </div>
      <span class="product-home-mark" aria-hidden="true">${icon('voice')}</span>
    </div>

    ${noticeHtml}

    <div class="product-home-section-head">
      <h3>خدمات الفحص والمتابعة</h3>
      ${
        !deviceOnline && !activeExam
          ? `<span class="product-home-offline-note">${escapeHtml(deviceStatusLabel)}</span>`
          : ''
      }
    </div>

    <div class="product-service-grid">
      <button type="button" class="product-service" data-action="mobile-tab" data-tab="exam">
        <span>${icon('exam')}</span>
        <strong>فحص شامل</strong>
        <small>قياس حرارة السطح والنبض وتشبع الأكسجين والوزن خطوة بخطوة مع توجيه مباشر</small>
        ${offlineHintTag}
      </button>
      <button type="button" class="product-service ${!deviceOnline && !activeExam ? 'is-device-offline' : ''}" data-action="start-scoped-exam" data-exam-scope="temperature">
        <span>${icon('temperature')}</span>
        <strong>قياس الحرارة</strong>
        <small>قياس حرارة السطح بالأشعة تحت الحمراء بشكل مخصص وسريع</small>
        ${offlineHintTag}
      </button>
      <button type="button" class="product-service ${!deviceOnline && !activeExam ? 'is-device-offline' : ''}" data-action="start-scoped-exam" data-exam-scope="pulse">
        <span>${icon('pulse')}</span>
        <strong>قياس نبض القلب</strong>
        <small>يُقاس مع تشبع الأكسجين في دورة واحدة عبر حساس الإصبع المشترك</small>
        <em class="product-service-tag">حساس ودورة قياس مشتركة (النبض + الأكسجين)</em>
        ${offlineHintTag}
      </button>
      <button type="button" class="product-service ${!deviceOnline && !activeExam ? 'is-device-offline' : ''}" data-action="start-scoped-exam" data-exam-scope="pulse">
        <span>${icon('oxygen')}</span>
        <strong>قياس تشبع الأكسجين</strong>
        <small>يُقاس مع نبض القلب في دورة واحدة عبر حساس الإصبع المشترك</small>
        <em class="product-service-tag">حساس ودورة قياس مشتركة (النبض + الأكسجين)</em>
        ${offlineHintTag}
      </button>
      <button type="button" class="product-service ${!deviceOnline && !activeExam ? 'is-device-offline' : ''}" data-action="start-scoped-exam" data-exam-scope="weight">
        <span>${icon('scale')}</span>
        <strong>قياس الوزن</strong>
        <small>قياس الوزن بالكيلوغرام عبر الميزان الذكي وحساب مؤشر كتلة الجسم عند تسجيل الطول</small>
        ${scaleStatusBadge}
        ${offlineHintTag}
      </button>
      <button type="button" class="product-service" data-action="mobile-tab" data-tab="chat">
        <span>${icon('chat')}</span>
        <strong>الدردشة الصحية</strong>
        <small>محادثة كتابية مستقلة لشرح القراءات وطرح الأسئلة التوعوية</small>
      </button>
      <button type="button" class="product-service" data-action="mobile-tab" data-tab="history">
        <span>${icon('history')}</span>
        <strong>السجل والملخصات</strong>
        <small>استعراض نتائج الفحوصات السابقة وملخصات محادثاتك الصوتية</small>
      </button>
    </div>

    <div class="product-home-latest" aria-label="آخر نتائج مؤكدة">
      <div class="product-home-latest-head">
        <h3>آخر نتائج فحص مؤكدة</h3>
        ${
          latestMetrics.length > 0 && latestConfirmed?.dateLabel
            ? `<span class="product-home-latest-date">${escapeHtml(latestConfirmed.dateLabel)}</span>`
            : `<button type="button" class="btn btn-secondary btn-sm" data-action="mobile-tab" data-tab="history">عرض السجل</button>`
        }
      </div>
      ${latestBodyHtml}
    </div>

    ${dueBannerHtml}

    <div class="product-home-personal-grid">
      <section id="home-reminders-section" class="product-home-card" aria-label="التذكيرات الشخصية">
        <div class="product-home-latest-head">
          <h3>التذكيرات الشخصية</h3>
          <button type="button" class="btn btn-primary btn-sm" id="open-reminder-form-btn" data-action="open-reminder-form">+ تذكير جديد</button>
        </div>
        ${reminderMessage ? `<div class="alert alert-info" role="status">${escapeHtml(reminderMessage)}</div>` : ''}
        ${!reminderFormOpen && reminderError ? `<div class="alert alert-danger" role="alert">${escapeHtml(reminderError)}</div>` : ''}
        ${reminderFormOpen ? renderReminderFormHtml({ editingReminder, defaultTimeZoneId, reminderBusy, reminderError }) : ''}
        ${remindersListHtml}
      </section>

      <section id="home-followup-section" class="product-home-card" aria-label="المتابعة الصحية الشخصية">
        <div class="product-home-latest-head">
          <h3>المتابعة الصحية الشخصية</h3>
          <button type="button" class="btn btn-secondary btn-sm" data-action="mobile-tab" data-tab="history">السجل والتقارير</button>
        </div>
        ${followUpMessage ? `<div class="alert alert-info" role="status">${escapeHtml(followUpMessage)}</div>` : ''}
        ${followUpError ? `<div class="alert alert-danger" role="alert">${escapeHtml(followUpError)}</div>` : ''}
        ${followUpBodyHtml}
      </section>
    </div>

    <div class="product-home-footer">
      <span>${PRODUCT_IDENTITY.educationalBadgeAr} — لا تُعرض إلا القياسات الفعلية المؤكدة ولا تُغني عن استشارة الطبيب.</span>
      <button type="button" class="btn btn-secondary btn-sm" data-action="mobile-tab" data-tab="about">عن ${PRODUCT_IDENTITY.publicNameAr}</button>
    </div>
  </section>`;
}

export function productTeamCredits() {
  return `<section class="project-team" aria-label="المطورون والإشراف">
    <h3>المطورون</h3>
    <ul class="project-team-list">${PRODUCT_IDENTITY.developerNamesAr.map(name => `<li>م/ ${escapeHtml(name)}</li>`).join('')}</ul>
    <div class="project-team-supervisor"><h3>الإشراف</h3><p>م/ ${escapeHtml(PRODUCT_IDENTITY.supervisorNameAr)}</p></div>
  </section>`;
}

export function productAbout() {
  return `<section class="card">
    <h2>${PRODUCT_IDENTITY.selfIntroductionAr}</h2>
    <p>نموذج جامعي للتوعية الصحية وتوجيه القياسات التجريبية لحرارة السطح ومعدل النبض وتشبع الأكسجين بأسلوب عربي هادئ وواضح.</p>
    <p>لا يقدم ${PRODUCT_IDENTITY.publicNameAr} تشخيصًا طبيًا مؤكدًا أو وصفات دوائية، وحرارة السطح لا تعادل حرارة الجسم الأساسية، وتبقى جميع القياسات تعليمية تجريبية ولا تغني عن استشارة الطبيب المختص.</p>
    ${productTeamCredits()}
    <button type="button" class="btn btn-primary" data-action="mobile-tab" data-tab="voice">العودة إلى ${PRODUCT_IDENTITY.publicNameAr}</button>
  </section>`;
}

export function robotStage() {
  return `<div class="product-stage">
    <div id="product-avatar" class="product-avatar" role="img" aria-label="شخصية ${PRODUCT_IDENTITY.publicNameAr} التفاعلية ثلاثية الأبعاد">
      <div class="product-avatar-fallback">${icon('voice')}<span>${PRODUCT_IDENTITY.publicNameAr}</span></div>
    </div>
    <div class="product-stage-top">
      <div id="product-device-state"></div>
      <div class="product-stage-right">
        <div id="product-voice-state"></div>
        <button type="button" class="product-caption-toggle" id="product-caption-toggle" data-action="toggle-captions" aria-pressed="true" aria-label="إظهار أو إخفاء النص المرافق للصوت" title="إظهار أو إخفاء النص">نص</button>
      </div>
    </div>
    <div id="product-guided-progress" class="product-guided-progress" hidden></div>
    <div id="product-result" class="product-result" hidden></div>
    <div class="product-subtitle" id="product-spoken-caption" aria-live="polite"></div>
  </div>`;
}

/**
 * Pure complementary positioning guidance from HC-SR04 (never replaces HW-511 binary IR
 * presence, never claims human detection, and never triggers an examination automatically).
 * Main UI stays clean and human-friendly (no raw mm/No-Echo technical clutter); raw sensor
 * metrics belong strictly in Advanced Diagnostics.
 */
export function formatPositioningGuidanceAr(reading) {
  if (!reading || !reading.positioningStatus) {
    return null;
  }
  const status = String(reading.positioningStatus).trim().toLowerCase();
  if (status === 'unavailable' || status === 'unknown') {
    return null;
  }
  if (status === 'too_close') {
    return {
      status: 'too_close',
      label: 'تحتاج إلى الابتعاد',
      text: 'تحتاج إلى الابتعاد — تراجع قليلًا للخلف.',
      voiceCue: 'ابتعد قليلًا',
      tone: 'warn',
    };
  }
  if (status === 'too_far') {
    return {
      status: 'too_far',
      label: 'تحتاج إلى الاقتراب',
      text: 'تحتاج إلى الاقتراب — اقترب قليلًا للتموضع المناسب.',
      voiceCue: 'اقترب قليلًا',
      tone: 'warn',
    };
  }
  if (status === 'in_range') {
    return {
      status: 'in_range',
      label: 'وضع مناسب',
      text: 'وضع مناسب — المسافة مناسبة للتموضع أمام الحساس.',
      voiceCue: 'ممتاز، الوضع مناسب للقياس',
      tone: 'ok',
    };
  }
  if (status === 'unstable') {
    return {
      status: 'unstable',
      label: 'يرجى الثبات',
      text: 'يرجى الثبات لحظة حتى تستقر المسافة.',
      voiceCue: 'خلك ثابت لحظة',
      tone: 'warn',
    };
  }
  if (status === 'no_target') {
    return {
      status: 'no_target',
      label: 'تحتاج إلى الاقتراب',
      text: 'تحتاج إلى الاقتراب — اقترب قليلًا أمام الحساس.',
      voiceCue: 'اقترب قليلًا',
      tone: 'warn',
    };
  }
  if (status === 'sensor_fault') {
    return {
      status: 'sensor_fault',
      label: 'المسافة غير متاحة',
      text: 'المسافة غير متاحة حاليًا، ويمكن المتابعة عبر حساس الوجود.',
      voiceCue: 'لم أتمكن من تحديد المسافة، حاول مرة أخرى',
      tone: 'neutral',
    };
  }
  return null;
}

/**
 * Deterministic guard for polite idle proximity greeting when HC-SR04 detects sustained
 * presence near the station. Never claims human identity, ignores rapid pass-by, never repeats
 * on minor sway, never interrupts active exams or conversations, and never auto-starts exams.
 */
export function createProximityGreetingGuard({
  holdMs = 1000,
  cooldownMs = 120000,
  absenceResetMs = 2000,
  interactionMaxMm = 1000,
} = {}) {
  let presentSinceMs = null;
  let absentSinceMs = null;
  let armed = true;
  let lastGreetedAtMs = -Infinity;

  function reset() {
    presentSinceMs = null;
    absentSinceMs = null;
    armed = true;
    lastGreetedAtMs = -Infinity;
  }

  function observe({
    proximityState = null,
    distanceMm = null,
    nowMs = Date.now(),
    eligible = false,
  } = {}) {
    const state = typeof proximityState === 'string' ? proximityState.trim().toLowerCase() : '';
    const withinZone =
      (state === 'target_detected' || state === 'approaching' || state === 'in_range') &&
      (distanceMm == null || (Number.isFinite(Number(distanceMm)) && Number(distanceMm) <= interactionMaxMm));

    if (!withinZone) {
      presentSinceMs = null;
      if (state === 'no_target' || state === 'moving_away') {
        if (absentSinceMs === null) absentSinceMs = nowMs;
        if (nowMs - absentSinceMs >= absenceResetMs) {
          armed = true;
        }
      }
      return { shouldGreet: false };
    }

    absentSinceMs = null;
    if (presentSinceMs === null) {
      presentSinceMs = nowMs;
    }

    if (!eligible || !armed) {
      return { shouldGreet: false };
    }
    if (nowMs - presentSinceMs < holdMs) {
      return { shouldGreet: false };
    }
    if (nowMs - lastGreetedAtMs < cooldownMs) {
      return { shouldGreet: false };
    }

    armed = false;
    lastGreetedAtMs = nowMs;
    return {
      shouldGreet: true,
      text: `مرحبًا بك، أنا ${PRODUCT_IDENTITY.publicNameAr}، كيف أستطيع مساعدتك اليوم؟`,
    };
  }

  return { observe, reset };
}

/**
 * Patient-safe station pairing and audioOwner selection card in Settings.
 */
export function renderStationControlSection({
  station = null,
  busy = false,
  error = null,
  message = null,
} = {}) {
  const s = station ?? {
    stationId: 'station-01',
    sensorDeviceId: 'yaraani-sensor-01',
    audioDeviceId: 'yaraani-audio-01',
    isBound: false,
    isBoundToCurrentUser: false,
    audioOwnerPreference: 'auto',
    activeAudioOwner: 'web_client',
    audioNodeSocketConnected: false,
    audioFallbackToBrowser: false,
  };

  const sensorOnline = s.sensorNode?.active && s.sensorNode?.connectionStatus === 'online';
  const audioOnline = Boolean(s.audioNodeSocketConnected);
  const activeOwnerLabel =
    s.activeAudioOwner === 'physical_device'
      ? 'سماعة وميكروفون الروبوت'
      : s.activeAudioOwner === 'hybrid'
        ? 'ميكروفون الهاتف / اللابتوب · سماعة الروبوت'
        : 'سماعة وميكروفون المتصفح';

  const alerts = [];
  if (s.isBoundToCurrentUser && !sensorOnline) {
    alerts.push('تنبيه: جهاز الحساسات غير متصل حاليًا — تبقى المحادثة والسجل متاحين.');
  }
  if (s.isBoundToCurrentUser && s.audioFallbackToBrowser) {
    alerts.push('سماعة الروبوت غير متصلة حاليًا — يعمل الصوت تلقائيًا عبر المتصفح كمسار بديل.');
  }

  return `<div class="station-control-box" data-station-id="${escapeHtml(s.stationId)}">
    <div class="station-status-pills">
      <span class="pill ${sensorOnline ? 'pill-ok' : 'pill-warn'}">جهاز الحساسات: ${sensorOnline ? 'متصل' : 'غير متصل'}</span>
      <span class="pill ${audioOnline ? 'pill-ok' : 'pill-neutral'}">سماعة الروبوت: ${audioOnline ? 'متصلة' : 'بديل المتصفح نشط'}</span>
      <span class="pill pill-info">مخرج الصوت النشط: ${escapeHtml(activeOwnerLabel)}</span>
    </div>
    ${error ? `<div class="alert alert-danger" role="alert">${escapeHtml(error)}</div>` : ''}
    ${message ? `<div class="alert alert-info" role="status">${escapeHtml(message)}</div>` : ''}
    ${alerts.map((a) => `<div class="alert alert-warn" role="status">${escapeHtml(a)}</div>`).join('')}
    <div class="station-control-actions">
      ${
        s.isBoundToCurrentUser
          ? `<label class="field-group">
              <span>طريقة المحادثة</span>
              <select id="station-audio-owner-select" data-action="set-station-audio-owner" data-station-id="${escapeHtml(s.stationId)}" ${busy ? 'disabled' : ''}>
                <option value="hybrid" ${s.audioOwnerPreference === 'hybrid' ? 'selected' : ''}>ميكروفون الهاتف / اللابتوب + سماعة الروبوت (موصى به)</option>
                <option value="auto" ${s.audioOwnerPreference === 'auto' ? 'selected' : ''}>تلقائي (الروبوت عند اتصاله ثم المتصفح)</option>
                <option value="physical_device" ${s.audioOwnerPreference === 'physical_device' ? 'selected' : ''}>ميكروفون وسماعة الروبوت</option>
                <option value="web_client" ${s.audioOwnerPreference === 'web_client' ? 'selected' : ''}>المتصفح / الهاتف فقط</option>
              </select>
            </label>
            <button type="button" class="btn btn-outline-danger btn-sm" data-action="unbind-station" data-station-id="${escapeHtml(s.stationId)}" ${busy ? 'disabled' : ''}>فك ربط المحطة عن حسابي</button>`
          : s.isBound
            ? `<p class="muted-text">المحطة مرتبطة حاليًا بمستخدم آخر لحماية الخصوصية.</p>`
            : `<p class="muted-text">اربط حسابك بمحطة يرعاني لتفعيل التحدث المباشر مع الروبوت وربط قياساتك بسجلك الشخصي فقط.</p>
               <button type="button" class="btn btn-primary btn-sm" data-action="bind-station" data-station-id="${escapeHtml(s.stationId)}" ${busy ? 'disabled' : ''}>ربط محطة يرعاني بحسابي</button>`
      }
    </div>
  </div>`;
}

/**
 * Separate technical diagnostics panel (rendered inside collapsed Settings -> Advanced Diagnostics,
 * NEVER cluttering the patient-facing Home or Robot conversation view).
 */
export function renderDualEsp32DiagnosticsSection({
  station = null,
  devices = [],
  speechDiagnostics = {},
  suspendedReasons = [],
  latestReading = null,
} = {}) {
  const sensorNode =
    station?.sensorNode ??
    devices.find((d) => d.nodeRole === 'sensor' || d.deviceId === 'yaraani-sensor-01') ??
    null;
  const audioNode =
    station?.audioNode ??
    devices.find((d) => d.nodeRole === 'audio' || d.deviceId === 'yaraani-audio-01') ??
    null;

  const sDiag = sensorNode?.diagnostics ?? {};
  const aDiag = audioNode?.diagnostics ?? {};
  const m = speechDiagnostics?.lastMetrics;

  const sensorOnline = Boolean(sensorNode?.active && sensorNode?.connectionStatus === 'online');
  const audioOnline = Boolean(station?.audioNodeSocketConnected || (audioNode?.active && audioNode?.connectionStatus === 'online'));
  const safetyMode = aDiag.audioOutputSafetyMode ?? 'unknown';
  const safetyText =
    safetyMode === 'conditioned'
      ? 'conditioned (دائرة تهيئة LM386 مؤكدة)'
      : safetyMode === 'bench_limited'
        ? 'bench_limited (وضع اختبار آمن MAX_DAC=16 — بانتظار دائرة اقتران AC ومقسم الجهد)'
        : 'غير مُبلَّغ بعد';

  const effectiveDistMm = latestReading?.distanceMm ?? sDiag.distanceMm ?? null;
  const effectivePosStatus = latestReading?.positioningStatus ?? sDiag.positioningStatus ?? null;
  const effectiveProxState = sDiag.proximityState ?? null;
  const noEchoSuffix = sDiag.distanceNoEchoCount != null ? ` • noEcho:${sDiag.distanceNoEchoCount}` : '';
  const proxSuffix = effectiveProxState ? ` • prox:${escapeHtml(effectiveProxState)}` : '';
  const distText =
    effectiveDistMm != null
      ? `${effectiveDistMm} mm (${escapeHtml(effectivePosStatus || 'unavailable')}${proxSuffix}${noEchoSuffix})`
      : effectivePosStatus && effectivePosStatus !== 'unavailable'
        ? `${escapeHtml(effectivePosStatus)}${proxSuffix}${noEchoSuffix}`
        : sDiag.distanceReady === true
          ? `جاهز (بانتظار قراءة${proxSuffix}${noEchoSuffix})`
          : sDiag.distanceReady === false
            ? `غير متاح / No Echo${noEchoSuffix}`
            : 'غير مُبلَّغ';

  return `
    <strong>التشخيص التقني للوحين ESP32 ومحرك الصوت</strong>
    <div class="diag-board-block">
      <div><strong>ESP32 #1 — لوحة الحساسات (<code>${escapeHtml(sensorNode?.deviceId || 'yaraani-sensor-01')}</code>):</strong>
        <code>${sensorOnline ? 'online' : (sensorNode?.connectionStatus || 'never_seen')}</code>
        ${sensorNode?.firmwareVersion ? ` • FW: <code>${escapeHtml(sensorNode.firmwareVersion)}</code>` : ''}
      </div>
      <div>MLX90614: <code>${sDiag.mlxReady === true ? 'ready' : sDiag.mlxReady === false ? 'fault' : 'n/a'}</code> •
        MAX30100: <code>${sDiag.maxReady === true ? 'ready' : sDiag.maxReady === false ? 'fault' : 'n/a'}</code> •
        HC-SR04: <code>${distText}</code>
      </div>
      <div>BLE Scale: <code>${sensorNode?.scaleConnected === true ? `connected (${escapeHtml(sensorNode.scaleProtocol || 'verified')})` : sensorNode?.scaleConnected === false ? 'disconnected' : 'n/a'}</code> •
        state: <code>${escapeHtml(sensorNode?.scaleState || sDiag.scaleState || 'n/a')}</code> •
        Heap: <code>${sDiag.freeHeapBytes != null ? `${sDiag.freeHeapBytes} B` : 'n/a'}</code> •
        maxPulseGapMs: <code>${sDiag.maxPulseGapMs != null ? `${sDiag.maxPulseGapMs} ms` : 'n/a'}</code>
      </div>
    </div>
    <div class="diag-board-block">
      <div><strong>ESP32 #2 — لوحة الصوت (<code>${escapeHtml(audioNode?.deviceId || 'yaraani-audio-01')}</code>):</strong>
        <code>${audioOnline ? 'online' : (audioNode?.connectionStatus || 'never_seen')}</code> •
        WSS /ws/device-audio: <code>${station?.audioNodeSocketConnected ? 'connected' : 'disconnected'}</code>
        ${audioNode?.firmwareVersion ? ` • FW: <code>${escapeHtml(audioNode.firmwareVersion)}</code>` : ''}
      </div>
      <div>MAX4466 (GPIO34): <code>${station?.activeAudioOwner === 'hybrid' ? 'disabled (browser mic)' : aDiag.micReady === true ? 'ready' : 'n/a'}</code> •
        LM386 (GPIO26): <code>${aDiag.speakerReady === true ? 'ready' : 'n/a'}</code> •
        Rate: <code>${aDiag.sampleRateHz ? `${aDiag.sampleRateHz} Hz` : 'n/a'}</code> •
        Heap: <code>${aDiag.freeHeapBytes != null ? `${aDiag.freeHeapBytes} B` : 'n/a'}</code>
      </div>
      <div>LM386 Safety: <code>${escapeHtml(safetyText)}</code> •
        audioOwner: <code>${escapeHtml(station?.activeAudioOwner || 'web_client')}</code>
      </div>
    </div>
    <div class="diag-board-block">
      <div><strong>محرك الصوت على الخادم:</strong>
        WSS: <code>${speechDiagnostics?.wssConnected ? 'connected' : 'inactive'}</code> •
        Mic: <code>${speechDiagnostics?.micActive ? (suspendedReasons.length ? `suspended(${escapeHtml(suspendedReasons.join(','))})` : 'active') : 'off'}</code> •
        Device: <code>${escapeHtml(speechDiagnostics?.device || 'none')}</code>
      </div>
      <div>STT: <code>${escapeHtml(speechDiagnostics?.sttEngine || 'unknown')}</code> • TTS: <code>${escapeHtml(speechDiagnostics?.ttsEngine || 'unknown')}</code></div>
      ${m ? `<div>Latency: <code>TTFT=${m.llmTtftMs ?? '-'}ms | TTS1=${m.ttsFirstInferMs ?? '-'}ms | FirstAudio=${m.firstAudioMs ?? '-'}ms</code></div>` : ''}
      ${speechDiagnostics?.lastFallbackReason ? `<div>Fallback: <code>${escapeHtml(speechDiagnostics.lastFallbackReason)}</code></div>` : ''}
    </div>
  `;
}
