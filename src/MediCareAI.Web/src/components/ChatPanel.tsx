import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import type { AssistantChatResponse, ChatUiMessage, ExamSession } from '../types/api';
import { formatSessionStatus, formatUtcTimestamp, shortId } from '../utils/format';
import type { VoiceAdapter } from '../voice/voiceAdapter';

interface ChatPanelProps {
  selectedSession: ExamSession | null;
  messages: ChatUiMessage[];
  aiAvailable: boolean;
  isSending: boolean;
  error: string | null;
  voiceAdapter: VoiceAdapter;
  activeSection: string;
  onSendMessage: (
    sessionId: string,
    deviceId: string,
    message: string,
  ) => Promise<AssistantChatResponse | null>;
}

interface ActiveSttOp {
  opId: number;
  sessionId: string;
  baseDraft: string;
}

interface ActiveTtsOp {
  opId: number;
  sessionId: string;
  messageId: string;
}

const MAX_MESSAGE_LENGTH = 1000;
const MAX_NORMAL_TURNS = 20;

export function ChatPanel({
  selectedSession,
  messages,
  aiAvailable,
  isSending,
  error,
  voiceAdapter,
  activeSection,
  onSendMessage,
}: ChatPanelProps) {
  const [draftsBySession, setDraftsBySession] = useState<Record<string, string>>({});
  const [localError, setLocalError] = useState<string | null>(null);
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const [isListening, setIsListening] = useState(false);
  const [speakingMessageId, setSpeakingMessageId] = useState<string | null>(null);
  const [autoSpeakReplies, setAutoSpeakReplies] = useState(false);

  const sessionId = selectedSession?.id ?? null;
  const draft = sessionId ? (draftsBySession[sessionId] ?? '') : '';

  const currentSessionIdRef = useRef<string | null>(sessionId);
  currentSessionIdRef.current = sessionId;

  const sttSeqRef = useRef(0);
  const ttsSeqRef = useRef(0);
  const activeSttOpRef = useRef<ActiveSttOp | null>(null);
  const activeTtsOpRef = useRef<ActiveTtsOp | null>(null);
  const prevSectionRef = useRef(activeSection);

  const voiceCaps = voiceAdapter.getCapabilities();
  const persistedUserTurns = messages.filter((m) => m.role === 'user' && m.persisted).length;
  const limitReached = persistedUserTurns >= MAX_NORMAL_TURNS;

  const setSessionDraft = useCallback((sid: string, value: string) => {
    setDraftsBySession((prev) => ({ ...prev, [sid]: value }));
  }, []);

  const cancelListeningOps = useCallback(
    (restoreBaseDraft: boolean) => {
      const currentOp = activeSttOpRef.current;
      sttSeqRef.current += 1;
      activeSttOpRef.current = null;
      voiceAdapter.cancelListening();
      setIsListening(false);
      if (restoreBaseDraft && currentOp) {
        setSessionDraft(currentOp.sessionId, currentOp.baseDraft);
      }
    },
    [voiceAdapter, setSessionDraft],
  );

  const stopTtsOps = useCallback(() => {
    ttsSeqRef.current += 1;
    activeTtsOpRef.current = null;
    voiceAdapter.stopSpeaking();
    setSpeakingMessageId(null);
  }, [voiceAdapter]);

  // Isolate STT, TTS, and transient UI errors per session.
  useEffect(() => {
    cancelListeningOps(false);
    stopTtsOps();
    setLocalError(null);
    setVoiceError(null);
  }, [sessionId, cancelListeningOps, stopTtsOps]);

  // Stop active recording when leaving the chat view (e.g. mobile section switch).
  useEffect(() => {
    const prev = prevSectionRef.current;
    prevSectionRef.current = activeSection;
    if (prev !== activeSection && activeSection !== 'chat' && activeSttOpRef.current) {
      cancelListeningOps(false);
    }
  }, [activeSection, cancelListeningOps]);

  // Stop active recording when browser tab or phone screen becomes hidden.
  useEffect(() => {
    function handleVisibilityChange() {
      if (document.hidden && activeSttOpRef.current) {
        cancelListeningOps(false);
      }
    }
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [cancelListeningOps]);

  // Clean up on unmount.
  useEffect(() => {
    return () => {
      sttSeqRef.current += 1;
      ttsSeqRef.current += 1;
      activeSttOpRef.current = null;
      activeTtsOpRef.current = null;
      voiceAdapter.cancelListening();
      voiceAdapter.stopSpeaking();
    };
  }, [voiceAdapter]);

  function speakMessage(targetSessionId: string, messageId: string, text: string): void {
    if (currentSessionIdRef.current !== targetSessionId) return;
    setVoiceError(null);

    // Prevent overlap: cancel microphone listening before starting speech output.
    if (activeSttOpRef.current || isListening) {
      cancelListeningOps(false);
    }

    if (speakingMessageId === messageId) {
      stopTtsOps();
      return;
    }

    const opId = ++ttsSeqRef.current;
    activeTtsOpRef.current = { opId, sessionId: targetSessionId, messageId };
    setSpeakingMessageId(messageId);

    voiceAdapter.speak(
      text,
      {
        onStart: () => {
          if (
            activeTtsOpRef.current?.opId !== opId ||
            currentSessionIdRef.current !== targetSessionId
          ) {
            return;
          }
          setSpeakingMessageId(messageId);
        },
        onEnd: () => {
          if (activeTtsOpRef.current?.opId !== opId) return;
          activeTtsOpRef.current = null;
          setSpeakingMessageId((current) => (current === messageId ? null : current));
        },
        onError: (err) => {
          if (activeTtsOpRef.current?.opId !== opId) return;
          activeTtsOpRef.current = null;
          setSpeakingMessageId((current) => (current === messageId ? null : current));
          if (currentSessionIdRef.current === targetSessionId) {
            setVoiceError(err.message);
          }
        },
      },
      'ar-SA',
    );
  }

  function handleStartPushToTalk(): void {
    if (!selectedSession || isSending) return;
    const targetSessionId = selectedSession.id;
    setVoiceError(null);
    setLocalError(null);

    // Prevent overlap: stop any active speech output before opening microphone.
    stopTtsOps();

    const opId = ++sttSeqRef.current;
    const baseDraft = draft.trim();
    activeSttOpRef.current = { opId, sessionId: targetSessionId, baseDraft };
    setIsListening(true);

    voiceAdapter.startListening(
      {
        onStart: () => {
          if (
            activeSttOpRef.current?.opId !== opId ||
            currentSessionIdRef.current !== targetSessionId
          ) {
            return;
          }
          setIsListening(true);
        },
        onResult: (transcript) => {
          if (
            activeSttOpRef.current?.opId !== opId ||
            currentSessionIdRef.current !== targetSessionId
          ) {
            return;
          }
          const prefix = activeSttOpRef.current.baseDraft;
          const combined = prefix ? `${prefix} ${transcript}` : transcript;
          setSessionDraft(targetSessionId, combined.slice(0, MAX_MESSAGE_LENGTH));
        },
        onEnd: () => {
          if (activeSttOpRef.current?.opId !== opId) return;
          activeSttOpRef.current = null;
          setIsListening(false);
        },
        onError: (err) => {
          if (activeSttOpRef.current?.opId !== opId) return;
          activeSttOpRef.current = null;
          setIsListening(false);
          if (err.code !== 'aborted' && currentSessionIdRef.current === targetSessionId) {
            setVoiceError(err.message);
          }
        },
      },
      'ar-SA',
    );
  }

  function handleFinishListening(): void {
    sttSeqRef.current += 1;
    activeSttOpRef.current = null;
    voiceAdapter.stopListening();
    setIsListening(false);
  }

  function handleCancelListening(): void {
    cancelListeningOps(true);
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (!selectedSession) return;
    const targetSessionId = selectedSession.id;
    const targetDeviceId = selectedSession.deviceId;

    if (activeSttOpRef.current || isListening) {
      handleFinishListening();
    }

    const trimmed = draft.trim();
    if (!trimmed) {
      setLocalError('يرجى كتابة سؤالك بالعربية أو تسجيله بالصوت قبل الإرسال.');
      return;
    }
    if (trimmed.length > MAX_MESSAGE_LENGTH) {
      setLocalError(`الرسالة يجب ألا تتجاوز ${MAX_MESSAGE_LENGTH} حرفًا.`);
      return;
    }
    setLocalError(null);
    const response = await onSendMessage(targetSessionId, targetDeviceId, trimmed);
    if (response) {
      // Clear only the originating session's draft, never another session's text.
      setSessionDraft(targetSessionId, '');
      // Auto-speak only if user is still viewing the same session and tab is visible.
      if (
        autoSpeakReplies &&
        voiceCaps.ttsSupported &&
        currentSessionIdRef.current === targetSessionId &&
        !document.hidden
      ) {
        speakMessage(targetSessionId, response.replyId, response.reply);
      }
    }
  }

  return (
    <section className="card chat-card" aria-labelledby="chat-heading">
      <div className="card-header">
        <div>
          <h2 id="chat-heading">المساعد الصحي التوعوي (نصي وصوتي — محاكاة)</h2>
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
          {speakingMessageId !== null ? (
            <button type="button" className="btn btn-outline-danger btn-sm" onClick={stopTtsOps}>
              إيقاف الصوت
            </button>
          ) : null}
        </div>
      </div>

      <div className="voice-toolbar" aria-label="إعدادات الصوت">
        <span className={`pill ${voiceCaps.sttSupported ? 'pill-ok' : 'pill-neutral'}`}>
          إدخال صوتي (STT): {voiceCaps.sttSupported ? 'مدعوم (Push-to-talk)' : 'غير مدعوم في هذا المتصفح'}
        </span>
        <span className={`pill ${voiceCaps.ttsSupported ? 'pill-ok' : 'pill-neutral'}`}>
          نطق الرد (TTS): {voiceCaps.ttsSupported ? 'مدعوم' : 'غير مدعوم في هذا المتصفح'}
        </span>
        {voiceCaps.ttsSupported ? (
          <label className="voice-toggle">
            <input
              type="checkbox"
              checked={autoSpeakReplies}
              onChange={(e) => setAutoSpeakReplies(e.target.checked)}
            />
            <span>قراءة الرد تلقائيًا</span>
          </label>
        ) : null}
      </div>

      <p className="muted-text">
        حدود الخصوصية ودعم المتصفح: لا يبدأ MediCareAI التسجيل تلقائيًا ولا يحفظ الصوت أو يرفعه
        لخادمه أو لمزود مدفوع، لكن قد يعالج المتصفح الكلام عبر خدمة Web Speech الخاصة به، كما يختلف
        دعم العربية وجودة النطق حسب المتصفح ونظام التشغيل.
      </p>

      {!voiceCaps.sttSupported || !voiceCaps.ttsSupported ? (
        <div className="alert alert-info" role="status">
          بعض ميزات الصوت غير مدعومة في هذا المتصفح؛ يبقى الإدخال والقراءة النصية متاحين بالكامل.
        </div>
      ) : null}

      {voiceCaps.ttsSupported && !voiceCaps.hasArabicVoice ? (
        <p className="muted-text">
          ملاحظة: قد يعتمد نطق العربية على الأصوات المثبتة في نظام التشغيل أو المتصفح.
        </p>
      ) : null}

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

      {isListening ? (
        <div className="alert alert-listening" role="status" aria-live="assertive">
          <div className="alert-row">
            <div>
              <strong>جارٍ الاستماع للميكروفون (عربي)...</strong>
              <p className="muted-text">
                تحدث بوضوح. سيظهر النص داخل مربع الرسالة لتراجعه وتعدّله قبل الإرسال (لا يُحفظ الصوت
                تلقائيًا).
              </p>
            </div>
            <div className="confirm-inline">
              <button type="button" className="btn btn-primary btn-sm" onClick={handleFinishListening}>
                إنهاء التسجيل
              </button>
              <button type="button" className="btn btn-secondary btn-sm" onClick={handleCancelListening}>
                إلغاء التسجيل
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {voiceError ? (
        <div className="alert alert-warn" role="alert">
          <div className="alert-row">
            <span>
              <strong>تنبيه الصوت:</strong> {voiceError}
            </span>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => setVoiceError(null)}
            >
              إغلاق
            </button>
          </div>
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
            اكتب سؤالك بالعربية أو اضغط «تحدث بالعربية» لشرح القراءات التجريبية لهذه الجلسة.
          </div>
        ) : (
          messages.map((msg) => {
            const isUser = msg.role === 'user';
            const isTransientEmergency = msg.isEmergency && !msg.persisted;
            const isSpeakingThis = speakingMessageId === msg.id;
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
                    {!isUser ? (
                      <button
                        type="button"
                        className={`btn btn-sm ${isSpeakingThis ? 'btn-danger' : 'btn-secondary'}`}
                        onClick={() =>
                          selectedSession && speakMessage(selectedSession.id, msg.id, msg.content)
                        }
                        disabled={!voiceCaps.ttsSupported}
                        aria-label={isSpeakingThis ? 'إيقاف قراءة هذا الرد' : 'تشغيل صوت هذا الرد'}
                      >
                        {isSpeakingThis ? 'إيقاف الصوت' : 'تشغيل الصوت'}
                      </button>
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
              ? 'اكتب سؤالك بالعربية أو استخدم زر «تحدث بالعربية» ثم راجع النص قبل الإرسال...'
              : 'اختر جلسة فحص أولًا...'
          }
          value={draft}
          onChange={(e) => {
            if (sessionId) setSessionDraft(sessionId, e.target.value);
          }}
          disabled={!selectedSession || isSending}
          maxLength={MAX_MESSAGE_LENGTH}
        />
        <div className="chat-form-footer">
          <span className="muted-text">
            {draft.trim().length} / {MAX_MESSAGE_LENGTH} حرف • يوقف التسجيل تلقائيًا عند تبديل
            الجلسة أو مغادرة المحادثة
          </span>
          <div className="chat-form-actions">
            <button
              type="button"
              className={`btn ${isListening ? 'btn-danger' : 'btn-secondary'}`}
              onClick={isListening ? handleFinishListening : handleStartPushToTalk}
              disabled={!selectedSession || isSending || !voiceCaps.sttSupported}
            >
              {isListening ? 'إيقاف الميكروفون' : 'تحدث بالعربية'}
            </button>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={!selectedSession || isSending}
            >
              {isSending ? 'جارٍ الإرسال...' : 'إرسال السؤال'}
            </button>
          </div>
        </div>
      </form>
    </section>
  );
}
