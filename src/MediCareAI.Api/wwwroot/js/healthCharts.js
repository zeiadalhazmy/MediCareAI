/**
 * Pure, zero-dependency, CSP-safe SVG health analytics charts & exam comparison cards.
 *
 * Scientific & clinical integrity rules:
 * - Each physiological metric renders in its OWN chart with its OWN independent Y-scale.
 * - Missing readings (`value == null`) create honest breaks/gaps in the polyline; NEVER zero-filled
 *   and NEVER interpolated across missing exams.
 * - Purely descriptive statistics (count, min, max, latest, delta) — NEVER clinical diagnoses.
 */

import { escapeHtml, formatMetricValue, formatUtcTimestamp } from './format.js';

function formatShortDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  try {
    return new Intl.DateTimeFormat('ar-EG', { month: 'short', day: 'numeric' }).format(d);
  } catch {
    return iso.slice(5, 10);
  }
}

function formatSourceAr(source) {
  if (!source) return 'تجريبي';
  return source === 'simulation' ? 'حساسات تجريبية' : source;
}

function formatSignedDelta(delta, unit, decimals) {
  if (delta === null || delta === undefined || !Number.isFinite(Number(delta))) return '—';
  const n = Number(delta);
  const abs = Math.abs(n).toFixed(decimals);
  const sign = n > 0 ? '+' : n < 0 ? '−' : '';
  return `${sign}${abs} ${unit}`;
}

/**
 * Splits a chronological series into contiguous non-null runs so missing measurements
 * appear as honest visual gaps instead of misleading connected lines or zero values.
 */
export function buildGapAwareRuns(series = []) {
  const runs = [];
  let current = [];
  for (let i = 0; i < series.length; i++) {
    const pt = series[i];
    const hasVal = pt && pt.value !== null && pt.value !== undefined && Number.isFinite(Number(pt.value));
    if (hasVal) {
      current.push({ index: i, value: Number(pt.value), timestampUtc: pt.timestampUtc, sessionId: pt.sessionId, source: pt.source });
    } else if (current.length > 0) {
      runs.push(current);
      current = [];
    }
  }
  if (current.length > 0) runs.push(current);
  return runs;
}

export function renderMetricChartCard({
  id,
  title,
  subtitle = '',
  unit,
  decimals = 0,
  color = '#0b7b82',
  series = [],
  stats = null,
  minHint = null,
  maxHint = null,
} = {}) {
  const safeSeries = Array.isArray(series) ? series : [];
  const validPoints = safeSeries
    .map((p, idx) => ({ ...p, index: idx }))
    .filter((p) => p && p.value !== null && p.value !== undefined && Number.isFinite(Number(p.value)));
  const missingPoints = safeSeries
    .map((p, idx) => ({ ...p, index: idx }))
    .filter((p) => !p || p.value === null || p.value === undefined || !Number.isFinite(Number(p.value)));

  const count = stats?.count ?? validPoints.length;
  const latestVal = stats?.latest ?? (validPoints.length > 0 ? Number(validPoints[validPoints.length - 1].value) : null);
  const minVal = stats?.min ?? (validPoints.length > 0 ? Math.min(...validPoints.map((p) => Number(p.value))) : null);
  const maxVal = stats?.max ?? (validPoints.length > 0 ? Math.max(...validPoints.map((p) => Number(p.value))) : null);
  const deltaVal = stats?.delta ?? (validPoints.length >= 2 ? Number(validPoints[validPoints.length - 1].value) - Number(validPoints[validPoints.length - 2].value) : null);

  let chartVisualHtml = '';
  if (validPoints.length === 0) {
    chartVisualHtml = `<div class="health-chart-empty" role="status">
      لا توجد قياسات مؤكدة لهذا المؤشر ضمن النطاق الزمني المحدد.
    </div>`;
  } else {
    const W = 440;
    const H = 164;
    const padL = 44;
    const padR = 18;
    const padT = 16;
    const padB = 28;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    const rawMin = Math.min(...validPoints.map((p) => Number(p.value)));
    const rawMax = Math.max(...validPoints.map((p) => Number(p.value)));
    const span = Math.max(rawMax - rawMin, decimals > 0 ? 1.0 : 4);
    const yMin = minHint !== null ? Math.min(rawMin - span * 0.25, minHint) : rawMin - span * 0.25;
    const yMax = maxHint !== null ? Math.max(rawMax + span * 0.25, maxHint) : rawMax + span * 0.25;
    const ySpan = Math.max(0.5, yMax - yMin);

    const totalSlots = Math.max(1, safeSeries.length);
    const xAt = (idx) =>
      totalSlots === 1 ? padL + plotW / 2 : padL + (idx / (totalSlots - 1)) * plotW;
    const yAt = (val) => padT + plotH - ((val - yMin) / ySpan) * plotH;

    // 3 horizontal reference grid lines (purely numeric scale, NOT diagnostic thresholds)
    const ticks = [yMin, yMin + ySpan / 2, yMax];
    const gridHtml = ticks
      .map((t) => {
        const y = yAt(t).toFixed(1);
        return `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" class="health-chart-grid" />
          <text x="${padL - 6}" y="${(Number(y) + 4).toFixed(1)}" class="health-chart-axis" text-anchor="end">${escapeHtml(t.toFixed(decimals))}</text>`;
      })
      .join('');

    // Contiguous runs only — missing slots create explicit gaps!
    const runs = buildGapAwareRuns(safeSeries);
    const linesHtml = runs
      .filter((run) => run.length >= 2)
      .map((run) => {
        const pts = run.map((p) => `${xAt(p.index).toFixed(1)},${yAt(p.value).toFixed(1)}`).join(' ');
        return `<polyline fill="none" stroke="${escapeHtml(color)}" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" points="${pts}" />`;
      })
      .join('');

    // Explicit hollow markers on bottom baseline for missing-measurement gaps
    const gapHtml = missingPoints
      .map((p) => {
        const x = xAt(p.index).toFixed(1);
        const y = (padT + plotH - 4).toFixed(1);
        return `<g class="health-chart-gap">
          <line x1="${x}" y1="${padT}" x2="${x}" y2="${padT + plotH}" stroke-dasharray="3 4" class="health-chart-gap-line" />
          <circle cx="${x}" cy="${y}" r="3.5" fill="#ffffff" stroke="#9ab0b8" stroke-width="1.5">
            <title>${escapeHtml(formatUtcTimestamp(p.timestampUtc))} — قياس غير متاح (فراغ في البيانات)</title>
          </circle>
        </g>`;
      })
      .join('');

    const dotsHtml = validPoints
      .map((p) => {
        const x = xAt(p.index).toFixed(1);
        const y = yAt(Number(p.value)).toFixed(1);
        const tip = `${formatMetricValue(Number(p.value), unit, decimals)} • ${formatUtcTimestamp(p.timestampUtc)} • ${formatSourceAr(p.source)}`;
        return `<circle cx="${x}" cy="${y}" r="4.5" fill="#ffffff" stroke="${escapeHtml(color)}" stroke-width="2.5">
          <title>${escapeHtml(tip)}</title>
        </circle>`;
      })
      .join('');

    // First, middle, and last x-axis date labels
    const labelIndices = safeSeries.length <= 1
      ? [0]
      : safeSeries.length === 2
        ? [0, 1]
        : [0, Math.floor((safeSeries.length - 1) / 2), safeSeries.length - 1];
    const xLabelsHtml = [...new Set(labelIndices)]
      .map((idx) => {
        const x = xAt(idx).toFixed(1);
        return `<text x="${x}" y="${H - 6}" class="health-chart-axis" text-anchor="middle">${escapeHtml(formatShortDate(safeSeries[idx]?.timestampUtc))}</text>`;
      })
      .join('');

    chartVisualHtml = `
      <svg class="health-chart-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="رسم بياني لمؤشر ${escapeHtml(title)} بـ ${escapeHtml(unit)}">
        ${gridHtml}
        ${gapHtml}
        ${linesHtml}
        ${dotsHtml}
        ${xLabelsHtml}
      </svg>
      ${
        missingPoints.length > 0
          ? `<p class="health-chart-gap-note">توجد ${missingPoints.length} جلسة دون قياس مؤكد لهذا المؤشر؛ تظهر كفراغات متقطعة دون اختلاق قيم.</p>`
          : ''
      }
    `;
  }

  const latestFormatted = latestVal !== null ? formatMetricValue(latestVal, unit, decimals) : 'غير متاح';
  const rangeFormatted =
    minVal !== null && maxVal !== null
      ? `${minVal.toFixed(decimals)} – ${maxVal.toFixed(decimals)} ${unit}`
      : '—';
  const unitDir = unit === 'نبضة/د' ? 'rtl' : 'ltr';

  return `<figure class="health-chart-card" id="chart-${escapeHtml(id || 'metric')}">
    <figcaption class="health-chart-head">
      <div>
        <h4>${escapeHtml(title)}</h4>
        ${subtitle ? `<span class="health-chart-sub">${escapeHtml(subtitle)}</span>` : ''}
      </div>
      <div class="health-chart-latest">
        <strong dir="${unitDir}">${escapeHtml(latestFormatted)}</strong>
        <span class="health-chart-meta">${count} قياس مؤكد • التغيّر الأخير: <b dir="ltr">${escapeHtml(formatSignedDelta(deltaVal, unit, decimals))}</b></span>
      </div>
    </figcaption>
    ${chartVisualHtml}
    <div class="health-chart-foot">
      <span>المدى المسجّل: <b dir="ltr">${escapeHtml(rangeFormatted)}</b></span>
      <span>المصدر: حساسات تجريبية (قياس مؤكد فقط)</span>
    </div>
  </figure>`;
}

export function renderExamComparisonCard(examA, examB) {
  if (!examA || !examB) {
    return `<div class="empty-state">اختر فحصين مؤكدين على الأقل لمقارنة القياسات بينهما.</div>`;
  }

  const rows = [
    {
      label: 'حرارة السطح',
      unit: '°C',
      decimals: 1,
      a: examA.surfaceTemperatureC?.value ?? null,
      b: examB.surfaceTemperatureC?.value ?? null,
    },
    {
      label: 'نبض القلب',
      unit: 'نبضة/د',
      decimals: 0,
      a: examA.heartRateBpm?.value ?? null,
      b: examB.heartRateBpm?.value ?? null,
    },
    {
      label: 'تشبع الأكسجين',
      unit: '%',
      decimals: 0,
      a: examA.spo2Percent?.value ?? null,
      b: examB.spo2Percent?.value ?? null,
    },
    {
      label: 'الوزن',
      unit: 'kg',
      decimals: 2,
      a: examA.weightKg?.value ?? null,
      b: examB.weightKg?.value ?? null,
    },
    {
      label: 'مؤشر كتلة الجسم',
      unit: 'kg/m²',
      decimals: 1,
      a: examA.bmi?.value ?? null,
      b: examB.bmi?.value ?? null,
    },
  ];

  return `<div class="health-compare-table-wrap">
    <table class="data-table health-compare-table">
      <thead>
        <tr>
          <th>المؤشر</th>
          <th>الفحص الأحدث (${escapeHtml(formatUtcTimestamp(examA.endedAtUtc ?? examA.startedAtUtc))})</th>
          <th>الفحص المقارَن (${escapeHtml(formatUtcTimestamp(examB.endedAtUtc ?? examB.startedAtUtc))})</th>
          <th>الفرق</th>
        </tr>
      </thead>
      <tbody>
        ${rows
          .map((r) => {
            const valA = r.a !== null ? formatMetricValue(Number(r.a), r.unit, r.decimals) : 'غير متاح';
            const valB = r.b !== null ? formatMetricValue(Number(r.b), r.unit, r.decimals) : 'غير متاح';
            const delta =
              r.a !== null && r.b !== null
                ? formatSignedDelta(Number(r.a) - Number(r.b), r.unit, r.decimals)
                : 'غير قابل للمقارنة';
            return `<tr>
              <td>${escapeHtml(r.label)}</td>
              <td dir="${r.unit === 'نبضة/د' ? 'rtl' : 'ltr'}">${escapeHtml(valA)}</td>
              <td dir="${r.unit === 'نبضة/د' ? 'rtl' : 'ltr'}">${escapeHtml(valB)}</td>
              <td dir="ltr">${escapeHtml(delta)}</td>
            </tr>`;
          })
          .join('')}
      </tbody>
    </table>
  </div>`;
}
