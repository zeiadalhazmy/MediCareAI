import type { DeviceInfo, ExamDetails, ExamSession, Reading } from '../types/api';
import {
  formatFieldName,
  formatMetricValue,
  formatObjectDetected,
  formatReliability,
  formatSessionStatus,
  formatUtcTimestamp,
  shortId,
} from '../utils/format';
import { assessReading } from '../utils/reliability';

interface ExamDashboardProps {
  selectedDevice: DeviceInfo | null;
  activeSession: ExamSession | null;
  activeSessionDetails: ExamDetails | null;
  latestDeviceReading: Reading | null;
  busyAction: string | null;
  error: string | null;
  onStartSession: (deviceId: string) => Promise<void>;
  onFinishSession: (sessionId: string) => Promise<void>;
  onCancelSession: (sessionId: string) => Promise<void>;
}

export function ExamDashboard({
  selectedDevice,
  activeSession,
  activeSessionDetails,
  latestDeviceReading,
  busyAction,
  error,
  onStartSession,
  onFinishSession,
  onCancelSession,
}: ExamDashboardProps) {
  const sessionReadings = activeSessionDetails?.readings ?? [];
  const displayedReading: Reading | null = activeSession
    ? sessionReadings.length > 0
      ? sessionReadings[sessionReadings.length - 1]
      : null
    : latestDeviceReading;

  const assessment = assessReading(displayedReading);
  const canStart = Boolean(selectedDevice?.active && !activeSession && busyAction === null);

  function metricTag(field: string, isPresent: boolean): { text: string; cls: string } {
    if (!isPresent) return { text: 'غير متاح', cls: 'pill-neutral' };
    if (assessment.unreliableFields.includes(field)) return { text: 'غير موثوق', cls: 'pill-danger' };
    if (assessment.isStale) return { text: 'قراءة قديمة', cls: 'pill-warn' };
    return { text: 'محاكاة', cls: 'pill-info' };
  }

  const tempTag = metricTag('temperatureC', displayedReading?.temperatureC !== null && displayedReading !== null);
  const hrTag = metricTag('heartRateBpm', displayedReading?.heartRateBpm !== null && displayedReading !== null);
  const spo2Tag = metricTag('spo2Percent', displayedReading?.spo2Percent !== null && displayedReading !== null);
  const objTag = metricTag('objectDetected', displayedReading?.objectDetected !== null && displayedReading !== null);

  return (
    <section className="card" aria-labelledby="exam-dashboard-heading">
      <div className="card-header">
        <div>
          <h2 id="exam-dashboard-heading">لوحة جلسة الفحص والقياسات اللحظية</h2>
          <p className="muted-text">
            {selectedDevice
              ? `الجهاز المحدد: ${selectedDevice.deviceId}`
              : 'اختر جهازًا مفعّلًا من لوحة الأجهزة لبدء جلسة فحص أو متابعة قياساته.'}
          </p>
        </div>

        <div className="session-controls">
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => selectedDevice && onStartSession(selectedDevice.deviceId)}
            disabled={!canStart}
          >
            {busyAction === 'start-session' ? 'جارٍ البدء...' : 'بدء جلسة فحص'}
          </button>

          {activeSession ? (
            <>
              <button
                type="button"
                className="btn btn-success"
                onClick={() => onFinishSession(activeSession.id)}
                disabled={busyAction !== null}
              >
                {busyAction === 'finish-session' ? 'جارٍ الإتمام...' : 'إنهاء الجلسة'}
              </button>
              <button
                type="button"
                className="btn btn-outline-danger"
                onClick={() => onCancelSession(activeSession.id)}
                disabled={busyAction !== null}
              >
                {busyAction === 'cancel-session' ? 'جارٍ الإلغاء...' : 'إلغاء الجلسة'}
              </button>
            </>
          ) : null}
        </div>
      </div>

      {error ? (
        <div className="alert alert-danger" role="alert">
          {error}
        </div>
      ) : null}

      <div className="session-meta-bar">
        {activeSession ? (
          <>
            <span className="pill pill-ok">حالة الجلسة: {formatSessionStatus(activeSession.status)}</span>
            <span className="meta-chip" dir="ltr">
              Session: {shortId(activeSession.id)}
            </span>
            <span className="meta-chip">البدء: {formatUtcTimestamp(activeSession.startedAtUtc)}</span>
            <span className="meta-chip">قراءات الجلسة: {sessionReadings.length}</span>
          </>
        ) : (
          <span className="pill pill-neutral">
            لا توجد جلسة نشطة حاليًا
            {latestDeviceReading ? ' — تُعرض آخر قراءة عامة للجهاز' : ''}
          </span>
        )}
        <span
          className={`pill ${
            assessment.reliability === 'simulation_ok'
              ? 'pill-info'
              : assessment.reliability === 'unreliable'
                ? 'pill-danger'
                : 'pill-warn'
          }`}
        >
          الجودة: {formatReliability(assessment.reliability)}
        </span>
      </div>

      {assessment.reliability === 'unreliable' && assessment.reason ? (
        <div className="alert alert-danger" role="alert">
          <strong>تنبيه موثوقية القياس:</strong> {assessment.reason}
        </div>
      ) : null}

      {assessment.reliability === 'partial' ? (
        <div className="alert alert-warn" role="status">
          <strong>قياسات ناقصة:</strong> الحقول التالية غير متاحة في آخر قراءة (
          {assessment.missingFields.map(formatFieldName).join('، ')}) ولا تُفترض طبيعية.
        </div>
      ) : null}

      {!displayedReading ? (
        <div className="empty-state">
          {activeSession
            ? 'الجلسة نشطة وبانتظار وصول أول قراءة تجريبية عبر HTTP أو MQTT مرتبطة بمعرّف الجلسة.'
            : 'لا توجد قراءات مسجلة لهذا الجهاز بعد.'}
        </div>
      ) : null}

      <div className="metrics-grid" aria-label="المؤشرات الحيوية التجريبية">
        <article className="metric-card">
          <div className="metric-top">
            <span className="metric-label">حرارة السطح (IR)</span>
            <span className={`pill ${tempTag.cls}`}>{tempTag.text}</span>
          </div>
          <div className="metric-value" dir="ltr">
            {formatMetricValue(displayedReading?.temperatureC, '°C', 1)}
          </div>
          <p className="metric-hint">قراءة سطحية تجريبية وليست حرارة سريرية معتمدة</p>
        </article>

        <article className="metric-card">
          <div className="metric-top">
            <span className="metric-label">معدل النبض</span>
            <span className={`pill ${hrTag.cls}`}>{hrTag.text}</span>
          </div>
          <div className="metric-value">
            {formatMetricValue(displayedReading?.heartRateBpm, 'نبضة/دقيقة')}
          </div>
          <p className="metric-hint">القيمة 0 تُعرض صراحةً وتُفصل عن الغياب (غير متاح)</p>
        </article>

        <article className="metric-card">
          <div className="metric-top">
            <span className="metric-label">تقدير تشبع الأكسجين</span>
            <span className={`pill ${spo2Tag.cls}`}>{spo2Tag.text}</span>
          </div>
          <div className="metric-value" dir="ltr">
            {formatMetricValue(displayedReading?.spo2Percent, '%')}
          </div>
          <p className="metric-hint">تقديري فقط ضمن المحاكاة حتى التحقق العتادي</p>
        </article>

        <article className="metric-card">
          <div className="metric-top">
            <span className="metric-label">كشف الأجسام (IR)</span>
            <span className={`pill ${objTag.cls}`}>{objTag.text}</span>
          </div>
          <div className="metric-value">
            {formatObjectDetected(displayedReading?.objectDetected)}
          </div>
          <p className="metric-hint">إشارة وجود جسم فقط (لا يوجد حساس مسافة)</p>
        </article>
      </div>

      {displayedReading ? (
        <footer className="reading-footer">
          <span>آخر تحديث: {formatUtcTimestamp(displayedReading.receivedAtUtc)}</span>
          <span>المصدر: {displayedReading.source === 'simulation' ? 'محاكاة (simulation)' : displayedReading.source}</span>
          <span dir="ltr">ID: {shortId(displayedReading.id)}</span>
        </footer>
      ) : null}
    </section>
  );
}
