import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiError, createApiClient, type MediCareApiClient } from './api/client';
import { ChatPanel } from './components/ChatPanel';
import { DevicesPanel } from './components/DevicesPanel';
import { ExamDashboard } from './components/ExamDashboard';
import { HistoryPanel } from './components/HistoryPanel';
import { LoginPanel } from './components/LoginPanel';
import { TopBanner } from './components/TopBanner';
import {
  createSimulationHubClient,
  type SimulationRealtimeClient,
} from './realtime/simulationHub';
import { createBrowserVoiceAdapter, type VoiceAdapter } from './voice/voiceAdapter';
import type {
  AssistantChatResponse,
  AssistantMessageRecord,
  AuthSessionInfo,
  CapabilitiesResponse,
  ChatUiMessage,
  DeviceInfo,
  DeviceRegistrationResponse,
  ExamDetails,
  ExamSession,
  HealthResponse,
  Reading,
  RealtimeStatus,
} from './types/api';

type MobileTab = 'exam' | 'chat' | 'history' | 'devices';

export interface AppProps {
  apiClient?: MediCareApiClient;
  realtimeClient?: SimulationRealtimeClient;
  voiceAdapter?: VoiceAdapter;
}

function toPersistedChatMessage(record: AssistantMessageRecord): ChatUiMessage {
  return {
    id: record.id,
    role: record.role,
    content: record.content,
    provider: record.provider,
    createdAtUtc: record.createdAtUtc,
    persisted: true,
    isEmergency: record.role === 'assistant' && record.provider === 'policy',
  };
}

function sortDevices(list: DeviceInfo[]): DeviceInfo[] {
  return [...list].sort((a, b) => a.deviceId.localeCompare(b.deviceId));
}

function upsertSession(list: ExamSession[], session: ExamSession): ExamSession[] {
  const existing = list.some((s) => s.id === session.id);
  const next = existing
    ? list.map((s) => (s.id === session.id ? session : s))
    : [session, ...list];
  return next.sort(
    (a, b) => new Date(b.startedAtUtc).getTime() - new Date(a.startedAtUtc).getTime(),
  );
}

export function App({ apiClient, realtimeClient, voiceAdapter }: AppProps) {
  const api = useMemo(() => apiClient ?? createApiClient(), [apiClient]);
  const realtime = useMemo(
    () => realtimeClient ?? createSimulationHubClient(),
    [realtimeClient],
  );
  const voice = useMemo(() => voiceAdapter ?? createBrowserVoiceAdapter(), [voiceAdapter]);

  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [capabilities, setCapabilities] = useState<CapabilitiesResponse | null>(null);
  const [auth, setAuth] = useState<AuthSessionInfo | null>(null);
  const [authChecked, setAuthChecked] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);
  const [isLoggingIn, setIsLoggingIn] = useState(false);
  const [realtimeStatus, setRealtimeStatus] = useState<RealtimeStatus>('disconnected');
  const [realtimeDetail, setRealtimeDetail] = useState<string | undefined>(undefined);
  const [globalError, setGlobalError] = useState<string | null>(null);
  const [isSyncing, setIsSyncing] = useState(false);

  const [devices, setDevices] = useState<DeviceInfo[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string | null>(null);
  const [sessions, setSessions] = useState<ExamSession[]>([]);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const [selectedSessionDetails, setSelectedSessionDetails] = useState<ExamDetails | null>(null);
  const [deviceReadingsHistory, setDeviceReadingsHistory] = useState<Reading[]>([]);

  const [persistedBySession, setPersistedBySession] = useState<Record<string, ChatUiMessage[]>>({});
  const [transientBySession, setTransientBySession] = useState<Record<string, ChatUiMessage[]>>({});

  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [deviceError, setDeviceError] = useState<string | null>(null);
  const [sessionError, setSessionError] = useState<string | null>(null);
  const [chatError, setChatError] = useState<string | null>(null);
  const [sendingSessionId, setSendingSessionId] = useState<string | null>(null);

  const [mobileTab, setMobileTab] = useState<MobileTab>('exam');

  const selectedDeviceRef = useRef<string | null>(null);
  selectedDeviceRef.current = selectedDeviceId;
  const selectedSessionRef = useRef<string | null>(null);
  selectedSessionRef.current = selectedSessionId;
  const sessionLoadSeqRef = useRef(0);

  const selectedDevice = useMemo(
    () => devices.find((d) => d.deviceId === selectedDeviceId) ?? null,
    [devices, selectedDeviceId],
  );

  const activeSession = useMemo(
    () => sessions.find((s) => s.status === 'active') ?? null,
    [sessions],
  );

  const selectedSession = useMemo(
    () => sessions.find((s) => s.id === selectedSessionId) ?? activeSession ?? null,
    [sessions, selectedSessionId, activeSession],
  );

  const loadSessionContext = useCallback(
    async (sessionId: string | null) => {
      const seq = ++sessionLoadSeqRef.current;
      if (!sessionId) {
        setSelectedSessionDetails(null);
        return;
      }
      try {
        const [details, history] = await Promise.all([
          api.getSessionDetails(sessionId),
          api.getAssistantMessages(sessionId),
        ]);
        setPersistedBySession((prev) => ({
          ...prev,
          [sessionId]: history.messages.map(toPersistedChatMessage),
        }));
        if (seq === sessionLoadSeqRef.current && selectedSessionRef.current === sessionId) {
          setSelectedSessionDetails(details);
        }
      } catch (err) {
        if (seq === sessionLoadSeqRef.current && selectedSessionRef.current === sessionId) {
          setSessionError(err instanceof Error ? err.message : 'تعذر تحميل تفاصيل الجلسة.');
        }
      }
    },
    [api],
  );

  const loadDeviceContext = useCallback(
    async (deviceId: string | null) => {
      if (!deviceId) {
        setSessions([]);
        setSelectedSessionId(null);
        selectedSessionRef.current = null;
        setSelectedSessionDetails(null);
        setDeviceReadingsHistory([]);
        return;
      }
      try {
        const [deviceSessions, readings] = await Promise.all([
          api.listSessions(deviceId),
          api.getReadingHistory(deviceId, 50),
        ]);
        if (selectedDeviceRef.current !== deviceId) return;

        setSessions(deviceSessions);
        setDeviceReadingsHistory(readings);

        const active = deviceSessions.find((s) => s.status === 'active');
        const currentStillExists = deviceSessions.some((s) => s.id === selectedSessionRef.current);
        const nextSessionId = active?.id ?? (currentStillExists ? selectedSessionRef.current : deviceSessions[0]?.id ?? null);
        setSelectedSessionId(nextSessionId);
        selectedSessionRef.current = nextSessionId;
        await loadSessionContext(nextSessionId);
      } catch (err) {
        setSessionError(err instanceof Error ? err.message : 'تعذر تحميل بيانات الجهاز.');
      }
    },
    [api, loadSessionContext],
  );

  const resyncAll = useCallback(async () => {
    setIsSyncing(true);
    setGlobalError(null);
    try {
      const [h, caps, currentAuth] = await Promise.all([
        api.getHealth(),
        api.getCapabilities(),
        api.getCurrentAuth(),
      ]);
      setHealth(h);
      setCapabilities(caps);
      setAuth(currentAuth);
      setAuthChecked(true);

      if (!currentAuth) {
        setDevices([]);
        setSelectedDeviceId(null);
        selectedDeviceRef.current = null;
        setSessions([]);
        setSelectedSessionId(null);
        selectedSessionRef.current = null;
        setSelectedSessionDetails(null);
        setDeviceReadingsHistory([]);
        return;
      }

      const deviceList = sortDevices(await api.listDevices());
      setDevices(deviceList);

      const currentDevice = selectedDeviceRef.current;
      const validCurrent = currentDevice && deviceList.some((d) => d.deviceId === currentDevice);
      const nextDeviceId = validCurrent
        ? currentDevice
        : deviceList.find((d) => d.active)?.deviceId ?? deviceList[0]?.deviceId ?? null;

      setSelectedDeviceId(nextDeviceId);
      selectedDeviceRef.current = nextDeviceId;
      await loadDeviceContext(nextDeviceId);
    } catch (err) {
      setAuthChecked(true);
      setGlobalError(err instanceof Error ? err.message : 'تعذر تحميل البيانات من الخادم.');
    } finally {
      setIsSyncing(false);
    }
  }, [api, loadDeviceContext]);

  const startRealtime = useCallback(() => {
    void realtime.start({
      onStatusChange: (status, detail) => {
        setRealtimeStatus(status);
        setRealtimeDetail(detail);
      },
      onReconnected: () => {
        void resyncAll();
      },
      onDeviceChanged: (device) => {
        setDevices((prev) => {
          const exists = prev.some((d) => d.deviceId === device.deviceId);
          const next = exists
            ? prev.map((d) => (d.deviceId === device.deviceId ? device : d))
            : [...prev, device];
          return sortDevices(next);
        });
        if (!selectedDeviceRef.current && device.active) {
          setSelectedDeviceId(device.deviceId);
          selectedDeviceRef.current = device.deviceId;
          void loadDeviceContext(device.deviceId);
        }
      },
      onSessionChanged: (session) => {
        if (session.deviceId !== selectedDeviceRef.current) return;
        setSessions((prev) => upsertSession(prev, session));
        setSelectedSessionDetails((prev) =>
          prev && prev.session.id === session.id ? { ...prev, session } : prev,
        );
        if (session.status === 'active') {
          setSelectedSessionId(session.id);
          selectedSessionRef.current = session.id;
          void loadSessionContext(session.id);
        }
      },
      onReadingReceived: (reading) => {
        if (reading.deviceId !== selectedDeviceRef.current) return;
        setDeviceReadingsHistory((prev) => {
          if (prev.some((r) => r.id === reading.id)) return prev;
          return [reading, ...prev].slice(0, 100);
        });
        if (reading.sessionId && reading.sessionId === selectedSessionRef.current) {
          setSelectedSessionDetails((prev) => {
            if (!prev || prev.session.id !== reading.sessionId) return prev;
            if (prev.readings.some((r) => r.id === reading.id)) return prev;
            return { ...prev, readings: [...prev.readings, reading] };
          });
        }
      },
    });
  }, [realtime, resyncAll, loadDeviceContext, loadSessionContext]);

  useEffect(() => {
    void resyncAll();
    return () => {
      voice.dispose();
      void realtime.stop();
    };
  }, [resyncAll, realtime, voice]);

  const isAuthenticated = auth !== null;

  useEffect(() => {
    if (!isAuthenticated) {
      void realtime.stop();
      setRealtimeStatus('disconnected');
      return;
    }
    startRealtime();
    return () => {
      void realtime.stop();
    };
  }, [isAuthenticated, startRealtime, realtime]);

  async function handleLogin(username: string, password: string) {
    setIsLoggingIn(true);
    setLoginError(null);
    try {
      const info = await api.login(username, password);
      setAuth(info);
      setAuthChecked(true);
      await resyncAll();
    } catch (err) {
      setLoginError(err instanceof Error ? err.message : 'تعذر تسجيل الدخول.');
    } finally {
      setIsLoggingIn(false);
    }
  }

  async function handleLogout() {
    voice.dispose();
    await realtime.stop();
    try {
      await api.logout();
    } catch {
      // Clear local UI state even if logout request encounters a network drop.
    }
    setAuth(null);
    setDevices([]);
    setSelectedDeviceId(null);
    selectedDeviceRef.current = null;
    setSessions([]);
    setSelectedSessionId(null);
    selectedSessionRef.current = null;
    setSelectedSessionDetails(null);
    setDeviceReadingsHistory([]);
    setPersistedBySession({});
    setTransientBySession({});
    setRealtimeStatus('disconnected');
  }

  async function handleSelectDevice(deviceId: string) {
    if (deviceId === selectedDeviceId) return;
    setDeviceError(null);
    setSessionError(null);
    setChatError(null);
    setSelectedDeviceId(deviceId);
    selectedDeviceRef.current = deviceId;
    setSelectedSessionId(null);
    selectedSessionRef.current = null;
    await loadDeviceContext(deviceId);
  }

  async function handleSelectSession(sessionId: string) {
    setChatError(null);
    setSelectedSessionId(sessionId);
    selectedSessionRef.current = sessionId;
    await loadSessionContext(sessionId);
  }

  async function handleRegisterDevice(
    deviceId: string,
  ): Promise<DeviceRegistrationResponse | null> {
    if (busyAction !== null) return null;
    setBusyAction('register-device');
    setDeviceError(null);
    try {
      const created = await api.registerDevice(deviceId);
      setDevices((prev) =>
        sortDevices(
          prev.some((d) => d.deviceId === created.deviceId)
            ? prev
            : [...prev, { deviceId: created.deviceId, active: true }],
        ),
      );
      setSelectedDeviceId(created.deviceId);
      selectedDeviceRef.current = created.deviceId;
      await loadDeviceContext(created.deviceId);
      return created;
    } catch (err) {
      setDeviceError(err instanceof Error ? err.message : 'تعذر تسجيل الجهاز.');
      return null;
    } finally {
      setBusyAction(null);
    }
  }

  async function handleRevokeDevice(deviceId: string) {
    if (busyAction !== null) return;
    setBusyAction('revoke-device');
    setDeviceError(null);
    try {
      await api.revokeDevice(deviceId);
      setDevices((prev) =>
        prev.map((d) => (d.deviceId === deviceId ? { ...d, active: false } : d)),
      );
      if (selectedDeviceRef.current === deviceId) {
        await loadDeviceContext(deviceId);
      }
    } catch (err) {
      setDeviceError(err instanceof Error ? err.message : 'تعذر إلغاء وصول الجهاز.');
    } finally {
      setBusyAction(null);
    }
  }

  async function handleStartSession(deviceId: string) {
    if (busyAction !== null) return;
    setBusyAction('start-session');
    setSessionError(null);
    try {
      const created = await api.startSession(deviceId);
      setSessions((prev) => upsertSession(prev, created));
      setSelectedSessionId(created.id);
      selectedSessionRef.current = created.id;
      setSelectedSessionDetails({ session: created, readings: [] });
      setPersistedBySession((prev) => ({ ...prev, [created.id]: [] }));
    } catch (err) {
      setSessionError(err instanceof Error ? err.message : 'تعذر بدء جلسة الفحص.');
      if (err instanceof ApiError && err.status === 409) {
        await loadDeviceContext(deviceId);
      }
    } finally {
      setBusyAction(null);
    }
  }

  async function handleFinishSession(sessionId: string) {
    if (busyAction !== null) return;
    setBusyAction('finish-session');
    setSessionError(null);
    try {
      const updated = await api.finishSession(sessionId);
      setSessions((prev) => upsertSession(prev, updated));
      setSelectedSessionDetails((prev) =>
        prev && prev.session.id === updated.id ? { ...prev, session: updated } : prev,
      );
    } catch (err) {
      setSessionError(err instanceof Error ? err.message : 'تعذر إنهاء الجلسة.');
    } finally {
      setBusyAction(null);
    }
  }

  async function handleCancelSession(sessionId: string) {
    if (busyAction !== null) return;
    setBusyAction('cancel-session');
    setSessionError(null);
    try {
      const updated = await api.cancelSession(sessionId);
      setSessions((prev) => upsertSession(prev, updated));
      setSelectedSessionDetails((prev) =>
        prev && prev.session.id === updated.id ? { ...prev, session: updated } : prev,
      );
    } catch (err) {
      setSessionError(err instanceof Error ? err.message : 'تعذر إلغاء الجلسة.');
    } finally {
      setBusyAction(null);
    }
  }

  async function handleSendMessage(
    targetSessionId: string,
    targetDeviceId: string,
    message: string,
  ): Promise<AssistantChatResponse | null> {
    if (sendingSessionId !== null) return null;
    setSendingSessionId(targetSessionId);
    setChatError(null);
    try {
      const response = await api.sendAssistantChat({
        sessionId: targetSessionId,
        deviceId: targetDeviceId,
        message,
      });

      const isEmergency =
        response.safetyFlags.includes('emergency_escalation') ||
        response.providerStatus === 'emergency_override';

      if (response.persisted) {
        const refreshed = await api.getAssistantMessages(targetSessionId);
        setPersistedBySession((prev) => ({
          ...prev,
          [targetSessionId]: refreshed.messages.map(toPersistedChatMessage),
        }));
      } else {
        const nowIso = response.createdAtUtc;
        const transientUser: ChatUiMessage = {
          id: `transient-user-${response.replyId}`,
          role: 'user',
          content: message,
          provider: response.provider,
          createdAtUtc: nowIso,
          persisted: false,
          isEmergency: false,
        };
        const transientAssistant: ChatUiMessage = {
          id: response.replyId,
          role: 'assistant',
          content: response.reply,
          provider: response.provider,
          createdAtUtc: nowIso,
          persisted: false,
          isEmergency,
          safetyFlags: response.safetyFlags,
          providerStatus: response.providerStatus,
        };
        setTransientBySession((prev) => ({
          ...prev,
          [targetSessionId]: [...(prev[targetSessionId] ?? []), transientUser, transientAssistant],
        }));
      }
      return response;
    } catch (err) {
      if (selectedSessionRef.current === targetSessionId) {
        setChatError(err instanceof Error ? err.message : 'تعذر إرسال الرسالة إلى المساعد.');
      }
      return null;
    } finally {
      setSendingSessionId((current) => (current === targetSessionId ? null : current));
    }
  }

  const combinedMessages = useMemo(() => {
    const sid = selectedSession?.id;
    if (!sid) return [];
    const persisted = persistedBySession[sid] ?? [];
    const transient = transientBySession[sid] ?? [];
    return [...persisted, ...transient];
  }, [persistedBySession, transientBySession, selectedSession]);

  const activeSessionDetails = useMemo(() => {
    if (!activeSession) return null;
    if (selectedSessionDetails && selectedSessionDetails.session.id === activeSession.id) {
      return selectedSessionDetails;
    }
    return { session: activeSession, readings: [] };
  }, [activeSession, selectedSessionDetails]);

  const latestDeviceReading = deviceReadingsHistory[0] ?? null;

  return (
    <div className="app-shell">
      <TopBanner
        health={health}
        capabilities={capabilities}
        auth={auth}
        realtimeStatus={realtimeStatus}
        realtimeDetail={realtimeDetail}
        globalError={globalError}
        isSyncing={isSyncing}
        onResync={() => void resyncAll()}
        onReconnectRealtime={startRealtime}
        onLogout={() => void handleLogout()}
      />

      {!authChecked ? (
        <div className="card">
          <div className="empty-state">جارٍ التحقق من حالة الخادم والمصادقة...</div>
        </div>
      ) : !auth ? (
        <LoginPanel
          capabilities={capabilities}
          error={loginError}
          isSubmitting={isLoggingIn}
          onLogin={handleLogin}
        />
      ) : (
        <>
          <nav className="mobile-tabs" aria-label="التنقل بين الأقسام">
            <button
              type="button"
              className={`mobile-tab ${mobileTab === 'exam' ? 'mobile-tab-active' : ''}`}
              onClick={() => setMobileTab('exam')}
            >
              الفحص المباشر
            </button>
            <button
              type="button"
              className={`mobile-tab ${mobileTab === 'chat' ? 'mobile-tab-active' : ''}`}
              onClick={() => setMobileTab('chat')}
            >
              المحادثة
            </button>
            <button
              type="button"
              className={`mobile-tab ${mobileTab === 'history' ? 'mobile-tab-active' : ''}`}
              onClick={() => setMobileTab('history')}
            >
              السجل
            </button>
            <button
              type="button"
              className={`mobile-tab ${mobileTab === 'devices' ? 'mobile-tab-active' : ''}`}
              onClick={() => setMobileTab('devices')}
            >
              الأجهزة
            </button>
          </nav>

          <main className="dashboard-grid">
            <div className="col-primary">
              <div className={`panel-slot ${mobileTab === 'exam' ? 'slot-active' : ''}`}>
                <ExamDashboard
                  selectedDevice={selectedDevice}
                  activeSession={activeSession}
                  activeSessionDetails={activeSessionDetails}
                  latestDeviceReading={latestDeviceReading}
                  busyAction={busyAction}
                  error={sessionError}
                  onStartSession={handleStartSession}
                  onFinishSession={handleFinishSession}
                  onCancelSession={handleCancelSession}
                />
              </div>

              <div className={`panel-slot ${mobileTab === 'chat' ? 'slot-active' : ''}`}>
                <ChatPanel
                  selectedSession={selectedSession}
                  messages={combinedMessages}
                  aiAvailable={capabilities?.ai ?? false}
                  isSending={sendingSessionId !== null && sendingSessionId === selectedSession?.id}
                  error={chatError}
                  voiceAdapter={voice}
                  activeSection={mobileTab}
                  onSendMessage={handleSendMessage}
                />
              </div>
            </div>

            <div className="col-secondary">
              <div className={`panel-slot ${mobileTab === 'devices' ? 'slot-active' : ''}`}>
                <DevicesPanel
                  devices={devices}
                  selectedDeviceId={selectedDeviceId}
                  canManageDevices={auth.role === 'admin'}
                  busyAction={busyAction}
                  error={deviceError}
                  onSelectDevice={(id) => void handleSelectDevice(id)}
                  onRegisterDevice={handleRegisterDevice}
                  onRevokeDevice={handleRevokeDevice}
                />
              </div>

              <div className={`panel-slot ${mobileTab === 'history' ? 'slot-active' : ''}`}>
                <HistoryPanel
                  sessions={sessions}
                  selectedSessionId={selectedSession?.id ?? null}
                  selectedSessionDetails={selectedSessionDetails}
                  deviceReadingsHistory={deviceReadingsHistory}
                  selectedDeviceId={selectedDeviceId}
                  onSelectSession={(id) => void handleSelectSession(id)}
                />
              </div>
            </div>
          </main>
        </>
      )}
    </div>
  );
}

export default App;
