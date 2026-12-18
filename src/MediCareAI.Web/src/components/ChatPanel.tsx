import { useState, type FormEvent } from 'react';
import type { ChatUiMessage, ExamSession } from '../types/api';
import { formatSessionStatus, formatUtcTimestamp, shortId } from '../utils/format';

interface ChatPanelProps {
  selectedSession: ExamSession | null;
  messages: ChatUiMessage[];
  aiAvailable: boolean;
  isSending: boolean;
  error: string | null;
  onSendMessage: (message: string) => Promise<boolean>;
}

const MAX_MESSAGE_LENGTH = 1000;
const MAX_NORMAL_TURNS = 20;

export function ChatPanel({
  selectedSession,
  messages,
  aiAvailable,
  isSending,
  error,
  onSendMessage,
}: ChatPanelProps) {
  const [draft, setDraft] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);

  const persistedUserTurns = messages.filter((m) => m.role === 'user' && m.persisted).length;
  const limitReached = persistedUserTurns >= MAX_NORMAL_TURNS;

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    const trimmed = draft.trim();
    if (!trimmed) {
      setLocalError('يرجى كتابة سؤالك بالعربية قبل الإرسال.');
      return;
    }
    if (trimmed.length > MAX_MESSAGE_LENGTH) {
      setLocalError(`الرسالة يجب ألا تتجاوز ${MAX_MESSAGE_LENGTH} حرفًا.`);
      return;
    }
    setLocalError(null);
    const ok = await onSendMessage(trimmed);
    if (ok) {
      setDraft('');
    }
  }

  return (
    <section className="card chat-card" aria-labelledby="chat-heading">
      <div className="card-header">
        <div>
          <h2 id="chat-heading">المساعد الصحي التوعوي (نصي — محاكاة)</h2>
          <p className="muted-text">
            {selectedSession
              ? `مرتبط بالجلسة ${shortId(selectedSession.id)} (${formatSessionStatus(selectedSession.status)}) • الجهاز ${selectedSession.deviceId}`
              : 'ابدأ أو اختر جلسة فحص للتحدث مع المساعد حول قراءاتها التجريبية.'}
          </p>
        </div>

        <div className="chat-badges">
          <span className={`pill ${limitReached ? 'pill-warn' : 'pill-neutral'}`}>
            الحد العادي: {persistedUserTurns} / {MAX_NORMAL_TURNS}
          </span>
          <span className={`pill ${aiAvailable ? 'pill-info' : 'pill-warn'}`}>
            {aiAvailable ? 'Fake Provider محلي' : 'المزود غير متاح (الطوارئ تعمل)'}
          </span>
        </div>
      </div>

      {!aiAvailable ? (
        <div className="alert alert-warn" role="status">
          مزود الذكاء الاصطناعي غير متاح حاليًا؛ تبقى القراءات المحلية وإرشادات الطوارئ الحتمية
          متاحة.
        </div>
      ) : null}

      {limitReached ? (
        <div className="alert alert-warn" role="status">
          تم بلوغ حد المحادثة العادية لهذه الجلسة ({MAX_NORMAL_TURNS} رسالة). تبقى إرشادات الطوارئ
          متاحة عند ذكر أعراض طارئة، دون حفظ إضافي في السجل.
        </div>
      ) : null}

      {error ? (
        <div className="alert alert-danger" role="alert">
          {error}
        </div>
      ) : null}

      {localError ? (
        <div className="alert alert-warn" role="alert">
          {localError}
        </div>
      ) : null}

      <div className="chat-thread" aria-live="polite" aria-label="سجل المحادثة">
        {!selectedSession ? (
          <div className="empty-state">
            لا توجد جلسة محددة للمحادثة. ابدأ جلسة فحص أولًا أو اختر جلسة من السجل.
          </div>
        ) : messages.length === 0 ? (
          <div className="empty-state">
            اسأل المساعد بالعربية لشرح القراءات التجريبية لهذه الجلسة (مثلاً: «اشرح لي القراءات
            الحالية»).
          </div>
        ) : (
          messages.map((msg) => {
            const isUser = msg.role === 'user';
            const isTransientEmergency = msg.isEmergency && !msg.persisted;
            return (
              <article
                key={msg.id}
                className={`chat-bubble ${
                  isUser
                    ? 'chat-bubble-user'
                    : msg.isEmergency
                      ? 'chat-bubble-emergency'
                      : 'chat-bubble-assistant'
                }`}
              >
                <div className="chat-meta">
                  <strong>
                    {isUser
                      ? 'أنت'
                      : msg.isEmergency
                        ? 'إرشاد طوارئ حتمي'
                        : 'المساعد التوعوي (محاكاة)'}
                  </strong>
                  <div className="chat-meta-tags">
                    {isTransientEmergency ? (
                      <span className="pill pill-danger">
                        رد طوارئ غير محفوظ (تم بلوغ حد 20 رسالة)
                      </span>
                    ) : null}
                    {!isUser && msg.isEmergency && msg.persisted ? (
                      <span className="pill pill-danger">تنبيه طوارئ فوري</span>
                    ) : null}
                    {!isUser && !msg.isEmergency ? (
                      <span className="pill pill-info">{msg.provider}</span>
                    ) : null}
                    <span className="chat-time">{formatUtcTimestamp(msg.createdAtUtc)}</span>
                  </div>
                </div>
                <p className="chat-content">{msg.content}</p>
                {isTransientEmergency ? (
                  <p className="transient-note">
                    ملاحظة: عُرض هذا التوجيه الفوري للسلامة دون استدعاء مزود AI ودون إضافته إلى
                    سجل الجلسة المحفوظ لبلوغ الحد الأقصى، ولن يظهر بعد إعادة تحميل الصفحة.
                  </p>
                ) : null}
              </article>
            );
          })
        )}
      </div>

      <form className="chat-form" onSubmit={handleSubmit} noValidate>
        <label className="sr-only" htmlFor="assistant-message-input">
          رسالتك إلى المساعد الصحي
        </label>
        <textarea
          id="assistant-message-input"
          rows={2}
          placeholder={
            selectedSession
              ? 'اكتب سؤالك بالعربية حول القراءات التجريبية...'
              : 'اختر جلسة فحص أولًا...'
          }
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          disabled={!selectedSession || isSending}
          maxLength={MAX_MESSAGE_LENGTH}
        />
        <div className="chat-form-footer">
          <span className="muted-text">
            {draft.trim().length} / {MAX_MESSAGE_LENGTH} حرف • المحادثة الصوتية مؤجلة للمرحلة P08
          </span>
          <button
            type="submit"
            className="btn btn-primary"
            disabled={!selectedSession || isSending}
          >
            {isSending ? 'جارٍ الإرسال...' : 'إرسال السؤال'}
          </button>
        </div>
      </form>
    </section>
  );
}
