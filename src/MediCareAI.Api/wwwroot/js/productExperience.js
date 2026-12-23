import { escapeHtml } from './format.js';
import { PRODUCT_IDENTITY } from './identity.js';

const icons = {
  home: '<path d="m3 10 9-7 9 7v10H3z"/><path d="M9 20v-7h6v7"/>',
  chat: '<path d="M20 11a8 8 0 0 1-8 8H5l-3 2 1-6a8 8 0 1 1 17-4Z"/><path d="M7 10h10M7 14h6"/>',
  voice: '<rect x="4" y="5" width="16" height="15" rx="5"/><path d="M12 2v3M1 11v5M23 11v5M9 15q3 3 6 0"/><circle cx="8.5" cy="11" r=".8"/><circle cx="15.5" cy="11" r=".8"/>',
  history: '<rect x="5" y="3" width="14" height="19" rx="2"/><path d="M9 7h6M8 16l3-4 3 3 3-5"/>',
  devices: '<circle cx="12" cy="12" r="3"/><path d="m9 3 6 0 1 3 3 1 2 5-2 5-3 1-1 3H9l-1-3-3-1-2-5 2-5 3-1z"/>',
  exam: '<path d="M2 13h5l3-8 4 14 3-6h5"/>',
  about: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 7h.01"/>',
};
const icon = (name) =>
  '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">' +
  icons[name] +
  '</svg>';

export function productLoginEmblem() {
  return `<span class="product-login-emblem" aria-hidden="true">${icon('voice')}</span>`;
}

export function productNav(active) {
  return [
    ['home', 'الرئيسية'],
    ['chat', 'الدردشة'],
    ['voice', 'الروبوت'],
    ['history', 'النتائج'],
    ['devices', 'الإعدادات'],
  ]
    .map(
      ([tab, label]) =>
        `<button type="button" class="mobile-tab product-nav-${tab} ${active === tab ? 'mobile-tab-active' : ''}" data-action="mobile-tab" data-tab="${tab}" ${active === tab ? 'aria-current="page"' : ''}><span>${icon(tab)}</span>${label}</button>`,
    )
    .join('');
}

export function productHome({ username = '', deviceOnline = false, activeExam = false, summariesCount = 0 } = {}) {
  const greetingName = username ? `مرحبًا، ${escapeHtml(username)}` : 'مرحبًا بك';
  return `<section class="product-home">
    <div class="product-home-hero">
      <div>
        <span class="product-home-slogan">${PRODUCT_IDENTITY.publicNameAr} • ${PRODUCT_IDENTITY.sloganAr}</span>
        <h2>${greetingName} — كيف يمكنني مساعدتك اليوم؟</h2>
        <p>تحدث مباشرة مع ${PRODUCT_IDENTITY.publicNameAr} أو اختر الخدمة المتاحة أدناه.</p>
        <div class="product-home-stats" aria-label="ملخص الحالة الحالية">
          <span class="product-home-stat"><i class="product-home-stat-dot ${deviceOnline ? 'online' : ''}"></i>${deviceOnline ? 'جهاز الفحص متصل' : 'جهاز الفحص غير متصل'}</span>
          <span class="product-home-stat">${activeExam ? 'توجد جلسة فحص نشطة' : 'لا توجد جلسة فحص نشطة'}</span>
          <span class="product-home-stat">الملخصات المحفوظة: ${Number(summariesCount) || 0}</span>
        </div>
        <button type="button" class="btn btn-primary" data-action="mobile-tab" data-tab="voice">التحدث مع ${PRODUCT_IDENTITY.publicNameAr}</button>
      </div>
      <span class="product-home-mark" aria-hidden="true">${icon('voice')}</span>
    </div>
    <div class="product-service-grid">
      ${[
        ['exam', 'جلسة الفحص', 'ابدأ فحصًا تجريبيًا خطوة بخطوة مع توجيه مباشر'],
        ['chat', 'الدردشة الكتابية', 'اطرح سؤالك الصحي كتابيًا ضمن سجل منفصل'],
        ['history', 'النتائج والملخصات', 'استعرض قياساتك وملخصات محادثاتك السابقة'],
        ['about', `عن ${PRODUCT_IDENTITY.publicNameAr}`, 'التعرف على الرفيق الصحي ونطاقه التعليمي'],
      ]
        .map(
          ([tab, title, desc]) =>
            `<button type="button" class="product-service" data-action="mobile-tab" data-tab="${tab}"><span>${icon(tab)}</span><strong>${title}</strong><small>${desc}</small></button>`,
        )
        .join('')}
    </div>
  </section>`;
}

export function productAbout() {
  return `<section class="card">
    <h2>${PRODUCT_IDENTITY.selfIntroductionAr}</h2>
    <p>نموذج جامعي للتوعية الصحية وتوجيه القياسات التجريبية للنبض وتشبع الأكسجين وحرارة السطح بأسلوب بسيط وواضح.</p>
    <p>لا أقدم تشخيصًا طبيًا مؤكدًا أو وصفات دوائية، وتبقى القياسات تعليمية تجريبية ولا تغني عن استشارة الطبيب المختص.</p>
    <button type="button" class="btn btn-primary" data-action="mobile-tab" data-tab="voice">العودة إلى الروبوت</button>
  </section>`;
}

export function robotStage() {
  return `<div class="product-stage">
    <div id="product-avatar" class="product-avatar" role="img" aria-label="روبوت ${PRODUCT_IDENTITY.publicNameAr} ثلاثي الأبعاد">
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
