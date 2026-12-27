/**
 * Arabic RTL Health Report Preview & Browser Print / Save-as-PDF Renderer.
 *
 * Privacy & truthfulness guarantees:
 * - Renders ONLY server-authorized data belonging to the signed-in user.
 * - Optional Personal Health Profile and Linked Conversation Summary are strictly opt-in.
 * - Explicitly distinguishes confirmed measurements, missing metrics, and self-reported symptoms.
 * - Always displays Yaraani identity, generation timestamp, and educational prototype limits.
 */

import { escapeHtml, formatFieldName, formatMetricValue, formatUtcTimestamp } from './format.js';
import { PRODUCT_IDENTITY } from './identity.js';

function formatScopeAr(scope) {
  if (scope === 'temperature') return 'قياس حرارة السطح';
  if (scope === 'pulse') return 'قياس النبض وتشبع الأكسجين';
  if (scope === 'weight') return 'قياس الوزن';
  return 'فحص شامل';
}

function formatCompletionAr(status, scope) {
  switch (status) {
    case 'complete':
      return scope === 'full'
        ? 'مكتمل (جميع المؤشرات المطلوبة مؤكدة)'
        : 'مكتمل (المؤشرات المطلوبة ضمن نطاق الفحص مؤكدة)';
    case 'partial':
      return 'جزئي (بعض المؤشرات المطلوبة غير متاحة)';
    case 'cancelled':
      return 'ملغى';
    case 'active':
      return 'نشط';
    default:
      return 'دون قياسات مؤكدة';
  }
}

function unrequestedFieldsForExam(exam, report) {
  if (Array.isArray(report?.unrequestedMetrics)) return report.unrequestedMetrics;
  if (Array.isArray(exam?.unrequestedFields)) return exam.unrequestedFields;
  if (exam?.examScope === 'temperature') return ['heartRateBpm', 'spo2Percent'];
  if (exam?.examScope === 'pulse') return ['temperatureC'];
  if (exam?.examScope === 'weight') return ['temperatureC', 'heartRateBpm', 'spo2Percent'];
  return [];
}

function formatDeltaAr(deltaObj, unit, decimals) {
  if (!deltaObj || deltaObj.delta === null || deltaObj.delta === undefined) return '—';
  const n = Number(deltaObj.delta);
  const sign = n > 0 ? '+' : n < 0 ? '−' : '';
  return `${sign}${Math.abs(n).toFixed(decimals)} ${unit} (السابق: ${formatMetricValue(Number(deltaObj.previous), unit, decimals)})`;
}

export function renderHealthReportDocument(report) {
  if (!report || !report.exam) return '';
  const exam = report.exam;
  const cmp = report.previousComparison ?? null;
  const profile = report.userProfile ?? null;
  const summary = report.linkedConversationSummary ?? null;
  const symptoms = Array.isArray(report.reportedSymptoms) ? report.reportedSymptoms : [];
  const missing = Array.isArray(report.missingMetrics) ? report.missingMetrics : [];
  const unrequested = unrequestedFieldsForExam(exam, report);

  const metricRows =
    exam.examScope === 'weight'
      ? [
          {
            field: 'weightKg',
            label: 'الوزن (ميزان بلوتوث — قياس مباشر)',
            metric: exam.weightKg,
            unit: 'kg',
            decimals: 2,
            cmp: cmp?.weightKg ?? null,
            note: 'قياس مباشر بالكيلوغرام من الميزان المتصل',
          },
          ...(exam.bmi != null
            ? [
                {
                  field: 'bmi',
                  label: 'مؤشر كتلة الجسم (محسوب بالخادم)',
                  metric: exam.bmi,
                  unit: 'kg/m²',
                  decimals: 1,
                  cmp: cmp?.bmi ?? null,
                  note:
                    exam.heightCmUsedForBmi != null
                      ? `محسوب من الوزن المؤكد والطول المسجل (${Number(exam.heightCmUsedForBmi).toFixed(1)} سم) — للتوعية الأولية فقط`
                      : 'محسوب من الوزن المؤكد والطول المسجل — للتوعية الأولية فقط',
                },
              ]
            : []),
        ]
      : [
          {
            field: 'temperatureC',
            label: 'حرارة السطح (MLX90614)',
            metric: exam.surfaceTemperatureC,
            unit: '°C',
            decimals: 1,
            cmp: cmp?.surfaceTemperatureC ?? null,
            note: 'حرارة سطحية تجريبية ولا تعادل حرارة الجسم الأساسية',
          },
          {
            field: 'heartRateBpm',
            label: 'معدل نبض القلب (MAX30100)',
            metric: exam.heartRateBpm,
            unit: 'نبضة/د',
            decimals: 0,
            cmp: cmp?.heartRateBpm ?? null,
            note: 'قياس بصري تجريبي عبر حساس الإصبع المشترك',
          },
          {
            field: 'spo2Percent',
            label: 'تشبع الأكسجين (MAX30100)',
            metric: exam.spo2Percent,
            unit: '%',
            decimals: 0,
            cmp: cmp?.spo2Percent ?? null,
            note: 'تقدير بصري تجريبي عبر حساس الإصبع المشترك',
          },
        ];

  const bc = exam.bodyComposition && typeof exam.bodyComposition === 'object' ? exam.bodyComposition : null;
  const bodyCompRows = bc
    ? [
        ['نسبة دهون الجسم (تقدير الميزان)', bc.bodyFatPercent, '%', 1],
        ['كتلة الدهون (تقدير الميزان)', bc.bodyFatMassKg, 'kg', 2],
        ['نسبة العضلات (تقدير الميزان)', bc.musclePercent, '%', 1],
        ['كتلة العضلات (تقدير الميزان)', bc.muscleMassKg, 'kg', 2],
        ['نسبة ماء الجسم (تقدير الميزان)', bc.bodyWaterPercent, '%', 1],
        ['كتلة ماء الجسم (تقدير الميزان)', bc.bodyWaterMassKg, 'kg', 2],
        ['كتلة العظام (تقدير الميزان)', bc.boneMassKg, 'kg', 2],
        ['الكتلة الخالية من الدهون (تقدير الميزان)', bc.fatFreeMassKg, 'kg', 2],
        ['مؤشر الدهون الحشوية (تقدير الميزان)', bc.visceralFatIndicator, '', 1],
        ['معدل الأيض الأساسي (تقدير الميزان)', bc.basalMetabolicRateKcal, 'kcal', 0],
        ['العمر الأيضي (تقدير الميزان)', bc.metabolicAgeYears, 'سنة', 0],
      ].filter(([, val]) => val !== null && val !== undefined && Number.isFinite(Number(val)))
    : [];

  return `<article id="printable-health-report" class="health-report-doc" dir="rtl" lang="ar">
    <header class="health-report-header">
      <div>
        <h2>${escapeHtml(report.productNameAr || PRODUCT_IDENTITY.publicNameAr)}</h2>
        <p class="health-report-slogan">${escapeHtml(report.productSloganAr || PRODUCT_IDENTITY.sloganAr)} — تقرير متابعة صحية شخصية</p>
      </div>
      <div class="health-report-meta">
        <div><span>تاريخ التقرير:</span> <strong>${escapeHtml(formatUtcTimestamp(report.generatedAtUtc))}</strong></div>
        <div><span>نوع الفحص:</span> <strong>${escapeHtml(formatScopeAr(exam.examScope))}</strong></div>
        <div><span>حالة الفحص:</span> <strong>${escapeHtml(formatCompletionAr(exam.completionStatus, exam.examScope))}</strong></div>
        <div><span>توقيت الفحص:</span> <strong>${escapeHtml(formatUtcTimestamp(exam.endedAtUtc ?? exam.startedAtUtc))}</strong></div>
      </div>
    </header>

    ${
      profile
        ? `<section class="health-report-section">
            <h3>بيانات الملف الصحي الشخصي (بموافقة المستخدم)</h3>
            <div class="health-report-kv-grid">
              <div><span>الاسم:</span> <strong>${escapeHtml(profile.displayName)}</strong></div>
              ${profile.ageYears != null ? `<div><span>العمر:</span> <strong>${escapeHtml(String(profile.ageYears))} سنة</strong></div>` : ''}
              ${profile.heightCm != null ? `<div><span>الطول المسجل:</span> <strong dir="ltr">${escapeHtml(Number(profile.heightCm).toFixed(1))} cm</strong></div>` : ''}
              ${profile.birthDate ? `<div><span>تاريخ الميلاد:</span> <strong dir="ltr">${escapeHtml(profile.birthDate)}</strong></div>` : ''}
              ${profile.chronicConditions ? `<div><span>حالات مزمنة مذكورة:</span> <strong>${escapeHtml(profile.chronicConditions)}</strong></div>` : ''}
              ${profile.allergies ? `<div><span>حساسيات مذكورة:</span> <strong>${escapeHtml(profile.allergies)}</strong></div>` : ''}
              ${profile.currentMedications ? `<div><span>أدوية حالية مذكورة:</span> <strong>${escapeHtml(profile.currentMedications)}</strong></div>` : ''}
            </div>
          </section>`
        : ''
    }

    <section class="health-report-section">
      <h3>القياسات المؤكدة</h3>
      <table class="data-table health-report-table">
        <thead>
          <tr>
            <th>المؤشر</th>
            <th>القيمة المؤكدة</th>
            <th>توقيت الالتقاط</th>
            <th>المقارنة بالفحص السابق</th>
            <th>ملاحظة القياس</th>
          </tr>
        </thead>
        <tbody>
          ${metricRows
            .map((r) => {
              const isUnrequested = unrequested.includes(r.field);
              const hasVal = !isUnrequested && r.metric && r.metric.value !== null && r.metric.value !== undefined;
              const valText = isUnrequested
                ? 'غير مطلوب في هذا الفحص'
                : hasVal
                  ? formatMetricValue(Number(r.metric.value), r.unit, r.decimals)
                  : 'غير متاح';
              const capTime = hasVal ? formatUtcTimestamp(r.metric.capturedAtUtc) : '—';
              const deltaText = isUnrequested ? '—' : formatDeltaAr(r.cmp, r.unit, r.decimals);
              return `<tr>
                <td><strong>${escapeHtml(r.label)}</strong></td>
                <td dir="${!isUnrequested && hasVal && r.unit !== 'نبضة/د' ? 'ltr' : 'rtl'}">${escapeHtml(valText)}</td>
                <td>${escapeHtml(capTime)}</td>
                <td dir="ltr">${escapeHtml(deltaText)}</td>
                <td>${escapeHtml(isUnrequested ? 'خارج نطاق الفحص المطلوب في هذه الجلسة' : r.note)}</td>
              </tr>`;
            })
            .join('')}
        </tbody>
      </table>
      ${
        bodyCompRows.length > 0
          ? `<div class="health-report-section">
              <h4>تقديرات تركيب الجسم المتوفرة من الميزان (غير سريرية)</h4>
              <table class="data-table health-report-table">
                <thead>
                  <tr><th>المؤشر التقديري</th><th>القيمة</th><th>المصدر</th></tr>
                </thead>
                <tbody>
                  ${bodyCompRows
                    .map(
                      ([lbl, val, unit, dec]) => `<tr>
                        <td>${escapeHtml(lbl)}</td>
                        <td dir="${unit === 'سنة' ? 'rtl' : 'ltr'}">${escapeHtml(unit ? formatMetricValue(Number(val), unit, dec) : Number(val).toFixed(dec))}</td>
                        <td>تقدير ميزان (غير تشخيصي)</td>
                      </tr>`,
                    )
                    .join('')}
                </tbody>
              </table>
            </div>`
          : ''
      }
      ${
        missing.length > 0
          ? `<p class="health-report-missing"><strong>قياسات مطلوبة غير متاحة في هذا الفحص:</strong> ${escapeHtml(missing.map(formatFieldName).join('، '))} — لا يُفترض أنها ضمن النطاق الطبيعي في غياب قياس مؤكد.</p>`
          : ''
      }
      ${
        unrequested.length > 0
          ? `<p class="health-report-note"><strong>مؤشرات لم تُطلب ضمن نطاق هذا الفحص:</strong> ${escapeHtml(unrequested.map(formatFieldName).join('، '))}.</p>`
          : ''
      }
      ${
        cmp
          ? `<p class="health-report-note">تمت المقارنة مع آخر فحص مؤكد سابق بتاريخ ${escapeHtml(formatUtcTimestamp(cmp.previousEndedAtUtc))}.</p>`
          : `<p class="health-report-note">لا يوجد فحص مؤكد سابق للمقارنة حتى الآن.</p>`
      }
    </section>

    ${
      symptoms.length > 0
        ? `<section class="health-report-section">
            <h3>الأعراض التي ذكرها المستخدم</h3>
            <p class="health-report-note">أعراض أبلغ عنها المستخدم ذاتيًا (وليست تشخيصًا طبيًا):</p>
            <ul class="health-report-list">${symptoms.map((s) => `<li>${escapeHtml(s)}</li>`).join('')}</ul>
          </section>`
        : ''
    }

    ${
      summary
        ? `<section class="health-report-section">
            <h3>ملخص المحادثة المرتبطة بالفحص (بموافقة المستخدم)</h3>
            <p><strong>${escapeHtml(summary.title)}</strong> — ${escapeHtml(formatUtcTimestamp(summary.startedAtUtc))}</p>
            <p>${escapeHtml(summary.conciseSummary)}</p>
            ${summary.guidanceProvided ? `<p><strong>الإرشاد التوعوي المقدّم:</strong> ${escapeHtml(summary.guidanceProvided)}</p>` : ''}
            ${
              Array.isArray(summary.followUpRecommendations) && summary.followUpRecommendations.length > 0
                ? `<ul class="health-report-list">${summary.followUpRecommendations.map((f) => `<li>${escapeHtml(f)}</li>`).join('')}</ul>`
                : ''
            }
          </section>`
        : ''
    }

    <footer class="health-report-disclaimer">
      <strong>حدود النموذج التعليمي:</strong> ${escapeHtml(report.educationalDisclaimerAr || '')}
    </footer>
  </article>`;
}

export function renderHealthReportModal({
  open = false,
  loading = false,
  error = null,
  report = null,
  includeProfile = false,
  includeSummary = false,
} = {}) {
  if (!open) return '';
  return `<div class="health-report-backdrop" id="health-report-modal" role="dialog" aria-modal="true" aria-labelledby="health-report-modal-title">
    <div class="health-report-shell">
      <div class="health-report-toolbar no-print">
        <div class="health-report-toolbar-title">
          <h3 id="health-report-modal-title">معاينة التقرير الصحي القابل للطباعة (PDF)</h3>
          <div class="health-report-options">
            <label class="voice-toggle">
              <input type="checkbox" id="report-include-profile" ${includeProfile ? 'checked' : ''} />
              <span>تضمين الملف الصحي الشخصي</span>
            </label>
            <label class="voice-toggle">
              <input type="checkbox" id="report-include-summary" ${includeSummary ? 'checked' : ''} />
              <span>تضمين ملخص المحادثة والأعراض</span>
            </label>
          </div>
        </div>
        <div class="health-report-toolbar-actions">
          <button type="button" class="btn btn-primary" data-action="print-health-report" ${loading || !report ? 'disabled' : ''}>طباعة / حفظ PDF</button>
          <button type="button" class="btn btn-secondary" data-action="close-health-report">إغلاق</button>
        </div>
      </div>

      ${
        loading
          ? `<div class="empty-state">جارٍ تجهيز التقرير الصحي الشخصي...</div>`
          : error
            ? `<div class="alert alert-danger" role="alert">${escapeHtml(error)}</div>`
            : renderHealthReportDocument(report)
      }
    </div>
  </div>`;
}
