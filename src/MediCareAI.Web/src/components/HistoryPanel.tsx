import { useState } from 'react';
import type { ExamDetails, ExamSession, Reading } from '../types/api';
import {
  formatMetricValue,
  formatObjectDetected,
  formatSessionStatus,
  formatUtcTimestamp,
  shortId,
} from '../utils/format';

interface HistoryPanelProps {
  sessions: ExamSession[];
  selectedSessionId: string | null;
  selectedSessionDetails: ExamDetails | null;
  deviceReadingsHistory: Reading[];
  selectedDeviceId: string | null;
  onSelectSession: (sessionId: string) => void;
}

export function HistoryPanel({
  sessions,
  selectedSessionId,
  selectedSessionDetails,
  deviceReadingsHistory,
  selectedDeviceId,
  onSelectSession,
}: HistoryPanelProps) {
  const [view, setView] = useState<'session' | 'device'>('session');
  const activeReadings =
    view === 'session' ? (selectedSessionDetails?.readings ?? []) : deviceReadingsHistory;

  return (
    <section className="card" aria-labelledby="history-heading">
      <div className="card-header">
        <div>
          <h2 id="history-heading">سجل الجلسات والقياسات</h2>
          <p className="muted-text">
            أرشيف جلسات الفحص مستقل عن آخر 100 قراءة عامة للجهاز.
          </p>
        </div>

        <div className="segmented" role="tablist" aria-label="نوع السجل">
          <button
            type="button"
            role="tab"
            aria-selected={view === 'session'}
            className={`seg-btn ${view === 'session' ? 'seg-btn-active' : ''}`}
            onClick={() => setView('session')}
          >
            قراءات الجلسة المحددة ({selectedSessionDetails?.readings.length ?? 0})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={view === 'device'}
            className={`seg-btn ${view === 'device' ? 'seg-btn-active' : ''}`}
            onClick={() => setView('device')}
          >
            سجل الجهاز العام ({deviceReadingsHistory.length})
          </button>
        </div>
      </div>

      <div className="history-layout">
        <div className="sessions-column">
          <h3>جلسات الفحص ({sessions.length})</h3>
          {sessions.length === 0 ? (
            <div className="empty-state">
              {selectedDeviceId
                ? 'لا توجد جلسات مسجلة لهذا الجهاز.'
                : 'اختر جهازًا لعرض جلساته.'}
            </div>
          ) : (
            <ul className="session-list">
              {sessions.map((session) => {
                const isSelected = session.id === selectedSessionId;
                return (
                  <li key={session.id}>
                    <button
                      type="button"
                      className={`session-item-btn ${isSelected ? 'session-item-selected' : ''}`}
                      onClick={() => onSelectSession(session.id)}
                      aria-pressed={isSelected}
                    >
                      <div className="session-item-top">
                        <span className="mono" dir="ltr">
                          {shortId(session.id)}
                        </span>
                        <span
                          className={`pill ${
                            session.status === 'active'
                              ? 'pill-ok'
                              : session.status === 'completed'
                                ? 'pill-info'
                                : 'pill-neutral'
                          }`}
                        >
                          {formatSessionStatus(session.status)}
                        </span>
                      </div>
                      <div className="session-item-dates">
                        <span>البدء: {formatUtcTimestamp(session.startedAtUtc)}</span>
                        {session.endedAtUtc ? (
                          <span>النهاية: {formatUtcTimestamp(session.endedAtUtc)}</span>
                        ) : null}
                      </div>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        <div className="readings-column">
          <h3>
            {view === 'session'
              ? selectedSessionDetails
                ? `قراءات الجلسة ${shortId(selectedSessionDetails.session.id)}`
                : 'اختر جلسة لعرض قراءاتها'
              : `السجل العام للجهاز ${selectedDeviceId ?? ''}`}
          </h3>

          {activeReadings.length === 0 ? (
            <div className="empty-state">لا توجد قراءات في هذا السجل.</div>
          ) : (
            <div className="table-wrap">
              <table className="readings-table">
                <thead>
                  <tr>
                    <th>الوقت</th>
                    <th>الحرارة</th>
                    <th>النبض</th>
                    <th>الأكسجين</th>
                    <th>الأجسام</th>
                    <th>المصدر</th>
                  </tr>
                </thead>
                <tbody>
                  {activeReadings.map((reading) => (
                    <tr key={reading.id}>
                      <td>{formatUtcTimestamp(reading.receivedAtUtc)}</td>
                      <td dir="ltr">{formatMetricValue(reading.temperatureC, '°C', 1)}</td>
                      <td>{formatMetricValue(reading.heartRateBpm, 'نبضة/د')}</td>
                      <td dir="ltr">{formatMetricValue(reading.spo2Percent, '%')}</td>
                      <td>{formatObjectDetected(reading.objectDetected)}</td>
                      <td>
                        <span className="pill pill-info">{reading.source}</span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
