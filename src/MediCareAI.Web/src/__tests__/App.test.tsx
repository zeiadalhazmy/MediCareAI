import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import type { MediCareApiClient } from '../api/client';
import type { RealtimeHandlers, SimulationRealtimeClient } from '../realtime/simulationHub';
import type { AssistantChatResponse, ExamDetails, ExamSession, Reading } from '../types/api';
import type { SttCallbacks, TtsCallbacks, VoiceAdapter, VoiceCapabilities } from '../voice/voiceAdapter';

function buildVoiceMock(caps: VoiceCapabilities = { sttSupported: true, ttsSupported: true, hasArabicVoice: true }) {
  let sttCallbacks: SttCallbacks | null = null;
  let ttsCallbacks: TtsCallbacks | null = null;
  const callLog: string[] = [];

  const adapter: VoiceAdapter = {
    getCapabilities: () => caps,
    startListening: vi.fn((cb: SttCallbacks) => {
      callLog.push('startListening');
      sttCallbacks = cb;
      cb.onStart?.();
    }),
    stopListening: vi.fn(() => {
      callLog.push('stopListening');
      sttCallbacks?.onEnd?.();
      sttCallbacks = null;
    }),
    cancelListening: vi.fn(() => {
      callLog.push('cancelListening');
      sttCallbacks = null;
    }),
    speak: vi.fn((_text: string, cb: TtsCallbacks) => {
      callLog.push('speak');
      ttsCallbacks = cb;
      cb.onStart?.();
    }),
    stopSpeaking: vi.fn(() => {
      callLog.push('stopSpeaking');
      ttsCallbacks?.onEnd?.();
      ttsCallbacks = null;
    }),
    dispose: vi.fn(() => {
      callLog.push('dispose');
      sttCallbacks = null;
      ttsCallbacks = null;
    }),
  };

  return {
    adapter,
    callLog,
    getSttCallbacks: () => sttCallbacks,
    getTtsCallbacks: () => ttsCallbacks,
  };
}

function buildMocks() {
  let handlers: RealtimeHandlers | null = null;
  const activeSession: ExamSession = {
    id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    deviceId: 'esp32-demo',
    status: 'active',
    startedAtUtc: new Date().toISOString(),
    endedAtUtc: null,
    source: 'simulation',
  };
  const details: ExamDetails = {
    session: activeSession,
    readings: [],
  };

  const api: MediCareApiClient = {
    getHealth: vi.fn().mockResolvedValue({
      status: 'ready',
      mode: 'simulation',
      version: '0.9.0',
      networkMode: 'loopback',
    }),
    getCapabilities: vi.fn().mockResolvedValue({
      mode: 'simulation',
      networkMode: 'loopback',
      httpsRequired: false,
      webAuth: true,
      realPatientData: false,
      mqtt: true,
      mqttTls: false,
      mqttMode: 'local-simulation-ingress',
      persistence: true,
      deviceAuthentication: true,
      examSessions: true,
      realtime: true,
      ai: true,
      aiMode: 'fake-simulation',
      voice: false,
      voiceMode: 'browser-client-optional',
      measurements: ['temperatureC', 'heartRateBpm', 'spo2Percent'],
    }),
    getCurrentAuth: vi.fn().mockResolvedValue({
      authenticated: true,
      username: 'admin-key',
      role: 'admin',
      authMethod: 'admin-key',
    }),
    login: vi.fn().mockResolvedValue({
      authenticated: true,
      username: 'operator',
      role: 'user',
      authMethod: 'cookie',
    }),
    logout: vi.fn().mockResolvedValue(undefined),
    listDevices: vi.fn().mockResolvedValue([{ deviceId: 'esp32-demo', active: true }]),
    registerDevice: vi.fn().mockResolvedValue({ deviceId: 'esp32-new', deviceKey: 'ONE_TIME_SECRET' }),
    revokeDevice: vi.fn().mockResolvedValue(undefined),
    getLatestReading: vi.fn().mockResolvedValue(null),
    getReadingHistory: vi.fn().mockResolvedValue([]),
    listSessions: vi.fn().mockResolvedValue([activeSession]),
    getSessionDetails: vi.fn().mockResolvedValue(details),
    startSession: vi.fn().mockResolvedValue(activeSession),
    finishSession: vi.fn().mockResolvedValue({
      ...activeSession,
      status: 'completed',
      endedAtUtc: new Date().toISOString(),
    }),
    cancelSession: vi.fn().mockResolvedValue({
      ...activeSession,
      status: 'cancelled',
      endedAtUtc: new Date().toISOString(),
    }),
    getAssistantMessages: vi.fn().mockResolvedValue({
      sessionId: activeSession.id,
      deviceId: activeSession.deviceId,
      messages: [],
    }),
    sendAssistantChat: vi.fn(),
  };

  const realtime: SimulationRealtimeClient = {
    start: vi.fn(async (h: RealtimeHandlers) => {
      handlers = h;
      h.onStatusChange('connected');
    }),
    stop: vi.fn(async () => undefined),
  };

  return {
    api,
    realtime,
    activeSession,
    getHandlers: () => handlers!,
  };
}

describe('App integration', () => {
  it('renders simulation disclaimer, handles realtime readings with missing/unreliable badges, and isolates devices', async () => {
    const { api, realtime, activeSession, getHandlers } = buildMocks();
    render(<App apiClient={api} realtimeClient={realtime} />);

    expect(await screen.findByText(/نموذج جامعي تعليمي/i)).toBeInTheDocument();
    expect(await screen.findByText('متصل لحظيًا (SignalR)')).toBeInTheDocument();
    expect(screen.getByText(/الإصدار 0\.9\.0/)).toBeInTheDocument();

    // Reading from another device must be ignored so device readings never mix.
    const foreignReading: Reading = {
      id: '99999999-9999-9999-9999-999999999999',
      deviceId: 'other-device',
      receivedAtUtc: new Date().toISOString(),
      temperatureC: 39.9,
      heartRateBpm: 140,
      spo2Percent: 90,
      objectDetected: true,
      source: 'simulation',
      sessionId: activeSession.id,
    };
    act(() => {
      getHandlers().onReadingReceived(foreignReading);
    });
    expect(screen.queryByText('39.9 °C')).not.toBeInTheDocument();

    // Valid device reading with 0 bpm (unreliable artifact) and missing SpO2 (null -> غير متاح).
    const liveReading: Reading = {
      id: '33333333-3333-3333-3333-333333333333',
      deviceId: 'esp32-demo',
      receivedAtUtc: new Date().toISOString(),
      temperatureC: 36.8,
      heartRateBpm: 0,
      spo2Percent: null,
      objectDetected: true,
      source: 'simulation',
      sessionId: activeSession.id,
    };
    act(() => {
      getHandlers().onReadingReceived(liveReading);
    });

    expect(screen.getAllByText('36.8 °C').length).toBeGreaterThan(0);
    expect(screen.getByText('0 نبضة/دقيقة')).toBeInTheDocument();
    expect(screen.getAllByText('غير متاح').length).toBeGreaterThan(0);
    expect(screen.getByText(/تنبيه موثوقية القياس/)).toBeInTheDocument();
  });

  it('clearly distinguishes non-persisted emergency replies when session limit is reached', async () => {
    const user = userEvent.setup();
    const { api, realtime, activeSession } = buildMocks();

    const emergencyResp: AssistantChatResponse = {
      replyId: '44444444-4444-4444-4444-444444444444',
      sessionId: activeSession.id,
      deviceId: activeSession.deviceId,
      language: 'ar',
      reply: 'تنبيه سلامة فوري: اتصل فورًا بخدمات الطوارئ المحلية.',
      provider: 'policy',
      providerStatus: 'emergency_override',
      simulation: true,
      createdAtUtc: new Date().toISOString(),
      contextSummary: {
        sessionStatus: 'active',
        readingCount: 0,
        latestReadingId: null,
        latestReadingAtUtc: null,
        reliability: 'none',
        isStale: false,
        missingFields: ['temperatureC', 'heartRateBpm', 'spo2Percent', 'objectDetected'],
        unreliableFields: [],
      },
      safetyFlags: [
        'educational_simulation_only',
        'emergency_escalation',
        'not_persisted_storage_limit',
      ],
      persisted: false,
    };
    vi.mocked(api.sendAssistantChat).mockResolvedValue(emergencyResp);

    render(<App apiClient={api} realtimeClient={realtime} />);
    await screen.findByText(/نموذج جامعي تعليمي/);

    const textarea = screen.getByLabelText('رسالتك إلى المساعد الصحي');
    await user.type(textarea, 'أشعر بألم شديد في الصدر');
    await user.click(screen.getByRole('button', { name: 'إرسال السؤال' }));

    expect(
      await screen.findByText('رد طوارئ غير محفوظ (تم بلوغ حد 20 رسالة)'),
    ).toBeInTheDocument();
    expect(screen.getByText(/ولن يظهر بعد إعادة تحميل الصفحة/)).toBeInTheDocument();
    expect(screen.getByText(/اتصل فورًا بخدمات الطوارئ المحلية/)).toBeInTheDocument();
  });

  it('shows disconnect alert and triggers REST resynchronization upon reconnect', async () => {
    const { api, realtime, getHandlers } = buildMocks();
    render(<App apiClient={api} realtimeClient={realtime} />);
    await screen.findByText('متصل لحظيًا (SignalR)');

    const initialHealthCalls = vi.mocked(api.getHealth).mock.calls.length;

    act(() => {
      getHandlers().onStatusChange('reconnecting', 'socket dropped');
    });
    expect(screen.getByText(/انقطع اتصال SignalR/)).toBeInTheDocument();

    act(() => {
      getHandlers().onStatusChange('connected');
      getHandlers().onReconnected();
    });

    await waitFor(() => {
      expect(vi.mocked(api.getHealth).mock.calls.length).toBeGreaterThan(initialHealthCalls);
    });
  });

  it('displays one-time device key after registration and hides it on dismiss', async () => {
    const user = userEvent.setup();
    const { api, realtime } = buildMocks();
    render(<App apiClient={api} realtimeClient={realtime} />);
    await screen.findByText('esp32-demo');

    const input = screen.getByLabelText('معرف جهاز المحاكاة الجديد');
    await user.type(input, 'esp32-new');
    await user.click(screen.getByRole('button', { name: 'تسجيل جهاز محاكاة' }));

    expect(await screen.findByText('ONE_TIME_SECRET')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'إخفاء المفتاح' }));
    expect(screen.queryByText('ONE_TIME_SECRET')).not.toBeInTheDocument();
  });

  it('supports Push-to-talk Arabic STT, editing before send, TTS play/stop, and anti-overlap', async () => {
    const user = userEvent.setup();
    const { api, realtime, activeSession } = buildMocks();
    const voiceMock = buildVoiceMock();

    vi.mocked(api.getAssistantMessages).mockResolvedValue({
      sessionId: activeSession.id,
      deviceId: activeSession.deviceId,
      messages: [
        {
          id: 'm-user-1',
          role: 'user',
          content: 'سؤال سابق',
          provider: 'fake',
          createdAtUtc: new Date().toISOString(),
        },
        {
          id: 'm-asst-1',
          role: 'assistant',
          content: 'هذا رد توعوي تجريبي للقراءات.',
          provider: 'fake',
          createdAtUtc: new Date().toISOString(),
        },
      ],
    });

    vi.mocked(api.sendAssistantChat).mockResolvedValue({
      replyId: 'm-asst-2',
      sessionId: activeSession.id,
      deviceId: activeSession.deviceId,
      language: 'ar',
      reply: 'شرح محدث للحرارة التجريبية.',
      provider: 'fake',
      providerStatus: 'ready',
      simulation: true,
      createdAtUtc: new Date().toISOString(),
      contextSummary: {
        sessionStatus: 'active',
        readingCount: 0,
        latestReadingId: null,
        latestReadingAtUtc: null,
        reliability: 'none',
        isStale: false,
        missingFields: [],
        unreliableFields: [],
      },
      safetyFlags: ['educational_simulation_only'],
      persisted: true,
    });

    render(<App apiClient={api} realtimeClient={realtime} voiceAdapter={voiceMock.adapter} />);
    await screen.findByText('هذا رد توعوي تجريبي للقراءات.');

    // 1. Start TTS on existing assistant reply.
    await user.click(screen.getByRole('button', { name: 'تشغيل صوت هذا الرد' }));
    expect(voiceMock.adapter.speak).toHaveBeenCalledWith(
      'هذا رد توعوي تجريبي للقراءات.',
      expect.any(Object),
      'ar-SA',
    );

    // 2. Press Push-to-talk while TTS is speaking -> must stopSpeaking BEFORE startListening.
    voiceMock.callLog.length = 0;
    await user.click(screen.getByRole('button', { name: 'تحدث بالعربية' }));
    expect(voiceMock.callLog.slice(0, 2)).toEqual(['stopSpeaking', 'startListening']);
    expect(screen.getByText(/جارٍ الاستماع للميكروفون/)).toBeInTheDocument();

    // 3. Receive Arabic STT transcript -> placed in textarea, NOT auto-sent; user edits before sending.
    act(() => {
      voiceMock.getSttCallbacks()?.onResult('اشرح لي', true);
    });
    expect(api.sendAssistantChat).not.toHaveBeenCalled();

    // 4. Clicking Play TTS while listening -> must cancelListening BEFORE speak.
    voiceMock.callLog.length = 0;
    await user.click(screen.getByRole('button', { name: 'تشغيل صوت هذا الرد' }));
    expect(voiceMock.callLog.slice(0, 2)).toEqual(['cancelListening', 'speak']);
    await user.click(screen.getByRole('button', { name: 'إيقاف قراءة هذا الرد' }));

    // 5. User edits recognized text and submits.
    const textarea = screen.getByLabelText('رسالتك إلى المساعد الصحي');
    await user.type(textarea, ' الحرارة الآن');
    await user.click(screen.getByRole('button', { name: 'إرسال السؤال' }));

    await waitFor(() => {
      expect(api.sendAssistantChat).toHaveBeenCalledWith({
        sessionId: activeSession.id,
        deviceId: activeSession.deviceId,
        message: 'اشرح لي الحرارة الآن',
      });
    });
  });

  it('handles denied microphone permission and unsupported browsers while preserving text chat', async () => {
    const user = userEvent.setup();
    const { api, realtime } = buildMocks();
    const deniedVoice = buildVoiceMock();

    const { unmount } = render(
      <App apiClient={api} realtimeClient={realtime} voiceAdapter={deniedVoice.adapter} />,
    );
    await screen.findByText(/نموذج جامعي تعليمي/);

    await user.click(screen.getByRole('button', { name: 'تحدث بالعربية' }));
    act(() => {
      deniedVoice.getSttCallbacks()?.onError({
        code: 'permission-denied',
        message: 'تم رفض إذن الميكروفون. يمكنك متابعة الكتابة النصية.',
      });
    });
    expect(screen.getByText(/تم رفض إذن الميكروفون/)).toBeInTheDocument();
    expect(screen.getByLabelText('رسالتك إلى المساعد الصحي')).not.toBeDisabled();
    unmount();

    const unsupportedVoice = buildVoiceMock({
      sttSupported: false,
      ttsSupported: false,
      hasArabicVoice: false,
    });
    render(
      <App apiClient={api} realtimeClient={realtime} voiceAdapter={unsupportedVoice.adapter} />,
    );
    await screen.findByText(/بعض ميزات الصوت غير مدعومة في هذا المتصفح/);
    expect(screen.getByRole('button', { name: 'تحدث بالعربية' })).toBeDisabled();
    expect(screen.getByLabelText('رسالتك إلى المساعد الصحي')).not.toBeDisabled();
  });

  it('isolates STT/TTS/drafts across sessions and ignores late STT callbacks from prior session', async () => {
    const user = userEvent.setup();
    const { api, realtime, activeSession } = buildMocks();
    const secondSession: ExamSession = {
      id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
      deviceId: 'esp32-demo',
      status: 'completed',
      startedAtUtc: '2026-12-18T10:00:00Z',
      endedAtUtc: '2026-12-18T10:15:00Z',
      source: 'simulation',
    };
    const voiceMock = buildVoiceMock();

    vi.mocked(api.listSessions).mockResolvedValue([activeSession, secondSession]);
    vi.mocked(api.getSessionDetails).mockImplementation(async (sid) => ({
      session: sid === secondSession.id ? secondSession : activeSession,
      readings: [],
    }));
    vi.mocked(api.getAssistantMessages).mockImplementation(async (sid) => ({
      sessionId: sid,
      deviceId: 'esp32-demo',
      messages: [],
    }));

    render(<App apiClient={api} realtimeClient={realtime} voiceAdapter={voiceMock.adapter} />);
    await screen.findByText(/نموذج جامعي تعليمي/);

    // Start Push-to-talk in session A and capture its callbacks before switching.
    await user.click(screen.getByRole('button', { name: 'تحدث بالعربية' }));
    const staleSttCallbacks = voiceMock.getSttCallbacks()!;
    act(() => {
      staleSttCallbacks.onResult('نص الجلسة الأولى', true);
    });
    const textarea = screen.getByLabelText('رسالتك إلى المساعد الصحي') as HTMLTextAreaElement;
    expect(textarea.value).toBe('نص الجلسة الأولى');

    // Switch to session B -> must cancel listening, stop speaking, and isolate textarea.
    const sessionBButton = screen.getByRole('button', { name: /bbbbbbbb/ });
    await user.click(sessionBButton);

    await waitFor(() => {
      expect(textarea.value).toBe('');
    });
    expect(voiceMock.adapter.cancelListening).toHaveBeenCalled();
    expect(voiceMock.adapter.stopSpeaking).toHaveBeenCalled();

    // Late STT result and error from cancelled session A must NOT leak into session B.
    act(() => {
      staleSttCallbacks.onResult('تسرب متأخر من الجلسة الأولى', true);
      staleSttCallbacks.onError({ code: 'network', message: 'خطأ متأخر من الجلسة الأولى' });
    });
    expect(textarea.value).toBe('');
    expect(screen.queryByText(/خطأ متأخر من الجلسة الأولى/)).not.toBeInTheDocument();
  });

  it('prevents late async chat replies from leaking into another session or auto-speaking', async () => {
    const user = userEvent.setup();
    const { api, realtime, activeSession } = buildMocks();
    const secondSession: ExamSession = {
      id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
      deviceId: 'esp32-demo',
      status: 'completed',
      startedAtUtc: '2026-12-18T10:00:00Z',
      endedAtUtc: '2026-12-18T10:15:00Z',
      source: 'simulation',
    };
    const voiceMock = buildVoiceMock();

    const storedBySession: Record<string, { id: string; role: 'user' | 'assistant'; content: string; provider: string; createdAtUtc: string }[]> = {
      [activeSession.id]: [],
      [secondSession.id]: [],
    };

    vi.mocked(api.listSessions).mockResolvedValue([activeSession, secondSession]);
    vi.mocked(api.getSessionDetails).mockImplementation(async (sid) => ({
      session: sid === secondSession.id ? secondSession : activeSession,
      readings: [],
    }));
    vi.mocked(api.getAssistantMessages).mockImplementation(async (sid) => ({
      sessionId: sid,
      deviceId: 'esp32-demo',
      messages: storedBySession[sid] ?? [],
    }));

    let resolveChat!: (value: AssistantChatResponse) => void;
    vi.mocked(api.sendAssistantChat).mockImplementation(
      () =>
        new Promise<AssistantChatResponse>((resolve) => {
          resolveChat = resolve;
        }),
    );

    render(<App apiClient={api} realtimeClient={realtime} voiceAdapter={voiceMock.adapter} />);
    await screen.findByText(/نموذج جامعي تعليمي/);

    // Enable auto-speak to verify stale reply won't speak in session B.
    await user.click(screen.getByLabelText('قراءة الرد تلقائيًا'));

    const textarea = screen.getByLabelText('رسالتك إلى المساعد الصحي') as HTMLTextAreaElement;
    await user.type(textarea, 'سؤال الجلسة الأولى');
    await user.click(screen.getByRole('button', { name: 'إرسال السؤال' }));

    // Switch to session B BEFORE session A's chat request resolves, and type a draft in session B.
    await user.click(screen.getByRole('button', { name: /bbbbbbbb/ }));
    await waitFor(() => {
      expect(textarea.value).toBe('');
    });
    await user.type(textarea, 'مسودة الجلسة الثانية');

    // Now resolve session A's late response.
    const lateReply: AssistantChatResponse = {
      replyId: 'late-reply-a',
      sessionId: activeSession.id,
      deviceId: 'esp32-demo',
      language: 'ar',
      reply: 'رد متأخر يخص الجلسة الأولى فقط',
      provider: 'fake',
      providerStatus: 'ready',
      simulation: true,
      createdAtUtc: new Date().toISOString(),
      contextSummary: {
        sessionStatus: 'active',
        readingCount: 0,
        latestReadingId: null,
        latestReadingAtUtc: null,
        reliability: 'none',
        isStale: false,
        missingFields: [],
        unreliableFields: [],
      },
      safetyFlags: ['educational_simulation_only'],
      persisted: true,
    };
    storedBySession[activeSession.id] = [
      {
        id: 'u-a',
        role: 'user',
        content: 'سؤال الجلسة الأولى',
        provider: 'fake',
        createdAtUtc: lateReply.createdAtUtc,
      },
      {
        id: lateReply.replyId,
        role: 'assistant',
        content: lateReply.reply,
        provider: 'fake',
        createdAtUtc: lateReply.createdAtUtc,
      },
    ];

    await act(async () => {
      resolveChat(lateReply);
    });

    // Session B must NOT display session A's reply, must keep its own draft, and must NOT auto-speak.
    expect(screen.queryByText('رد متأخر يخص الجلسة الأولى فقط')).not.toBeInTheDocument();
    expect(textarea.value).toBe('مسودة الجلسة الثانية');
    expect(voiceMock.adapter.speak).not.toHaveBeenCalled();

    // Switching back to session A displays session A's stored reply cleanly.
    await user.click(screen.getByRole('button', { name: /aaaaaaaa/ }));
    expect(await screen.findByText('رد متأخر يخص الجلسة الأولى فقط')).toBeInTheDocument();
  });

  it('stops active microphone recording when leaving the chat view or hiding the tab', async () => {
    const user = userEvent.setup();
    const { api, realtime } = buildMocks();
    const voiceMock = buildVoiceMock();

    render(<App apiClient={api} realtimeClient={realtime} voiceAdapter={voiceMock.adapter} />);
    await screen.findByText(/نموذج جامعي تعليمي/);

    // Switch to mobile chat tab, start recording, then leave to devices tab.
    await user.click(screen.getByRole('button', { name: 'المحادثة' }));
    await user.click(screen.getByRole('button', { name: 'تحدث بالعربية' }));
    expect(screen.getByText(/جارٍ الاستماع للميكروفون/)).toBeInTheDocument();

    const cancelCountBeforeLeave = vi.mocked(voiceMock.adapter.cancelListening).mock.calls.length;
    await user.click(screen.getByRole('button', { name: 'الأجهزة' }));
    expect(vi.mocked(voiceMock.adapter.cancelListening).mock.calls.length).toBeGreaterThan(
      cancelCountBeforeLeave,
    );
    expect(screen.queryByText(/جارٍ الاستماع للميكروفون/)).not.toBeInTheDocument();
  });

  it('requires login when unauthenticated, enforces User role restrictions, and logs out cleanly', async () => {
    const user = userEvent.setup();
    const { api, realtime } = buildMocks();

    vi.mocked(api.getCurrentAuth).mockResolvedValueOnce(null);
    vi.mocked(api.getCurrentAuth).mockResolvedValue({
      authenticated: true,
      username: 'operator',
      role: 'user',
      authMethod: 'cookie',
    });

    render(<App apiClient={api} realtimeClient={realtime} />);

    // Unauthenticated view shows login panel and does not start SignalR or load devices.
    expect(await screen.findByText('تسجيل الدخول إلى واجهة MediCareAI')).toBeInTheDocument();
    expect(api.listDevices).not.toHaveBeenCalled();
    expect(realtime.start).not.toHaveBeenCalled();

    // Sign in as User (operator).
    await user.type(screen.getByLabelText('اسم المستخدم'), 'operator');
    await user.type(screen.getByLabelText('كلمة المرور'), 'StrongOperatorPass123!');
    await user.click(screen.getByRole('button', { name: 'تسجيل الدخول' }));

    expect(await screen.findByText('الدور: مستخدم (User)')).toBeInTheDocument();
    expect(
      screen.getByText(/تسجيل الأجهزة وإلغاء الوصول محصور بصلاحية المسؤول/),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'تسجيل جهاز محاكاة' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'إلغاء الوصول' })).not.toBeInTheDocument();

    // Sign out returns to login panel and clears session.
    await user.click(screen.getByRole('button', { name: 'تسجيل الخروج' }));
    expect(await screen.findByText('تسجيل الدخول إلى واجهة MediCareAI')).toBeInTheDocument();
    expect(api.logout).toHaveBeenCalledTimes(1);
  });
});
