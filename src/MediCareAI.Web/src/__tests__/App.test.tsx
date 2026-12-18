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
      version: '0.8.0',
    }),
    getCapabilities: vi.fn().mockResolvedValue({
      mode: 'simulation',
      realPatientData: false,
      mqtt: true,
      mqttMode: 'local-simulation-ingress',
      persistence: true,
      deviceAuthentication: true,
      examSessions: true,
      realtime: true,
      ai: true,
      aiMode: 'fake-simulation',
      voice: false,
      measurements: ['temperatureC', 'heartRateBpm', 'spo2Percent'],
    }),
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
    expect(screen.getByText(/الإصدار 0\.8\.0/)).toBeInTheDocument();
    expect(screen.getByText('متصل لحظيًا (SignalR)')).toBeInTheDocument();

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
});
