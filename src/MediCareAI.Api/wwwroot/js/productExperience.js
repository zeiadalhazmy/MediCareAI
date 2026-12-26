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
  about: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 7h.01"/>',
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

export function productHome({
  username = '',
  hasActiveDevice = true,
  deviceOnline = false,
  activeExam = false,
  summariesCount = 0,
  latestConfirmed = null,
  latestConfirmedStatus = 'idle',
  latestConfirmedError = null,
  examNotice = null,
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

  const deviceStatusLabel = !hasActiveDevice
    ? 'لا يوجد جهاز مفعّل'
    : deviceOnline
      ? 'جهاز الفحص متصل'
      : 'جهاز الفحص غير متصل';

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

  return `<section class="product-home" aria-label="الخدمات الرئيسية في ${PRODUCT_IDENTITY.publicNameAr}">
    <div class="product-home-hero">
      <div class="product-home-hero-copy">
        <span class="product-home-slogan">${PRODUCT_IDENTITY.publicNameAr} • ${PRODUCT_IDENTITY.sloganAr}</span>
        <h2>${greetingName} — كيف يمكنني رعايتك اليوم؟</h2>
        <p class="product-home-lead">تحدث مباشرة مع ${PRODUCT_IDENTITY.publicNameAr} أو اختر الفحص المناسب فورًا.</p>
        <div class="product-home-stats" aria-label="ملخص الحالة الحالية">
          <span class="product-home-stat"><i class="product-home-stat-dot ${deviceOnline ? 'online' : ''}"></i>${deviceStatusLabel}</span>
          <span class="product-home-stat">${activeExam ? 'توجد جلسة فحص نشطة' : deviceOnline ? 'جاهز لبدء فحص جديد' : 'الفحص متوقف حتى اتصال الجهاز'}</span>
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
        <small>قياس حرارة السطح والنبض وتشبع الأكسجين خطوة بخطوة مع توجيه مباشر</small>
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

    <div class="product-home-footer">
      <span>${PRODUCT_IDENTITY.educationalBadgeAr} — لا تُعرض إلا القياسات الفعلية المؤكدة ولا تُغني عن استشارة الطبيب.</span>
      <button type="button" class="btn btn-secondary btn-sm" data-action="mobile-tab" data-tab="about">عن ${PRODUCT_IDENTITY.publicNameAr}</button>
    </div>
  </section>`;
}

export function productAbout() {
  return `<section class="card">
    <h2>${PRODUCT_IDENTITY.selfIntroductionAr}</h2>
    <p>نموذج جامعي للتوعية الصحية وتوجيه القياسات التجريبية لحرارة السطح ومعدل النبض وتشبع الأكسجين بأسلوب عربي هادئ وواضح.</p>
    <p>لا يقدم ${PRODUCT_IDENTITY.publicNameAr} تشخيصًا طبيًا مؤكدًا أو وصفات دوائية، وحرارة السطح لا تعادل حرارة الجسم الأساسية، وتبقى جميع القياسات تعليمية تجريبية ولا تغني عن استشارة الطبيب المختص.</p>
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
