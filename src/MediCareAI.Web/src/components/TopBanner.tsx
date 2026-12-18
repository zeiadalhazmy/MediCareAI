import type { CapabilitiesResponse, HealthResponse, RealtimeStatus } from '../types/api';
import { formatRealtimeStatus } from '../utils/format';

interface TopBannerProps {
  health: HealthResponse | null;
  capabilities: CapabilitiesResponse | null;
  realtimeStatus: RealtimeStatus;
  realtimeDetail?: string;
  globalError: string | null;
  isSyncing: boolean;
  onResync: () => void;
  onReconnectRealtime: () => void;
}

export function TopBanner({
  health,
  capabilities,
  realtimeStatus,
  realtimeDetail,
  globalError,
  isSyncing,
  onResync,
  onReconnectRealtime,
}: TopBannerProps) {
  const serverReady = health?.status === 'ready';
  const aiAvailable = capabilities?.ai ?? false;

  return (
    <header className="top-header">
      <div className="simulation-strip" role="note" aria-label="تنبيه وضع المحاكاة">
        <span className="strip-tag">محاكاة تعليمية</span>
        <span>
          MediCareAI نموذج جامعي تعليمي — جميع القياسات والردود محاكاة تجريبية غير معايرة طبيًا ولا
          تُستخدم للتشخيص أو وصف الأدوية.
        </span>
      </div>

      <div className="header-main">
        <div className="brand-block">
          <h1>MediCareAI</h1>
          <p className="brand-subtitle">
            لوحة متابعة جلسات الفحص والقياسات اللحظية والمحادثة التوعوية
            {health?.version ? ` • الإصدار ${health.version}` : ''}
          </p>
        </div>

        <div className="status-group" aria-label="حالة الخدمات">
          <span className={`pill ${serverReady ? 'pill-ok' : 'pill-danger'}`}>
            الخادم: {serverReady ? 'جاهز (محاكاة)' : 'غير متصل'}
          </span>
          <span
            className={`pill ${
              realtimeStatus === 'connected'
                ? 'pill-ok'
                : realtimeStatus === 'disconnected'
                  ? 'pill-danger'
                  : 'pill-warn'
            }`}
          >
            {formatRealtimeStatus(realtimeStatus)}
          </span>
          <span className={`pill ${aiAvailable ? 'pill-info' : 'pill-warn'}`}>
            المساعد: {aiAvailable ? 'Fake محاكاة' : 'غير متاح'}
          </span>
          {capabilities ? (
            <span className={`pill ${capabilities.mqtt ? 'pill-info' : 'pill-neutral'}`}>
              MQTT: {capabilities.mqtt ? 'مفعل (محلي)' : 'معطل'}
            </span>
          ) : null}
        </div>

        <div className="header-actions">
          <button
            type="button"
            className="btn btn-secondary"
            onClick={onResync}
            disabled={isSyncing}
          >
            {isSyncing ? 'جارٍ المزامنة...' : 'مزامنة REST'}
          </button>
          {realtimeStatus === 'disconnected' ? (
            <button type="button" className="btn btn-primary" onClick={onReconnectRealtime}>
              إعادة وصل البث
            </button>
          ) : null}
        </div>
      </div>

      {globalError ? (
        <div className="alert alert-danger" role="alert">
          <strong>تعذر الاتصال أو المصادقة:</strong> {globalError}
        </div>
      ) : null}

      {realtimeStatus === 'reconnecting' || realtimeStatus === 'disconnected' ? (
        <div className="alert alert-warn" role="status">
          <strong>تنبيه البث اللحظي:</strong>{' '}
          {realtimeStatus === 'reconnecting'
            ? 'انقطع اتصال SignalR وجارٍت إعادة المحاولة تلقائيًا. ستتم إعادة المزامنة عبر REST عند العودة.'
            : 'اتصال SignalR منقطع حاليًا. تبقى البيانات المحلية متاحة عبر مزامنة REST.'}
          {realtimeDetail ? ` (${realtimeDetail})` : ''}
        </div>
      ) : null}
    </header>
  );
}
