import { PRODUCT_IDENTITY, projectCreditsReply } from './identity.js';
import {
  createProximityGreetingGuard,
  formatPositioningGuidanceAr,
  formatUserScaleStatus,
  productAbout,
  productTeamCredits,
  productBrandMark,
  productHome,
  productLoginEmblem,
  productNav,
  renderDualEsp32DiagnosticsSection,
  renderReminderPreferencesSection,
  renderStationControlSection,
  robotStage,
  sensorIcon,
} from './productExperience.js';
import { resolveRobotAnimationState } from './robotStateMachine.js';
import { ApiError, createApiClient } from './api.js';
import {
  escapeHtml,
  formatDeviceConnectionStatus,
  formatFieldName,
  formatMetricValue,
  formatObjectDetected,
  formatRealtimeStatus,
  formatReliability,
  formatSessionStatus,
  formatUtcTimestamp,
  shortId,
} from './format.js';
import { createGuidedExamController } from './guidedExam.js';
import { createExamGuidanceController } from './examGuidance.js';
import {
  buildAuthoritativeResultNarration,
  extractAuthoritativeScopedMetrics,
  extractRecentSymptomsAr,
  resolveLatestConfirmedExam,
  validateConfirmedCompletedSnapshot,
} from './examNarration.js';
import { renderExamComparisonCard, renderMetricChartCard } from './healthCharts.js';
import { renderHealthReportModal } from './healthReport.js';
import { createSimulationHubClient } from './realtime.js';
import { assessReading } from './reliability.js';
import { detectSpokenLang } from './speechFormat.js';
import {
  applyDeviceReading,
  applySessionReading,
  countPersistedUserTurns,
  createTransientEmergencyMessages,
  DEFAULT_DEVICE_ONLINE_WINDOW_MS,
  getCombinedSessionMessages,
  mergeDeviceLists,
  mergeReadings,
  refreshDeviceConnectivity,
  toPersistedChatMessage,
  upsertDevice,
  upsertSession,
} from './state.js';
import { createCloudSpeechPlayer } from './cloudSpeech.js';
import { createBargeInMonitor } from './bargeIn.js';
import { createConversationCoordinator, SPEECH_PRIORITY } from './conversationCoordinator.js';
import { createBrowserVoiceAdapter } from './voice.js';
import {
  createConfirmationGuard,
  detectOfferedExamScope,
  hasEmergencySymptoms,
  isChoiceOfferText,
  isExamOfferText,
  isLikelyRobotEcho,
  isMeasurementQuery,
  normalizeArabic,
  parseDirectHistoryQuery,
  parseVoiceCommand,
} from './voiceCommands.js';
import { createVoiceSocketClient } from './voiceSocket.js';
import { createMicSuspensionController, MIC_SUSPEND_REASONS } from './micSuspension.js';
import {
  buildSafeBrowserNotificationPayload,
  canAnnounceProactiveReminders,
  formatDueRemindersAnnouncementAr,
  parseReminderVoiceCommand,
} from './reminderVoiceCommands.js';
import { createReminderDeliveryTracker } from './reminderDelivery.js';

const DEVICE_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_MESSAGE_LENGTH = 1000;
const MAX_NORMAL_TURNS = 20;
const VOICE_DUPLICATE_WINDOW_MS = 3000;
const LOCAL_EMERGENCY_GUIDANCE_AR =
  'تنبيه سلامة فوري: إذا كنت تعاني أنت أو أي شخص معك من أعراض طارئة مثل ألم الصدر أو ضيق التنفس الشديد أو فقدان الوعي أو نزيف شديد، يرجى الاتصال فورًا بخدمات الطوارئ المحلية أو التوجه لأقرب قسم طوارئ. (ملاحظة: لا يكتشف النظام حالات الطوارئ تلقائيًا أثناء إيقاف الاستماع.)';

export function mountApp(root, deps = {}) {
  const productExperience = deps.productExperience === true;
  let avatarScene = null;
  let avatarMountGeneration = 0;
  let avatarLoading = false;
  const api = deps.apiClient ?? createApiClient();
  const realtime = deps.realtimeClient ?? createSimulationHubClient();
  const voice = deps.voiceAdapter ?? createBrowserVoiceAdapter();
  const bargeIn = deps.bargeInMonitor ?? createBargeInMonitor();
  const cloudSpeech = deps.cloudSpeechPlayer ?? createCloudSpeechPlayer((text, signal) => api.synthesizeSpeech(text, signal));
  const localSpeech = deps.localSpeechPlayer ?? createCloudSpeechPlayer((text, signal) => api.synthesizeLocalSpeech(text, 'ar', signal), globalThis, { maxChunkChars: 650 });
  const coordinator = createConversationCoordinator();
  const micSuspension = createMicSuspensionController();
  const voiceSocket = deps.voiceSocketClient ?? createVoiceSocketClient();
  let ephemeralVoiceHistory = [];
  let voiceRequest = null;
  let stationSpeakRequest = null;
  let activeHybridConversationId = null;
  let voiceTurnCounter = 0;
  let lastRequestedExamScope = null;
  const voiceResumeDelayMs = deps.voiceResumeDelayMs ?? 400;
  const examGuidance = (productExperience ? createGuidedExamController : createExamGuidanceController)({ cooldownMs: deps.guidanceCooldownMs ?? 15000 });
  const voiceConfirm = createConfirmationGuard({ timeoutMs: deps.confirmTimeoutMs ?? 12000 });
  const proximityGreeting = createProximityGreetingGuard({
    holdMs: deps.proximityHoldMs ?? 1000,
    cooldownMs: deps.proximityCooldownMs ?? 120000,
  });

  const state = {
    health: null,
    capabilities: null,
    auth: null,
    authChecked: false,
    loginError: null,
    isLoggingIn: false,
    isLoggingOut: false,
    loginUsername: '',

    realtimeStatus: 'disconnected',
    realtimeDetail: '',
    globalError: null,
    isSyncing: false,

    devices: [],
    stations: [],
    stationBusy: false,
    stationError: null,
    stationMessage: null,
    selectedDeviceId: null,
    newDeviceId: '',
    deviceValidationError: null,
    oneTimeRegistration: null,
    confirmRevokeId: null,
    deviceError: null,

    sessions: [],
    selectedSessionId: null,
    selectedSessionDetails: null,
    deviceReadingsHistory: [],
    historyView: 'session',
    sessionError: null,

    persistedBySession: {},
    transientBySession: {},
    draftsBySession: {},
    chatError: null,
    chatLocalError: null,
    sendingSessionId: null,
    externalAiConsent: false,
    voiceExternalAiConsent: false,
    cloudSpeechConsent: false,

    voiceError: null,
    isListening: false,
    isStoppingListening: false,
    speakingMessageId: null,
    autoSpeakReplies: false,

    // Independent Voice Assistant state (separate from Text Chat)
    voicePersistedBySession: {},
    voiceTransientBySession: {},
    voiceAssistantActive: false,
    voiceAssistantMuted: false,
    voiceAssistantStatus: 'inactive', // inactive | ready | listening | processing | speaking | confirming
    voiceAssistantError: null,
    voiceInterimTranscript: '',
    voiceLastGuidance: null,
    voicePendingConfirmation: null,

    busyAction: null,
    mobileTab: productExperience ? 'voice' : 'exam',
    voiceCaption: '',
    showVoiceCaptions: true,
    voiceConsentModalOpen: false,
    voiceUserStopped: false,
    voiceNeedsGesture: false,
    localSpeechReady: false,
    speechDiagnostics: {
      wssConnected: false,
      micActive: false,
      sttEngine: 'browser-fallback',
      ttsEngine: 'browser-fallback',
      vadEngine: 'client-fallback',
      device: 'none',
      lastFallbackReason: null,
      lastMetrics: null,
    },
    voiceExamStep: null,
    examVoiceCyclePhase: null, // null | 'starting' | 'guiding' | 'finishing' | 'narrating_results'
    conversationExamSessionId: null,
    lastCompletedExamScope: 'full',
    examFinishFailedSessionId: null,
    voiceEmergencyActive: false,
    voiceInterruptedUntilMs: 0,
    lastCompletedSnapshot: null,
    latestConfirmedExam: null,
    latestConfirmedExamStatus: 'idle', // idle | loading | ready | empty | error
    latestConfirmedExamError: null,
    homeExamNotice: null, // null | { kind: 'no_device' | 'offline', message: string }
    showHistoricalResults: false,

    // Persistent user preferences & structured conversation summaries (opt-in, user-isolated)
    userPreferences: {
      autoSaveVoiceSummaries: false,
      externalAiConsentDefault: false,
      voicePrivacyPromptCompleted: false,
    },
    preferencesLoaded: false,
    historySection: 'exams', // 'summaries' | 'exams'
    conversationSummaries: [],
    conversationSummaryQuery: '',
    selectedSummaryId: null,
    selectedSummaryDetail: null,
    summaryLoading: false,
    summaryError: null,
    continueSummaryId: null,
    continueSummaryTitle: null,

    // P23 Personal Health Records, Analytics, Profile, Report & Historical Discussion
    personalExams: [],
    personalExamsTotal: 0,
    personalExamsPage: 1,
    personalExamsPageSize: 10,
    personalExamsHasMore: false,
    personalExamsLoading: false,
    personalExamsError: null,
    personalExamFilters: {
      status: 'all',
      examType: 'all',
      from: '',
      to: '',
      q: '',
    },
    selectedPersonalExamId: null,
    selectedPersonalExamDetail: null,
    personalExamDetailLoading: false,

    analyticsRange: '30d',
    analyticsExamType: 'all',
    analyticsData: null,
    analyticsLoading: false,
    analyticsError: null,
    compareExamAId: '',
    compareExamBId: '',

    healthProfile: null,
    healthProfileLoaded: false,
    healthProfileSaving: false,
    healthProfileMessage: null,
    healthProfileError: null,

    reportModalOpen: false,
    reportExamId: null,
    reportIncludeProfile: false,
    reportIncludeSummary: false,
    reportLoading: false,
    reportError: null,
    reportData: null,

    discussExamSessionId: null,
    discussExamLabel: null,

    reminders: [],
    remindersDueCount: 0,
    remindersUpcomingCount: 0,
    reminderFormOpen: false,
    editingReminderId: null,
    reminderBusy: false,
    reminderError: null,
    reminderMessage: null,
    followUp: null,
    followUpError: null,
    followUpMessage: null,
    notificationError: null,
    pendingVoiceReminderAction: null,
  };

  let authEpoch = 0;
  let remindersLoadSeq = 0;
  let proactiveClaimInFlight = false;
  const shownNotificationKeys = new Set();
  let deviceLoadSeq = 0;
  let sessionLoadSeq = 0;
  let latestConfirmedLoadSeq = 0;
  let personalExamsLoadSeq = 0;
  let personalExamDetailSeq = 0;
  let analyticsLoadSeq = 0;
  let reportLoadSeq = 0;
  let summaryLoadSeq = 0;
  let examSearchDebounceId = null;
  let examStartInFlight = false;
  let sttSeq = 0;
  let ttsSeq = 0;
  let activeSttOp = null;
  let activeTtsOp = null;
  let activeWsTurnId = null;
  let lastFinishedWsTurnId = null;
  let pendingWsUnsentText = null;
  let wsStreamToken = null;
  let pendingSegmentMeta = [];
  let voiceInitInFlight = false;
  let voiceModeSeq = 0;
  let voiceResumeTimerId = null;
  let lastVoiceSubmission = { key: '', atMs: 0 };
  let speakCycleSeq = 0;
  let activeExamSpeak = null; // { token, role: 'exam_intro'|'step_instruction'|'result_narration', sessionId, resumeAfter }
  let pendingWsSpeakToken = null;
  let examSpeakWatchdogId = null;
  let lastSpokenAssistantText = '';
  let examOfferExpiresAtMs = 0;
  const reminderDelivery = createReminderDeliveryTracker();
  let realtimeRecoveredUntilMs = 0;
  let hadRealtimeInterruption = false;
  let autoFinishInFlightSessionId = null;
  const autoFinishedSessionIds = new Set();
  const deviceOnlineStateById = new Map();
  let lastRenderedVoiceThreadKey = null;
  let realtimeStarted = false;
  let destroyed = false;
  let mountedShellMode = null;
  let lastSyncedComposerSessionId = null;
  let lastRenderedThreadKey = null;
  let logoutInFlight = null;
  let connectivityTimerId = null;
  let summarySearchDebounceId = null;
  let serverClockOffsetMs = 0;
  const htmlCache = new WeakMap();

  function syncServerClock(serverTimeIso) {
    if (!serverTimeIso) return;
    const srvMs = Date.parse(serverTimeIso);
    if (!Number.isNaN(srvMs)) {
      serverClockOffsetMs = srvMs - Date.now();
    }
  }

  function serverNowMs() {
    return Date.now() + serverClockOffsetMs;
  }

  function deviceOnlineWindowMs() {
    const seconds = Number(state.capabilities?.deviceOnlineWindowSeconds);
    return Number.isFinite(seconds) && seconds > 0
      ? seconds * 1000
      : DEFAULT_DEVICE_ONLINE_WINDOW_MS;
  }

  function stopConnectivityTimer() {
    if (connectivityTimerId !== null) {
      clearInterval(connectivityTimerId);
      connectivityTimerId = null;
    }
  }

  function updateReadingAge() {
    const age = root.querySelector('#reading-age');
    if (!age) return;
    const received = Date.parse(age.dataset.received);
    const value = Number.isFinite(received)
      ? ` (منذ ${Math.max(0, Math.floor((serverNowMs() - received) / 1000))} ث)`
      : '';
    if (age.textContent !== value) age.textContent = value;
  }

  function startConnectivityTimer() {
    if (connectivityTimerId !== null || destroyed || !state.auth) return;
    connectivityTimerId = setInterval(() => {
      if (destroyed || !state.auth) {
        stopConnectivityTimer();
        return;
      }
      const { changed, devices } = refreshDeviceConnectivity(
        state.devices,
        serverNowMs(),
        deviceOnlineWindowMs(),
      );
      if (changed) {
        state.devices = devices;
        trackDeviceConnectionLifecycle(devices);
        if (mountedShellMode && mountedShellMode.startsWith('dashboard:')) {
          updateDevicesPanel();
          updateVoiceAssistantPanel();
        }
      }
      // Update freshness even if connection status did not change.
      if (mountedShellMode && mountedShellMode.startsWith('dashboard:')) {
        setHtmlIfChanged(root.querySelector('#slot-exam-dashboard'), renderExamDashboard());
        updateReadingAge();
        if (productExperience) {
          processExamOrchestration();
          updateProductRobot();
        }
      }
    }, 1000);
  }

  function setHtmlIfChanged(el, html) {
    if (!el) return;
    if (htmlCache.get(el) === html) return;
    htmlCache.set(el, html);
    el.innerHTML = html;
  }

  function selectedDevice() {
    return state.devices.find((d) => d.deviceId === state.selectedDeviceId) ?? null;
  }

  function activeSession() {
    return state.sessions.find((s) => s.status === 'active') ?? null;
  }

  function selectedSession() {
    return (
      state.sessions.find((s) => s.id === state.selectedSessionId) ?? activeSession() ?? null
    );
  }

  function voiceContextSession({ allowHistoricalLookup = false } = {}) {
    const dev = selectedDevice();
    const act = activeSession();
    if (act && dev && act.deviceId === dev.deviceId) return act;
    if (productExperience) {
      if (state.discussExamSessionId) {
        return { id: state.discussExamSessionId, status: 'completed' };
      }
      // Never attach an unrelated historical session to a fresh general health conversation.
      if (state.conversationExamSessionId && dev) {
        const linked = state.sessions.find(
          (s) => s.id === state.conversationExamSessionId && s.deviceId === dev.deviceId,
        );
        if (linked) return linked;
      }
      if (allowHistoricalLookup) {
        if (state.latestConfirmedExam?.sessionId) {
          return { id: state.latestConfirmedExam.sessionId, status: 'completed' };
        }
        if (dev) {
          return state.sessions.find((s) => s.deviceId === dev.deviceId && s.status === 'completed') ?? null;
        }
      }
      return null;
    }
    if (!dev) return null;
    const sel = selectedSession();
    if (sel && sel.deviceId === dev.deviceId) return sel;
    return state.sessions.find((s) => s.deviceId === dev.deviceId && s.status === 'completed') ?? null;
  }

  function isExamCycleInProgress() {
    if (!productExperience) return false;
    if (state.examVoiceCyclePhase !== null) return true;
    const act = activeSession();
    const dev = selectedDevice();
    if (!act || !dev || !dev.active || dev.connectionStatus !== 'online' || act.deviceId !== dev.deviceId) {
      return false;
    }
    const prog = examGuidance.progress?.();
    if (prog && prog.sessionId === act.id) {
      return Boolean(prog.isExamCycleActive);
    }
    return true;
  }

  let examOfferScope = 'full';
  let choiceOfferExpiresAtMs = 0;

  function markExamOfferActive(nowMs = serverNowMs(), scope = 'full') {
    examOfferExpiresAtMs = nowMs + 45_000;
    examOfferScope =
      scope === 'temperature' || scope === 'pulse' || scope === 'weight' ? scope : 'full';
  }

  function markChoiceOfferActive(nowMs = serverNowMs()) {
    choiceOfferExpiresAtMs = nowMs + 45_000;
  }

  function clearExamOffer() {
    examOfferExpiresAtMs = 0;
    choiceOfferExpiresAtMs = 0;
    examOfferScope = 'full';
  }

  function isExamOfferActive(nowMs = serverNowMs()) {
    return examOfferExpiresAtMs > 0 && nowMs <= examOfferExpiresAtMs;
  }

  function isChoiceOfferActive(nowMs = serverNowMs()) {
    return choiceOfferExpiresAtMs > 0 && nowMs <= choiceOfferExpiresAtMs;
  }

  function clearExamSpeakWatchdog() {
    if (examSpeakWatchdogId !== null) {
      clearTimeout(examSpeakWatchdogId);
      examSpeakWatchdogId = null;
    }
  }

  function armExamSpeakWatchdog(opEpoch, modeSeq, speakToken, resumeAfter, timeoutMs = 25000) {
    clearExamSpeakWatchdog();
    examSpeakWatchdogId = setTimeout(() => {
      examSpeakWatchdogId = null;
      if (destroyed || opEpoch !== authEpoch || speakToken !== speakCycleSeq) return;
      recoverActiveExamSpeakOnFailure(opEpoch, modeSeq, speakToken, 'tts_timeout');
    }, timeoutMs);
  }

  function recoverActiveExamSpeakOnFailure(opEpoch, modeSeq, expectedToken, reason = 'tts_error') {
    if (destroyed || opEpoch !== authEpoch) return;
    if (expectedToken !== null && expectedToken !== speakCycleSeq) return;
    clearExamSpeakWatchdog();
    const stuck = activeExamSpeak && activeExamSpeak.token === speakCycleSeq ? activeExamSpeak : null;
    activeExamSpeak = null;
    pendingWsSpeakToken = null;
    bargeIn.stop();
    voiceSocket.setRobotSpeaking(false);
    voiceSocket.setRobotBusy?.(false);
    activeTtsOp = null;

    if (reason && reason !== 'cancelled') {
      refreshSpeechDiagnostics({ lastFallbackReason: reason });
    }

    if (stuck && productExperience && !state.voiceEmergencyActive) {
      if (stuck.role === 'exam_intro') {
        state.examVoiceCyclePhase = 'guiding';
        state.voiceAssistantStatus = state.voiceAssistantMuted ? 'muted' : 'ready';
        coordinator.setState(state.voiceAssistantStatus);
        render();
        processExamOrchestration();
        return;
      }
      if (stuck.role === 'step_instruction') {
        examGuidance.setInstructionSpeaking?.(false, serverNowMs());
        state.voiceAssistantStatus = state.voiceAssistantMuted ? 'muted' : 'ready';
        coordinator.setState(state.voiceAssistantStatus);
        render();
        processExamOrchestration();
        return;
      }
      if (stuck.role === 'result_narration') {
        state.examVoiceCyclePhase = null;
        state.voiceExamStep = null;
        syncExamMicSuspension(false);
      }
    } else if (state.examVoiceCyclePhase === 'narrating_results') {
      state.examVoiceCyclePhase = null;
      syncExamMicSuspension(false);
    }

    const nextSt = state.voiceAssistantMuted
      ? 'muted'
      : micSuspension.isSuspended()
        ? 'ready'
        : (productExperience && voiceSocket.isConnected() && voiceSocket.isMicActive?.())
          ? 'listening'
          : 'ready';
    coordinator.setState(nextSt);
    state.voiceAssistantStatus = nextSt;
    render();
    if (
      productExperience &&
      state.voiceAssistantActive &&
      !state.voiceAssistantMuted &&
      !state.voiceUserStopped &&
      !micSuspension.isSuspended()
    ) {
      scheduleVoiceAutoResume(opEpoch, modeSeq);
    }
  }

  function currentSessionId() {
    return selectedSession()?.id ?? null;
  }

  function cancelListeningOps(restoreBaseDraft) {
    const currentOp = activeSttOp;
    sttSeq += 1;
    activeSttOp = null;
    voice.cancelListening();
    state.isListening = false;
    state.isStoppingListening = false;
    if (restoreBaseDraft && currentOp) {
      state.draftsBySession[currentOp.sessionId] = currentOp.baseDraft;
      syncDraftTextarea(currentOp.sessionId);
    }
  }

  function rememberDeterministicAssistantTurn(userText, replyText) {
    if (!productExperience) return;
    const u = String(userText ?? '').trim().slice(0, MAX_MESSAGE_LENGTH);
    const a = String(replyText ?? '').trim().slice(0, MAX_MESSAGE_LENGTH);
    if (!u || !a) return;
    ephemeralVoiceHistory = [...ephemeralVoiceHistory, { role: 'user', content: u }, { role: 'assistant', content: a }].slice(-10);
  }

  function buildDirectHistoryReplyAr(record, metric = 'all') {
    if (!record) {
      return 'لا توجد نتيجة فحص مكتملة ومؤكدة في سجلك الصحي حتى الآن.';
    }
    const tempVal = record.surfaceTemperatureC ?? record.temperatureC ?? null;
    const hrVal = record.heartRateBpm ?? null;
    const spo2Val = record.spo2Percent ?? null;
    const weightVal = record.weightKg ?? null;
    const bmiVal = record.bmi ?? null;

    if (metric === 'weight') {
      if (weightVal == null) {
        return 'لم يُسجَّل وزن مؤكد في آخر فحص لديك. هل ترغب في قياس وزنك الآن؟';
      }
      const bmiPart = bmiVal != null ? `، ومؤشر كتلة الجسم ${Number(bmiVal).toFixed(1)}` : '';
      return `وزنك في آخر فحص مؤكد كان ${Number(weightVal).toFixed(2)} كيلوغرام${bmiPart}.`;
    }
    if (metric === 'temperature') {
      if (tempVal == null) {
        return 'لم تُسجَّل حرارة سطح مؤكدة في آخر فحص لديك. هل ترغب في بدء قياس حرارة السطح الآن؟';
      }
      return `حرارة السطح التجريبية في آخر فحص مؤكد كانت ${Number(tempVal).toFixed(1)} درجة مئوية.`;
    }
    if (metric === 'pulse') {
      const pParts = [];
      if (hrVal != null) pParts.push(`معدل النبض ${Math.round(Number(hrVal))} نبضة في الدقيقة`);
      if (spo2Val != null) pParts.push(`تشبع الأكسجين ${Math.round(Number(spo2Val))} بالمئة`);
      if (pParts.length === 0) {
        return 'لم تُسجَّل قراءة نبض أو أكسجين مؤكدة في آخر فحص لديك. هل ترغب في قياس النبض وتشبع الأكسجين الآن؟';
      }
      return `في آخر فحص مؤكد كان ${pParts.join('، و')}.`;
    }
    const parts = [];
    if (tempVal != null) parts.push(`حرارة السطح ${Number(tempVal).toFixed(1)} درجة مئوية`);
    if (hrVal != null) parts.push(`النبض ${Math.round(Number(hrVal))} نبضة في الدقيقة`);
    if (spo2Val != null) parts.push(`الأكسجين ${Math.round(Number(spo2Val))} بالمئة`);
    if (weightVal != null) parts.push(`الوزن ${Number(weightVal).toFixed(2)} كيلوغرام`);
    if (bmiVal != null) parts.push(`مؤشر كتلة الجسم ${Number(bmiVal).toFixed(1)}`);
    if (parts.length === 0) {
      return 'لا توجد قياسات مؤكدة مكتملة في آخر فحص محفوظ.';
    }
    return `نتائج آخر فحص مؤكد لديك: ${parts.join('، و')}.`;
  }

  function buildActiveExamStatusReplyAr() {
    const prog = examGuidance.progress?.();
    if (!prog) return 'توجد جلسة فحص نشطة حاليًا، ويمكنك متابعة الخطوة الظاهرة أمامك.';
    const labels = {
      presence: 'التأكد من التموضع أمام الحساس',
      temperature: 'قياس حرارة السطح',
      pulse: 'قياس النبض وتشبع الأكسجين',
      weight: 'قياس الوزن على الميزان',
    };
    const steps = Array.isArray(prog.steps) ? prog.steps : [];
    const curIdx = Number.isInteger(prog.step) ? prog.step : 0;
    const remaining = steps
      .slice(curIdx)
      .map((s) => labels[s?.key] ?? s?.key)
      .filter(Boolean);
    if (remaining.length === 0) {
      return 'اكتملت خطوات الفحص وجارٍ تجهيز النتائج.';
    }
    if (remaining.length === 1) {
      return `تبقّت خطوة واحدة فقط، وهي ${remaining[0]}.`;
    }
    return `تبقّى ${remaining.length} خطوات: ${remaining.join('، ثم ')}.`;
  }

  function buildExamReadyAckReplyAr(stepKey) {
    if (stepKey === 'pulse') return 'ممتاز، أستقبل قراءة النبض والأكسجين الآن، أبقِ إصبعك ثابتًا لحظة.';
    if (stepKey === 'temperature') return 'ممتاز، أستقبل قراءة حرارة السطح الآن، ابقَ ثابتًا لحظة.';
    if (stepKey === 'weight') return 'ممتاز، قف بثبات على الميزان حتى تستقر القراءة.';
    return 'ممتاز، أنا معك الآن، ابقَ أمام الحساس لحظة حتى نكمل الخطوة الحالية.';
  }

  function ensureHybridConversationId() {
    if (activeHybridConversationId) return activeHybridConversationId;
    if (typeof globalThis.crypto?.randomUUID === 'function') {
      activeHybridConversationId = globalThis.crypto.randomUUID();
    } else {
      const hex = (n) => Math.floor(Math.random() * n).toString(16);
      activeHybridConversationId = `${Date.now().toString(16).padStart(8, '0').slice(-8)}-${hex(0x10000).padStart(4, '0')}-4${hex(0x1000).padStart(3, '0')}-${(8 + Math.floor(Math.random() * 4)).toString(16)}${hex(0x1000).padStart(3, '0')}-${hex(0x1000000000000).padStart(12, '0')}`;
    }
    return activeHybridConversationId;
  }

  function finalizeActiveHybridConversation(opEpoch = authEpoch, refreshAfter = false) {
    const convId = activeHybridConversationId;
    activeHybridConversationId = null;
    if (!convId || !state.auth || typeof api.finalizeConversationSummary !== 'function') {
      if (refreshAfter && state.auth && !destroyed && opEpoch === authEpoch) {
        void loadConversationSummaries(state.conversationSummaryQuery, opEpoch);
      }
      return;
    }
    void api
      .finalizeConversationSummary(convId)
      .catch(() => undefined)
      .finally(() => {
        if (refreshAfter && !destroyed && opEpoch === authEpoch && state.auth) {
          void loadConversationSummaries(state.conversationSummaryQuery, opEpoch);
        }
      });
  }

  function setHybridTurnPaused(paused) {
    const reason = MIC_SUSPEND_REASONS.HYBRID_TURN;
    if (paused) {
      micSuspension.suspend(reason);
      voiceSocket.setSuspended?.(true, reason);
      bargeIn.stop();
      clearVoiceResumeTimer();
    } else {
      const res = micSuspension.resume(reason);
      if (res.changed && res.canListen && state.voiceAssistantActive && !state.voiceAssistantMuted && !state.voiceUserStopped) {
        voiceSocket.setSuspended?.(false);
      }
    }
  }

  function stopTtsOps() {
    const request = stationSpeakRequest;
    stationSpeakRequest = null;
    request?.abort();
    voiceSocket.setRobotSpeaking?.(false);
    voiceSocket.setRobotBusy?.(false);
    setHybridTurnPaused(false);
    reminderDelivery.abort({ force: true, reason: 'tts_stopped' });
    bargeIn.stop();
    cloudSpeech.stop();
    localSpeech.stop();
    voiceSocket.setRobotSpeaking(false);
    voiceSocket.setRobotBusy?.(false);
    ttsSeq += 1;
    activeTtsOp = null;
    voice.stopSpeaking();
    state.speakingMessageId = null;
  }

  function readSessionFlag(key) {
    try {
      return typeof sessionStorage !== 'undefined' ? sessionStorage.getItem(key) : null;
    } catch {
      return null;
    }
  }

  function writeSessionFlag(key, value) {
    try {
      if (typeof sessionStorage === 'undefined') return;
      if (value === null) sessionStorage.removeItem(key);
      else sessionStorage.setItem(key, value);
    } catch {
      // Ignore storage restrictions in hardened browser modes.
    }
  }

  function clearVoiceResumeTimer() {
    if (voiceResumeTimerId !== null) {
      clearTimeout(voiceResumeTimerId);
      voiceResumeTimerId = null;
    }
  }

  function syncVoiceSocketConfig() {
    if (!voiceSocket.isConnected()) return;
    const ctxSession = voiceContextSession();
    voiceSocket.updateConfig({
      sessionId: ctxSession?.id ?? null,
      continueSummaryId: state.continueSummaryId ?? null,
      externalAiConsent: Boolean(state.voiceExternalAiConsent),
      cloudSpeechConsent: Boolean(state.cloudSpeechConsent),
      ttsPreference: state.localSpeechReady ? 'local' : 'auto',
      language: 'ar',
      clientHandlesTranscript: true,
    });
  }

  function refreshSpeechDiagnostics(extra = {}) {
    const sockDiag = voiceSocket.getDiagnostics?.() ?? {};
    state.speechDiagnostics = {
      ...state.speechDiagnostics,
      wssConnected: Boolean(sockDiag.connected),
      micActive: Boolean(sockDiag.micActive),
      ...(sockDiag.sttEngine && sockDiag.sttEngine !== 'none' ? { sttEngine: sockDiag.sttEngine } : {}),
      ...(sockDiag.ttsEngine && sockDiag.ttsEngine !== 'none' ? { ttsEngine: sockDiag.ttsEngine } : {}),
      ...(sockDiag.vadEngine && sockDiag.vadEngine !== 'none' ? { vadEngine: sockDiag.vadEngine } : {}),
      ...(sockDiag.device && sockDiag.device !== 'none' ? { device: sockDiag.device } : {}),
      ...extra,
    };
  }

  let wasPhysicalAudioOwner = false;
  let wasHybridAudioOwner = false;

  function getActivePhysicalStation() {
    if (!Array.isArray(state.stations) || state.stations.length === 0) return null;
    return (
      state.stations.find(
        (s) =>
          s &&
          s.isBoundToCurrentUser &&
          s.activeAudioOwner === 'physical_device' &&
          s.audioNodeSocketConnected !== false,
      ) ?? null
    );
  }

  function getActiveRobotSpeakerStation() {
    return state.stations?.find(s => s?.isBoundToCurrentUser && s.audioNodeSocketConnected !== false &&
      ['physical_device', 'hybrid'].includes(s.activeAudioOwner)) ?? null;
  }

  function isHybridAudioOwnerActive() {
    return getActiveRobotSpeakerStation()?.activeAudioOwner === 'hybrid';
  }

  function isPhysicalAudioOwnerActive() {
    return Boolean(getActivePhysicalStation());
  }

  function resolvePreferredSensorDeviceId() {
    const selected = state.devices.find((d) => d.deviceId === state.selectedDeviceId);
    if (selected?.active && selected.nodeRole !== 'audio') return selected.deviceId;
    const sensor = state.devices.find((d) => d.active && d.nodeRole === 'sensor');
    if (sensor) return sensor.deviceId;
    const fallback = state.devices.find((d) => d.active && d.nodeRole !== 'audio');
    return fallback?.deviceId ?? null;
  }

  /**
   * Authoritative audioOwner enforcement:
   * - When activeAudioOwner === 'physical_device', IMMEDIATELY stops and cancels all browser
   *   microphone capture, WebSocket /ws/voice audio, and browser TTS playback so conversation
   *   and speech run exclusively on ESP32 #2 (MAX4466 + LM386).
   * - When ESP32 #2 disconnects or user switches to 'web_client', automatically clears the
   *   physical suspension and restores browser audio fallback seamlessly.
   */
  function syncPhysicalAudioRouting(opEpoch = authEpoch) {
    if (destroyed || opEpoch !== authEpoch) return;
    const physicalNow = isPhysicalAudioOwnerActive();
    const hybridNow = isHybridAudioOwnerActive();
    if (hybridNow && !wasHybridAudioOwner) {
      // Discard pending browser speech/turns on explicit route change, not on playback events.
      stopVoiceAssistantActivity();
      stopTtsOps();
    } else if (!hybridNow && wasHybridAudioOwner) {
      finalizeActiveHybridConversation(opEpoch);
    }
    wasHybridAudioOwner = hybridNow;
    if (physicalNow && wasPhysicalAudioOwner) return;
    if (physicalNow) {
      micSuspension.suspend(MIC_SUSPEND_REASONS.PHYSICAL_AUDIO_OWNER);
      bargeIn.stop();
      voiceRequest?.abort();
      voiceRequest = null;
      activeWsTurnId = null;
      pendingWsUnsentText = null;
      wsStreamToken = null;
      pendingSegmentMeta = [];
      clearVoiceResumeTimer();
      if (activeSttOp) cancelListeningOps(false);
      stopTtsOps();
      voice.stopSpeaking();
      localSpeech.stop();
      cloudSpeech.stop();
      voiceSocket.disconnect();
      state.voiceNeedsGesture = false;
      if (productExperience && !state.voiceUserStopped) {
        state.voiceAssistantActive = true;
        if (!['listening', 'thinking', 'speaking', 'processing'].includes(state.voiceAssistantStatus)) {
          state.voiceAssistantStatus = 'ready';
        }
      }
      refreshSpeechDiagnostics({ wssConnected: false, micActive: false });
      wasPhysicalAudioOwner = true;
      return;
    }

    const hadPhysical = wasPhysicalAudioOwner || micSuspension.has(MIC_SUSPEND_REASONS.PHYSICAL_AUDIO_OWNER);
    wasPhysicalAudioOwner = false;
    if (hadPhysical) {
      micSuspension.resume(MIC_SUSPEND_REASONS.PHYSICAL_AUDIO_OWNER);
      if (
        productExperience &&
        state.auth &&
        state.mobileTab === 'voice' &&
        !state.voiceUserStopped &&
        !state.voiceAssistantMuted
      ) {
        state.voiceAssistantActive = false;
        void autoInitializeVoiceExperience(opEpoch, { fromUserGesture: false, skipGreeting: true });
      }
    }
  }

  function stopVoiceAssistantActivity(nextStatus = null) {
    bargeIn.stop();
    voiceRequest?.abort();
    voiceRequest = null;
    activeWsTurnId = null;
    pendingWsUnsentText = null;
    wsStreamToken = null;
    pendingSegmentMeta = [];
    if (nextStatus === 'inactive' || nextStatus === 'muted') {
      lastFinishedWsTurnId = null;
      ephemeralVoiceHistory = [];
      lastVoiceSubmission = { key: '', atMs: 0 };
      clearExamSpeakWatchdog();
      speakCycleSeq += 1;
      activeExamSpeak = null;
      pendingWsSpeakToken = null;
      examGuidance.setInstructionSpeaking?.(false, serverNowMs());
      if (state.examVoiceCyclePhase === 'starting' || state.examVoiceCyclePhase === 'narrating_results') {
        state.examVoiceCyclePhase = null;
      }
      state.voiceCaption = '';
      state.voiceExamStep = null;
      state.voiceEmergencyActive = false;
      state.voiceInterruptedUntilMs = 0;
      if (nextStatus === 'inactive') {
        voiceSocket.disconnect();
        coordinator.reset();
      } else {
        voiceSocket.setMuted(true);
        coordinator.setState('muted');
      }
    } else {
      voiceSocket.cancel();
      coordinator.setState(nextStatus ?? 'ready');
    }
    clearVoiceResumeTimer();
    voiceModeSeq += 1;
    if (activeSttOp?.owner === 'voice-assistant') {
      cancelListeningOps(false);
    }
    if (activeTtsOp?.owner === 'voice-assistant' || stationSpeakRequest) {
      stopTtsOps();
    } else {
      localSpeech.stop();
      cloudSpeech.stop();
      voiceSocket.setRobotSpeaking(false);
    }
    setHybridTurnPaused(false);
    state.voiceInterimTranscript = '';
    if (nextStatus) {
      state.voiceAssistantStatus = nextStatus;
    } else if (state.voiceAssistantActive) {
      state.voiceAssistantStatus = state.voiceAssistantMuted ? 'muted' : (voiceSocket.isMicActive?.() ? 'listening' : 'ready');
    } else {
      state.voiceAssistantStatus = 'inactive';
    }
    refreshSpeechDiagnostics();
  }

  function trackDeviceConnectionLifecycle(deviceList) {
    for (const dev of deviceList) {
      const prev = deviceOnlineStateById.get(dev.deviceId);
      const curr = dev.connectionStatus;
      deviceOnlineStateById.set(dev.deviceId, curr);
      // Clear greeted flag ONLY when the device genuinely goes offline so the next reconnection greets once.
      if (prev === 'online' && curr !== 'online') {
        writeSessionFlag(`medicare_voice_greeted:${dev.deviceId}`, null);
      }
    }
  }

  function maybeGreetConnectedDevice() {
    // Product experience greets once on voice initialization independent of ESP32 state.
    if (productExperience) return false;
    if (!state.voiceAssistantActive || state.voiceAssistantMuted || destroyed || !state.auth) return false;
    const dev = selectedDevice();
    if (!dev || !dev.active || dev.connectionStatus !== 'online') return false;
    const key = `medicare_voice_greeted:${dev.deviceId}`;
    if (readSessionFlag(key) === '1') return false;
    writeSessionFlag(key, '1');
    const greeting = PRODUCT_IDENTITY.managementGreetingAr;
    state.voiceLastGuidance = greeting;
    state.voiceExamStep = 'greeting';
    speakVoiceAssistant(greeting, {
      resumeAfter: true,
      allowCloud: false,
      priority: SPEECH_PRIORITY.GREETING,
      cacheable: true,
    });
    return true;
  }

  function applyConfirmedCompletedSnapshot(snap, session = null) {
    const expectedDeviceId = session?.deviceId ?? snap?.deviceId ?? state.selectedDeviceId;
    const validated = validateConfirmedCompletedSnapshot(snap, expectedDeviceId, session);
    if (!validated.valid) return false;
    const rec = validated.record;
    if (rec.deviceId === state.selectedDeviceId) {
      const current = state.latestConfirmedExam;
      if (!current || current.deviceId !== rec.deviceId || rec.endedAtMs >= current.endedAtMs) {
        state.latestConfirmedExam = rec;
      }
      state.latestConfirmedExamStatus = 'ready';
      state.latestConfirmedExamError = null;
    }
    return true;
  }

  async function loadLatestConfirmedExamForDevice(deviceId, sessions, opEpoch = authEpoch) {
    const seq = ++latestConfirmedLoadSeq;
    if (!deviceId) {
      state.latestConfirmedExam = null;
      state.latestConfirmedExamStatus = 'empty';
      state.latestConfirmedExamError = null;
      if (!destroyed && opEpoch === authEpoch) render();
      return;
    }

    const switchingDevice = state.latestConfirmedExam?.deviceId !== deviceId;
    if (switchingDevice) {
      state.latestConfirmedExam = null;
      state.latestConfirmedExamStatus = 'loading';
      state.latestConfirmedExamError = null;
    }

    const isStale = () =>
      destroyed ||
      opEpoch !== authEpoch ||
      seq !== latestConfirmedLoadSeq ||
      state.selectedDeviceId !== deviceId;

    try {
      // Track B: Prefer the single authoritative server-side latest-confirmed endpoint
      // (eliminates the 6-session cap blind spot and partial-failure misattribution).
      if (typeof api.getLatestConfirmedExam === 'function') {
        const authRes = await api.getLatestConfirmedExam(deviceId);
        if (isStale()) return;
        if (authRes?.status === 'found' && authRes.record) {
          const rec = authRes.record;
          const validated = validateConfirmedCompletedSnapshot(
            {
              sessionId: rec.sessionId,
              deviceId: rec.deviceId,
              examScope: rec.examScope,
              sessionStatus: rec.sessionStatus,
              startedAtUtc: rec.startedAtUtc,
              endedAtUtc: rec.endedAtUtc,
              surfaceTemperatureC: rec.surfaceTemperatureC,
              heartRateBpm: rec.heartRateBpm,
              spo2Percent: rec.spo2Percent,
              weightKg: rec.weightKg,
              bmi: rec.bmi,
              bodyComposition: rec.bodyComposition,
              heightCmUsedForBmi: rec.heightCmUsedForBmi,
              unrequestedFields: rec.unrequestedFields,
            },
            deviceId,
          );
          if (validated.valid) {
            state.latestConfirmedExam = validated.record;
            state.latestConfirmedExamStatus = 'ready';
            state.latestConfirmedExamError = null;
            render();
            return;
          }
        }
        state.latestConfirmedExam = null;
        state.latestConfirmedExamStatus = 'empty';
        state.latestConfirmedExamError = null;
        render();
        return;
      }

      const res = await resolveLatestConfirmedExam(
        deviceId,
        sessions,
        (sid) => api.getSessionSnapshot(sid),
        { maxCandidates: 6, isStale },
      );
      if (isStale() || res.status === 'stale') return;

      if (res.status === 'ready' && res.record) {
        const current = state.latestConfirmedExam;
        if (!current || current.deviceId !== deviceId || res.record.endedAtMs >= current.endedAtMs) {
          state.latestConfirmedExam = res.record;
        }
        state.latestConfirmedExamStatus = 'ready';
        state.latestConfirmedExamError = null;
      } else if (res.status === 'incomplete_verification' || res.status === 'error') {
        state.latestConfirmedExam = null;
        state.latestConfirmedExamStatus = 'error';
        state.latestConfirmedExamError = res.error || 'تعذر التحقق الكامل من أحدث فحص مكتمل.';
      } else {
        if (!state.latestConfirmedExam || state.latestConfirmedExam.deviceId !== deviceId) {
          state.latestConfirmedExam = null;
          state.latestConfirmedExamStatus = 'empty';
          state.latestConfirmedExamError = null;
        }
      }
    } catch (err) {
      if (isStale()) return;
      if (handleAuthFailureIfUnauthorized(err, opEpoch)) return;
      if (!state.latestConfirmedExam || state.latestConfirmedExam.deviceId !== deviceId) {
        state.latestConfirmedExam = null;
        state.latestConfirmedExamStatus = 'error';
        state.latestConfirmedExamError = 'تعذر تحميل آخر نتائج الفحص المؤكدة حاليًا. تحقق من الاتصال ثم أعد المحاولة.';
      }
    }
    if (!isStale()) render();
  }

  async function loadPersonalExams(opEpoch = authEpoch, pageOverride = null) {
    if (!state.auth || destroyed || opEpoch !== authEpoch || typeof api.listPersonalExams !== 'function') return;
    const seq = ++personalExamsLoadSeq;
    const page = pageOverride ?? state.personalExamsPage ?? 1;
    state.personalExamsPage = page;
    state.personalExamsLoading = true;
    state.personalExamsError = null;
    try {
      const f = state.personalExamFilters;
      const fromIso = f.from ? `${f.from}T00:00:00Z` : undefined;
      const toIso = f.to ? `${f.to}T23:59:59Z` : undefined;
      const res = await api.listPersonalExams({
        status: f.status,
        examType: f.examType,
        from: fromIso,
        to: toIso,
        q: f.q,
        page,
        pageSize: state.personalExamsPageSize,
      });
      if (destroyed || opEpoch !== authEpoch || seq !== personalExamsLoadSeq) return;
      state.personalExams = Array.isArray(res?.items) ? res.items : [];
      state.personalExamsTotal = Number(res?.totalCount ?? state.personalExams.length);
      state.personalExamsHasMore = Boolean(res?.hasMore);
      if (
        state.selectedPersonalExamId &&
        !state.personalExams.some((i) => i.sessionId === state.selectedPersonalExamId)
      ) {
        state.selectedPersonalExamId = null;
        state.selectedPersonalExamDetail = null;
      }
      if (!state.selectedPersonalExamId && state.personalExams.length > 0) {
        const firstId = state.personalExams[0].sessionId;
        state.selectedPersonalExamId = firstId;
        void loadPersonalExamDetail(firstId, opEpoch);
      }
    } catch (err) {
      if (destroyed || opEpoch !== authEpoch || seq !== personalExamsLoadSeq) return;
      if (handleAuthFailureIfUnauthorized(err, opEpoch)) return;
      state.personalExamsError = err instanceof Error ? err.message : 'تعذر تحميل سجل الفحوصات الشخصي.';
    } finally {
      if (!destroyed && opEpoch === authEpoch && seq === personalExamsLoadSeq) {
        state.personalExamsLoading = false;
        render();
      }
    }
  }

  async function loadPersonalExamDetail(sessionId, opEpoch = authEpoch) {
    if (!state.auth || !sessionId || destroyed || opEpoch !== authEpoch || typeof api.getPersonalExamDetail !== 'function') return;
    const seq = ++personalExamDetailSeq;
    state.selectedPersonalExamId = sessionId;
    state.personalExamDetailLoading = true;
    render();
    try {
      const detail = await api.getPersonalExamDetail(sessionId);
      if (destroyed || opEpoch !== authEpoch || seq !== personalExamDetailSeq || state.selectedPersonalExamId !== sessionId) return;
      state.selectedPersonalExamDetail = detail ?? null;
    } catch (err) {
      if (destroyed || opEpoch !== authEpoch || seq !== personalExamDetailSeq) return;
      if (handleAuthFailureIfUnauthorized(err, opEpoch)) return;
      state.personalExamsError = err instanceof Error ? err.message : 'تعذر تحميل تفاصيل الفحص.';
    } finally {
      if (!destroyed && opEpoch === authEpoch && seq === personalExamDetailSeq) {
        state.personalExamDetailLoading = false;
        render();
      }
    }
  }

  async function loadHealthAnalytics(opEpoch = authEpoch) {
    if (!state.auth || destroyed || opEpoch !== authEpoch || typeof api.getHealthAnalytics !== 'function') return;
    const seq = ++analyticsLoadSeq;
    state.analyticsLoading = true;
    state.analyticsError = null;
    try {
      const data = await api.getHealthAnalytics({
        range: state.analyticsRange,
        examType: state.analyticsExamType,
      });
      if (destroyed || opEpoch !== authEpoch || seq !== analyticsLoadSeq) return;
      state.analyticsData = data ?? null;
      const confirmed = state.personalExams.filter((e) => e.sessionStatus === 'completed' && e.hasConfirmedStableMeasurement);
      if (confirmed.length >= 2 && (!state.compareExamAId || !state.compareExamBId)) {
        state.compareExamAId = confirmed[0].sessionId;
        state.compareExamBId = confirmed[1].sessionId;
      }
    } catch (err) {
      if (destroyed || opEpoch !== authEpoch || seq !== analyticsLoadSeq) return;
      if (handleAuthFailureIfUnauthorized(err, opEpoch)) return;
      state.analyticsError = err instanceof Error ? err.message : 'تعذر تحميل التحليلات الصحية.';
    } finally {
      if (!destroyed && opEpoch === authEpoch && seq === analyticsLoadSeq) {
        state.analyticsLoading = false;
        render();
      }
    }
  }

  async function loadHealthProfile(opEpoch = authEpoch) {
    if (!state.auth || destroyed || opEpoch !== authEpoch || typeof api.getHealthProfile !== 'function') return;
    try {
      const res = await api.getHealthProfile();
      if (destroyed || opEpoch !== authEpoch) return;
      state.healthProfile = res?.profile ?? null;
      state.healthProfileLoaded = true;
      render();
    } catch (err) {
      if (destroyed || opEpoch !== authEpoch) return;
      handleAuthFailureIfUnauthorized(err, opEpoch);
    }
  }

  async function handleSaveHealthProfile(formEl) {
    if (!state.auth || state.healthProfileSaving || typeof api.saveHealthProfile !== 'function') return;
    const opEpoch = authEpoch;
    const preferredName = formEl.querySelector('#profile-preferred-name')?.value?.trim() || null;
    const ageRaw = formEl.querySelector('#profile-age')?.value?.trim() ?? '';
    const ageYears = ageRaw !== '' ? Number(ageRaw) : null;
    const heightRaw = formEl.querySelector('#profile-height-cm')?.value?.trim() ?? '';
    const heightCm = heightRaw !== '' ? Number(heightRaw) : null;
    const birthDate = formEl.querySelector('#profile-birth-date')?.value?.trim() || null;
    const chronicConditions = formEl.querySelector('#profile-chronic')?.value?.trim() || null;
    const allergies = formEl.querySelector('#profile-allergies')?.value?.trim() || null;
    const currentMedications = formEl.querySelector('#profile-medications')?.value?.trim() || null;
    const shareWithAiConsent = Boolean(formEl.querySelector('#profile-share-ai')?.checked);

    state.healthProfileSaving = true;
    state.healthProfileError = null;
    state.healthProfileMessage = null;
    render();
    try {
      const res = await api.saveHealthProfile({
        preferredName,
        ageYears: Number.isFinite(ageYears) ? ageYears : null,
        heightCm: Number.isFinite(heightCm) ? heightCm : null,
        birthDate,
        chronicConditions,
        allergies,
        currentMedications,
        shareWithAiConsent,
      });
      if (destroyed || opEpoch !== authEpoch) return;
      state.healthProfile = res?.profile ?? null;
      state.healthProfileLoaded = true;
      state.healthProfileMessage = 'تم حفظ الملف الصحي الشخصي بنجاح.';
    } catch (err) {
      if (destroyed || opEpoch !== authEpoch) return;
      if (handleAuthFailureIfUnauthorized(err, opEpoch)) return;
      state.healthProfileError = err instanceof Error ? err.message : 'تعذر حفظ الملف الصحي الشخصي.';
    } finally {
      if (!destroyed && opEpoch === authEpoch) {
        state.healthProfileSaving = false;
        render();
      }
    }
  }

  async function handleDeleteHealthProfile() {
    if (!state.auth || state.healthProfileSaving || typeof api.deleteHealthProfile !== 'function') return;
    const opEpoch = authEpoch;
    state.healthProfileSaving = true;
    state.healthProfileError = null;
    state.healthProfileMessage = null;
    render();
    try {
      await api.deleteHealthProfile();
      if (destroyed || opEpoch !== authEpoch) return;
      state.healthProfile = null;
      state.healthProfileMessage = 'تم حذف الملف الصحي الشخصي بالكامل من الخادم.';
    } catch (err) {
      if (destroyed || opEpoch !== authEpoch) return;
      if (handleAuthFailureIfUnauthorized(err, opEpoch)) return;
      state.healthProfileError = err instanceof Error ? err.message : 'تعذر حذف الملف الصحي الشخصي.';
    } finally {
      if (!destroyed && opEpoch === authEpoch) {
        state.healthProfileSaving = false;
        render();
      }
    }
  }

  async function openHealthReport(sessionId, opEpoch = authEpoch) {
    if (!state.auth || !sessionId || typeof api.getExamReport !== 'function') return;
    const seq = ++reportLoadSeq;
    state.reportModalOpen = true;
    state.reportExamId = sessionId;
    state.reportLoading = true;
    state.reportError = null;
    render();
    try {
      const data = await api.getExamReport(sessionId, {
        includeProfile: state.reportIncludeProfile,
        includeSummary: state.reportIncludeSummary,
      });
      if (destroyed || opEpoch !== authEpoch || seq !== reportLoadSeq) return;
      state.reportData = data ?? null;
    } catch (err) {
      if (destroyed || opEpoch !== authEpoch || seq !== reportLoadSeq) return;
      if (handleAuthFailureIfUnauthorized(err, opEpoch)) return;
      state.reportError = err instanceof Error ? err.message : 'تعذر تجهيز التقرير الصحي.';
    } finally {
      if (!destroyed && opEpoch === authEpoch && seq === reportLoadSeq) {
        state.reportLoading = false;
        render();
      }
    }
  }

  async function completeExamAndNarrateResults(sessionId, opEpoch = authEpoch) {
    if (!productExperience || !sessionId || destroyed || opEpoch !== authEpoch || state.voiceEmergencyActive) return;
    if (autoFinishInFlightSessionId === sessionId || autoFinishedSessionIds.has(sessionId)) return;

    autoFinishInFlightSessionId = sessionId;
    state.examFinishFailedSessionId = null;
    state.examVoiceCyclePhase = 'finishing';
    syncExamMicSuspension(true);
    render();

    const finishedScope = examGuidance.getScope?.() ?? 'full';
    try {
      const updated = await api.finishSession(sessionId);
      if (destroyed || opEpoch !== authEpoch) return;
      autoFinishedSessionIds.add(sessionId);
      state.sessions = upsertSession(state.sessions, updated);
      if (state.selectedSessionDetails && state.selectedSessionDetails.session.id === updated.id) {
        state.selectedSessionDetails = { ...state.selectedSessionDetails, session: updated };
      }
      state.conversationExamSessionId = updated.id;
      state.lastCompletedExamScope = finishedScope;

      let snap = null;
      try {
        snap = await api.getSessionSnapshot(updated.id);
      } catch {
        try {
          const det = await api.getSessionDetails(updated.id);
          snap = det?.snapshot ?? null;
        } catch {}
      }
      if (destroyed || opEpoch !== authEpoch) return;

      const reportedSymptoms = extractRecentSymptomsAr(ephemeralVoiceHistory);
      const narration = buildAuthoritativeResultNarration(snap, {
        scope: finishedScope,
        reportedSymptoms,
      });

      if (snap) {
        state.lastCompletedSnapshot = snap;
        state.showHistoricalResults = Boolean(narration.hasConfirmedResults);
        applyConfirmedCompletedSnapshot(snap, updated);
      }
      if (productExperience) {
        void loadPersonalExams(opEpoch, 1);
      }
      if (voiceSocket.isConnected()) {
        voiceSocket.updateConfig({ sessionId: updated.id, linkExamId: updated.id });
      }
      if (activeHybridConversationId && typeof api.linkExamToConversationSummary === 'function') {
        void api.linkExamToConversationSummary(activeHybridConversationId, updated.id).catch(() => undefined);
      }

      // Reset guided controller cleanly so a repeated exam starts with zero stale readings.
      examGuidance.reset();
      state.examVoiceCyclePhase = 'narrating_results';
      state.voiceExamStep = 'complete';
      state.voiceLastGuidance = narration.spokenText;

      // Preserve continuity across pre-exam symptoms and newly measured results in ephemeral history.
      ephemeralVoiceHistory = [
        ...ephemeralVoiceHistory,
        { role: 'assistant', content: narration.spokenText.slice(0, MAX_MESSAGE_LENGTH) },
      ].slice(-10);

      if (state.voiceAssistantActive && !state.voiceAssistantMuted && !state.voiceUserStopped && !state.voiceEmergencyActive) {
        // Do NOT display the full narration as spoken before playback actually begins;
        // onSegmentStart updates voiceCaption synchronously as each segment starts playing.
        state.voiceCaption = 'جارٍ تجهيز النتائج...';
        speakVoiceAssistant(narration.spokenText, {
          resumeAfter: true,
          allowCloud: productExperience,
          priority: SPEECH_PRIORITY.EXAM_STAGE,
          cacheable: false,
          examRole: 'result_narration',
        });
      } else {
        state.voiceCaption = narration.spokenText;
        state.examVoiceCyclePhase = null;
        syncExamMicSuspension(false);
        render();
      }
    } catch (err) {
      if (destroyed || opEpoch !== authEpoch) return;
      if (handleAuthFailureIfUnauthorized(err, opEpoch)) return;
      // Preserve accepted measurements on server finish failure — NEVER reset exam from step 0!
      state.sessionError = err instanceof Error ? err.message : 'تعذر إنهاء الجلسة تلقائيًا.';
      state.examFinishFailedSessionId = sessionId;
      state.examVoiceCyclePhase = null;
      syncExamMicSuspension(false);
      if (state.voiceAssistantActive && !state.voiceAssistantMuted && !state.voiceUserStopped && !state.voiceEmergencyActive) {
        speakVoiceAssistant('تم أخذ القياسات وحفظها مؤقتًا، لكن تعذر إنهاء الجلسة على الخادم الآن. يمكنك إعادة محاولة الإنهاء.', {
          resumeAfter: true,
          allowCloud: productExperience,
          priority: SPEECH_PRIORITY.COMMAND,
        });
      } else {
        render();
      }
    } finally {
      if (autoFinishInFlightSessionId === sessionId) {
        autoFinishInFlightSessionId = null;
      }
    }
  }

  async function launchScopedProductExam(
    rawScope = 'full',
    { fromUserGesture = true, opEpoch = authEpoch } = {},
  ) {
    if (!productExperience || destroyed || opEpoch !== authEpoch) return;
    if (examStartInFlight || state.busyAction !== null) return;

    const scope =
      rawScope === 'temperature' || rawScope === 'pulse' || rawScope === 'weight'
        ? rawScope
        : 'full';
    clearExamOffer();

    const dev = selectedDevice();
    if (!dev || !dev.active) {
      const msg = 'لا يوجد جهاز فحص مفعّل حاليًا. افتح الإعدادات لتسجيل جهاز فحص أو تفعيله قبل بدء الفحص.';
      state.homeExamNotice = { kind: 'no_device', message: msg };
      if (!fromUserGesture && state.voiceAssistantActive && !state.voiceAssistantMuted && !state.voiceUserStopped) {
        speakVoiceAssistant(msg, {
          resumeAfter: true,
          allowCloud: true,
          priority: SPEECH_PRIORITY.COMMAND,
        });
      } else {
        state.sessionError = msg;
        render();
      }
      return;
    }
    if (dev.connectionStatus !== 'online') {
      const msg = 'جهاز الفحص غير متصل حاليًا. يرجى تشغيل الجهاز والتأكد من اتصاله بالشبكة ثم المحاولة مجددًا.';
      state.homeExamNotice = { kind: 'offline', message: msg };
      if (!fromUserGesture && state.voiceAssistantActive && !state.voiceAssistantMuted && !state.voiceUserStopped) {
        speakVoiceAssistant(msg, {
          resumeAfter: true,
          allowCloud: true,
          priority: SPEECH_PRIORITY.COMMAND,
        });
      } else {
        state.sessionError = msg;
        render();
      }
      return;
    }

    state.homeExamNotice = null;

    // Never create duplicate sessions if an examination is already active; switch to Robot & resume lifecycle.
    if (activeSession()) {
      state.mobileTab = 'voice';
      state.conversationExamSessionId = activeSession().id;
      syncVoiceSocketConfig();
      render();
      if (!state.voiceAssistantActive && !state.voiceUserStopped && !state.voiceAssistantMuted) {
        await autoInitializeVoiceExperience(opEpoch, { fromUserGesture, skipGreeting: true });
        if (destroyed || opEpoch !== authEpoch || state.mobileTab !== 'voice') return;
      }
      processExamOrchestration();
      return;
    }

    examStartInFlight = true;
    try {
      state.mobileTab = 'voice';
      state.voiceEmergencyActive = false;
      state.showHistoricalResults = false;
      // Engage full-cycle mic suspension BEFORE voice initialization, session creation, or exam intro.
      state.examVoiceCyclePhase = 'starting';
      syncExamMicSuspension(true);
      examGuidance.reset();
      examGuidance.setScope?.(scope);
      render();

      // Unified voice initialization (same rules as navigating to Robot tab, skipping welcome greeting
      // so the exam intro/guidance never collides with the session greeting).
      if (!state.voiceAssistantActive && !state.voiceUserStopped && !state.voiceAssistantMuted) {
        await autoInitializeVoiceExperience(opEpoch, { fromUserGesture, skipGreeting: true });
        if (destroyed || opEpoch !== authEpoch) return;
        if (state.mobileTab !== 'voice') {
          state.examVoiceCyclePhase = null;
          syncExamMicSuspension(false);
          return;
        }
        // Re-assert exam mic suspension idempotently after WSS/mic setup.
        syncExamMicSuspension(true);
      }

      if (!activeSession()) {
        await handleStartSession({ preserveVoiceConversation: true, scope, skipAutoOrchestrate: true });
        if (destroyed || opEpoch !== authEpoch) return;
        if (state.sessionError || !activeSession()) {
          state.examVoiceCyclePhase = null;
          syncExamMicSuspension(false);
          const errMsg = state.sessionError
            ? `تعذر بدء جلسة الفحص: ${state.sessionError}`
            : 'تعذر بدء جلسة الفحص حاليًا.';
          if (state.voiceAssistantActive && !state.voiceAssistantMuted && !state.voiceUserStopped) {
            speakVoiceAssistant(errMsg, {
              resumeAfter: true,
              allowCloud: true,
              priority: SPEECH_PRIORITY.COMMAND,
            });
          } else {
            state.voiceCaption = errMsg;
            render();
          }
          return;
        }
      } else {
        state.conversationExamSessionId = activeSession().id;
        syncVoiceSocketConfig();
      }

      // P31: Jump directly into Step 0 guidance (zero redundant 3.5-second intro turn!) so the
      // user hears immediate, RAM-cached actionable guidance for the exact requested scope.
      state.examVoiceCyclePhase = 'guiding';
      state.voiceExamStep = scope === 'weight' ? 'weight' : scope === 'pulse' ? 'pulse' : 'presence';
      processExamOrchestration();
    } finally {
      examStartInFlight = false;
    }
  }

  async function startProductExamFlow(scope = 'full', opEpoch = authEpoch) {
    return launchScopedProductExam(scope, { fromUserGesture: false, opEpoch });
  }

  function executeRetryExamStep() {
    const retryCue = examGuidance.retryStep?.(serverNowMs());
    if (!retryCue) return false;
    state.voiceLastGuidance = retryCue.text;
    state.voiceExamStep = retryCue.key;
    if (productExperience && !state.voiceEmergencyActive) {
      state.examVoiceCyclePhase = 'guiding';
      syncExamMicSuspension(true);
    }
    if (state.voiceAssistantActive && !state.voiceAssistantMuted && !state.voiceUserStopped && !state.voiceEmergencyActive) {
      examGuidance.setInstructionSpeaking?.(true, serverNowMs());
      speakVoiceAssistant(retryCue.text, {
        resumeAfter: false,
        allowCloud: productExperience,
        priority: SPEECH_PRIORITY.EXAM_STAGE,
        examRole: 'step_instruction',
      });
    } else {
      state.voiceCaption = retryCue.text;
    }
    render();
    return true;
  }

  function executeSkipExamStep() {
    const act = activeSession();
    if (!act) return false;
    const skipCue = examGuidance.skipStep?.(serverNowMs());
    if (!skipCue) return false;
    state.voiceLastGuidance = skipCue.text;
    state.voiceExamStep = skipCue.key;
    if (skipCue.key === 'complete') {
      void completeExamAndNarrateResults(act.id, authEpoch);
      return true;
    }
    if (productExperience && !state.voiceEmergencyActive) {
      state.examVoiceCyclePhase = 'guiding';
      syncExamMicSuspension(true);
    }
    if (state.voiceAssistantActive && !state.voiceAssistantMuted && !state.voiceUserStopped && !state.voiceEmergencyActive) {
      examGuidance.setInstructionSpeaking?.(true, serverNowMs());
      speakVoiceAssistant(skipCue.text, {
        resumeAfter: false,
        allowCloud: productExperience,
        priority: SPEECH_PRIORITY.EXAM_STAGE,
        examRole: 'step_instruction',
      });
    } else {
      state.voiceCaption = skipCue.text;
    }
    render();
    return true;
  }

  function processExamOrchestration() {
    if (!productExperience || destroyed || !state.auth) return;

    // Emergency safety priority: halt ALL automatic exam progression and conflicting exam speech
    // until the user explicitly exits emergency state or cancels/restarts the exam.
    if (state.voiceEmergencyActive) {
      syncExamMicSuspension(false);
      updateProductRobot();
      return;
    }

    const actSess = activeSession();
    const dev = selectedDevice();
    if (!actSess) {
      if (state.examVoiceCyclePhase !== 'starting' && state.examVoiceCyclePhase !== 'finishing' && state.examVoiceCyclePhase !== 'narrating_results') {
        examGuidance.reset();
        state.examVoiceCyclePhase = null;
        state.examFinishFailedSessionId = null;
        syncExamMicSuspension(false);
      }
      return;
    }

    // If auto-finish previously failed, keep accepted measurements intact and wait for explicit retry/cancel.
    if (state.examFinishFailedSessionId === actSess.id) {
      syncExamMicSuspension(false);
      updateProductRobot();
      return;
    }

    // Never evaluate sensor readings while opening phrase, auto-finish, or final result narration is running.
    if (
      state.examVoiceCyclePhase === 'starting' ||
      state.examVoiceCyclePhase === 'finishing' ||
      state.examVoiceCyclePhase === 'narrating_results'
    ) {
      syncExamMicSuspension(true);
      return;
    }

    if (state.examVoiceCyclePhase === null) {
      state.examVoiceCyclePhase = 'guiding';
    }

    const readings = state.selectedSessionDetails?.session?.id === actSess.id
      ? state.selectedSessionDetails.readings
      : [];
    const latestReading = readings.length > 0 ? readings[readings.length - 1] : null;
    const prevStep = examGuidance.progress?.()?.step ?? 0;

    // Single authoritative examGuidance.evaluate() call in product mode — NEVER called from render paths!
    const cue = examGuidance.evaluate({
      device: dev,
      session: actSess,
      latestReading,
      nowMs: serverNowMs(),
    });

    const prog = examGuidance.progress?.();
    const shouldHoldMic = Boolean(
      !state.voiceEmergencyActive &&
      (prog?.isExamCycleActive || state.examVoiceCyclePhase === 'finishing' || state.examVoiceCyclePhase === 'narrating_results'),
    );
    syncExamMicSuspension(shouldHoldMic);

    if (!cue) {
      updateProductRobot();
      return;
    }

    if (cue.key === 'complete') {
      void completeExamAndNarrateResults(actSess.id, authEpoch);
      return;
    }

    if (cue.key === 'offline' || cue.key === 'timeout') {
      syncExamMicSuspension(false);
    }

    if (cue.key === 'positioning') {
      state.voiceLastGuidance = cue.text;
      if (state.voiceAssistantActive && !state.voiceAssistantMuted && !state.voiceUserStopped) {
        speakVoiceAssistant(cue.text, {
          resumeAfter: false,
          allowCloud: true,
          priority: SPEECH_PRIORITY.REMINDER,
          cacheable: true,
        });
      } else {
        state.voiceCaption = cue.text;
        updateProductRobot();
      }
      return;
    }

    state.voiceLastGuidance = cue.text;
    state.voiceExamStep = cue.key;

    if (state.voiceAssistantActive && !state.voiceAssistantMuted && !state.voiceUserStopped) {
      const nextStep = prog?.step ?? prevStep;
      const isReminder = cue.key !== 'offline' && cue.key !== 'timeout' && nextStep === prevStep && prevStep >= 0 && state.voiceCaption === cue.text;
      const priority = isReminder ? SPEECH_PRIORITY.REMINDER : SPEECH_PRIORITY.EXAM_STAGE;
      const isStepInstruction =
        cue.key === 'presence' || cue.key === 'temperature' || cue.key === 'pulse' || cue.key === 'weight';
      if (isStepInstruction) {
        examGuidance.setInstructionSpeaking?.(true, serverNowMs());
      }
      speakVoiceAssistant(cue.text, {
        resumeAfter: cue.key === 'offline' || cue.key === 'timeout',
        allowCloud: true,
        priority,
        cacheable: true,
        examRole: isStepInstruction ? 'step_instruction' : null,
      });
    } else {
      state.voiceCaption = cue.text;
      updateProductRobot();
    }
  }

  function latestPositioningTelemetry() {
    const actSess = activeSession();
    const sessReadings =
      actSess && state.selectedSessionDetails?.session?.id === actSess.id
        ? state.selectedSessionDetails.readings
        : null;
    if (Array.isArray(sessReadings) && sessReadings.length > 0) {
      const latest = sessReadings[sessReadings.length - 1];
      if (latest?.positioningStatus || latest?.distanceMm != null) return latest;
    }
    const devLatest = state.deviceReadingsHistory?.[0] ?? null;
    if (devLatest && devLatest.deviceId === state.selectedDeviceId && (devLatest.positioningStatus || devLatest.distanceMm != null)) {
      return devLatest;
    }
    const diag = selectedDevice()?.diagnostics ?? null;
    if (diag && (diag.positioningStatus || diag.distanceMm != null)) {
      return {
        distanceMm: diag.distanceMm ?? null,
        positioningStatus: diag.positioningStatus ?? null,
        proximityState: diag.proximityState ?? null,
      };
    }
    return null;
  }

  function maybeHandleIdleProximityGreeting(device) {
    if (!productExperience || destroyed || !state.auth || !device) return;
    if (device.deviceId !== state.selectedDeviceId || !device.active || device.connectionStatus !== 'online') return;
    const diag = device.diagnostics;
    if (!diag || !diag.proximityState) return;
    const isBusyConversation =
      state.voiceAssistantStatus === 'speaking' ||
      state.voiceAssistantStatus === 'processing' ||
      state.voiceAssistantStatus === 'transcribing' ||
      state.voiceAssistantStatus === 'confirming';
    const eligible = Boolean(
      state.voiceAssistantActive &&
      !state.voiceAssistantMuted &&
      !state.voiceUserStopped &&
      !state.voiceEmergencyActive &&
      !activeSession() &&
      state.examVoiceCyclePhase === null &&
      !isBusyConversation,
    );
    const decision = proximityGreeting.observe({
      proximityState: diag.proximityState,
      distanceMm: diag.distanceMm ?? null,
      nowMs: serverNowMs(),
      eligible,
    });
    if (!decision.shouldGreet || !decision.text) return;
    state.voiceExamStep = 'greeting';
    speakVoiceAssistant(decision.text, {
      resumeAfter: true,
      allowCloud: true,
      priority: SPEECH_PRIORITY.GREETING,
      cacheable: true,
    });
  }

  function maybeTriggerExamGuidance() {
    if (productExperience) {
      processExamOrchestration();
      return;
    }
    if (
      !state.voiceAssistantActive ||
      state.voiceAssistantMuted ||
      destroyed ||
      !state.auth ||
      voiceResumeTimerId !== null ||
      state.voiceAssistantStatus === 'speaking' ||
      state.voiceAssistantStatus === 'processing' ||
      state.voiceAssistantStatus === 'transcribing' ||
      state.voiceAssistantStatus === 'confirming' ||
      activeSttOp?.owner === 'voice-assistant'
    ) {
      return;
    }
    const dev = selectedDevice();
    const sess = selectedSession();
    const readings = state.selectedSessionDetails?.session?.id === sess?.id
      ? state.selectedSessionDetails.readings
      : [];
    const latestReading = readings.length > 0 ? readings[readings.length - 1] : null;
    const prevStep = examGuidance.progress?.()?.step ?? 0;
    const cue = examGuidance.evaluate({
      device: dev,
      session: sess,
      latestReading,
      nowMs: serverNowMs(),
    });
    if (!cue) return;
    const nextStep = examGuidance.progress?.()?.step ?? prevStep;
    const isReminder = cue.key !== 'complete' && cue.key !== 'offline' && nextStep === prevStep && state.voiceLastGuidance !== null;
    const priority = isReminder ? SPEECH_PRIORITY.REMINDER : SPEECH_PRIORITY.EXAM_STAGE;
    const decision = coordinator.requestSpeech({
      priority,
      text: cue.text,
      key: cue.key,
      nowMs: serverNowMs(),
      isListeningActive: activeSttOp?.owner === 'voice-assistant' || voiceSocket.isMicActive?.(),
      hasInterimSpeech: Boolean(state.voiceInterimTranscript.trim()),
    });
    if (decision.action !== 'speak') return;

    state.voiceLastGuidance = cue.text;
    state.voiceExamStep = cue.key;
    speakVoiceAssistant(cue.text, {
      resumeAfter: true,
      allowCloud: false,
      priority,
      cacheable: true,
    });
  }

  function syncExamMicSuspension(shouldSuspendForExam) {
    const want = Boolean(shouldSuspendForExam);
    if (want) {
      micSuspension.suspend(MIC_SUSPEND_REASONS.EXAM_MEASUREMENT);
      voiceSocket.setSuspended?.(true, MIC_SUSPEND_REASONS.EXAM_MEASUREMENT);
      clearVoiceResumeTimer();
      bargeIn.stop();
      if (activeSttOp?.owner === 'voice-assistant') {
        cancelListeningOps(false);
      }
      state.voiceInterimTranscript = '';
      if (state.voiceAssistantActive && state.voiceAssistantStatus === 'listening') {
        state.voiceAssistantStatus = 'ready';
        coordinator.setState('ready');
      }
      return;
    }

    const res = micSuspension.resume(MIC_SUSPEND_REASONS.EXAM_MEASUREMENT);
    if (!res.changed) return;

    // Automatic recovery ONLY when no user/system suspension reason (mute/stop/logout/revoked) remains.
    if (res.canListen && state.voiceAssistantActive && !state.voiceAssistantMuted && !state.voiceUserStopped) {
      voiceSocket.setSuspended?.(false);
      if (state.voiceAssistantStatus !== 'speaking' && state.voiceAssistantStatus !== 'processing') {
        scheduleVoiceAutoResume(authEpoch, voiceModeSeq, 150);
      }
    }
  }

  function scheduleVoiceAutoResume(opEpoch, expectedModeSeq, delay = voiceResumeDelayMs) {
    clearVoiceResumeTimer();
    if (
      isPhysicalAudioOwnerActive() ||
      !state.voiceAssistantActive ||
      state.voiceAssistantMuted ||
      state.voiceUserStopped ||
      micSuspension.isSuspended() ||
      destroyed ||
      opEpoch !== authEpoch ||
      (typeof document !== 'undefined' && document.hidden)
    ) {
      return;
    }
    // When continuous WSS mic capture is active, microphone is already listening continuously!
    if (productExperience && voiceSocket.isConnected() && voiceSocket.isMicActive?.()) {
      const pending = voiceConfirm.getPending(serverNowMs());
      state.voicePendingConfirmation = pending;
      const nextSt = pending ? 'confirming' : 'listening';
      coordinator.setState(nextSt);
      state.voiceAssistantStatus = nextSt;
      render();
      return;
    }
    const voiceCaps = voice.getCapabilities();
    if (!voiceCaps.sttSupported) {
      state.voiceAssistantStatus = 'ready';
      render();
      return;
    }
    voiceResumeTimerId = setTimeout(() => {
      voiceResumeTimerId = null;
      if (
        destroyed ||
        opEpoch !== authEpoch ||
        expectedModeSeq !== voiceModeSeq ||
        !state.voiceAssistantActive ||
        state.voiceAssistantMuted ||
        state.voiceUserStopped ||
        state.voiceAssistantStatus === 'processing' ||
        state.voiceAssistantStatus === 'speaking' ||
        (typeof document !== 'undefined' && document.hidden)
      ) {
        return;
      }
      startVoiceAssistantListening();
    }, delay);
  }

  function finishVoiceSpeakingCycle(opEpoch, modeSeq, resumeAfter, expectedSpeakToken = null) {
    if (destroyed || opEpoch !== authEpoch) return;
    if (modeSeq !== voiceModeSeq) return;
    if (expectedSpeakToken !== null && expectedSpeakToken !== speakCycleSeq) return;

    clearExamSpeakWatchdog();
    bargeIn.stop();
    voiceSocket.setRobotSpeaking(false);
    voiceSocket.setRobotBusy?.(false);
    activeTtsOp = null;
    pendingWsSpeakToken = null;
    const finishedSpeak = activeExamSpeak && activeExamSpeak.token === speakCycleSeq ? activeExamSpeak : null;
    activeExamSpeak = null;

    const wasGreeting = state.voiceExamStep === 'greeting';
    if (wasGreeting) state.voiceExamStep = null;

    if (productExperience && finishedSpeak && !state.voiceEmergencyActive) {
      if (finishedSpeak.role === 'exam_intro') {
        state.examVoiceCyclePhase = 'guiding';
        processExamOrchestration();
        return;
      }

      if (finishedSpeak.role === 'step_instruction') {
        examGuidance.setInstructionSpeaking?.(false, serverNowMs());
        state.voiceAssistantStatus = state.voiceAssistantMuted ? 'muted' : 'ready';
        coordinator.setState(state.voiceAssistantStatus);
        render();
        processExamOrchestration();
        return;
      }

      if (finishedSpeak.role === 'result_narration') {
        state.examVoiceCyclePhase = null;
        state.voiceExamStep = null;
        syncExamMicSuspension(false);
      }
    } else if (finishedSpeak?.role === 'result_narration') {
      state.examVoiceCyclePhase = null;
      state.voiceExamStep = null;
      syncExamMicSuspension(false);
    }

    // Drain any deferred exam-stage cue queued while user or higher-priority speech was active
    // (never fire exam cues during active emergency state).
    const queued = state.voiceEmergencyActive ? null : coordinator.consumeQueuedCue();
    if (queued && state.voiceAssistantActive && !state.voiceAssistantMuted && !state.voiceUserStopped) {
      state.voiceLastGuidance = queued.text;
      state.voiceExamStep = queued.key;
      speakVoiceAssistant(queued.text, {
        resumeAfter: true,
        allowCloud: productExperience,
        priority: queued.priority,
        cacheable: true,
      });
      return;
    }

    const pending = voiceConfirm.getPending(serverNowMs());
    state.voicePendingConfirmation = pending;
    const isHandsFreeWs = productExperience && voiceSocket.isConnected() && voiceSocket.isMicActive?.();
    const nextSt = state.voiceAssistantMuted
      ? 'muted'
      : micSuspension.isSuspended()
        ? 'ready'
        : pending
          ? 'confirming'
          : isHandsFreeWs
            ? 'listening'
            : 'ready';
    coordinator.setState(nextSt);
    state.voiceAssistantStatus = nextSt;
    render();
    if (wasGreeting && productExperience && !state.voiceEmergencyActive && !activeSession() && !micSuspension.isExamSuspended()) {
      void maybeAnnounceProactiveReminders(opEpoch);
    }
    if (resumeAfter && state.voiceAssistantActive && !state.voiceAssistantMuted && !state.voiceUserStopped && !micSuspension.isSuspended()) {
      scheduleVoiceAutoResume(opEpoch, modeSeq);
    }
  }

  function handleSafeTtsFallback(remaining, callbacks, reason, voiceCaps) {
    refreshSpeechDiagnostics({ lastFallbackReason: reason ?? 'server_tts_unavailable' });
    // Never silently fall back to a Windows/OS male voice in product experience.
    if (productExperience && !voiceCaps.hasFemaleArabicVoice) {
      state.voiceAssistantError = 'تعذر تشغيل الصوت الأنثوي المحلي مؤقتًا؛ يظهر الرد نصيًا ويمكنك مواصلة الحديث.';
      callbacks.onEnd?.();
      return;
    }
    voice.speak(remaining, callbacks, detectSpokenLang(remaining));
  }

  function speakVoiceAssistant(
    text,
    {
      resumeAfter = true,
      allowCloud = false,
      priority = SPEECH_PRIORITY.USER_REPLY,
      cacheable = false,
      examRole = null,
      reminderReservation = null,
    } = {},
  ) {
    const releaseReservation = (reservation, reason) => {
      if (!reservation?.token) return;
      void api.releaseReminderReservation?.(reservation.token, reservation.ids).catch(() => undefined);
    };
    if (!state.voiceAssistantActive || destroyed) {
      releaseReservation(reminderReservation, 'inactive');
      return;
    }
    const opEpoch = authEpoch;
    const modeSeq = ++voiceModeSeq;
    const speakToken = ++speakCycleSeq;
    clearExamSpeakWatchdog();
    clearVoiceResumeTimer();
    if (activeSttOp) cancelListeningOps(false);
    stopTtsOps();
    if (reminderReservation?.token && Array.isArray(reminderReservation.ids) && reminderReservation.ids.length > 0) {
      reminderDelivery.arm({
        reservationToken: reminderReservation.token,
        reminderIds: reminderReservation.ids,
        speakToken,
        authEpoch: opEpoch,
        onAck: (token, ids) => {
          if (destroyed || opEpoch !== authEpoch) return;
          void api.ackReminderDelivery?.(token, ids)
            .then(() => loadRemindersAndFollowUp(opEpoch))
            .catch(() => undefined);
        },
        onRelease: (token, ids) => {
          void api.releaseReminderReservation?.(token, ids).catch(() => undefined);
        },
      });
    }
    lastSpokenAssistantText = String(text ?? '');
    pendingWsSpeakToken = null;
    activeExamSpeak = examRole
      ? { token: speakToken, role: examRole, sessionId: activeSession()?.id ?? state.conversationExamSessionId, resumeAfter }
      : null;
    if (productExperience && isExamOfferText(text)) {
      markExamOfferActive(serverNowMs(), detectOfferedExamScope(text) ?? 'full');
    } else if (productExperience && isChoiceOfferText(text)) {
      markChoiceOfferActive(serverNowMs());
    }

    if (state.voiceAssistantMuted) {
      reminderDelivery.abort({ speakToken, authEpoch: opEpoch, reason: 'muted' });
      state.voiceCaption = text;
      activeExamSpeak = null;
      if (examRole === 'step_instruction') examGuidance.setInstructionSpeaking?.(false, serverNowMs());
      if (examRole === 'result_narration') {
        state.examVoiceCyclePhase = null;
        syncExamMicSuspension(false);
      }
      coordinator.setState('muted');
      state.voiceAssistantStatus = 'muted';
      render();
      return;
    }

    // P27-B02-R02: When ESP32 #2 Audio Node owns audio output (activeAudioOwner === 'physical_device'),
    // route ALL spoken guidance, replies, results, and reminders exclusively to ESP32 #2 via
    // POST /api/v1/stations/{stationId}/speak — NEVER play audio on the laptop speakers!
    const physicalStation = getActiveRobotSpeakerStation();
    if (physicalStation && typeof api.speakOnStation === 'function') {
      localSpeech.stop();
      cloudSpeech.stop();
      voice.stopSpeaking();
      const hybrid = physicalStation.activeAudioOwner === 'hybrid';
      if (hybrid) {
        setHybridTurnPaused(true);
        voiceSocket.setRobotSpeaking?.(true);
      } else {
        voiceSocket.disconnect();
      }
      const controller = new AbortController();
      stationSpeakRequest = controller;
      activeTtsOp = { opId: ++ttsSeq, authEpoch: opEpoch, owner: 'voice-assistant', speakToken };
      coordinator.setState('speaking', priority);
      state.voiceAssistantStatus = 'speaking';
      state.voiceAssistantError = null;
      state.voiceCaption = text;
      render();
      const langCode = detectSpokenLang(text) === 'en-US' ? 'en' : 'ar';
      void api
        .speakOnStation(physicalStation.stationId, {
          text: String(text ?? ''),
          language: langCode,
          priority: String(priority),
        }, controller.signal)
        .then((res) => {
          if (destroyed || opEpoch !== authEpoch || speakToken !== speakCycleSeq || stationSpeakRequest !== controller) return;
          stationSpeakRequest = null;
          voiceSocket.setRobotSpeaking?.(false);
          voiceSocket.setRobotBusy?.(false);
          setHybridTurnPaused(false);
          if (res?.delivered) {
            reminderDelivery.confirmPlaybackStarted({ speakToken, authEpoch: opEpoch });
            finishVoiceSpeakingCycle(opEpoch, modeSeq, resumeAfter, speakToken);
            return;
          }
          if (res?.fallbackToBrowser) {
            // A synthesis/worker failure is not evidence of a disconnected board.
            // Keep its true status and surface the readable reply instead of inventing an offline state.
            if (hybrid && res.reason !== 'audio_node_disconnected' && res.reason !== 'audio_owner_web_client') {
              reminderDelivery.abort({ speakToken, authEpoch: opEpoch, reason: res.reason ?? 'station_speak_unavailable' });
              state.voiceAssistantError = 'الصوت غير متاح مؤقتًا على الروبوت. الرد ظاهر نصيًا؛ يمكنك المتابعة.';
              recoverActiveExamSpeakOnFailure(opEpoch, modeSeq, speakToken, res.reason ?? 'station_speak_unavailable');
              return;
            }
            state.stations = state.stations.map((s) =>
              s.stationId === physicalStation.stationId
                ? { ...s, activeAudioOwner: 'web_client', audioNodeSocketConnected: false, audioFallbackToBrowser: true }
                : s,
            );
            syncPhysicalAudioRouting(opEpoch);
            speakVoiceAssistant(text, { resumeAfter, allowCloud, priority, cacheable, examRole, reminderReservation });
            return;
          }
          reminderDelivery.abort({ speakToken, authEpoch: opEpoch, reason: res?.reason ?? 'station_speak_failed' });
          state.voiceAssistantError = 'تعذر تأكيد تشغيل الصوت على الروبوت. الرد ظاهر نصيًا؛ يمكنك المتابعة.';
          recoverActiveExamSpeakOnFailure(opEpoch, modeSeq, speakToken, res?.reason ?? 'station_speak_failed');
        })
        .catch(() => {
          if (destroyed || opEpoch !== authEpoch || speakToken !== speakCycleSeq || stationSpeakRequest !== controller) return;
          stationSpeakRequest = null;
          voiceSocket.setRobotSpeaking?.(false);
          voiceSocket.setRobotBusy?.(false);
          setHybridTurnPaused(false);
          state.voiceAssistantError = 'تعذر تشغيل الصوت على الروبوت. الرد ظاهر نصيًا.';
          reminderDelivery.abort({ speakToken, authEpoch: opEpoch, reason: 'station_speak_error' });
          recoverActiveExamSpeakOnFailure(opEpoch, modeSeq, speakToken, 'station_speak_error');
        });
      return;
    }

    // Unified WSS streaming pipeline (same local SILMA female voice for greetings, guidance, commands & replies).
    // Caption updates synchronously when audio_segment playback starts rather than dumping full text early.
    const isArabic = detectSpokenLang(text) === 'ar-SA';
    if (productExperience && voiceSocket.isConnected() && state.localSpeechReady && isArabic) {
      pendingWsSpeakToken = speakToken;
      coordinator.setState('speaking', priority);
      state.voiceAssistantStatus = 'speaking';
      state.voiceAssistantError = null;
      voiceSocket.setRobotBusy?.(true);
      syncVoiceSocketConfig();
      render();
      if (examRole) {
        armExamSpeakWatchdog(opEpoch, modeSeq, speakToken, resumeAfter, 25000);
      }
      voiceSocket.speakLocal(text, allowCloud);
      return;
    }

    const voiceCaps = voice.getCapabilities();
    const useLocalWorkerTts = productExperience && state.localSpeechReady && isArabic;
    const useCloud = !useLocalWorkerTts && productExperience && allowCloud && state.cloudSpeechConsent &&
      state.capabilities?.cloudSpeechAvailable && isArabic;
    if (!voiceCaps.ttsSupported && !useCloud && !useLocalWorkerTts) {
      reminderDelivery.abort({ speakToken, authEpoch: opEpoch, reason: 'tts_unsupported' });
      state.voiceCaption = text;
      state.voiceAssistantError = 'المتصفح لا يدعم النطق الصوتي؛ يظهر الرد نصيًا.';
      finishVoiceSpeakingCycle(opEpoch, modeSeq, resumeAfter, speakToken);
      return;
    }

    const opId = ++ttsSeq;
    activeTtsOp = { opId, authEpoch: opEpoch, owner: 'voice-assistant', speakToken };
    coordinator.setState('speaking', priority);
    state.voiceAssistantStatus = 'speaking';
    state.voiceAssistantError = null;
    if (!useLocalWorkerTts && !useCloud) state.voiceCaption = text;
    voiceSocket.setRobotSpeaking(true);
    render();

    const finishSpeaking = () => {
      if (destroyed || opEpoch !== authEpoch || activeTtsOp?.opId !== opId || speakToken !== speakCycleSeq) return;
      // If TTS ended without ever starting audible playback, release instead of falsely acknowledging!
      reminderDelivery.abort({ speakToken, authEpoch: opEpoch, reason: 'ended_without_playback' });
      finishVoiceSpeakingCycle(opEpoch, modeSeq, resumeAfter, speakToken);
    };

    const callbacks = {
      onStart: () => {
        if (destroyed || opEpoch !== authEpoch || activeTtsOp?.opId !== opId || speakToken !== speakCycleSeq) return;
        reminderDelivery.confirmPlaybackStarted({ speakToken, authEpoch: opEpoch });
        state.voiceAssistantStatus = 'speaking';
        render();
      },
      onSegmentStart: (_idx, segText) => {
        if (destroyed || opEpoch !== authEpoch || activeTtsOp?.opId !== opId || speakToken !== speakCycleSeq) return;
        reminderDelivery.confirmPlaybackStarted({ speakToken, authEpoch: opEpoch });
        if (segText) {
          state.voiceCaption = segText;
          updateProductRobot();
        }
      },
      onEnd: finishSpeaking,
      onError: (err) => {
        if (destroyed || opEpoch !== authEpoch || activeTtsOp?.opId !== opId || speakToken !== speakCycleSeq) return;
        reminderDelivery.abort({ speakToken, authEpoch: opEpoch, reason: err?.code ?? 'tts_error' });
        state.voiceAssistantError = err?.message ?? 'تعذر تشغيل الصوت حاليًا.';
        recoverActiveExamSpeakOnFailure(opEpoch, modeSeq, speakToken, err?.code ?? 'tts_error');
      },
    };
    if (productExperience && !voiceSocket.isConnected()) {
      void bargeIn.start((lease) => {
        if (destroyed || opEpoch !== authEpoch || activeTtsOp?.opId !== opId || !state.voiceAssistantActive) {
          lease?.release();
          return;
        }
        interruptVoiceReply(lease);
      });
    }
    if (useLocalWorkerTts) {
      void localSpeech.speak(
        text,
        {
          ...callbacks,
          onFallback: (remaining, reason) => {
            if (destroyed || opEpoch !== authEpoch || activeTtsOp?.opId !== opId) return;
            if (allowCloud && state.cloudSpeechConsent && state.capabilities?.cloudSpeechAvailable) {
              void cloudSpeech.speak(remaining, {
                ...callbacks,
                onFallback: (rem2, r2) => {
                  if (destroyed || opEpoch !== authEpoch || activeTtsOp?.opId !== opId) return;
                  handleSafeTtsFallback(rem2, callbacks, r2, voiceCaps);
                },
              }, { cacheable });
            } else {
              handleSafeTtsFallback(remaining, callbacks, reason, voiceCaps);
            }
          },
        },
        { cacheable, maxChunkChars: 95 },
      );
    } else if (useCloud) {
      void cloudSpeech.speak(
        text,
        {
          ...callbacks,
          onFallback: (remaining, reason) => {
            if (destroyed || opEpoch !== authEpoch || activeTtsOp?.opId !== opId) return;
            handleSafeTtsFallback(remaining, callbacks, reason, voiceCaps);
          },
        },
        { cacheable },
      );
    } else {
      voice.speak(text, callbacks, detectSpokenLang(text));
    }
  }

  function interruptVoiceReply(lease = null) {
    if (!state.voiceAssistantActive || state.voiceAssistantMuted || micSuspension.isExamSuspended() || destroyed || !state.auth) {
      lease?.release();
      return;
    }
    state.voiceEmergencyActive = false;
    state.voiceInterruptedUntilMs = serverNowMs() + 900;
    stopVoiceAssistantActivity('ready');
    state.voiceCaption = 'تفضل، أستمع إليك.';
    render();
    if (lease) startVoiceAssistantListening(lease);
    else scheduleVoiceAutoResume(authEpoch, voiceModeSeq, 150);
  }

  function startVoiceAssistantListening(lease = null) {
    if (isPhysicalAudioOwnerActive() || !state.voiceAssistantActive || destroyed || !state.auth || state.voiceAssistantMuted ||
        micSuspension.isSuspended() ||
        state.voiceAssistantStatus === 'processing' || (typeof document !== 'undefined' && document.hidden)) {
      lease?.release();
      return;
    }
    const opEpoch = authEpoch;
    const modeSeq = ++voiceModeSeq;
    clearVoiceResumeTimer();
    stopTtsOps();
    if (activeSttOp) cancelListeningOps(false);

    const voiceCaps = voice.getCapabilities();
    if (!voiceCaps.sttSupported) {
      lease?.release();
      state.voiceAssistantError = 'المتصفح الحالي لا يدعم الميكروفون عبر Web Speech (STT). يمكنك استخدام الدردشة النصية.';
      state.voiceAssistantStatus = 'ready';
      render();
      return;
    }

    const opId = ++sttSeq;
    let latestTranscript = '';
    let submitted = false;
    activeSttOp = {
      opId,
      authEpoch: opEpoch,
      owner: 'voice-assistant',
      sessionId: currentSessionId(),
      stopping: false,
    };
    state.voiceAssistantError = null;
    state.voiceInterimTranscript = '';
    state.voiceAssistantStatus = 'listening';
    render();

    const submitIfReady = (text) => {
      if (submitted) return;
      const cleaned = String(text ?? '').trim();
      if (!cleaned) return;
      submitted = true;
      state.voiceInterimTranscript = '';
      void handleVoiceAssistantTranscript(cleaned, opEpoch, modeSeq);
    };

    voice.startListening(
      {
        onStart: () => {
          if (destroyed || opEpoch !== authEpoch || activeSttOp?.opId !== opId) return;
          state.voiceAssistantStatus = 'listening';
          render();
        },
        onResult: (transcript, isFinal) => {
          if (destroyed || opEpoch !== authEpoch || activeSttOp?.opId !== opId) return;
          coordinator.noteUserActivity(serverNowMs());
          latestTranscript = transcript;
          state.voiceInterimTranscript = transcript;
          updateVoiceAssistantPanel();
          if (isFinal) {
            activeSttOp = null;
            if (productExperience) voice.cancelListening();
            else voice.stopListening();
            submitIfReady(transcript);
          }
        },
        onEnd: () => {
          if (destroyed || opEpoch !== authEpoch || activeSttOp?.opId !== opId) return;
          activeSttOp = null;
          // Preserve spoken transcript even when mobile/desktop STT ends without emitting isFinal=true.
          if (!submitted && latestTranscript.trim()) {
            submitIfReady(latestTranscript);
            return;
          }
          if (!submitted) {
            state.voiceInterimTranscript = '';
            const pending = voiceConfirm.getPending(serverNowMs());
            state.voicePendingConfirmation = pending;
            const nextSt = state.voiceAssistantMuted ? 'muted' : pending ? 'confirming' : 'ready';
            coordinator.setState(nextSt);
            state.voiceAssistantStatus = nextSt;
            render();
            if (productExperience) scheduleVoiceAutoResume(opEpoch, modeSeq);
          }
        },
        onError: (err) => {
          if (destroyed || opEpoch !== authEpoch || activeSttOp?.opId !== opId) return;
          activeSttOp = null;
          state.voiceInterimTranscript = '';
          const recovery = coordinator.handleSttError(err.code);
          if (recovery.action === 'retry' && state.voiceAssistantActive && !state.voiceAssistantMuted) {
            coordinator.setState('ready');
            state.voiceAssistantStatus = 'ready';
            render();
            if (productExperience) scheduleVoiceAutoResume(opEpoch, modeSeq, recovery.delayMs || voiceResumeDelayMs);
            return;
          }
          if (err.code !== 'aborted') {
            state.voiceAssistantError = err.message;
          }
          if (recovery.action === 'deactivate' && productExperience) {
            state.voiceAssistantActive = false;
            voiceConfirm.clear();
            state.voicePendingConfirmation = null;
            stopVoiceAssistantActivity('inactive');
            render();
            return;
          }
          const nextSt = state.voiceAssistantMuted ? 'muted' : 'ready';
          coordinator.setState(nextSt);
          state.voiceAssistantStatus = nextSt;
          render();
        },
      },
      'ar-SA',
      lease,
    );
  }

  async function executeConfirmedVoiceCommand(action, opEpoch) {
    if (destroyed || opEpoch !== authEpoch) return;
    state.voicePendingConfirmation = null;
    state.voiceAssistantStatus = 'processing';
    render();
    try {
      if (action.actionType === 'start_exam') {
        await handleStartSession();
        if (destroyed || opEpoch !== authEpoch) return;
        if (state.sessionError) {
          speakVoiceAssistant(`تعذر بدء الجلسة: ${state.sessionError}`, {
            resumeAfter: true,
            allowCloud: productExperience,
            priority: SPEECH_PRIORITY.COMMAND,
          });
        } else if (productExperience) {
          // Let the guided exam controller speak Step 1 directly so exam-start and Step 1 never collide.
          state.voiceAssistantStatus = 'ready';
          coordinator.setState('ready');
          maybeTriggerExamGuidance();
        } else {
          speakVoiceAssistant('تم بدء جلسة الفحص بنجاح. ضع الإصبع بثبات على حساس النبض والهدف أمام حساس الحرارة.', {
            resumeAfter: true,
            priority: SPEECH_PRIORITY.COMMAND,
          });
        }
      } else if (action.actionType === 'finish_exam') {
        await handleEndSession('completed');
        if (destroyed || opEpoch !== authEpoch) return;
        if (!state.sessionError) state.showHistoricalResults = true;
        const msg = state.sessionError
          ? `تعذر إنهاء الجلسة: ${state.sessionError}`
          : 'تم إنهاء جلسة الفحص وحفظ نتائجها.';
        speakVoiceAssistant(msg, {
          resumeAfter: true,
          allowCloud: productExperience,
          priority: SPEECH_PRIORITY.COMMAND,
          cacheable: !state.sessionError,
        });
      } else if (action.actionType === 'cancel_exam') {
        await handleEndSession('cancelled');
        if (destroyed || opEpoch !== authEpoch) return;
        const msg = state.sessionError
          ? `تعذر إلغاء الجلسة: ${state.sessionError}`
          : 'تم إلغاء جلسة الفحص الحالية.';
        speakVoiceAssistant(msg, {
          resumeAfter: true,
          allowCloud: productExperience,
          priority: SPEECH_PRIORITY.COMMAND,
          cacheable: !state.sessionError,
        });
      }
    } catch (err) {
      if (destroyed || opEpoch !== authEpoch) return;
      state.voiceAssistantError = err instanceof Error ? err.message : 'تعذر تنفيذ الأمر الصوتي.';
      state.voiceAssistantStatus = 'ready';
      render();
    }
  }

  async function handleVoiceAssistantTranscript(transcript, opEpoch, modeSeq) {
    if (destroyed || opEpoch !== authEpoch || modeSeq !== voiceModeSeq || !state.voiceAssistantActive || micSuspension.isExamSuspended()) return;
    const trimmed = String(transcript ?? '').trim();
    if (!trimmed) return;

    // Ignore acoustic self-echoes of Yaraani's own prompts so robot speech never triggers commands.
    if (isLikelyRobotEcho(trimmed, lastSpokenAssistantText)) {
      if (productExperience && !micSuspension.isSuspended()) {
        scheduleVoiceAutoResume(opEpoch, modeSeq);
      }
      return;
    }

    const nowMs = serverNowMs();
    const sess = selectedSession();
    const dev = selectedDevice();
    const actSess = activeSession();
    const examProg = examGuidance.progress?.();
    const normTrimmed = normalizeArabic(trimmed);

    // 0. Deterministic emergency priority ALWAYS preempts exam commands, dedup, & pending confirmations!
    // Never start an exam when urgent symptoms are mentioned (e.g. "عندي ألم شديد في الصدر ابدأ الفحص").
    const isUrgentTranscript = hasEmergencySymptoms(trimmed);
    const cmd = isUrgentTranscript
      ? null
      : parseVoiceCommand(trimmed, {
          lastSpokenText: lastSpokenAssistantText,
          examActive: Boolean(actSess),
          currentStep: examProg?.stepKey ?? null,
          offerActive: isExamOfferActive(nowMs),
          choiceOfferActive: isChoiceOfferActive(nowMs),
          lastOfferedScope: examOfferScope,
          lastRequestedScope: lastRequestedExamScope,
        });

    // Context-aware anti-repetition dedup (uses normalized Arabic so punctuation differences don't bypass it,
    // while NEVER blocking intentional repeat_last or urgent emergency requests).
    const dedupKey = `${sess?.id ?? ''}:${normTrimmed}`;
    if (
      !isUrgentTranscript &&
      cmd?.type !== 'repeat_last' &&
      lastVoiceSubmission.key === dedupKey &&
      nowMs - lastVoiceSubmission.atMs < VOICE_DUPLICATE_WINDOW_MS
    ) {
      state.voiceAssistantStatus = 'ready';
      render();
      if (productExperience) scheduleVoiceAutoResume(opEpoch, modeSeq);
      return;
    }
    lastVoiceSubmission = { key: dedupKey, atMs: nowMs };

    // Cancel any stale in-flight AI request before starting a new authorized user turn.
    const turnSeq = ++voiceTurnCounter;
    if (voiceRequest) {
      try { voiceRequest.abort(); } catch {}
      voiceRequest = null;
    }

    if (isUrgentTranscript) {
      clearExamOffer();
      voiceConfirm.clear();
      state.voicePendingConfirmation = null;
      state.pendingVoiceReminderAction = null;
      state.voiceEmergencyActive = true;
      state.examVoiceCyclePhase = null;
      clearExamSpeakWatchdog();
      speakCycleSeq += 1;
      activeExamSpeak = null;
      pendingWsSpeakToken = null;
      examGuidance.setInstructionSpeaking?.(false, nowMs);
      syncExamMicSuspension(false);
    }

    // 1. Check pending explicit confirmation first (skipped when emergency preempts)
    const pendingResolution = isUrgentTranscript
      ? { status: 'none' }
      : voiceConfirm.resolve(cmd?.type ?? '', nowMs);
    if (pendingResolution.status === 'confirmed') {
      await executeConfirmedVoiceCommand(pendingResolution.action, opEpoch);
      return;
    }
    if (pendingResolution.status === 'cancelled') {
      state.voicePendingConfirmation = null;
      speakVoiceAssistant('تم التراجع عن الأمر الصوتي.', {
        resumeAfter: true,
        allowCloud: productExperience,
        priority: SPEECH_PRIORITY.COMMAND,
        cacheable: true,
      });
      return;
    }
    state.voicePendingConfirmation = voiceConfirm.getPending(nowMs);

    // 1b. P25: Check pending voice reminder confirmation (ONLY when not preempted by emergency).
    if (!isUrgentTranscript && state.pendingVoiceReminderAction) {
      if (nowMs > state.pendingVoiceReminderAction.expiresAtMs) {
        state.pendingVoiceReminderAction = null;
      } else if (cmd?.type === 'confirm_yes') {
        const pendingRem = state.pendingVoiceReminderAction;
        state.pendingVoiceReminderAction = null;
        await executeConfirmedVoiceReminderAction(pendingRem, opEpoch);
        return;
      } else if (cmd?.type === 'confirm_no') {
        state.pendingVoiceReminderAction = null;
        speakVoiceAssistant('حسنًا، تم إلغاء إجراء التذكير ولم يتم حفظ أي تغيير.', {
          resumeAfter: true,
          allowCloud: productExperience,
          priority: SPEECH_PRIORITY.COMMAND,
        });
        render();
        return;
      }
    }

    // 1c. P25: Deterministic voice reminder intents (create, review, complete, snooze, dismiss, cancel).
    // Never runs when emergency symptoms are present; LLM never mutates reminders independently.
    const remCmd = isUrgentTranscript
      ? null
      : parseReminderVoiceCommand(trimmed, { nowMs, timeZoneId: detectBrowserTimeZoneId() });
    if (remCmd) {
      clearExamOffer();
      await handleVoiceReminderCommand(remCmd, nowMs, opEpoch);
      return;
    }

    // 2. Direct voice controls & contextual/explicit exam lifecycle intents
    if (cmd?.type === 'repeat_last') {
      const toRepeat = String(lastSpokenAssistantText ?? '').trim();
      speakVoiceAssistant(
        toRepeat || 'لم أذكر شيئًا بعد لإعادته. كيف أستطيع مساعدتك؟',
        {
          resumeAfter: true,
          allowCloud: productExperience,
          priority: SPEECH_PRIORITY.USER_REPLY,
        },
      );
      return;
    }
    if (cmd?.type === 'exam_status' && actSess) {
      const statusText = buildActiveExamStatusReplyAr();
      rememberDeterministicAssistantTurn(trimmed, statusText);
      speakVoiceAssistant(statusText, {
        resumeAfter: false,
        allowCloud: productExperience,
        priority: SPEECH_PRIORITY.COMMAND,
      });
      return;
    }
    if (cmd?.type === 'exam_ready_ack' && actSess) {
      const confirmCue = typeof guidedExam.confirmUserReady === 'function'
        ? guidedExam.confirmUserReady(Date.now())
        : null;
      const ackText = confirmCue?.text || buildExamReadyAckReplyAr(examProg?.stepKey ?? null);
      if (confirmCue?.key === 'complete' && !finishingGuidedExam && actSess) {
        void autoFinishGuidedExam(actSess, opEpoch);
      } else {
        speakVoiceAssistant(ackText, {
          resumeAfter: false,
          allowCloud: productExperience,
          priority: SPEECH_PRIORITY.COMMAND,
        });
      }
      render();
      return;
    }
    if (actSess && examProg?.awaitingTempConfirmation && /^(لا|لأ|مش يدي|مو يدي|غلط|ارفض|لا تعتمد)/.test(trimmed)) {
      const rejectCue = typeof guidedExam.rejectTempConfirmation === 'function'
        ? guidedExam.rejectTempConfirmation(Date.now())
        : null;
      if (rejectCue?.text) {
        speakVoiceAssistant(rejectCue.text, {
          resumeAfter: true,
          allowCloud: productExperience,
          priority: SPEECH_PRIORITY.COMMAND,
        });
      }
      render();
      return;
    }
    if (cmd?.type === 'correct_scope') {
      const correctedScope = cmd.scope ?? 'full';
      lastRequestedExamScope = correctedScope;
      clearExamOffer();
      if (productExperience && !actSess) {
        await startProductExamFlow(correctedScope, opEpoch);
        return;
      }
      if (actSess) {
        const msg = 'توجد جلسة فحص نشطة حاليًا. يمكنك إلغاؤها أولًا إذا رغبت بتغيير نوع الفحص، أو إكمال الخطوة الحالية.';
        rememberDeterministicAssistantTurn(trimmed, msg);
        speakVoiceAssistant(msg, {
          resumeAfter: true,
          allowCloud: productExperience,
          priority: SPEECH_PRIORITY.COMMAND,
        });
        return;
      }
    }
    if (cmd?.type === 'stop_speaking') {
      stopVoiceAssistantActivity('ready');
      render();
      if (productExperience) scheduleVoiceAutoResume(authEpoch, voiceModeSeq);
      return;
    }
    if (cmd?.type === 'mute') {
      state.voiceAssistantMuted = true;
      micSuspension.suspend(MIC_SUSPEND_REASONS.USER_MUTE);
      stopVoiceAssistantActivity('muted');
      render();
      return;
    }
    // Contextual short affirmative ("نعم" / "أيوه" / "تمام") starts the exact offered exam scope
    // ONLY when answering a current explicit exam offer (e.g., greeting or assistant suggestion).
    if (productExperience && cmd?.type === 'confirm_yes' && isExamOfferActive(nowMs)) {
      const offeredScope = examOfferScope;
      lastRequestedExamScope = offeredScope;
      clearExamOffer();
      await startProductExamFlow(offeredScope, opEpoch);
      return;
    }
    if (productExperience && cmd?.type === 'confirm_no' && isExamOfferActive(nowMs)) {
      clearExamOffer();
      const declineReply = 'حسنًا، لا بأس. أخبرني بما تشعر به أو أي سؤال صحي تود الحديث عنه.';
      rememberDeterministicAssistantTurn(trimmed, declineReply);
      speakVoiceAssistant(declineReply, {
        resumeAfter: true,
        allowCloud: true,
        priority: SPEECH_PRIORITY.USER_REPLY,
        cacheable: true,
      });
      return;
    }
    if (cmd?.type === 'retry_step') {
      if (activeSession() && executeRetryExamStep()) return;
    }
    if (cmd?.type === 'skip_step') {
      if (activeSession() && executeSkipExamStep()) return;
    }
    if (cmd?.type === 'start_exam') {
      lastRequestedExamScope = cmd.scope ?? 'full';
      clearExamOffer();
      if (productExperience) {
        if (activeSession()) {
          speakVoiceAssistant('توجد جلسة فحص نشطة بالفعل، سنكمل من الخطوة الحالية.', {
            resumeAfter: false,
            allowCloud: true,
            priority: SPEECH_PRIORITY.COMMAND,
            examRole: 'exam_intro',
          });
          return;
        }
        // Explicit user request ("فحص" / "اشتي أفحص" / "أريد أقيس الحرارة") starts directly without redundant confirmation.
        await startProductExamFlow(cmd.scope ?? 'full', opEpoch);
        return;
      }
      if (!dev || !dev.active) {
        speakVoiceAssistant('لا يوجد جهاز نشط محدد حاليًا لبدء الفحص.', {
          resumeAfter: true,
          allowCloud: false,
          priority: SPEECH_PRIORITY.COMMAND,
        });
        return;
      }
      if (activeSession()) {
        speakVoiceAssistant('توجد جلسة فحص نشطة بالفعل لهذا الجهاز.', {
          resumeAfter: true,
          allowCloud: false,
          priority: SPEECH_PRIORITY.COMMAND,
        });
        return;
      }
      const req = voiceConfirm.request('start_exam', dev.deviceId, nowMs);
      state.voicePendingConfirmation = req;
      state.voiceAssistantStatus = 'confirming';
      speakVoiceAssistant(req.prompt, {
        resumeAfter: true,
        allowCloud: false,
        priority: SPEECH_PRIORITY.COMMAND,
        cacheable: true,
      });
      return;
    }
    if (cmd?.type === 'finish_exam' || cmd?.type === 'cancel_exam') {
      const act = activeSession();
      if (!act) {
        speakVoiceAssistant('لا توجد جلسة فحص نشطة حاليًا.', {
          resumeAfter: true,
          allowCloud: productExperience,
          priority: SPEECH_PRIORITY.COMMAND,
        });
        return;
      }
      const req = voiceConfirm.request(cmd.type, act.id, nowMs);
      state.voicePendingConfirmation = req;
      state.voiceAssistantStatus = 'confirming';
      speakVoiceAssistant(req.prompt, {
        resumeAfter: true,
        allowCloud: productExperience,
        priority: SPEECH_PRIORITY.COMMAND,
        cacheable: true,
      });
      return;
    }

    // Any ordinary non-affirmative conversational turn clears an earlier pending exam offer.
    clearExamOffer();

    // Public project credits are deterministic and do not require cloud AI consent.
    const creditsReply = productExperience && !isUrgentTranscript ? projectCreditsReply(trimmed) : null;
    if (creditsReply) {
      rememberDeterministicAssistantTurn(trimmed, creditsReply);
      speakVoiceAssistant(creditsReply, { resumeAfter: true, allowCloud: true });
      return;
    }

    // 3. Conversational health assistant over independent channel='voice'
    if (productExperience && PRODUCT_IDENTITY.identityQuestionPattern.test(trimmed)) {
      rememberDeterministicAssistantTurn(trimmed, PRODUCT_IDENTITY.selfIntroductionAr);
      speakVoiceAssistant(PRODUCT_IDENTITY.selfIntroductionAr, { resumeAfter: true, allowCloud: true, cacheable: true });
      return;
    }
    // Ensure clarify_last ("ايش تقصد؟" / "وضح أكثر") carries the immediately preceding spoken text
    // into ephemeralVoiceHistory even if that text came from a deterministic prompt or narration.
    if (productExperience && cmd?.type === 'clarify_last' && lastSpokenAssistantText) {
      const lastEntry = ephemeralVoiceHistory[ephemeralVoiceHistory.length - 1];
      if (!lastEntry || lastEntry.role !== 'assistant' || lastEntry.content !== lastSpokenAssistantText) {
        rememberDeterministicAssistantTurn('الرد السابق', lastSpokenAssistantText);
      }
    }
    if (!sess && !productExperience) {
      speakVoiceAssistant('يرجى بدء أو اختيار جلسة فحص أولًا لأتمكن من مساعدتك صوتيًا حول القراءات.', {
        resumeAfter: true,
      });
      return;
    }
    if (trimmed.length > MAX_MESSAGE_LENGTH) {
      state.voiceAssistantError = `الرسالة يجب ألا تتجاوز ${MAX_MESSAGE_LENGTH} حرفًا.`;
      state.voiceAssistantStatus = 'ready';
      render();
      if (productExperience) scheduleVoiceAutoResume(opEpoch, modeSeq);
      return;
    }

    // Show historical measurements ONLY when explicitly requested during ordinary conversation;
    // never bind an unrelated historical exam to a fresh symptom conversation.
    const asksMeasurements = isMeasurementQuery(trimmed);
    if (productExperience && !activeSession()) {
      state.showHistoricalResults = asksMeasurements;
    }

    // P31: Zero-LLM fast path for direct historical confirmed-exam queries ("آخر فحص" / "كم كان وزني؟").
    // Never starts a new exam and answers directly from authenticated server records (0 ms Groq latency!).
    const directHist = !isUrgentTranscript && productExperience ? parseDirectHistoryQuery(trimmed) : null;
    if (directHist && !activeSession()) {
      let record = state.latestConfirmedExam;
      if (typeof api.getLatestConfirmedExam === 'function') {
        try {
          const fresh = await api.getLatestConfirmedExam(dev?.deviceId ?? null);
          if (destroyed || opEpoch !== authEpoch || modeSeq !== voiceModeSeq || turnSeq !== voiceTurnCounter) return;
          if (fresh?.record) {
            record = fresh.record;
            state.latestConfirmedExam = fresh.record;
            state.latestConfirmedExamStatus = 'available';
          } else if (fresh && !fresh.record) {
            record = null;
          }
        } catch {
          // Keep existing cached record if transient fetch failed
        }
      }
      const histReply = buildDirectHistoryReplyAr(record, directHist.metric);
      rememberDeterministicAssistantTurn(trimmed, histReply);
      speakVoiceAssistant(histReply, {
        resumeAfter: true,
        allowCloud: true,
        priority: SPEECH_PRIORITY.USER_REPLY,
        cacheable: false,
      });
      return;
    }

    // When authenticated WSS /ws/voice is active in product mode, send directly over WSS
    // so AI reply + sentence-pipelined SILMA TTS WAV chunks stream back without HTTP round-trips.
    if (productExperience && voiceSocket.isConnected() && !isHybridAudioOwnerActive()) {
      const ctxSession = voiceContextSession({ allowHistoricalLookup: asksMeasurements });
      state.voiceAssistantError = null;
      state.voiceAssistantStatus = 'processing';
      state.voiceCaption = 'أفكر في الإجابة...';
      coordinator.setState('thinking');
      voiceSocket.setRobotBusy?.(true);
      syncVoiceSocketConfig();
      render();
      voiceSocket.sendUtteranceText(trimmed, ctxSession?.id ?? null);
      return;
    }

    const targetSessionId = sess?.id ?? null;
    const targetDeviceId = sess?.deviceId ?? null;
    state.voiceAssistantError = null;
    state.voiceAssistantStatus = 'processing';
    if (productExperience) {
      state.voiceCaption = 'أفكر في الإجابة...';
      coordinator.setState('thinking');
    }
    render();

    try {
      const payload = {
        sessionId: targetSessionId,
        deviceId: targetDeviceId,
        message: trimmed,
        channel: 'voice',
      };
      if (state.capabilities?.aiExternalConsentRequired) {
        payload.externalAiConsent = Boolean(state.externalAiConsent);
      }
      let response;
      let streamedStationResult = null;
      const usedContinueSummaryId = state.continueSummaryId ?? null;
      if (productExperience) {
        const controller = new AbortController();
        voiceRequest = controller;
        const hybridStation = isHybridAudioOwnerActive() ? getActiveRobotSpeakerStation() : null;
        if (hybridStation) {
          setHybridTurnPaused(true);
          voiceSocket.setRobotBusy?.(true);
        } else {
          void bargeIn.start(lease => {
            if (!destroyed && opEpoch === authEpoch && modeSeq === voiceModeSeq && voiceRequest === controller) interruptVoiceReply(lease);
            else lease?.release();
          });
        }
        try {
          const ctxSession = voiceContextSession({ allowHistoricalLookup: asksMeasurements });
          const hybridConversationId = ensureHybridConversationId();
          const voiceTurnPayload = {
            sessionId: ctxSession?.id ?? null,
            message: trimmed,
            externalAiConsent: Boolean(state.voiceExternalAiConsent),
            history: ephemeralVoiceHistory.slice(-10),
            continueSummaryId: usedContinueSummaryId,
            conversationId: hybridConversationId,
          };
          // P31: Single overlapped server round-trip (Groq SSE -> pipelined SILMA TTS -> COM13)!
          if (hybridStation && typeof api.sendStationVoiceTurn === 'function') {
            const turnResult = await api.sendStationVoiceTurn(hybridStation.stationId, voiceTurnPayload, controller.signal);
            response = turnResult?.response ?? turnResult;
            streamedStationResult = turnResult?.stationSpeak ?? null;
            if (turnResult?.metrics) {
              refreshSpeechDiagnostics({ lastMetrics: turnResult.metrics });
            }
          } else {
            response = await api.sendVoiceConversation(voiceTurnPayload, controller.signal);
          }
        } finally {
          if (voiceRequest === controller) { voiceRequest = null; bargeIn.stop(); }
        }
      } else {
        response = await api.sendAssistantChat(payload);
      }
      if (destroyed || opEpoch !== authEpoch || modeSeq !== voiceModeSeq || turnSeq !== voiceTurnCounter || !state.voiceAssistantActive) return;

      if (productExperience) {
        ephemeralVoiceHistory = [...ephemeralVoiceHistory,
          { role: 'user', content: trimmed },
          { role: 'assistant', content: String(response.reply ?? '').slice(0, MAX_MESSAGE_LENGTH) }
        ].slice(-10);
        if (usedContinueSummaryId && state.continueSummaryId === usedContinueSummaryId) {
          state.continueSummaryId = null;
          state.continueSummaryTitle = null;
        }
      } else if (response.persisted) {
        const refreshed = await api.getAssistantMessages(targetSessionId, 'voice');
        if (destroyed || opEpoch !== authEpoch) return;
        state.voicePersistedBySession[targetSessionId] = refreshed.messages.map(toPersistedChatMessage);
      } else {
        const pair = createTransientEmergencyMessages(trimmed, response);
        state.voiceTransientBySession[targetSessionId] = [
          ...(state.voiceTransientBySession[targetSessionId] ?? []),
          ...pair,
        ];
      }

      if (response.examSnapshot && response.examSnapshot.hasAnyAcceptedMeasurement) {
        state.lastCompletedSnapshot = response.examSnapshot;
      }
      const isEmergency = (response.safetyFlags ?? []).includes('emergency_escalation') ||
        response.providerStatus === 'emergency_override';
      state.voiceEmergencyActive = Boolean(isEmergency);
      const spokenText = response.spokenReply || response.reply;
      if (productExperience && !isEmergency) {
        if (isExamOfferText(spokenText)) {
          markExamOfferActive(serverNowMs(), detectOfferedExamScope(spokenText) ?? 'full');
        } else if (isChoiceOfferText(spokenText)) {
          markChoiceOfferActive(serverNowMs());
        }
      }

      // If /stations/{id}/voice-turn ALREADY streamed & played the reply on COM13, finish cleanly without double-speaking!
      if (streamedStationResult) {
        lastSpokenAssistantText = String(spokenText ?? '');
        state.voiceCaption = spokenText || state.voiceCaption;
        voiceSocket.setRobotSpeaking?.(false);
        voiceSocket.setRobotBusy?.(false);
        setHybridTurnPaused(false);
        if (streamedStationResult.delivered) {
          finishVoiceSpeakingCycle(opEpoch, modeSeq, true, speakCycleSeq);
          return;
        }
        if (streamedStationResult.fallbackToBrowser &&
            (streamedStationResult.reason === 'audio_node_disconnected' || streamedStationResult.reason === 'audio_owner_web_client')) {
          const st = getActiveRobotSpeakerStation();
          if (st) {
            state.stations = state.stations.map((s) =>
              s.stationId === st.stationId
                ? { ...s, activeAudioOwner: 'web_client', audioNodeSocketConnected: false, audioFallbackToBrowser: true }
                : s,
            );
            syncPhysicalAudioRouting(opEpoch);
          }
          // Fall through to speakVoiceAssistant for seamless browser fallback
        } else {
          state.voiceAssistantError = 'الصوت غير متاح مؤقتًا على الروبوت. الرد ظاهر نصيًا؛ يمكنك المتابعة.';
          finishVoiceSpeakingCycle(opEpoch, modeSeq, true, speakCycleSeq);
          return;
        }
      }

      speakVoiceAssistant(spokenText, {
        resumeAfter: true,
        allowCloud: productExperience && !isEmergency,
        priority: isEmergency ? SPEECH_PRIORITY.EMERGENCY : SPEECH_PRIORITY.USER_REPLY,
      });
    } catch (err) {
      if (destroyed || opEpoch !== authEpoch || modeSeq !== voiceModeSeq || turnSeq !== voiceTurnCounter || !state.voiceAssistantActive) return;
      setHybridTurnPaused(false);
      voiceSocket.setRobotBusy?.(false);
      if (handleAuthFailureIfUnauthorized(err, opEpoch)) return;
      state.voiceAssistantError = err instanceof Error ? err.message : 'تعذر الحصول على رد المساعد الصوتي.';
      state.voiceAssistantStatus = state.voiceAssistantMuted ? 'muted' : 'ready';
      render();
      if (productExperience) scheduleVoiceAutoResume(opEpoch, modeSeq);
    }
  }

  async function connectVoiceSocketAndMic(opEpoch) {
    if (destroyed || opEpoch !== authEpoch || !state.auth || isPhysicalAudioOwnerActive()) return false;
    if (!voiceSocket.isConnected()) {
      const readyMsg = await voiceSocket.connect({
        onReady: (info) => {
          if (destroyed || opEpoch !== authEpoch) return;
          state.localSpeechReady = Boolean(info?.localSpeechAvailable && info?.ttsEngine && info.ttsEngine !== 'disabled' && info.ttsEngine !== 'browser-fallback');
          refreshSpeechDiagnostics({
            wssConnected: true,
            sttEngine: info?.sttEngine ?? 'unknown',
            ttsEngine: info?.ttsEngine ?? 'unknown',
            vadEngine: info?.vadEngine ?? 'unknown',
            device: info?.device ?? 'none',
          });
          syncVoiceSocketConfig();
          render();
        },
        onReconnected: (info) => {
          if (destroyed || opEpoch !== authEpoch) return;
          state.localSpeechReady = Boolean(info?.localSpeechAvailable && info?.ttsEngine && info.ttsEngine !== 'disabled' && info.ttsEngine !== 'browser-fallback');
          refreshSpeechDiagnostics({ wssConnected: true });
          syncVoiceSocketConfig();
          if (micSuspension.isSuspended()) {
            voiceSocket.setSuspended?.(true, MIC_SUSPEND_REASONS.EXAM_MEASUREMENT);
          }
          if (state.voiceAssistantActive && !state.voiceAssistantMuted && !state.voiceUserStopped) {
            void voiceSocket.startMicCapture().then(() => {
              refreshSpeechDiagnostics();
              if (micSuspension.isSuspended()) {
                voiceSocket.setSuspended?.(true, MIC_SUSPEND_REASONS.EXAM_MEASUREMENT);
                if (state.voiceAssistantStatus !== 'speaking' && state.voiceAssistantStatus !== 'processing') {
                  state.voiceAssistantStatus = 'ready';
                  coordinator.setState('ready');
                }
              } else if (state.voiceAssistantStatus !== 'speaking' && state.voiceAssistantStatus !== 'processing') {
                state.voiceAssistantStatus = 'listening';
                coordinator.setState('listening');
              }
              render();
            });
          }
        },
        onState: (nextSt) => {
          if (destroyed || opEpoch !== authEpoch || !state.voiceAssistantActive || micSuspension.has(MIC_SUSPEND_REASONS.HYBRID_TURN)) return;
          if (nextSt === 'transcribing') {
            state.voiceAssistantStatus = 'transcribing';
            coordinator.setState('transcribing');
            render();
          } else if (nextSt === 'thinking') {
            voiceSocket.setRobotBusy?.(true);
            state.voiceAssistantStatus = 'processing';
            state.voiceCaption = 'أفكر في الإجابة...';
            coordinator.setState('thinking');
            render();
          } else if (nextSt === 'listening' && state.voiceAssistantStatus !== 'speaking') {
            voiceSocket.setRobotBusy?.(false);
            state.voiceAssistantStatus = state.voiceAssistantMuted ? 'muted' : 'listening';
            coordinator.setState(state.voiceAssistantStatus);
            render();
          }
        },
        onUserSpeechStart: () => {
          if (destroyed || opEpoch !== authEpoch || !state.voiceAssistantActive || state.voiceAssistantMuted || micSuspension.isSuspended()) return;
          coordinator.noteUserActivity(serverNowMs());
          state.voiceAssistantStatus = 'user_speaking';
          coordinator.setState('user_speaking');
          render();
        },
        onBargeIn: () => {
          if (destroyed || opEpoch !== authEpoch || !state.voiceAssistantActive || micSuspension.isSuspended()) return;
          // Immediate local acoustic stop (< 5 ms) and stale audio/caption invalidation.
          // Voice turn interruption NEVER cancels or resets an active physical examination.
          localSpeech.stop();
          cloudSpeech.stop();
          voice.stopSpeaking();
          voiceSocket.setRobotSpeaking(false);
          voiceSocket.setRobotBusy?.(false);
          activeWsTurnId = null;
          wsStreamToken = null;
          pendingSegmentMeta = [];
          activeTtsOp = null;
          voiceModeSeq += 1;
          state.voiceEmergencyActive = false;
          state.voiceInterruptedUntilMs = serverNowMs() + 900;
          state.voiceAssistantStatus = 'user_speaking';
          state.voiceCaption = 'أستمع إليك...';
          coordinator.setState('user_speaking');
          render();
        },
        onTranscript: (text) => {
          if (destroyed || opEpoch !== authEpoch || !state.voiceAssistantActive || state.voiceAssistantMuted || micSuspension.isSuspended()) return;
          const cleaned = String(text ?? '').trim();
          if (!cleaned) return;
          if (productExperience && !isHybridAudioOwnerActive() && !isLikelyRobotEcho(cleaned, lastSpokenAssistantText)) {
            ephemeralVoiceHistory = [
              ...ephemeralVoiceHistory,
              { role: 'user', content: cleaned.slice(0, MAX_MESSAGE_LENGTH) },
            ].slice(-10);
          }
          coordinator.noteUserActivity(serverNowMs());
          state.voiceInterimTranscript = '';
          void handleVoiceAssistantTranscript(cleaned, opEpoch, voiceModeSeq);
        },
        onReply: (msg) => {
          if (destroyed || opEpoch !== authEpoch || !state.voiceAssistantActive || isHybridAudioOwnerActive()) return;
          state.voiceEmergencyActive = Boolean(msg.isEmergency);
          const replyText = msg.spokenReply || msg.reply || '';
          if (replyText) {
            lastSpokenAssistantText = replyText;
            if (!msg.isEmergency) {
              if (isExamOfferText(replyText)) {
                markExamOfferActive(serverNowMs(), detectOfferedExamScope(replyText) ?? 'full');
              } else if (isChoiceOfferText(replyText)) {
                markChoiceOfferActive(serverNowMs());
              }
            }
          }
          if (msg.examSnapshot && msg.examSnapshot.hasAnyAcceptedMeasurement) {
            state.lastCompletedSnapshot = msg.examSnapshot;
          }
          // When continuing a prior summary, clear the continuation indicator once the opening reply completes.
          if (state.continueSummaryId) {
            state.continueSummaryId = null;
            state.continueSummaryTitle = null;
          }
          // Do NOT flip robotBusy/speaking back ON if playback for this turnId already finished.
          const alreadyFinished = msg.turnId != null && msg.turnId === lastFinishedWsTurnId;
          if (!alreadyFinished) {
            voiceSocket.setRobotBusy?.(true);
            coordinator.setState('speaking', msg.isEmergency ? SPEECH_PRIORITY.EMERGENCY : SPEECH_PRIORITY.USER_REPLY);
          }
          // Do NOT dump full reply text before audio begins when syncedWithAudio is active;
          // captions follow actual spoken audio segments via onSegmentStart.
          if (!msg.syncedWithAudio || state.voiceAssistantMuted) {
            state.voiceCaption = replyText || state.voiceCaption;
          }
          render();
        },
        onAudioStart: (msg) => {
          if (destroyed || opEpoch !== authEpoch || !state.voiceAssistantActive || state.voiceAssistantMuted || getActiveRobotSpeakerStation()) {
            voiceSocket.cancel();
            return;
          }
          clearExamSpeakWatchdog();
          activeWsTurnId = msg.turnId;
          pendingWsUnsentText = null;
          pendingSegmentMeta = [];
          const myTurn = msg.turnId;
          const mySeq = voiceModeSeq;
          const mySpeakToken = pendingWsSpeakToken ?? speakCycleSeq;
          const myResumeAfter = activeExamSpeak && activeExamSpeak.token === mySpeakToken
            ? activeExamSpeak.resumeAfter
            : true;
          pendingWsSpeakToken = null;
          reminderDelivery.bindTurn({ speakToken: mySpeakToken, authEpoch: opEpoch, turnId: myTurn });
          refreshSpeechDiagnostics({ ttsEngine: msg.provider ?? state.speechDiagnostics.ttsEngine, lastFallbackReason: null });
          wsStreamToken = localSpeech.beginStream({
            onStart: () => {
              if (destroyed || opEpoch !== authEpoch || activeWsTurnId !== myTurn) return;
              // P26-R01 (FIX-02): Acknowledge reminder delivery ONLY when Web Audio decoding succeeded & playback actually started.
              reminderDelivery.confirmPlaybackStarted({ speakToken: mySpeakToken, authEpoch: opEpoch, turnId: myTurn });
              voiceSocket.setRobotSpeaking(true);
              state.voiceAssistantStatus = 'speaking';
              coordinator.setState('speaking', SPEECH_PRIORITY.USER_REPLY);
              render();
            },
            onSegmentStart: (_idx, segText) => {
              if (destroyed || opEpoch !== authEpoch || activeWsTurnId !== myTurn) return;
              if (segText) {
                state.voiceCaption = segText;
                updateProductRobot();
              }
            },
            onEnd: () => {
              if (destroyed || opEpoch !== authEpoch) return;
              // If the stream ended without ever decoding/starting audio playback, release any unsettled reminder reservation.
              reminderDelivery.abort({ speakToken: mySpeakToken, authEpoch: opEpoch, turnId: myTurn, reason: 'stream_ended_without_playback' });
              const trailingUnsent = activeWsTurnId === myTurn ? pendingWsUnsentText : null;
              if (activeWsTurnId === myTurn) activeWsTurnId = null;
              lastFinishedWsTurnId = myTurn;
              pendingWsUnsentText = null;
              wsStreamToken = null;
              pendingSegmentMeta = [];
              if (trailingUnsent && trailingUnsent.trim() && state.voiceAssistantActive && !state.voiceAssistantMuted) {
                state.voiceCaption = trailingUnsent;
                const voiceCaps = voice.getCapabilities();
                handleSafeTtsFallback(
                  trailingUnsent,
                  {
                    onStart: () => { state.voiceAssistantStatus = 'speaking'; render(); },
                    onSegmentStart: (_idx, segText) => {
                      if (segText) {
                        state.voiceCaption = segText;
                        updateProductRobot();
                      }
                    },
                    onEnd: () => finishVoiceSpeakingCycle(opEpoch, mySeq, myResumeAfter, mySpeakToken),
                    onError: () => recoverActiveExamSpeakOnFailure(opEpoch, mySeq, mySpeakToken, 'partial_tts_tail_error'),
                  },
                  'partial_tts_tail',
                  voiceCaps,
                );
                return;
              }
              finishVoiceSpeakingCycle(opEpoch, mySeq, myResumeAfter, mySpeakToken);
            },
            onError: (err) => {
              if (destroyed || opEpoch !== authEpoch) return;
              reminderDelivery.abort({ speakToken: mySpeakToken, authEpoch: opEpoch, turnId: myTurn, reason: err?.message ?? 'ws_audio_error' });
              if (activeWsTurnId === myTurn) activeWsTurnId = null;
              lastFinishedWsTurnId = myTurn;
              pendingWsUnsentText = null;
              wsStreamToken = null;
              pendingSegmentMeta = [];
              voiceSocket.setRobotSpeaking(false);
              if (err?.message === 'audio_context_suspended') {
                state.voiceNeedsGesture = true;
                state.voiceAssistantError = 'اضغط «ابدأ المحادثة» للسماح بتشغيل الصوت في المتصفح.';
              }
              recoverActiveExamSpeakOnFailure(opEpoch, mySeq, mySpeakToken, err?.message ?? 'ws_audio_error');
            },
          });
        },
        onAudioSegment: (msg) => {
          if (destroyed || opEpoch !== authEpoch || msg.turnId !== activeWsTurnId) return;
          pendingSegmentMeta.push({ index: msg.index ?? 0, text: msg.text ?? '' });
        },
        onAudioChunk: (buf, turnId) => {
          if (destroyed || opEpoch !== authEpoch || turnId !== activeWsTurnId || wsStreamToken === null) return;
          const meta = pendingSegmentMeta.length > 0 ? pendingSegmentMeta.shift() : null;
          localSpeech.enqueueWavBuffer(buf, wsStreamToken, meta);
        },
        onAudioEnd: (msg) => {
          if (destroyed || opEpoch !== authEpoch || msg.turnId !== activeWsTurnId || wsStreamToken === null) return;
          if (msg.partial && typeof msg.unsentText === 'string' && msg.unsentText.trim()) {
            pendingWsUnsentText = msg.unsentText.trim();
          }
          localSpeech.endStream(wsStreamToken);
        },
        onAudioStop: () => {
          reminderDelivery.abort({ force: true, reason: 'audio_stopped' });
          localSpeech.stop();
          cloudSpeech.stop();
          voiceSocket.setRobotSpeaking(false);
          voiceSocket.setRobotBusy?.(false);
          activeWsTurnId = null;
          pendingWsUnsentText = null;
          wsStreamToken = null;
          pendingSegmentMeta = [];
          // If an exam speak_local was stopped externally without being superseded, recover cleanly.
          if (activeExamSpeak && pendingWsSpeakToken === null) {
            recoverActiveExamSpeakOnFailure(opEpoch, voiceModeSeq, activeExamSpeak.token, 'audio_stopped');
          }
        },
        onMetrics: (msg) => {
          if (destroyed || opEpoch !== authEpoch) return;
          refreshSpeechDiagnostics({ lastMetrics: msg });
        },
        onTtsFallback: (text, lang, turnId, reason) => {
          if (destroyed || opEpoch !== authEpoch || !state.voiceAssistantActive || getActiveRobotSpeakerStation()) return;
          clearExamSpeakWatchdog();
          state.voiceCaption = text;
          const voiceCaps = voice.getCapabilities();
          const mySeq = voiceModeSeq;
          const mySpeakToken = pendingWsSpeakToken ?? speakCycleSeq;
          const myResumeAfter = activeExamSpeak && activeExamSpeak.token === mySpeakToken
            ? activeExamSpeak.resumeAfter
            : true;
          pendingWsSpeakToken = null;
          handleSafeTtsFallback(
            text,
            {
              onStart: () => {
                reminderDelivery.confirmPlaybackStarted({ speakToken: mySpeakToken, authEpoch: opEpoch });
                state.voiceAssistantStatus = 'speaking';
                render();
              },
              onSegmentStart: (_idx, segText) => {
                reminderDelivery.confirmPlaybackStarted({ speakToken: mySpeakToken, authEpoch: opEpoch });
                if (segText) {
                  state.voiceCaption = segText;
                  updateProductRobot();
                }
              },
              onEnd: () => {
                reminderDelivery.abort({ speakToken: mySpeakToken, authEpoch: opEpoch, reason: 'fallback_ended_without_playback' });
                finishVoiceSpeakingCycle(opEpoch, mySeq, myResumeAfter, mySpeakToken);
              },
              onError: () => {
                reminderDelivery.abort({ speakToken: mySpeakToken, authEpoch: opEpoch, reason: 'tts_fallback_error' });
                recoverActiveExamSpeakOnFailure(opEpoch, mySeq, mySpeakToken, 'tts_fallback_error');
              },
            },
            reason,
            voiceCaps,
          );
        },
        onError: (msg) => {
          if (destroyed || opEpoch !== authEpoch) return;
          reminderDelivery.abort({ force: true, reason: msg?.code ?? 'ws_error' });
          clearExamSpeakWatchdog();
          voiceSocket.setRobotSpeaking(false);
          voiceSocket.setRobotBusy?.(false);
          if (msg?.code === 'external_ai_consent_required') {
            state.voiceConsentModalOpen = true;
            state.voiceAssistantStatus = 'ready';
            render();
            return;
          }
          if (msg?.message) state.voiceAssistantError = msg.message;
          if (activeExamSpeak) {
            recoverActiveExamSpeakOnFailure(opEpoch, voiceModeSeq, activeExamSpeak.token, msg?.code ?? 'ws_error');
            return;
          }
          if (state.voiceAssistantActive && !state.voiceAssistantMuted) {
            state.voiceAssistantStatus = voiceSocket.isMicActive?.() ? 'listening' : 'ready';
            coordinator.setState(state.voiceAssistantStatus);
          }
          render();
        },
        onMicEnded: () => {
          if (destroyed || opEpoch !== authEpoch || state.voiceUserStopped) return;
          micSuspension.suspend(MIC_SUSPEND_REASONS.PERMISSION_REVOKED);
          state.voiceNeedsGesture = true;
          state.voiceAssistantActive = false;
          state.voiceAssistantError = 'تم إيقاف إذن الميكروفون. اضغط «ابدأ المحادثة» لإعادة التفعيل.';
          stopVoiceAssistantActivity('inactive');
          render();
        },
        onClose: () => {
          if (destroyed || opEpoch !== authEpoch) return;
          reminderDelivery.abort({ force: true, reason: 'ws_closed' });
          refreshSpeechDiagnostics({ wssConnected: false });
          if (activeExamSpeak) {
            recoverActiveExamSpeakOnFailure(opEpoch, voiceModeSeq, activeExamSpeak.token, 'ws_closed');
            return;
          }
          render();
        },
      });
      if (!readyMsg) return false;
    }

    const micOk = await voiceSocket.startMicCapture();
    refreshSpeechDiagnostics();
    return micOk;
  }

  async function autoInitializeVoiceExperience(
    opEpoch = authEpoch,
    { fromUserGesture = false, skipConsentPrompt = false, skipGreeting = false } = {},
  ) {
    if (isPhysicalAudioOwnerActive()) {
      syncPhysicalAudioRouting(opEpoch);
      render();
      return;
    }
    if (
      !productExperience ||
      destroyed ||
      opEpoch !== authEpoch ||
      !state.auth ||
      state.mobileTab !== 'voice' ||
      state.voiceAssistantActive ||
      state.voiceUserStopped ||
      state.voiceAssistantMuted ||
      voiceInitInFlight
    ) {
      return;
    }
    voiceInitInFlight = true;
    try {
      // 1. Always probe local speech worker readiness BEFORE speaking so greetings use SILMA TTS cleanly.
      if (state.capabilities?.localSpeechConfigured) {
        try {
          const st = await api.getSpeechStatus();
          if (destroyed || opEpoch !== authEpoch) return;
          state.localSpeechReady = Boolean(st?.localWorkerReady && st?.ttsEngine && st.ttsEngine !== 'disabled');
          refreshSpeechDiagnostics({
            sttEngine: st?.sttEngine ?? 'browser-fallback',
            ttsEngine: st?.ttsEngine ?? 'browser-fallback',
            vadEngine: st?.vadEngine ?? 'client-fallback',
            device: st?.device ?? 'none',
          });
        } catch {
          state.localSpeechReady = false;
        }
      }

      // 2. Show the one-time privacy preference sheet ONLY once per user account (persisted server-side)
      // when explicit consent is needed — never nag repeatedly.
      if (
        fromUserGesture &&
        !skipConsentPrompt &&
        Boolean(state.capabilities?.aiExternalConsentRequired) &&
        !state.voiceExternalAiConsent &&
        !state.userPreferences.voicePrivacyPromptCompleted &&
        readSessionFlag('medicare_voice_consent_prompted') !== '1'
      ) {
        writeSessionFlag('medicare_voice_consent_prompted', '1');
        state.voiceConsentModalOpen = true;
        render();
        return;
      }

      // 3. Check AudioContext readiness (if browser blocks autoplay without user gesture, ask once).
      const audioOk = await localSpeech.prepare();
      if (destroyed || opEpoch !== authEpoch || state.mobileTab !== 'voice') return;
      if (state.cloudSpeechConsent && state.capabilities?.cloudSpeechAvailable) {
        void cloudSpeech.prepare();
      }
      if (!audioOk && !fromUserGesture && state.localSpeechReady) {
        state.voiceNeedsGesture = true;
        state.voiceAssistantStatus = 'ready';
        render();
        return;
      }

      // 4. Connect authenticated WSS /ws/voice + continuous AEC microphone capture when local worker is ready.
      let wsMicActive = false;
      if (state.localSpeechReady) {
        // Avoid triggering a surprise permission prompt on page load if permission was explicitly denied.
        let micPermState = 'prompt';
        try {
          if (typeof navigator !== 'undefined' && navigator.permissions?.query) {
            const p = await navigator.permissions.query({ name: 'microphone' });
            micPermState = p?.state ?? 'prompt';
          }
        } catch {}

        if (micPermState === 'denied') {
          state.voiceNeedsGesture = true;
          state.voiceAssistantError = 'تم رفض إذن الميكروفون في المتصفح. يرجى السماح للميكروفون من إعدادات الموقع.';
          render();
          return;
        }
        if (micPermState === 'prompt' && !fromUserGesture) {
          // Browser requires user gesture to show microphone permission prompt cleanly.
          state.voiceNeedsGesture = true;
          state.voiceAssistantStatus = 'ready';
          render();
          return;
        }

        wsMicActive = await connectVoiceSocketAndMic(opEpoch);
        if (destroyed || opEpoch !== authEpoch) return;
        if (!wsMicActive) {
          if (!fromUserGesture) {
            state.voiceNeedsGesture = true;
            state.voiceAssistantStatus = 'ready';
            render();
            return;
          }
          state.voiceNeedsGesture = true;
          state.voiceAssistantError = 'تعذر الوصول إلى الميكروفون. يرجى التحقق من إذن الميكروفون ثم المحاولة مجددًا.';
          render();
          return;
        }
      }

      // 5. Activate continuous hands-free voice experience!
      cancelListeningOps(false);
      stopTtsOps();
      state.voiceConsentModalOpen = false;
      state.voiceNeedsGesture = false;
      state.voiceUserStopped = false;
      state.voiceAssistantActive = true;
      state.voiceAssistantMuted = false;
      state.voiceAssistantError = null;
      state.voiceAssistantStatus = wsMicActive && !micSuspension.isSuspended() ? 'listening' : 'ready';
      coordinator.setState(state.voiceAssistantStatus);
      refreshSpeechDiagnostics();
      render();

      // 6. Auto-greet ONCE per authenticated session (independent of ESP32 connection state),
      // unless the robot already delivered its automatic startup welcome or an exam is starting.
      const greetKey = 'medicare_voice_session_greeted';
      const suppressGreeting = Boolean(
        skipGreeting ||
        activeSession() ||
        state.examVoiceCyclePhase === 'starting' ||
        state.capabilities?.startupWelcomeSpoken,
      );
      if (suppressGreeting) {
        writeSessionFlag(greetKey, '1');
      } else if (readSessionFlag(greetKey) !== '1') {
        writeSessionFlag(greetKey, '1');
        state.voiceExamStep = 'greeting';
        markExamOfferActive(serverNowMs());
        markChoiceOfferActive(serverNowMs());
        speakVoiceAssistant(PRODUCT_IDENTITY.welcomeGreetingAr, {
          resumeAfter: true,
          allowCloud: true,
          priority: SPEECH_PRIORITY.GREETING,
          cacheable: true,
        });
        return;
      }

      // Already greeted earlier in this session (or exam launch): resume listening unless exam cycle holds mic.
      if (activeSession() && state.examVoiceCyclePhase !== 'starting') processExamOrchestration();
      if (!wsMicActive && state.voiceAssistantStatus !== 'speaking' && !micSuspension.isSuspended()) {
        startVoiceAssistantListening();
      }
    } finally {
      voiceInitInFlight = false;
    }
  }

  function handleActivateVoiceAssistant(skipConsentPrompt = false) {
    if (state.voiceAssistantActive) {
      state.voiceUserStopped = true;
      state.voiceNeedsGesture = false;
      state.voiceAssistantActive = false;
      state.voiceAssistantMuted = false;
      state.voicePendingConfirmation = null;
      state.voiceConsentModalOpen = false;
      micSuspension.suspend(MIC_SUSPEND_REASONS.USER_STOP);
      micSuspension.resume(MIC_SUSPEND_REASONS.USER_MUTE);
      voiceConfirm.clear();
      finalizeActiveHybridConversation(authEpoch);
      stopVoiceAssistantActivity('inactive');
      render();
      return;
    }

    if (productExperience) {
      state.voiceUserStopped = false;
      state.voiceAssistantMuted = false;
      micSuspension.resume(MIC_SUSPEND_REASONS.USER_STOP);
      micSuspension.resume(MIC_SUSPEND_REASONS.USER_MUTE);
      micSuspension.resume(MIC_SUSPEND_REASONS.PERMISSION_REVOKED);
      void autoInitializeVoiceExperience(authEpoch, { fromUserGesture: true, skipConsentPrompt });
      return;
    }

    // Legacy / Management view manual activation preserved unchanged.
    cancelListeningOps(false);
    stopTtsOps();
    state.voiceAssistantActive = true;
    state.voiceAssistantMuted = false;
    state.voiceAssistantError = null;
    state.voiceAssistantStatus = 'ready';
    coordinator.setState('ready');
    render();

    const greeted = maybeGreetConnectedDevice();
    if (!greeted) {
      startVoiceAssistantListening();
    }
  }

  function resetSessionVoiceAndErrors() {
    cancelListeningOps(false);
    stopTtsOps();
    stopVoiceAssistantActivity();
    voiceConfirm.clear();
    ephemeralVoiceHistory = [];
    lastVoiceSubmission = { key: '', atMs: 0 };
    examGuidance.reset();
    state.voicePendingConfirmation = null;
    state.voiceLastGuidance = null;
    state.voiceCaption = '';
    state.chatLocalError = null;
    state.voiceError = null;
    state.voiceAssistantError = null;
  }

  function invalidateAuthSession(loginErrorMessage = null) {
    authEpoch += 1;
    deviceLoadSeq += 1;
    sessionLoadSeq += 1;
    latestConfirmedLoadSeq += 1;
    personalExamsLoadSeq += 1;
    personalExamDetailSeq += 1;
    analyticsLoadSeq += 1;
    reportLoadSeq += 1;
    examStartInFlight = false;
    voice.dispose();
    clearSignedInState();
    state.loginError = loginErrorMessage;
    void realtime.stop();
    render();
  }

  function handleAuthFailureIfUnauthorized(err, opEpoch) {
    if (err instanceof ApiError && err.status === 401 && opEpoch === authEpoch && state.auth) {
      invalidateAuthSession('انتهت صلاحية جلسة المصادقة أو تم إبطالها. يرجى تسجيل الدخول مجددًا.');
      return true;
    }
    return false;
  }

  async function loadSessionContext(sessionId, opEpoch = authEpoch) {
    const seq = ++sessionLoadSeq;
    if (!sessionId) {
      state.selectedSessionDetails = null;
      render();
      return;
    }
    try {
      const [details, textHistory, voiceHistory] = await Promise.all([
        api.getSessionDetails(sessionId),
        api.getAssistantMessages(sessionId, 'text'),
        productExperience ? Promise.resolve({ messages: [] }) : api.getAssistantMessages(sessionId, 'voice'),
      ]);
      if (destroyed || opEpoch !== authEpoch) return;
      state.persistedBySession[sessionId] = textHistory.messages.map(toPersistedChatMessage);
      state.voicePersistedBySession[sessionId] = voiceHistory.messages.map(toPersistedChatMessage);
      if (seq === sessionLoadSeq && currentSessionId() === sessionId) {
        const existing = state.selectedSessionDetails?.session.id === sessionId
          ? state.selectedSessionDetails.readings : [];
        state.selectedSessionDetails = {
          ...details,
          readings: mergeReadings(
            details.session.deviceId, sessionId,
            details.readings, existing, [...state.deviceReadingsHistory].reverse(),
          ),
        };
        if (productExperience && details.session.status === 'active') {
          examGuidance.hydrateFromSnapshot?.(details.session, details.snapshot, serverNowMs());
        }
      }
    } catch (err) {
      if (destroyed || opEpoch !== authEpoch) return;
      if (handleAuthFailureIfUnauthorized(err, opEpoch)) return;
      if (seq === sessionLoadSeq && currentSessionId() === sessionId) {
        state.sessionError = err instanceof Error ? err.message : 'تعذر تحميل تفاصيل الجلسة.';
      }
    }
    if (!destroyed && opEpoch === authEpoch) render();
  }

  async function loadDeviceContext(deviceId, opEpoch = authEpoch) {
    const devSeq = ++deviceLoadSeq;
    if (!deviceId) {
      latestConfirmedLoadSeq += 1;
      state.sessions = [];
      state.selectedSessionId = null;
      state.selectedSessionDetails = null;
      state.deviceReadingsHistory = [];
      state.latestConfirmedExam = null;
      state.latestConfirmedExamStatus = 'empty';
      state.latestConfirmedExamError = null;
      render();
      return;
    }
    try {
      const [deviceSessions, readings] = await Promise.all([
        api.listSessions(deviceId),
        api.getReadingHistory(deviceId, 50),
      ]);
      if (destroyed || opEpoch !== authEpoch || devSeq !== deviceLoadSeq || state.selectedDeviceId !== deviceId) {
        return;
      }

      state.sessions = deviceSessions;
      state.deviceReadingsHistory = mergeReadings(
        deviceId, null, [...readings].reverse(), [...state.deviceReadingsHistory].reverse(),
      ).reverse().slice(0, 100);

      const active = deviceSessions.find((s) => s.status === 'active');
      const currentStillExists = deviceSessions.some((s) => s.id === state.selectedSessionId);
      const nextSessionId =
        active?.id ?? (currentStillExists ? state.selectedSessionId : deviceSessions[0]?.id ?? null);
      if (state.selectedSessionId && nextSessionId !== state.selectedSessionId) {
        resetSessionVoiceAndErrors();
      }
      state.selectedSessionId = nextSessionId;
      await Promise.all([
        loadSessionContext(nextSessionId, opEpoch),
        loadLatestConfirmedExamForDevice(deviceId, deviceSessions, opEpoch),
      ]);
    } catch (err) {
      if (destroyed || opEpoch !== authEpoch || devSeq !== deviceLoadSeq || state.selectedDeviceId !== deviceId) return;
      if (handleAuthFailureIfUnauthorized(err, opEpoch)) return;
      state.sessionError = err instanceof Error ? err.message : 'تعذر تحميل بيانات الجهاز.';
      if (!state.latestConfirmedExam || state.latestConfirmedExam.deviceId !== deviceId) {
        state.latestConfirmedExam = null;
        state.latestConfirmedExamStatus = 'error';
        state.latestConfirmedExamError = 'تعذر تحميل آخر نتائج الفحص المؤكدة حاليًا. تحقق من الاتصال ثم أعد المحاولة.';
      }
      render();
    }
  }

  function startRealtimeIfNeeded() {
    if (!state.auth || realtimeStarted || destroyed) return;
    realtimeStarted = true;
    const hubEpoch = authEpoch;
    void realtime.start({
      onStatusChange: (status, detail) => {
        if (destroyed || hubEpoch !== authEpoch) return;
        if (status === 'reconnecting' || status === 'disconnected') {
          hadRealtimeInterruption = true;
        } else if (status === 'connected' && hadRealtimeInterruption) {
          hadRealtimeInterruption = false;
          realtimeRecoveredUntilMs = Date.now() + 4500;
          setTimeout(() => { if (!destroyed) render(); }, 4600);
        }
        state.realtimeStatus = status;
        state.realtimeDetail = detail ?? '';
        render();
      },
      onReconnected: () => {
        if (!destroyed && hubEpoch === authEpoch) void resyncAll(hubEpoch);
      },
      onClosed: () => {
        if (hubEpoch !== authEpoch) return;
        realtimeStarted = false;
        if (destroyed || !state.auth) return;
        void api
          .getCurrentAuth()
          .then((freshAuth) => {
            if (!freshAuth && !destroyed && hubEpoch === authEpoch) {
              invalidateAuthSession(
                'انتهت صلاحية جلسة المصادقة أو تم إبطالها. يرجى تسجيل الدخول مجددًا.',
              );
            }
          })
          .catch(() => undefined);
      },
      onDeviceChanged: (device) => {
        if (destroyed || hubEpoch !== authEpoch) return;
        state.devices = upsertDevice(state.devices, device, serverNowMs(), deviceOnlineWindowMs());
        trackDeviceConnectionLifecycle(state.devices);
        if (!state.selectedDeviceId && device.active) {
          state.selectedDeviceId = device.deviceId;
          void loadDeviceContext(device.deviceId, hubEpoch);
        } else {
          render();
        }
        if (device.deviceId === state.selectedDeviceId) {
          if (device.active && device.connectionStatus === 'online' && state.homeExamNotice) {
            state.homeExamNotice = null;
            render();
          }
          if (!maybeGreetConnectedDevice()) {
            maybeTriggerExamGuidance();
            maybeHandleIdleProximityGreeting(device);
          }
        }
      },
      onSessionChanged: (session) => {
        if (destroyed || hubEpoch !== authEpoch || session.deviceId !== state.selectedDeviceId) {
          return;
        }
        state.sessions = upsertSession(state.sessions, session);
        if (state.selectedSessionDetails && state.selectedSessionDetails.session.id === session.id) {
          state.selectedSessionDetails = { ...state.selectedSessionDetails, session };
        }
        if (session.status === 'active') {
          if (state.selectedSessionId && state.selectedSessionId !== session.id) {
            if (productExperience && state.examVoiceCyclePhase === 'starting') {
              // Exam was just initiated by startProductExamFlow: preserve voice conversation & scope!
              voiceConfirm.clear();
              state.voicePendingConfirmation = null;
            } else if (productExperience) {
              voiceConfirm.clear();
              examGuidance.reset();
              state.voicePendingConfirmation = null;
              state.voiceLastGuidance = null;
            } else {
              resetSessionVoiceAndErrors();
            }
          }
          state.selectedSessionId = session.id;
          if (productExperience) {
            state.conversationExamSessionId = session.id;
          }
          void loadSessionContext(session.id, hubEpoch).then(() => maybeTriggerExamGuidance());
        } else {
          if (session.status === 'completed') {
            void loadLatestConfirmedExamForDevice(session.deviceId, state.sessions, hubEpoch);
          }
          if (productExperience) {
            processExamOrchestration();
          }
          render();
        }
      },
      onReadingReceived: (reading) => {
        if (destroyed || hubEpoch !== authEpoch) return;
        const matchedDev = state.devices.find((d) => d.deviceId === reading.deviceId);
        if (matchedDev && matchedDev.active) {
          state.devices = upsertDevice(
            state.devices,
            {
              ...matchedDev,
              lastSeenUtc: reading.receivedAtUtc,
              connectionStatus: 'online',
            },
            serverNowMs(),
            deviceOnlineWindowMs(),
          );
          trackDeviceConnectionLifecycle(state.devices);
        }
        if (reading.deviceId !== state.selectedDeviceId) {
          render();
          return;
        }
        state.deviceReadingsHistory = applyDeviceReading(
          state.selectedDeviceId,
          state.deviceReadingsHistory,
          reading,
        );
        state.selectedSessionDetails = applySessionReading(
          state.selectedDeviceId,
          currentSessionId(),
          state.selectedSessionDetails,
          reading,
        );
        if (productExperience) {
          processExamOrchestration();
          render();
        } else {
          render();
          maybeTriggerExamGuidance();
        }
      },
      onReminderChanged: () => {
        if (destroyed || hubEpoch !== authEpoch) return;
        void loadRemindersAndFollowUp(hubEpoch);
      },
      onReminderDue: (reminder) => {
        if (destroyed || hubEpoch !== authEpoch) return;
        void loadRemindersAndFollowUp(hubEpoch);
        maybeShowBrowserNotification(reminder);
        if (productExperience && state.mobileTab === 'voice') {
          void maybeAnnounceProactiveReminders(hubEpoch, [reminder.id]);
        }
      },
      onStationAudioEvent: (evt) => {
        if (destroyed || hubEpoch !== authEpoch || !evt) return;
        if (state.stations.length > 0) {
          state.stations = state.stations.map((s) =>
            s.stationId === evt.stationId
              ? {
                  ...s,
                  audioNodeSocketConnected: Boolean(evt.audioNodeSocketConnected),
                  activeAudioOwner: evt.activeAudioOwner ?? s.activeAudioOwner,
                  audioFallbackToBrowser: Boolean(evt.audioFallbackToBrowser),
                }
              : s,
          );
        } else {
          void api.listStations().then((list) => {
            if (!destroyed && hubEpoch === authEpoch && Array.isArray(list)) {
              state.stations = list;
              syncPhysicalAudioRouting(hubEpoch);
              render();
            }
          }).catch(() => undefined);
        }
        syncPhysicalAudioRouting(hubEpoch);
        if (evt.state === 'startup_welcome') {
          writeSessionFlag('medicare_voice_session_greeted', '1');
          if (state.capabilities) state.capabilities = { ...state.capabilities, startupWelcomeSpoken: true };
          if (evt.spokenCaption) {
            lastSpokenAssistantText = evt.spokenCaption;
            state.voiceCaption = evt.spokenCaption;
          }
        }
        if (productExperience && evt.activeAudioOwner === 'physical_device') {
          if (evt.state === 'listening') state.voiceAssistantStatus = 'listening';
          else if (evt.state === 'thinking') state.voiceAssistantStatus = 'thinking';
          else if (evt.state === 'speaking') state.voiceAssistantStatus = 'speaking';
          else if (evt.state === 'idle' || evt.state === 'connected' || evt.state === 'bound' || evt.state === 'audio_owner_changed') {
            state.voiceAssistantStatus = 'ready';
          }
          if (evt.spokenCaption) state.voiceCaption = evt.spokenCaption;
        }
        render();
      },
    });
  }

  function detectBrowserTimeZoneId() {
    try {
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
      return tz && typeof tz === 'string' ? tz : 'UTC';
    } catch {
      return 'UTC';
    }
  }

  function getNotificationCapabilities() {
    const supported = typeof window !== 'undefined' && typeof window.Notification === 'function';
    const permission = supported ? window.Notification.permission : 'unsupported';
    return { supported, permission };
  }

  function maybeShowBrowserNotification(reminder) {
    if (!reminder || !state.userPreferences?.browserNotificationsEnabled) return;
    const { supported, permission } = getNotificationCapabilities();
    if (!supported || permission !== 'granted') return;
    const dedupKey = `${reminder.id}:${reminder.snoozedUntilUtc || reminder.nextDueAtUtc}`;
    if (shownNotificationKeys.has(dedupKey)) return;
    shownNotificationKeys.add(dedupKey);
    const payload = buildSafeBrowserNotificationPayload(reminder, {
      sensitivePreview: Boolean(state.userPreferences?.sensitiveNotificationPreview),
    });
    try {
      new window.Notification(payload.title, { body: payload.body, tag: `yaraani-rem-${reminder.id}` });
    } catch {
      // Browser may block Notification constructor in restricted contexts; in-app due banner remains active.
    }
  }

  async function requestBrowserNotificationPermission() {
    state.notificationError = null;
    const { supported } = getNotificationCapabilities();
    if (!supported) {
      state.notificationError = 'هذا المتصفح لا يدعم إشعارات النظام؛ ستستمر التذكيرات بالظهور داخل التطبيق.';
      render();
      return;
    }
    try {
      const perm = await window.Notification.requestPermission();
      if (destroyed) return;
      if (perm === 'granted') {
        await saveUserPreferencesPatch({ browserNotificationsEnabled: true });
      } else {
        state.notificationError = 'تم رفض إذن إشعارات المتصفح. ستستمر التذكيرات بالعمل داخل التطبيق بشكل طبيعي.';
        await saveUserPreferencesPatch({ browserNotificationsEnabled: false });
      }
    } catch {
      state.notificationError = 'تعذر طلب إذن إشعارات المتصفح؛ ستستمر التذكيرات داخل التطبيق.';
      render();
    }
  }

  async function loadRemindersAndFollowUp(opEpoch = authEpoch) {
    if (!state.auth || destroyed || opEpoch !== authEpoch || typeof api.listReminders !== 'function') return;
    const seq = ++remindersLoadSeq;
    try {
      const [remRes, fuRes] = await Promise.all([
        api.listReminders({ status: 'all', includeCompleted: true }),
        typeof api.getPersonalFollowUp === 'function'
          ? api.getPersonalFollowUp(state.selectedDeviceId).catch(() => null)
          : Promise.resolve(null),
      ]);
      if (destroyed || opEpoch !== authEpoch || seq !== remindersLoadSeq) return;
      if (remRes) {
        syncServerClock(remRes.serverTimeUtc);
        state.reminders = Array.isArray(remRes.items) ? remRes.items : [];
        state.remindersDueCount = Number(remRes.dueCount) || 0;
        state.remindersUpcomingCount = Number(remRes.upcomingCount) || 0;
      }
      if (fuRes) {
        state.followUp = fuRes;
      }
      render();
    } catch (err) {
      if (destroyed || opEpoch !== authEpoch || seq !== remindersLoadSeq) return;
      if (handleAuthFailureIfUnauthorized(err, opEpoch)) return;
    }
  }

  function checkProactiveReminderPriority() {
    return canAnnounceProactiveReminders({
      proactiveEnabled: Boolean(state.userPreferences?.proactiveRemindersEnabled),
      voiceActive: Boolean(state.voiceAssistantActive),
      voiceMuted: Boolean(state.voiceAssistantMuted),
      emergencyActive: Boolean(state.voiceEmergencyActive),
      activeExam: Boolean(activeSession()),
      micExamSuspended: micSuspension.isExamSuspended(),
      voiceStatus: state.voiceAssistantStatus,
      hasActiveRequest: Boolean(state.sendingSessionId || examStartInFlight || voiceRequest || stationSpeakRequest),
      activeWsTurnId,
      activeTtsOp,
      pendingWsSpeakToken,
    });
  }

  async function maybeAnnounceProactiveReminders(opEpoch = authEpoch, reminderIds = null) {
    if (destroyed || opEpoch !== authEpoch || proactiveClaimInFlight) return;
    if (typeof api.reserveDueReminders !== 'function' && typeof api.claimDueReminders !== 'function') return;
    if (!checkProactiveReminderPriority()) return;

    proactiveClaimInFlight = true;
    try {
      // P26-G0: Recoverable delivery lifecycle:
      // 1. Reserve due reminders atomically with a bounded TTL token (45s).
      // 2. Re-verify authoritative priority right before speaking; if preempted, release immediately!
      // 3. Acknowledge delivery ONLY when playback actually starts (or release if TTS fails before start).
      if (typeof api.reserveDueReminders === 'function') {
        const res = await api.reserveDueReminders(reminderIds, 45);
        if (destroyed || opEpoch !== authEpoch) return;
        const reserved = Array.isArray(res?.reserved) ? res.reserved : [];
        const token = res?.reservationToken;
        if (reserved.length === 0 || !token) return;
        const reservedIds = reserved.map((r) => r.id);

        if (!checkProactiveReminderPriority()) {
          void api.releaseReminderReservation?.(token, reservedIds).catch(() => undefined);
          return;
        }

        const text = formatDueRemindersAnnouncementAr(reserved);
        if (!text) {
          void api.releaseReminderReservation?.(token, reservedIds).catch(() => undefined);
          return;
        }

        speakVoiceAssistant(text, {
          resumeAfter: true,
          allowCloud: productExperience,
          priority: SPEECH_PRIORITY.REMINDER,
          reminderReservation: { token, ids: reservedIds },
        });
        return;
      }

      // Legacy fallback if mock apiClient only exposes claimDueReminders
      const res = await api.claimDueReminders(reminderIds);
      if (destroyed || opEpoch !== authEpoch) return;
      const claimed = Array.isArray(res?.claimed) ? res.claimed : [];
      if (claimed.length === 0 || !checkProactiveReminderPriority()) return;
      const text = formatDueRemindersAnnouncementAr(claimed);
      if (text) {
        speakVoiceAssistant(text, {
          resumeAfter: true,
          allowCloud: productExperience,
          priority: SPEECH_PRIORITY.REMINDER,
        });
      }
      void loadRemindersAndFollowUp(opEpoch);
    } catch {
      // Never block or break conversation on proactive reminder lookup error.
    } finally {
      proactiveClaimInFlight = false;
    }
  }

  async function handleVoiceReminderCommand(remCmd, nowMs, opEpoch) {
    if (remCmd.type === 'clarify_reminder') {
      speakVoiceAssistant(remCmd.promptAr, {
        resumeAfter: true,
        allowCloud: productExperience,
        priority: SPEECH_PRIORITY.COMMAND,
      });
      return;
    }

    if (remCmd.type === 'list_reminders') {
      try {
        const res = await api.listReminders({ status: 'all', includeCompleted: false });
        if (destroyed || opEpoch !== authEpoch) return;
        const items = (res?.items || []).filter((r) => r.enabled);
        if (items.length === 0) {
          speakVoiceAssistant('لا توجد لديك تذكيرات نشطة حاليًا. يمكنك إنشاء تذكير بقول: ذكرني بقياس الحرارة بعد ساعة.', {
            resumeAfter: true,
            allowCloud: productExperience,
            priority: SPEECH_PRIORITY.COMMAND,
          });
          return;
        }
        const due = items.filter((r) => r.status === 'due');
        const names = items.slice(0, 3).map((r) => r.title).join('، و');
        const msg = due.length > 0
          ? `لديك ${due.length} تذكير مستحق الآن، وأهم تذكيراتك النشطة: ${names}.`
          : `لديك ${items.length} تذكيرات مجدولة، منها: ${names}.`;
        speakVoiceAssistant(msg, {
          resumeAfter: true,
          allowCloud: productExperience,
          priority: SPEECH_PRIORITY.COMMAND,
        });
      } catch {
        speakVoiceAssistant('تعذر قراءة قائمة التذكيرات حاليًا.', {
          resumeAfter: true,
          allowCloud: productExperience,
          priority: SPEECH_PRIORITY.COMMAND,
        });
      }
      return;
    }

    if (remCmd.type === 'create_reminder') {
      state.pendingVoiceReminderAction = {
        type: 'create_reminder',
        payload: {
          ...remCmd.payload,
          idempotencyKey: `voice:${Math.floor(nowMs / 10000)}:${remCmd.payload.title.slice(0, 40)}`,
        },
        expiresAtMs: nowMs + 25_000,
      };
      speakVoiceAssistant(remCmd.confirmationPromptAr, {
        resumeAfter: true,
        allowCloud: productExperience,
        priority: SPEECH_PRIORITY.COMMAND,
      });
      render();
      return;
    }

    // Complete, snooze, dismiss, or cancel target the most urgent due (or next active) reminder
    const targetReminder =
      state.reminders.find((r) => r.enabled && r.status === 'due') ||
      state.reminders.find((r) => r.enabled && r.status !== 'completed' && r.status !== 'dismissed');
    if (!targetReminder) {
      speakVoiceAssistant('لا يوجد تذكير نشط لتنفيذ هذا الإجراء عليه حاليًا.', {
        resumeAfter: true,
        allowCloud: productExperience,
        priority: SPEECH_PRIORITY.COMMAND,
      });
      return;
    }

    if (remCmd.type === 'cancel_reminder') {
      state.pendingVoiceReminderAction = {
        type: 'cancel_reminder',
        reminderId: targetReminder.id,
        title: targetReminder.title,
        expiresAtMs: nowMs + 25_000,
      };
      speakVoiceAssistant(`هل أؤكد حذف تذكير «${targetReminder.title}»؟ قل نعم للتأكيد أو لا للإلغاء.`, {
        resumeAfter: true,
        allowCloud: productExperience,
        priority: SPEECH_PRIORITY.COMMAND,
      });
      render();
      return;
    }

    await executeConfirmedVoiceReminderAction(
      {
        type: remCmd.type,
        reminderId: targetReminder.id,
        title: targetReminder.title,
        minutes: remCmd.minutes ?? 15,
      },
      opEpoch,
    );
  }

  async function executeConfirmedVoiceReminderAction(action, opEpoch) {
    try {
      if (action.type === 'create_reminder') {
        const created = await api.createReminder(action.payload);
        if (destroyed || opEpoch !== authEpoch) return;
        await loadRemindersAndFollowUp(opEpoch);
        speakVoiceAssistant(`تم حفظ تذكير «${created.title}» بنجاح.`, {
          resumeAfter: true,
          allowCloud: productExperience,
          priority: SPEECH_PRIORITY.COMMAND,
        });
      } else if (action.type === 'complete_reminder') {
        await api.completeReminder(action.reminderId);
        if (destroyed || opEpoch !== authEpoch) return;
        await loadRemindersAndFollowUp(opEpoch);
        speakVoiceAssistant(`تم تسجيل إكمال تذكير «${action.title}».`, {
          resumeAfter: true,
          allowCloud: productExperience,
          priority: SPEECH_PRIORITY.COMMAND,
        });
      } else if (action.type === 'snooze_reminder') {
        const mins = action.minutes ?? 15;
        await api.snoozeReminder(action.reminderId, mins);
        if (destroyed || opEpoch !== authEpoch) return;
        await loadRemindersAndFollowUp(opEpoch);
        speakVoiceAssistant(`تم تأجيل تذكير «${action.title}» لمدة ${mins} دقيقة.`, {
          resumeAfter: true,
          allowCloud: productExperience,
          priority: SPEECH_PRIORITY.COMMAND,
        });
      } else if (action.type === 'dismiss_reminder') {
        await api.dismissReminder(action.reminderId);
        if (destroyed || opEpoch !== authEpoch) return;
        await loadRemindersAndFollowUp(opEpoch);
        speakVoiceAssistant(`تم تجاهل تذكير «${action.title}».`, {
          resumeAfter: true,
          allowCloud: productExperience,
          priority: SPEECH_PRIORITY.COMMAND,
        });
      } else if (action.type === 'cancel_reminder') {
        await api.deleteReminder(action.reminderId);
        if (destroyed || opEpoch !== authEpoch) return;
        await loadRemindersAndFollowUp(opEpoch);
        speakVoiceAssistant(`تم حذف تذكير «${action.title}».`, {
          resumeAfter: true,
          allowCloud: productExperience,
          priority: SPEECH_PRIORITY.COMMAND,
        });
      }
    } catch (err) {
      if (destroyed || opEpoch !== authEpoch) return;
      if (handleAuthFailureIfUnauthorized(err, opEpoch)) return;
      speakVoiceAssistant('تعذر تنفيذ إجراء التذكير حاليًا. يمكنك تعديله من الصفحة الرئيسية.', {
        resumeAfter: true,
        allowCloud: productExperience,
        priority: SPEECH_PRIORITY.COMMAND,
      });
    }
  }

  async function handleSaveReminderForm(form) {
    const opEpoch = authEpoch;
    state.reminderBusy = true;
    state.reminderError = null;
    state.reminderMessage = null;
    render();
    try {
      const fd = new FormData(form);
      const title = String(fd.get('title') || '').trim();
      const category = String(fd.get('category') || 'custom');
      const scheduleType = String(fd.get('scheduleType') || 'once');
      const localDate = String(fd.get('localDate') || '').trim() || null;
      const localTime = String(fd.get('localTime') || '').trim() || null;
      const timeZoneId = String(fd.get('timeZoneId') || detectBrowserTimeZoneId()).trim() || 'UTC';
      const notes = String(fd.get('notes') || '').trim() || null;
      const intervalRaw = Number.parseInt(String(fd.get('intervalMinutes') || ''), 10);
      const daysOfWeek = fd.getAll('daysOfWeek').map((v) => Number.parseInt(String(v), 10)).filter((n) => !Number.isNaN(n));

      const payload = {
        title,
        notes,
        category,
        scheduleType,
        timeZoneId,
        localDate: scheduleType === 'once' ? localDate : null,
        localTime: scheduleType !== 'custom' ? localTime : null,
        daysOfWeek: scheduleType === 'weekly' ? daysOfWeek : [],
        intervalMinutes: scheduleType === 'custom' && Number.isFinite(intervalRaw) ? intervalRaw : null,
      };

      const editId = form.dataset.editId;
      if (editId) {
        await api.updateReminder(editId, payload);
        state.reminderMessage = 'تم تحديث التذكير بنجاح.';
      } else {
        await api.createReminder(payload);
        state.reminderMessage = 'تم حفظ التذكير الشخصي بنجاح.';
      }
      if (destroyed || opEpoch !== authEpoch) return;
      state.reminderFormOpen = false;
      state.editingReminderId = null;
      await loadRemindersAndFollowUp(opEpoch);
    } catch (err) {
      if (destroyed || opEpoch !== authEpoch) return;
      if (handleAuthFailureIfUnauthorized(err, opEpoch)) return;
      state.reminderError = err instanceof Error ? err.message : 'تعذر حفظ التذكير. يرجى التحقق من الحقول.';
    } finally {
      if (!destroyed && opEpoch === authEpoch) {
        state.reminderBusy = false;
        render();
      }
    }
  }

  async function handleReminderQuickAction(action, id, extra = {}) {
    const opEpoch = authEpoch;
    state.reminderError = null;
    state.reminderMessage = null;
    try {
      if (action === 'complete-reminder') {
        await api.completeReminder(id);
        state.reminderMessage = 'تم تسجيل إكمال التذكير.';
      } else if (action === 'snooze-reminder') {
        const mins = Number(extra.minutes) || 15;
        await api.snoozeReminder(id, mins);
        state.reminderMessage = `تم تأجيل التذكير لمدة ${mins} دقيقة.`;
      } else if (action === 'dismiss-reminder') {
        await api.dismissReminder(id);
        state.reminderMessage = 'تم تجاهل التذكير.';
      } else if (action === 'toggle-reminder-enabled') {
        const enabled = extra.enabled === 'true';
        await api.setReminderEnabled(id, enabled);
        state.reminderMessage = enabled ? 'تم تفعيل التذكير.' : 'تم تعطيل التذكير.';
      } else if (action === 'delete-reminder') {
        await api.deleteReminder(id);
        state.reminderMessage = 'تم حذف التذكير.';
      }
      if (destroyed || opEpoch !== authEpoch) return;
      await loadRemindersAndFollowUp(opEpoch);
    } catch (err) {
      if (destroyed || opEpoch !== authEpoch) return;
      if (handleAuthFailureIfUnauthorized(err, opEpoch)) return;
      state.reminderError = err instanceof Error ? err.message : 'تعذر تنفيذ الإجراء على التذكير.';
      render();
    }
  }

  async function handleFollowUpCheckIn(dataset) {
    const opEpoch = authEpoch;
    state.followUpError = null;
    state.followUpMessage = null;
    try {
      await api.recordSymptomCheckIn({
        symptomKey: dataset.symptomKey || null,
        symptomLabelAr: dataset.symptomLabel || '',
        status: dataset.status || 'persisted',
        sourceSummaryId: dataset.summaryId || null,
      });
      if (destroyed || opEpoch !== authEpoch) return;
      state.followUpMessage = 'تم تسجيل تحديث متابعة العرض بنجاح.';
      await loadRemindersAndFollowUp(opEpoch);
    } catch (err) {
      if (destroyed || opEpoch !== authEpoch) return;
      if (handleAuthFailureIfUnauthorized(err, opEpoch)) return;
      state.followUpError = err instanceof Error ? err.message : 'تعذر تسجيل تحديث المتابعة.';
      render();
    }
  }

  async function loadUserPreferencesAndSummaries(opEpoch = authEpoch) {
    if (!state.auth || destroyed || opEpoch !== authEpoch) return;
    try {
      if (typeof api.getPreferences === 'function') {
        const prefs = await api.getPreferences();
        if (destroyed || opEpoch !== authEpoch) return;
        if (prefs) {
          state.userPreferences = {
            autoSaveVoiceSummaries: Boolean(prefs.autoSaveVoiceSummaries),
            externalAiConsentDefault: Boolean(prefs.externalAiConsentDefault),
            voicePrivacyPromptCompleted: Boolean(prefs.voicePrivacyPromptCompleted),
            proactiveRemindersEnabled: Boolean(prefs.proactiveRemindersEnabled),
            browserNotificationsEnabled: Boolean(prefs.browserNotificationsEnabled),
            sensitiveNotificationPreview: Boolean(prefs.sensitiveNotificationPreview),
            shareRemindersWithAiConsent: Boolean(prefs.shareRemindersWithAiConsent),
            preferredTimeZoneId: prefs.preferredTimeZoneId ?? null,
          };
          state.preferencesLoaded = true;
          if (prefs.externalAiConsentDefault) {
            state.voiceExternalAiConsent = true;
            state.externalAiConsent = true;
          }
          syncVoiceSocketConfig();
        }
      }
    } catch {
      // Keep safe privacy-by-default false preferences if unavailable.
    }
    await loadConversationSummaries(state.conversationSummaryQuery, opEpoch);
  }

  async function saveUserPreferencesPatch(patch, opEpoch = authEpoch) {
    if (!state.auth || destroyed || opEpoch !== authEpoch) return;
    state.userPreferences = { ...state.userPreferences, ...patch };
    if (typeof api.updatePreferences !== 'function') {
      render();
      return;
    }
    try {
      const saved = await api.updatePreferences(patch);
      if (destroyed || opEpoch !== authEpoch) return;
      if (saved) {
        state.userPreferences = {
          autoSaveVoiceSummaries: Boolean(saved.autoSaveVoiceSummaries),
          externalAiConsentDefault: Boolean(saved.externalAiConsentDefault),
          voicePrivacyPromptCompleted: Boolean(saved.voicePrivacyPromptCompleted),
          proactiveRemindersEnabled: Boolean(saved.proactiveRemindersEnabled),
          browserNotificationsEnabled: Boolean(saved.browserNotificationsEnabled),
          sensitiveNotificationPreview: Boolean(saved.sensitiveNotificationPreview),
          shareRemindersWithAiConsent: Boolean(saved.shareRemindersWithAiConsent),
          preferredTimeZoneId: saved.preferredTimeZoneId ?? null,
        };
      }
    } catch (err) {
      if (destroyed || opEpoch !== authEpoch) return;
      if (handleAuthFailureIfUnauthorized(err, opEpoch)) return;
      state.summaryError = err instanceof Error ? err.message : 'تعذر حفظ تفضيلات الخصوصية.';
    }
    render();
  }

  async function loadConversationSummaries(query = '', opEpoch = authEpoch) {
    if (!state.auth || destroyed || opEpoch !== authEpoch || typeof api.listConversationSummaries !== 'function') return;
    const seq = ++summaryLoadSeq;
    state.summaryLoading = true;
    state.summaryError = null;
    try {
      const list = await api.listConversationSummaries(query, 50);
      if (destroyed || opEpoch !== authEpoch || seq !== summaryLoadSeq) return;
      state.conversationSummaries = Array.isArray(list) ? list : [];
      if (state.selectedSummaryId && !state.conversationSummaries.some((s) => s.id === state.selectedSummaryId)) {
        state.selectedSummaryId = null;
        state.selectedSummaryDetail = null;
      }
    } catch (err) {
      if (destroyed || opEpoch !== authEpoch || seq !== summaryLoadSeq) return;
      if (handleAuthFailureIfUnauthorized(err, opEpoch)) return;
      state.summaryError = err instanceof Error ? err.message : 'تعذر تحميل ملخصات المحادثات.';
    } finally {
      if (!destroyed && opEpoch === authEpoch && seq === summaryLoadSeq) {
        state.summaryLoading = false;
        render();
      }
    }
  }

  async function openConversationSummaryDetail(id, opEpoch = authEpoch) {
    if (!state.auth || !id || typeof api.getConversationSummary !== 'function') return;
    state.selectedSummaryId = id;
    state.summaryError = null;
    render();
    try {
      const detail = await api.getConversationSummary(id);
      if (destroyed || opEpoch !== authEpoch || state.selectedSummaryId !== id) return;
      state.selectedSummaryDetail = detail ?? null;
    } catch (err) {
      if (destroyed || opEpoch !== authEpoch) return;
      if (handleAuthFailureIfUnauthorized(err, opEpoch)) return;
      state.summaryError = err instanceof Error ? err.message : 'تعذر فتح تفاصيل الملخص.';
    }
    if (!destroyed && opEpoch === authEpoch) render();
  }

  async function deleteConversationSummaryById(id, opEpoch = authEpoch) {
    if (!state.auth || !id || typeof api.deleteConversationSummary !== 'function') return;
    state.summaryError = null;
    try {
      await api.deleteConversationSummary(id);
      if (destroyed || opEpoch !== authEpoch) return;
      state.conversationSummaries = state.conversationSummaries.filter((s) => s.id !== id);
      if (state.selectedSummaryId === id) {
        state.selectedSummaryId = null;
        state.selectedSummaryDetail = null;
      }
      if (state.continueSummaryId === id) {
        state.continueSummaryId = null;
        state.continueSummaryTitle = null;
        syncVoiceSocketConfig();
      }
    } catch (err) {
      if (destroyed || opEpoch !== authEpoch) return;
      if (handleAuthFailureIfUnauthorized(err, opEpoch)) return;
      state.summaryError = err instanceof Error ? err.message : 'تعذر حذف ملخص المحادثة.';
    }
    if (!destroyed && opEpoch === authEpoch) render();
  }

  function clearSummarySearchDebounce() {
    if (summarySearchDebounceId !== null) {
      clearTimeout(summarySearchDebounceId);
      summarySearchDebounceId = null;
    }
  }

  function clearSignedInState() {
    stopConnectivityTimer();
    clearSummarySearchDebounce();
    resetSessionVoiceAndErrors();
    realtimeStarted = false;
    lastSyncedComposerSessionId = null;
    lastRenderedThreadKey = null;
    state.auth = null;
    state.mobileTab = productExperience ? 'voice' : 'exam';
    state.voiceCaption = '';
    state.isSyncing = false;
    state.globalError = null;
    state.busyAction = null;
    state.devices = [];
    state.selectedDeviceId = null;
    state.newDeviceId = '';
    state.deviceValidationError = null;
    state.deviceError = null;
    state.oneTimeRegistration = null;
    state.confirmRevokeId = null;
    state.sessions = [];
    state.selectedSessionId = null;
    state.selectedSessionDetails = null;
    state.deviceReadingsHistory = [];
    state.sessionError = null;
    state.persistedBySession = {};
    state.transientBySession = {};
    state.draftsBySession = {};
    state.chatError = null;
    state.chatLocalError = null;
    state.sendingSessionId = null;
    state.externalAiConsent = false;
    state.voiceExternalAiConsent = false;
    state.cloudSpeechConsent = false;
    state.voiceConsentModalOpen = false;
    state.voiceUserStopped = false;
    state.voiceNeedsGesture = false;
    state.localSpeechReady = false;
    state.speechDiagnostics = {
      wssConnected: false,
      micActive: false,
      sttEngine: 'browser-fallback',
      ttsEngine: 'browser-fallback',
      vadEngine: 'client-fallback',
      device: 'none',
      lastFallbackReason: null,
      lastMetrics: null,
    };
    writeSessionFlag('medicare_voice_session_greeted', null);
    writeSessionFlag('medicare_voice_consent_prompted', null);
    state.voiceExamStep = null;
    state.examVoiceCyclePhase = null;
    state.conversationExamSessionId = null;
    state.lastCompletedExamScope = 'full';
    state.examFinishFailedSessionId = null;
    clearExamSpeakWatchdog();
    speakCycleSeq += 1;
    activeExamSpeak = null;
    pendingWsSpeakToken = null;
    lastSpokenAssistantText = '';
    examOfferExpiresAtMs = 0;
    autoFinishInFlightSessionId = null;
    autoFinishedSessionIds.clear();
    state.voiceEmergencyActive = false;
    state.voiceInterruptedUntilMs = 0;
    state.lastCompletedSnapshot = null;
    state.latestConfirmedExam = null;
    state.latestConfirmedExamStatus = 'idle';
    state.latestConfirmedExamError = null;
    state.homeExamNotice = null;
    examStartInFlight = false;
    state.showHistoricalResults = false;
    state.userPreferences = {
      autoSaveVoiceSummaries: false,
      externalAiConsentDefault: false,
      voicePrivacyPromptCompleted: false,
      proactiveRemindersEnabled: false,
      browserNotificationsEnabled: false,
      sensitiveNotificationPreview: false,
      shareRemindersWithAiConsent: false,
      preferredTimeZoneId: null,
    };
    state.reminders = [];
    state.remindersDueCount = 0;
    state.remindersUpcomingCount = 0;
    state.reminderFormOpen = false;
    state.editingReminderId = null;
    state.reminderBusy = false;
    state.reminderError = null;
    state.reminderMessage = null;
    state.followUp = null;
    state.followUpError = null;
    state.followUpMessage = null;
    state.notificationError = null;
    state.pendingVoiceReminderAction = null;
    shownNotificationKeys.clear();
    state.preferencesLoaded = false;
    state.historySection = 'exams';
    state.conversationSummaries = [];
    state.conversationSummaryQuery = '';
    state.selectedSummaryId = null;
    state.selectedSummaryDetail = null;
    state.summaryLoading = false;
    state.summaryError = null;
    state.continueSummaryId = null;
    state.continueSummaryTitle = null;
    state.personalExams = [];
    state.personalExamsTotal = 0;
    state.personalExamsPage = 1;
    state.personalExamsHasMore = false;
    state.personalExamsLoading = false;
    state.personalExamsError = null;
    state.personalExamFilters = { status: 'all', examType: 'all', from: '', to: '', q: '' };
    state.selectedPersonalExamId = null;
    state.selectedPersonalExamDetail = null;
    state.personalExamDetailLoading = false;
    state.analyticsRange = '30d';
    state.analyticsExamType = 'all';
    state.analyticsData = null;
    state.analyticsLoading = false;
    state.analyticsError = null;
    state.compareExamAId = '';
    state.compareExamBId = '';
    state.healthProfile = null;
    state.healthProfileLoaded = false;
    state.healthProfileSaving = false;
    state.healthProfileMessage = null;
    state.healthProfileError = null;
    state.reportModalOpen = false;
    state.reportExamId = null;
    state.reportIncludeProfile = false;
    state.reportIncludeSummary = false;
    state.reportLoading = false;
    state.reportError = null;
    state.reportData = null;
    state.discussExamSessionId = null;
    state.discussExamLabel = null;
    if (examSearchDebounceId !== null) {
      clearTimeout(examSearchDebounceId);
      examSearchDebounceId = null;
    }
    pendingSegmentMeta = [];
    activeWsTurnId = null;
    lastFinishedWsTurnId = null;
    pendingWsUnsentText = null;
    cloudSpeech.dispose();
    localSpeech.dispose();
    voiceSocket.disconnect();
    coordinator.reset();
    micSuspension.reset();
    micSuspension.suspend(MIC_SUSPEND_REASONS.LOGOUT);
    state.voiceError = null;
    state.isListening = false;
    state.isStoppingListening = false;
    state.speakingMessageId = null;
    ephemeralVoiceHistory = [];
    activeHybridConversationId = null;
    lastVoiceSubmission = { key: '', atMs: 0 };
    state.voicePersistedBySession = {};
    state.voiceTransientBySession = {};
    state.voiceAssistantActive = false;
    state.voiceAssistantMuted = false;
    state.voiceAssistantStatus = 'inactive';
    state.voiceAssistantError = null;
    state.voiceInterimTranscript = '';
    state.voiceLastGuidance = null;
    state.voicePendingConfirmation = null;
    lastRenderedVoiceThreadKey = null;
    clearVoiceResumeTimer();
    voiceConfirm.clear();
    examGuidance.reset();
    deviceOnlineStateById.clear();
    state.realtimeStatus = 'disconnected';
    state.realtimeDetail = '';
  }

  async function resyncAll(opEpoch = authEpoch) {
    state.isSyncing = true;
    state.globalError = null;
    render();
    try {
      const [h, caps, currentAuth] = await Promise.all([
        api.getHealth(),
        api.getCapabilities(),
        api.getCurrentAuth(),
      ]);
      if (destroyed || opEpoch !== authEpoch) return;
      state.health = h;
      state.capabilities = caps;
      syncServerClock(caps?.serverTimeUtc ?? h?.serverTimeUtc);
      state.auth = currentAuth;
      state.authChecked = true;

      if (!currentAuth) {
        await realtime.stop();
        if (destroyed || opEpoch !== authEpoch) return;
        clearSignedInState();
        state.isSyncing = false;
        render();
        return;
      }

      micSuspension.resume(MIC_SUSPEND_REASONS.LOGOUT);

      const [deviceList, stationList] = await Promise.all([
        api.listDevices(),
        api.listStations().catch(() => []),
      ]);
      if (destroyed || opEpoch !== authEpoch) return;
      state.stations = Array.isArray(stationList) ? stationList : [];
      syncPhysicalAudioRouting(opEpoch);
      state.devices = mergeDeviceLists(
        state.devices,
        deviceList,
        serverNowMs(),
        deviceOnlineWindowMs(),
      );
      trackDeviceConnectionLifecycle(state.devices);
      startConnectivityTimer();

      const validCurrent =
        state.selectedDeviceId && deviceList.some((d) => d.deviceId === state.selectedDeviceId);
      const nextDeviceId = validCurrent
        ? state.selectedDeviceId
        : deviceList.find((d) => d.active)?.deviceId ?? deviceList[0]?.deviceId ?? null;

      state.selectedDeviceId = nextDeviceId;
      await Promise.all([
        loadDeviceContext(nextDeviceId, opEpoch),
        loadUserPreferencesAndSummaries(opEpoch),
        productExperience ? loadHealthProfile(opEpoch) : Promise.resolve(),
        productExperience ? loadPersonalExams(opEpoch, 1) : Promise.resolve(),
        productExperience ? loadRemindersAndFollowUp(opEpoch) : Promise.resolve(),
      ]);
      if (destroyed || opEpoch !== authEpoch) return;
      startRealtimeIfNeeded();
      if (productExperience && state.mobileTab === 'voice' && !state.voiceAssistantActive && !state.voiceUserStopped && !state.voiceAssistantMuted) {
        void autoInitializeVoiceExperience(opEpoch, { fromUserGesture: false });
      }
    } catch (err) {
      if (destroyed || opEpoch !== authEpoch) return;
      if (handleAuthFailureIfUnauthorized(err, opEpoch)) return;
      state.authChecked = true;
      state.globalError = err instanceof Error ? err.message : 'تعذر تحميل البيانات من الخادم.';
    } finally {
      if (!destroyed && opEpoch === authEpoch) {
        state.isSyncing = false;
        render();
      }
    }
  }

  async function handleLogin(username, password) {
    if (state.isLoggingOut || logoutInFlight) {
      return;
    }
    const trimmedUser = username.trim();
    if (!trimmedUser || !password) {
      state.loginError = 'يرجى إدخال اسم المستخدم وكلمة المرور.';
      render();
      return;
    }
    const opEpoch = ++authEpoch;
    // Unlock Web Audio right inside the explicit login click gesture so the robot can greet automatically on open.
    if (productExperience) {
      void localSpeech.prepare();
    }
    state.isLoggingIn = true;
    state.loginError = null;
    state.loginUsername = trimmedUser;
    render();
    try {
      await api.login(trimmedUser, password);
      if (destroyed || opEpoch !== authEpoch) return;
      await resyncAll(opEpoch);
    } catch (err) {
      if (destroyed || opEpoch !== authEpoch) return;
      state.loginError = err instanceof Error ? err.message : 'تعذر تسجيل الدخول.';
    } finally {
      if (!destroyed && opEpoch === authEpoch) {
        state.isLoggingIn = false;
        render();
      }
    }
  }

  async function handleLogout() {
    if (logoutInFlight) return logoutInFlight;
    state.isLoggingOut = true;
    invalidateAuthSession(null);
    const opEpoch = authEpoch;
    const run = (async () => {
      try {
        await api.logout();
      } catch {
        if (!destroyed && opEpoch === authEpoch) {
          state.loginError =
            'تم مسح الجلسة محليًا، لكن تعذر إبلاغ الخادم بإنهاء الجلسة بسبب انقطاع الشبكة. يرجى إعادة المحاولة عند استعادة الاتصال أو إغلاق المتصفح.';
        }
      } finally {
        logoutInFlight = null;
        state.isLoggingOut = false;
        if (!destroyed) render();
      }
    })();
    logoutInFlight = run;
    return run;
  }

  async function handleRegisterDevice() {
    if (state.busyAction !== null) return;
    const trimmed = state.newDeviceId.trim();
    if (!DEVICE_ID_PATTERN.test(trimmed)) {
      state.deviceValidationError =
        'معرف الجهاز يجب أن يكون 1–64 حرفًا إنجليزيًا أو رقمًا أو (- أو _).';
      render();
      return;
    }
    const opEpoch = authEpoch;
    state.deviceValidationError = null;
    state.deviceError = null;
    state.busyAction = 'register-device';
    render();
    try {
      const created = await api.registerDevice(trimmed);
      if (destroyed || opEpoch !== authEpoch) return;
      state.oneTimeRegistration = created;
      state.newDeviceId = '';
      const deviceInput = root.querySelector('#new-device-id');
      if (deviceInput) deviceInput.value = '';
      state.devices = upsertDevice(
        state.devices,
        {
          deviceId: created.deviceId,
          active: true,
          lastSeenUtc: null,
          connectionStatus: 'never_seen',
        },
        serverNowMs(),
        deviceOnlineWindowMs(),
      );
      state.selectedDeviceId = created.deviceId;
      await loadDeviceContext(created.deviceId, opEpoch);
    } catch (err) {
      if (destroyed || opEpoch !== authEpoch) return;
      if (handleAuthFailureIfUnauthorized(err, opEpoch)) return;
      state.deviceError = err instanceof Error ? err.message : 'تعذر تسجيل الجهاز.';
    } finally {
      if (!destroyed && opEpoch === authEpoch) {
        state.busyAction = null;
        render();
      }
    }
  }

  async function handleRevokeDevice(deviceId) {
    if (state.busyAction !== null) return;
    const opEpoch = authEpoch;
    state.busyAction = 'revoke-device';
    state.deviceError = null;
    render();
    try {
      await api.revokeDevice(deviceId);
      if (destroyed || opEpoch !== authEpoch) return;
      state.confirmRevokeId = null;
      state.devices = state.devices.map((d) =>
        d.deviceId === deviceId
          ? { ...d, active: false, connectionStatus: d.lastSeenUtc ? 'offline' : 'never_seen' }
          : d,
      );
      if (state.selectedDeviceId === deviceId) {
        await loadDeviceContext(deviceId, opEpoch);
      }
    } catch (err) {
      if (destroyed || opEpoch !== authEpoch) return;
      if (handleAuthFailureIfUnauthorized(err, opEpoch)) return;
      state.deviceError = err instanceof Error ? err.message : 'تعذر إلغاء وصول الجهاز.';
    } finally {
      if (!destroyed && opEpoch === authEpoch) {
        state.busyAction = null;
        render();
      }
    }
  }

  async function handleStartSession({ preserveVoiceConversation = false, scope = 'full', skipAutoOrchestrate = false } = {}) {
    const dev = selectedDevice();
    if (!dev || !dev.active || activeSession() || state.busyAction !== null) return;
    const opEpoch = authEpoch;
    state.busyAction = 'start-session';
    state.sessionError = null;
    render();
    try {
      const created = await api.startSession(dev.deviceId, scope);
      if (destroyed || opEpoch !== authEpoch) return;
      if (productExperience && preserveVoiceConversation) {
        // Preserve ongoing voice conversation history & WSS session across exam transition!
        voiceConfirm.clear();
        examGuidance.reset();
        examGuidance.setScope?.(scope);
        state.voicePendingConfirmation = null;
        state.voiceLastGuidance = null;
        state.chatLocalError = null;
        state.voiceError = null;
        state.voiceAssistantError = null;
      } else {
        resetSessionVoiceAndErrors();
        if (productExperience) examGuidance.setScope?.(scope);
      }
      state.sessions = upsertSession(state.sessions, created);
      state.selectedSessionId = created.id;
      state.conversationExamSessionId = created.id;
      state.selectedSessionDetails = {
        session: created,
        readings: mergeReadings(
          created.deviceId, created.id,
          state.selectedSessionDetails?.session.id === created.id ? state.selectedSessionDetails.readings : [],
          [...state.deviceReadingsHistory].reverse(),
        ),
      };
      state.persistedBySession[created.id] = [];
      if (productExperience) {
        state.voiceEmergencyActive = false;
        state.examFinishFailedSessionId = null;
        syncVoiceSocketConfig();
        if (!skipAutoOrchestrate) {
          state.examVoiceCyclePhase = 'guiding';
          syncExamMicSuspension(true);
        }
      }
    } catch (err) {
      if (destroyed || opEpoch !== authEpoch) return;
      if (handleAuthFailureIfUnauthorized(err, opEpoch)) return;
      state.sessionError = err instanceof Error ? err.message : 'تعذر بدء جلسة الفحص.';
      if (err instanceof ApiError && err.status === 409) {
        await loadDeviceContext(dev.deviceId, opEpoch);
      }
    } finally {
      if (!destroyed && opEpoch === authEpoch) {
        state.busyAction = null;
        render();
        if (productExperience && !skipAutoOrchestrate && activeSession()) {
          processExamOrchestration();
        }
      }
    }
  }

  async function handleEndSession(outcome) {
    const active = activeSession();
    if (!active || state.busyAction !== null) return;
    const opEpoch = authEpoch;
    state.busyAction = outcome === 'completed' ? 'finish-session' : 'cancel-session';
    state.sessionError = null;
    render();
    try {
      const updated =
        outcome === 'completed'
          ? await api.finishSession(active.id)
          : await api.cancelSession(active.id);
      if (destroyed || opEpoch !== authEpoch) return;
      state.sessions = upsertSession(state.sessions, updated);
      if (state.selectedSessionDetails && state.selectedSessionDetails.session.id === updated.id) {
        state.selectedSessionDetails = { ...state.selectedSessionDetails, session: updated };
      }
      if (outcome === 'completed') {
        autoFinishedSessionIds.add(updated.id);
        state.conversationExamSessionId = updated.id;
        state.lastCompletedExamScope = examGuidance.getScope?.() ?? 'full';
        try {
          const snap = await api.getSessionSnapshot(updated.id);
          if (!destroyed && opEpoch === authEpoch && snap?.hasConfirmedStableMeasurement) {
            state.lastCompletedSnapshot = snap;
            applyConfirmedCompletedSnapshot(snap, updated);
          }
        } catch {}
      } else {
        if (state.lastCompletedSnapshot?.sessionId === updated.id) {
          state.lastCompletedSnapshot = null;
        }
        if (state.conversationExamSessionId === updated.id) {
          state.conversationExamSessionId = null;
        }
      }
      if (productExperience) {
        examGuidance.reset();
        state.examVoiceCyclePhase = null;
        state.examFinishFailedSessionId = null;
        state.voiceEmergencyActive = false;
        clearExamSpeakWatchdog();
        speakCycleSeq += 1;
        activeExamSpeak = null;
        pendingWsSpeakToken = null;
        syncExamMicSuspension(false);
        syncVoiceSocketConfig();
        void loadPersonalExams(opEpoch, 1);
        if (state.historySubTab === 'analytics') {
          void loadHealthAnalytics(opEpoch);
        }
      }
    } catch (err) {
      if (destroyed || opEpoch !== authEpoch) return;
      if (handleAuthFailureIfUnauthorized(err, opEpoch)) return;
      state.sessionError =
        err instanceof Error
          ? err.message
          : outcome === 'completed'
            ? 'تعذر إنهاء الجلسة.'
            : 'تعذر إلغاء الجلسة.';
    } finally {
      if (!destroyed && opEpoch === authEpoch) {
        state.busyAction = null;
        render();
      }
    }
  }

  function speakMessage(targetSessionId, messageId, text) {
    if (currentSessionId() !== targetSessionId) return;
    const opEpoch = authEpoch;
    state.voiceError = null;
    stopVoiceAssistantActivity();
    if (activeSttOp || state.isListening) {
      cancelListeningOps(false);
    }
    if (state.speakingMessageId === messageId) {
      stopTtsOps();
      render();
      return;
    }

    const opId = ++ttsSeq;
    const physicalSt = getActiveRobotSpeakerStation();
    if (physicalSt && typeof api.speakOnStation === 'function') {
      stopTtsOps();
      const controller = new AbortController();
      stationSpeakRequest = controller;
      activeTtsOp = { opId: ++ttsSeq, authEpoch: opEpoch, owner: 'text-chat', sessionId: targetSessionId, messageId };
      if (physicalSt.activeAudioOwner === 'hybrid') setHybridTurnPaused(true);
      state.speakingMessageId = messageId;
      render();
      void api
        .speakOnStation(physicalSt.stationId, {
          text: String(text ?? ''),
          language: detectSpokenLang(text) === 'en-US' ? 'en' : 'ar',
        }, controller.signal)
        .then(res => {
          if (stationSpeakRequest === controller && !res?.delivered) state.voiceError = 'تعذر تشغيل الرسالة على سماعة الروبوت.';
        })
        .catch(() => {
          if (stationSpeakRequest === controller) state.voiceError = 'تعذر تشغيل الرسالة على سماعة الروبوت.';
        })
        .finally(() => {
          if (stationSpeakRequest === controller) {
            stationSpeakRequest = null;
            activeTtsOp = null;
            setHybridTurnPaused(false);
            state.speakingMessageId = null;
            render();
          }
        });
      return;
    }

    activeTtsOp = { opId, authEpoch: opEpoch, owner: 'text-chat', sessionId: targetSessionId, messageId };
    state.speakingMessageId = messageId;
    render();

    voice.speak(
      text,
      {
        onStart: () => {
          if (
            destroyed ||
            opEpoch !== authEpoch ||
            activeTtsOp?.opId !== opId ||
            currentSessionId() !== targetSessionId
          ) {
            return;
          }
          state.speakingMessageId = messageId;
          render();
        },
        onEnd: () => {
          if (destroyed || opEpoch !== authEpoch || activeTtsOp?.opId !== opId) return;
          activeTtsOp = null;
          if (state.speakingMessageId === messageId) state.speakingMessageId = null;
          render();
        },
        onError: (err) => {
          if (destroyed || opEpoch !== authEpoch || activeTtsOp?.opId !== opId) return;
          activeTtsOp = null;
          if (state.speakingMessageId === messageId) state.speakingMessageId = null;
          if (currentSessionId() === targetSessionId) {
            state.voiceError = err.message;
          }
          render();
        },
      },
      detectSpokenLang(text),
    );
  }

  function handleStartPushToTalk() {
    if (isPhysicalAudioOwnerActive()) {
      state.voiceError = 'الميكروفون النشط حاليًا هو ميكروفون الروبوت (ESP32 #2)؛ تحدث للروبوت مباشرة أو غيّر مخرج الصوت إلى المتصفح من الإعدادات.';
      render();
      return;
    }
    const sess = selectedSession();
    if (!sess || state.sendingSessionId === sess.id) return;
    const targetSessionId = sess.id;
    const opEpoch = authEpoch;
    state.voiceError = null;
    state.chatLocalError = null;
    stopVoiceAssistantActivity();
    stopTtsOps();

    const opId = ++sttSeq;
    const baseDraft = (state.draftsBySession[targetSessionId] ?? '').trim();
    activeSttOp = {
      opId,
      authEpoch: opEpoch,
      owner: 'text-chat',
      sessionId: targetSessionId,
      baseDraft,
      stopping: false,
    };
    state.isListening = true;
    state.isStoppingListening = false;
    render();

    voice.startListening(
      {
        onStart: () => {
          if (
            destroyed ||
            opEpoch !== authEpoch ||
            activeSttOp?.opId !== opId ||
            currentSessionId() !== targetSessionId
          ) {
            return;
          }
          state.isListening = true;
          render();
        },
        onResult: (transcript) => {
          if (
            destroyed ||
            opEpoch !== authEpoch ||
            activeSttOp?.opId !== opId ||
            currentSessionId() !== targetSessionId
          ) {
            return;
          }
          const prefix = activeSttOp.baseDraft;
          const combined = prefix ? `${prefix} ${transcript}` : transcript;
          state.draftsBySession[targetSessionId] = combined.slice(0, MAX_MESSAGE_LENGTH);
          syncDraftTextarea(targetSessionId);
        },
        onEnd: () => {
          if (destroyed || opEpoch !== authEpoch || activeSttOp?.opId !== opId) return;
          activeSttOp = null;
          state.isListening = false;
          state.isStoppingListening = false;
          render();
        },
        onError: (err) => {
          if (destroyed || opEpoch !== authEpoch || activeSttOp?.opId !== opId) return;
          activeSttOp = null;
          state.isListening = false;
          state.isStoppingListening = false;
          if (err.code !== 'aborted' && currentSessionId() === targetSessionId) {
            state.voiceError = err.message;
          }
          render();
        },
      },
      'ar-SA',
    );
  }

  function handleFinishListening() {
    if (!activeSttOp) {
      state.isListening = false;
      state.isStoppingListening = false;
      render();
      return;
    }
    // Keep activeSttOp and sttSeq intact so final onresult after stop() is accepted before onend.
    activeSttOp.stopping = true;
    state.isStoppingListening = true;
    voice.stopListening();
    render();
  }

  function syncDraftTextarea(sessionId) {
    if (currentSessionId() !== sessionId) return;
    const textarea = root.querySelector('#assistant-message-input');
    const counter = root.querySelector('#chat-char-count');
    const text = state.draftsBySession[sessionId] ?? '';
    if (textarea && textarea.value !== text) {
      textarea.value = text;
    }
    if (counter) {
      counter.textContent = String(text.trim().length);
    }
  }

  async function handleSendChat() {
    const sess = selectedSession();
    if (!sess || state.sendingSessionId !== null) return;
    const targetSessionId = sess.id;
    const targetDeviceId = sess.deviceId;
    const opEpoch = authEpoch;

    if (activeSttOp || state.isListening) {
      cancelListeningOps(false);
    }

    const trimmed = (state.draftsBySession[targetSessionId] ?? '').trim();
    if (!trimmed) {
      state.chatLocalError = 'يرجى كتابة سؤالك بالعربية أو تسجيله بالصوت قبل الإرسال.';
      render();
      return;
    }
    if (trimmed.length > MAX_MESSAGE_LENGTH) {
      state.chatLocalError = `الرسالة يجب ألا تتجاوز ${MAX_MESSAGE_LENGTH} حرفًا.`;
      render();
      return;
    }

    state.chatLocalError = null;
    state.chatError = null;
    state.sendingSessionId = targetSessionId;
    render();

    try {
      const payload = {
        sessionId: targetSessionId,
        deviceId: targetDeviceId,
        message: trimmed,
        channel: 'text',
      };
      if (state.capabilities?.aiExternalConsentRequired) {
        payload.externalAiConsent = Boolean(state.externalAiConsent);
      }
      const response = await api.sendAssistantChat(payload);
      if (destroyed || opEpoch !== authEpoch) return;

      if (response.persisted) {
        const refreshed = await api.getAssistantMessages(targetSessionId, 'text');
        if (destroyed || opEpoch !== authEpoch) return;
        state.persistedBySession[targetSessionId] = refreshed.messages.map(toPersistedChatMessage);
      } else {
        const pair = createTransientEmergencyMessages(trimmed, response);
        state.transientBySession[targetSessionId] = [
          ...(state.transientBySession[targetSessionId] ?? []),
          ...pair,
        ];
      }

      state.draftsBySession[targetSessionId] = '';
      syncDraftTextarea(targetSessionId);
      state.sendingSessionId = null;
      render();

      const voiceCaps = voice.getCapabilities();
      if (
        state.autoSpeakReplies &&
        voiceCaps.ttsSupported &&
        opEpoch === authEpoch &&
        currentSessionId() === targetSessionId &&
        !(typeof document !== 'undefined' && document.hidden)
      ) {
        speakMessage(targetSessionId, response.replyId, response.spokenReply || response.reply);
      }
    } catch (err) {
      if (destroyed || opEpoch !== authEpoch) return;
      if (handleAuthFailureIfUnauthorized(err, opEpoch)) return;
      if (currentSessionId() === targetSessionId) {
        state.chatError = err instanceof Error ? err.message : 'تعذر إرسال الرسالة إلى المساعد.';
      }
      state.sendingSessionId = null;
      render();
    }
  }

  function renderTopBanner() {
    if (productExperience && state.auth) {
      const connBanner =
        state.realtimeStatus === 'reconnecting'
          ? `<div class="product-ops-banner product-ops-warn" role="status">جارٍ استعادة الاتصال اللحظي بالخادم... بياناتك محفوظة.</div>`
          : state.realtimeStatus === 'disconnected'
            ? `<div class="product-ops-banner product-ops-danger" role="alert">
                <span>انقطع الاتصال بالخادم مؤقتًا.</span>
                <button type="button" class="btn btn-secondary btn-sm" data-action="resync">إعادة المحاولة</button>
              </div>`
            : realtimeRecoveredUntilMs > Date.now()
              ? `<div class="product-ops-banner product-ops-ok" role="status">تمت استعادة الاتصال بالخادم بنجاح.</div>`
              : '';
      return `<header class="top-header"><div class="product-header-main">
        <div class="product-brand-lockup">
          ${productBrandMark()}
          <div class="product-brand-text">
            <span class="product-logo">${PRODUCT_IDENTITY.publicNameAr}</span>
            <span class="product-brand-slogan">${PRODUCT_IDENTITY.sloganAr}</span>
          </div>
        </div>
        <div class="product-header-right">
          <span class="product-legal-pill">${PRODUCT_IDENTITY.educationalBadgeAr}</span>
          <button type="button" class="btn btn-secondary" data-action="logout">خروج</button>
        </div>
      </div>${connBanner}</header>`;
    }
    if (productExperience && !state.auth) {
      return '';
    }
    const serverReady = state.health?.status === 'ready';
    const aiAvailable = state.capabilities?.ai ?? false;
    const rtClass =
      state.realtimeStatus === 'connected'
        ? 'pill-ok'
        : state.realtimeStatus === 'disconnected'
          ? 'pill-danger'
          : 'pill-warn';

    return `
      <header class="top-header">
        <div class="simulation-strip" role="note" aria-label="تنبيه وضع المحاكاة">
          <span class="strip-tag">محاكاة تعليمية</span>
          <span>${PRODUCT_IDENTITY.publicNameAr} (${PRODUCT_IDENTITY.sloganAr}) نموذج جامعي تعليمي — جميع القياسات والردود محاكاة تجريبية غير معايرة طبيًا ولا تُستخدم للتشخيص أو وصف الأدوية.</span>
        </div>

        <div class="header-main">
          <div class="brand-block">
            <h1>${PRODUCT_IDENTITY.publicNameAr}</h1>
            <p class="brand-subtitle">
              ${PRODUCT_IDENTITY.sloganAr} • لوحة متابعة جلسات الفحص والقياسات اللحظية والمحادثة التوعوية${
                state.health?.version ? ` • الإصدار ${escapeHtml(state.health.version)}` : ''
              }
            </p>
          </div>

          <div class="status-group" aria-label="حالة الخدمات">
            <span class="pill ${serverReady ? 'pill-ok' : 'pill-danger'}">
              الخادم: ${serverReady ? 'جاهز (محاكاة)' : 'غير متصل'}
            </span>
            <span class="pill ${rtClass}">${escapeHtml(formatRealtimeStatus(state.realtimeStatus))}</span>
            <span class="pill ${aiAvailable ? 'pill-info' : 'pill-warn'}">
              المساعد: ${
                !aiAvailable
                  ? 'غير متاح'
                  : state.capabilities?.aiMode === 'groq-external'
                    ? 'Groq AI'
                    : 'Fake محاكاة'
              }
            </span>
            ${
              state.capabilities
                ? `<span class="pill ${state.capabilities.mqtt ? 'pill-info' : 'pill-neutral'}">
                    MQTT: ${
                      state.capabilities.mqtt
                        ? state.capabilities.mqttTls
                          ? 'TLS 8883'
                          : 'مفعل (محلي)'
                        : 'معطل'
                    }
                  </span>`
                : ''
            }
            ${
              state.capabilities?.networkMode
                ? `<span class="pill ${
                    state.capabilities.networkMode === 'lan-demo' ? 'pill-ok' : 'pill-neutral'
                  }">
                    الشبكة: ${
                      state.capabilities.networkMode === 'lan-demo' ? 'LAN آمن (HTTPS)' : 'Loopback'
                    }
                  </span>`
                : ''
            }
            ${
              state.auth
                ? `<span class="pill ${state.auth.role === 'admin' ? 'pill-info' : 'pill-ok'}">
                    الدور: ${state.auth.role === 'admin' ? 'مسؤول (Admin)' : 'مستخدم (User)'}
                  </span>`
                : ''
            }
          </div>

          <div class="header-actions">
            <button type="button" class="btn btn-secondary" data-action="resync" ${
              state.isSyncing ? 'disabled' : ''
            }>
              ${state.isSyncing ? 'جارٍ المزامنة...' : 'مزامنة REST'}
            </button>
            ${
              state.auth && state.realtimeStatus === 'disconnected'
                ? `<button type="button" class="btn btn-primary" data-action="reconnect-realtime">إعادة وصل البث</button>`
                : ''
            }
            ${
              state.auth?.authMethod === 'cookie'
                ? `<button type="button" class="btn btn-outline-danger" data-action="logout">تسجيل الخروج</button>`
                : ''
            }
          </div>
        </div>

        ${
          state.globalError
            ? `<div class="alert alert-danger" role="alert"><strong>تعذر الاتصال أو المصادقة:</strong> ${escapeHtml(state.globalError)}</div>`
            : ''
        }

        ${
          state.auth && (state.realtimeStatus === 'reconnecting' || state.realtimeStatus === 'disconnected')
            ? `<div class="alert alert-warn" role="status">
                <strong>تنبيه البث اللحظي:</strong>
                ${
                  state.realtimeStatus === 'reconnecting'
                    ? 'انقطع اتصال SignalR وجارٍت إعادة المحاولة تلقائيًا. ستتم إعادة المزامنة عبر REST عند العودة.'
                    : 'اتصال SignalR منقطع حاليًا. تبقى البيانات المحلية متاحة عبر مزامنة REST.'
                }
                ${state.realtimeDetail ? ` (${escapeHtml(state.realtimeDetail)})` : ''}
              </div>`
            : ''
        }
      </header>
    `;
  }

  function buildLoginShellHtml() {
    if (productExperience) {
      return `
        <section class="card login-card" aria-labelledby="login-heading">
          <div class="card-header">
            <div class="product-login-brand">
              ${productLoginEmblem()}
              <div>
                <h2 id="login-heading">مرحبًا بك في ${PRODUCT_IDENTITY.publicNameAr}</h2>
                <p class="product-login-slogan">${PRODUCT_IDENTITY.sloganAr}</p>
              </div>
            </div>
            <p class="product-login-desc">
              سجّل الدخول للمتابعة الصوتية وإجراء الفحوصات التجريبية والاطلاع على نتائجك وملخصاتك بخصوصية وأمان.
            </p>
          </div>

          <div id="slot-login-alerts"></div>

          <form class="login-form" id="login-form" novalidate>
            <div class="field-group">
              <label for="login-username">اسم المستخدم</label>
              <input
                id="login-username"
                name="username"
                type="text"
                dir="ltr"
                autocomplete="username"
                value="${escapeHtml(state.loginUsername)}"
                placeholder="أدخل اسم المستخدم"
                maxlength="64"
              />
            </div>

            <div class="field-group">
              <label for="login-password">كلمة المرور</label>
              <input
                id="login-password"
                name="password"
                type="password"
                dir="ltr"
                autocomplete="current-password"
                placeholder="أدخل كلمة المرور"
                maxlength="256"
              />
            </div>

            <div class="login-actions">
              <button type="submit" class="btn btn-primary" id="login-submit-btn">تسجيل الدخول</button>
            </div>
          </form>

          <div class="product-login-footer">
            <span>${PRODUCT_IDENTITY.educationalBadgeAr}</span>
            <span class="pill pill-info" id="slot-login-network-pill"></span>
          </div>
        </section>
      `;
    }
    return `
      <section class="card login-card" aria-labelledby="login-heading">
        <div class="card-header">
          <div>
            <div class="product-login-brand">
              ${productLoginEmblem()}
              <div>
                <h2 id="login-heading">تسجيل الدخول إلى ${PRODUCT_IDENTITY.publicNameAr}</h2>
                <p class="muted-text">${PRODUCT_IDENTITY.sloganAr}</p>
              </div>
            </div>
            <p class="muted-text">
              تُدار جلسة الدخول بملف تعريف ارتباط آمن (HttpOnly, SameSite=Strict) دون حفظ أي مفاتيح سرية في المتصفح.
            </p>
          </div>
          <span class="pill pill-info" id="slot-login-network-pill"></span>
        </div>

        <div id="slot-login-alerts"></div>

        <form class="login-form" id="login-form" novalidate>
          <div class="field-group">
            <label for="login-username">اسم المستخدم</label>
            <input
              id="login-username"
              name="username"
              type="text"
              dir="ltr"
              autocomplete="username"
              value="${escapeHtml(state.loginUsername)}"
              placeholder="operator أو admin"
              maxlength="64"
            />
          </div>

          <div class="field-group">
            <label for="login-password">كلمة المرور</label>
            <input
              id="login-password"
              name="password"
              type="password"
              dir="ltr"
              autocomplete="current-password"
              maxlength="256"
            />
          </div>

          <div class="login-actions">
            <button type="submit" class="btn btn-primary" id="login-submit-btn">تسجيل الدخول</button>
            <span class="muted-text">
              المستخدم العادي يتابع الجلسات والقياسات والمحادثة، بينما تسجيل وإلغاء الأجهزة للمسؤول فقط.
            </span>
          </div>
        </form>
      </section>
    `;
  }

  function updateLoginPanel() {
    const webAuthEnabled = state.capabilities?.webAuth ?? true;
    const netPill = root.querySelector('#slot-login-network-pill');
    if (netPill) {
      netPill.textContent = productExperience
        ? state.capabilities?.networkMode === 'lan-demo'
          ? 'اتصال محلي مشفّر'
          : 'اتصال محلي آمن'
        : state.capabilities?.networkMode === 'lan-demo'
          ? 'الوضع الشبكي: LAN آمن (HTTPS/TLS)'
          : 'الوضع الشبكي: Loopback محلي';
    }
    const alertsHtml = `
      ${
        !webAuthEnabled
          ? `<div class="alert alert-warn" role="status">
              لم تُضبط حسابات تسجيل الدخول للويب على الخادم (MEDICARE_ADMIN_PASSWORD أو MEDICARE_USER_PASSWORD).
            </div>`
          : ''
      }
      ${
        state.loginError
          ? `<div class="alert alert-danger" role="alert">${escapeHtml(state.loginError)}</div>`
          : ''
      }
    `;
    setHtmlIfChanged(root.querySelector('#slot-login-alerts'), alertsHtml);

    const disabled = state.isLoggingIn || state.isLoggingOut || !webAuthEnabled;
    const userInput = root.querySelector('#login-username');
    const passInput = root.querySelector('#login-password');
    const submitBtn = root.querySelector('#login-submit-btn');
    if (userInput) userInput.disabled = disabled;
    if (passInput) passInput.disabled = disabled;
    if (submitBtn) {
      submitBtn.disabled = disabled;
      submitBtn.textContent = state.isLoggingOut
        ? 'جارٍ إنهاء الجلسة السابقة...'
        : state.isLoggingIn
          ? 'جارٍ التحقق...'
          : 'تسجيل الدخول';
    }
  }

  function buildDevicesShellHtml(canManage) {
    return `
      <section class="card" aria-labelledby="devices-heading">
        <div class="card-header">
          <div>
            <h2 id="devices-heading">الأجهزة والاتصال</h2>
            <p class="muted-text">
              صلاحية تسجيل الجهاز مفصولة عن حالة اتصاله الفعلية (تُحدَّث عبر Heartbeat أو آخر قراءة مصادق عليها).
            </p>
          </div>
          <span class="pill pill-neutral" id="slot-devices-count"></span>
        </div>

        ${
          canManage
            ? `<form class="inline-form" id="register-device-form" novalidate>
                <label class="sr-only" for="new-device-id">معرف جهاز المحاكاة الجديد</label>
                <input
                  id="new-device-id"
                  type="text"
                  dir="ltr"
                  placeholder="esp32-sim-01"
                  maxlength="64"
                />
                <button type="submit" class="btn btn-primary" id="register-device-btn">تسجيل جهاز محاكاة</button>
              </form>`
            : `<div class="alert alert-info" role="status">
                تسجيل الأجهزة وإلغاء الوصول محصور بصلاحية المسؤول (Admin) فقط؛ يمكنك اختيار جهاز لمتابعة جلساته وقراءاته والمحادثة.
              </div>`
        }

        <div id="slot-devices-feedback"></div>
        <div id="slot-devices-list"></div>
      </section>
    `;
  }

  function updateDevicesPanel() {
    const canManage = state.auth?.role === 'admin';
    const countEl = root.querySelector('#slot-devices-count');
    if (countEl) countEl.textContent = `${state.devices.length} / 32 جهازًا`;

    const deviceInput = root.querySelector('#new-device-id');
    const regBtn = root.querySelector('#register-device-btn');
    if (deviceInput) deviceInput.disabled = state.busyAction !== null;
    if (regBtn) {
      regBtn.disabled = state.busyAction !== null;
      regBtn.textContent =
        state.busyAction === 'register-device' ? 'جارٍ التسجيل...' : 'تسجيل جهاز محاكاة';
    }

    const feedbackHtml = `
      ${
        state.deviceValidationError
          ? `<div class="alert alert-warn" role="alert">${escapeHtml(state.deviceValidationError)}</div>`
          : ''
      }
      ${
        state.deviceError
          ? `<div class="alert alert-danger" role="alert">${escapeHtml(state.deviceError)}</div>`
          : ''
      }
      ${
        canManage && state.oneTimeRegistration
          ? `<div class="alert alert-info" role="status">
              <div class="alert-row">
                <div>
                  <strong>تم تسجيل الجهاز ${escapeHtml(state.oneTimeRegistration.deviceId)} بنجاح.</strong>
                  <p class="muted-text">
                    يُعرض مفتاح الجهاز لمرة واحدة فقط ولا يُخزّن في المتصفح. انسخه الآن لمحاكي HTTP أو MQTT ثم أغلِق التنبيه:
                  </p>
                  <code class="one-time-key" dir="ltr">${escapeHtml(state.oneTimeRegistration.deviceKey)}</code>
                </div>
                <button type="button" class="btn btn-secondary btn-sm" data-action="dismiss-device-key">إخفاء المفتاح</button>
              </div>
            </div>`
          : ''
      }
    `;
    setHtmlIfChanged(root.querySelector('#slot-devices-feedback'), feedbackHtml);

    const listHtml =
      state.devices.length === 0
        ? `<div class="empty-state">لا توجد أجهزة مسجلة بعد. سجّل جهاز محاكاة جديدًا لبدء جلسة فحص.</div>`
        : `<ul class="device-list">
            ${state.devices
              .map((device) => {
                const isSelected = device.deviceId === state.selectedDeviceId;
                const isConfirming = state.confirmRevokeId === device.deviceId;
                const escapedId = escapeHtml(device.deviceId);
                const connStatus = device.connectionStatus ?? (device.lastSeenUtc ? 'offline' : 'never_seen');
                const connPillCls =
                  connStatus === 'online'
                    ? 'pill-ok'
                    : connStatus === 'offline'
                      ? 'pill-warn'
                      : 'pill-neutral';
                return `
                  <li class="device-item ${isSelected ? 'device-item-selected' : ''}">
                    <button
                      type="button"
                      class="device-select-btn"
                      data-action="select-device"
                      data-device-id="${escapedId}"
                      aria-pressed="${isSelected}"
                    >
                      <span class="device-select-main">
                        <span class="device-id" dir="ltr">${escapedId}</span>
                        <span class="device-last-seen">
                          ${
                            device.lastSeenUtc
                              ? `آخر اتصال: ${escapeHtml(formatUtcTimestamp(device.lastSeenUtc))}`
                              : 'لم يُسجَّل اتصال بعد'
                          }
                        </span>
                      </span>
                      <span class="device-badges">
                        <span class="pill ${device.active ? 'pill-info' : 'pill-neutral'}">
                          ${device.active ? 'تسجيل مفعّل' : 'تسجيل ملغى'}
                        </span>
                        <span class="pill ${connPillCls}">
                          ${escapeHtml(formatDeviceConnectionStatus(connStatus))}
                        </span>
                        ${(() => {
                          if (device.scaleConnected === null && device.scaleConnected === undefined && !device.scaleState) return '';
                          const sc = formatUserScaleStatus({
                            deviceOnline: connStatus === 'online',
                            scaleConnected: device.scaleConnected ?? null,
                            scaleState: device.scaleState ?? device.diagnostics?.scaleState ?? null,
                          });
                          const pillCls = sc.connected ? 'pill-ok' : sc.searching ? 'pill-info' : 'pill-neutral';
                          return `<span class="pill ${pillCls}">${escapeHtml(sc.label)}</span>`;
                        })()}
                      </span>
                    </button>
                    ${
                      device.scaleProtocol || (Array.isArray(device.scaleCapabilities) && device.scaleCapabilities.length > 0)
                        ? `<details class="advanced-ble-diag">
                            <summary>تشخيص البلوتوث المتقدم</summary>
                            <div class="muted-text" dir="ltr">
                              scaleConnected=${escapeHtml(String(device.scaleConnected ?? 'unknown'))} • protocol=${escapeHtml(device.scaleProtocol || 'none')} • capabilities=${escapeHtml((device.scaleCapabilities || []).join(', ') || 'none')}
                            </div>
                          </details>`
                        : ''
                    }
                    ${
                      canManage && device.active
                        ? isConfirming
                          ? `<div class="confirm-inline">
                              <button type="button" class="btn btn-danger btn-sm" data-action="confirm-revoke" data-device-id="${escapedId}" ${
                                state.busyAction !== null ? 'disabled' : ''
                              }>تأكيد الإلغاء</button>
                              <button type="button" class="btn btn-secondary btn-sm" data-action="cancel-revoke" ${
                                state.busyAction !== null ? 'disabled' : ''
                              }>تراجع</button>
                            </div>`
                          : `<button type="button" class="btn btn-outline-danger btn-sm" data-action="ask-revoke" data-device-id="${escapedId}" ${
                              state.busyAction !== null ? 'disabled' : ''
                            }>إلغاء الوصول</button>`
                        : ''
                    }
                  </li>
                `;
              })
              .join('')}
          </ul>`;
    setHtmlIfChanged(root.querySelector('#slot-devices-list'), listHtml);
  }

  function renderExamDashboard() {
    const dev = selectedDevice();
    const active = activeSession();
    const activeDetails =
      active && state.selectedSessionDetails?.session.id === active.id
        ? state.selectedSessionDetails
        : active
          ? { session: active, readings: [] }
          : null;
    const sessionReadings = activeDetails?.readings ?? [];
    const latestDeviceReading = state.deviceReadingsHistory[0] ?? null;
    const displayedReading = active
      ? sessionReadings.length > 0
        ? sessionReadings[sessionReadings.length - 1]
        : null
      : latestDeviceReading;

    const now = serverNowMs();
    const assessment = assessReading(displayedReading, now, active ? 12000 : undefined);
    const canStart = Boolean(dev?.active && !active && state.busyAction === null);

    const metricTag = (field, isPresent) => {
      if (!isPresent) return { text: active ? 'بانتظار قياس صالح' : 'غير متاح', cls: 'pill-neutral' };
      if (assessment.unreliableFields.includes(field)) return { text: 'غير موثوق', cls: 'pill-danger' };
      if (assessment.isStale) return { text: 'قراءة قديمة', cls: 'pill-warn' };
      return { text: productExperience ? 'قياس تجريبي' : 'محاكاة', cls: 'pill-info' };
    };

    const examSnap = active && state.selectedSessionDetails?.session.id === active.id
      ? state.selectedSessionDetails.snapshot
      : null;
    const guidedProg = active && productExperience && examGuidance.progress?.()?.sessionId === active.id
      ? examGuidance.progress()
      : null;

    // Authoritative accepted values persist even after the user removes their finger or steps away.
    const acceptedTemp = examSnap?.surfaceTemperatureC?.value ?? guidedProg?.results?.temperatureC ?? null;
    const acceptedHr = examSnap?.heartRateBpm?.value ?? guidedProg?.results?.heartRateBpm ?? null;
    const acceptedSpo2 = examSnap?.spo2Percent?.value ?? guidedProg?.results?.spo2Percent ?? null;
    const acceptedWeight = examSnap?.weightKg?.value ?? guidedProg?.results?.weightKg ?? null;

    const shownTemp = acceptedTemp ?? displayedReading?.temperatureC ?? null;
    const shownHr = acceptedHr ?? displayedReading?.heartRateBpm ?? null;
    const shownSpo2 = acceptedSpo2 ?? displayedReading?.spo2Percent ?? null;
    const shownWeight = acceptedWeight ?? displayedReading?.weightKg ?? null;

    const resolveMetricTag = (field, acceptedVal, livePresent) => {
      if (acceptedVal !== null && acceptedVal !== undefined) {
        return { text: 'مقبولة ومستقرة', cls: 'pill-ok' };
      }
      const mState = guidedProg?.metricStates?.[field];
      if (mState === 'skipped') {
        return { text: 'تم تخطيه', cls: 'pill-neutral' };
      }
      if (mState === 'timed_out') {
        return { text: 'تعذّر التثبيت — أعد المحاولة', cls: 'pill-warn' };
      }
      if (mState === 'stabilizing') {
        return { text: 'جارٍ التثبيت...', cls: 'pill-info' };
      }
      if (mState === 'temporarily_unavailable') {
        return { text: 'غير متاح مؤقتًا', cls: 'pill-warn' };
      }
      return metricTag(field, livePresent);
    };

    const tempTag = resolveMetricTag('temperatureC', acceptedTemp, displayedReading !== null && displayedReading.temperatureC !== null);
    const hrTag = resolveMetricTag('heartRateBpm', acceptedHr, displayedReading !== null && displayedReading.heartRateBpm !== null);
    const spo2Tag = resolveMetricTag('spo2Percent', acceptedSpo2, displayedReading !== null && displayedReading.spo2Percent !== null);
    const weightTag = resolveMetricTag('weightKg', acceptedWeight, displayedReading !== null && displayedReading.weightKg !== null);
    const objTag = metricTag('objectDetected', displayedReading !== null && displayedReading.objectDetected !== null);
    const userScaleStatus = formatUserScaleStatus({
      deviceOnline: Boolean(dev?.active && dev.connectionStatus === 'online'),
      scaleConnected: dev?.scaleConnected,
      scaleState: dev?.scaleState,
    });

    const reliabilityCls =
      assessment.reliability === 'simulation_ok'
        ? 'pill-info'
        : assessment.reliability === 'unreliable'
          ? 'pill-danger'
          : 'pill-warn';

    const activeScope = active?.examScope || guidedProg?.scope || 'full';
    const stepLabelsByKey = {
      presence: 'كشف التموضع',
      temperature: 'قياس حرارة السطح',
      pulse: 'قياس النبض والأكسجين',
      weight: 'قياس الوزن',
    };
    const stepperSteps = guidedProg?.steps?.length
      ? guidedProg.steps
      : activeScope === 'temperature'
        ? [{ key: 'presence', status: 'measuring' }, { key: 'temperature', status: 'pending' }]
        : activeScope === 'pulse'
          ? [{ key: 'pulse', status: 'measuring' }]
          : activeScope === 'weight'
            ? [{ key: 'weight', status: 'measuring' }]
            : [
                { key: 'presence', status: displayedReading?.objectDetected ? 'accepted' : 'measuring' },
                { key: 'temperature', status: acceptedTemp != null ? 'accepted' : 'pending' },
                { key: 'pulse', status: acceptedHr != null && acceptedSpo2 != null ? 'accepted' : 'pending' },
                { key: 'weight', status: acceptedWeight != null ? 'accepted' : 'pending' },
              ];
    const hasPartialAccepted = Boolean(
      active &&
      (guidedProg
        ? guidedProg.partialResultsAvailable
        : (acceptedTemp !== null || acceptedHr !== null || acceptedSpo2 !== null || acceptedWeight !== null) &&
          (acceptedTemp === null || acceptedHr === null || acceptedSpo2 === null || acceptedWeight === null)),
    );
    const totalGuidedSteps = guidedProg?.totalSteps ?? stepperSteps.length;
    const canRetryStep = Boolean(active && guidedProg && guidedProg.step < totalGuidedSteps && !guidedProg.offline);
    const canSkipStep = Boolean(active && guidedProg && guidedProg.step < totalGuidedSteps && !guidedProg.offline);

    const examMicPaused = micSuspension.isExamSuspended();
    return `
      <section class="card" aria-labelledby="exam-dashboard-heading">
        <div class="card-header">
          <div>
            <h2 id="exam-dashboard-heading">${productExperience ? 'الفحص الصحي المباشر' : 'لوحة جلسة الفحص والقياسات اللحظية'}</h2>
            <p class="muted-text">
              ${
                dev
                  ? productExperience
                    ? `حالة جهاز الفحص: ${escapeHtml(
                        formatDeviceConnectionStatus(
                          dev.connectionStatus ?? (dev.lastSeenUtc ? 'offline' : 'never_seen'),
                        ),
                      )}${dev.lastSeenUtc ? ` • آخر تواصل: ${escapeHtml(formatUtcTimestamp(dev.lastSeenUtc))}` : ''}`
                    : `الجهاز المحدد: ${escapeHtml(dev.deviceId)} • ${escapeHtml(
                        formatDeviceConnectionStatus(
                          dev.connectionStatus ?? (dev.lastSeenUtc ? 'offline' : 'never_seen'),
                        ),
                      )}${dev.lastSeenUtc ? ` (آخر اتصال: ${escapeHtml(formatUtcTimestamp(dev.lastSeenUtc))})` : ''}`
                  : 'لا يوجد جهاز فحص محدد حاليًا. تحقّق من الإعدادات للبدء.'
              }
            </p>
          </div>

          <div class="session-controls">
            <button type="button" class="btn btn-primary" data-action="start-session" ${
              !canStart ? 'disabled' : ''
            }>
              ${state.busyAction === 'start-session' ? 'جارٍ البدء...' : 'بدء جلسة فحص'}
            </button>
            ${
              active
                ? `${
                    canRetryStep
                      ? `<button type="button" class="btn btn-secondary" data-action="retry-exam-step" ${
                          state.busyAction !== null ? 'disabled' : ''
                        }>إعادة محاولة الخطوة</button>`
                      : ''
                  }
                  ${
                    canSkipStep
                      ? `<button type="button" class="btn btn-secondary" data-action="skip-exam-step" ${
                          state.busyAction !== null ? 'disabled' : ''
                        }>تخطي الخطوة</button>`
                      : ''
                  }
                   <button type="button" class="btn btn-success" data-action="finish-session" ${
                    state.busyAction !== null ? 'disabled' : ''
                  }>${state.busyAction === 'finish-session' ? 'جارٍ الإتمام...' : 'إنهاء الجلسة'}</button>
                   <button type="button" class="btn btn-outline-danger" data-action="cancel-session" ${
                     state.busyAction !== null ? 'disabled' : ''
                   }>${state.busyAction === 'cancel-session' ? 'جارٍ الإلغاء...' : 'إلغاء الجلسة'}</button>`
                : ''
            }
          </div>
        </div>

        ${
          productExperience && !active
            ? `<div class="product-exam-quickbar" aria-label="اختيار نوع الفحص">
                <button type="button" class="btn btn-secondary btn-sm" data-action="start-scoped-exam" data-exam-scope="temperature" ${!canStart ? 'disabled' : ''}>قياس الحرارة فقط</button>
                <button type="button" class="btn btn-secondary btn-sm" data-action="start-scoped-exam" data-exam-scope="pulse" ${!canStart ? 'disabled' : ''}>قياس النبض وتشبع الأكسجين معًا</button>
                <button type="button" class="btn btn-secondary btn-sm" data-action="start-scoped-exam" data-exam-scope="weight" ${!canStart ? 'disabled' : ''}>قياس الوزن (كجم)</button>
                <button type="button" class="btn btn-secondary btn-sm" data-action="mobile-tab" data-tab="voice">العودة إلى ${PRODUCT_IDENTITY.publicNameAr}</button>
              </div>`
            : ''
        }

        ${
          productExperience && !active && (!dev || !dev.active || dev.connectionStatus !== 'online')
            ? `<div class="alert alert-warn" role="status">
                <strong>${!dev || !dev.active ? 'لا يوجد جهاز فحص مفعّل:' : 'جهاز الفحص غير متصل حاليًا:'}</strong>
                ${
                  !dev || !dev.active
                    ? 'افتح الإعدادات لتسجيل جهاز فحص أو تفعيله قبل بدء الفحص.'
                    : 'شغّل جهاز ESP32 وتأكّد من اتصاله بالشبكة، ثم أعد المحاولة.'
                }
              </div>`
            : ''
        }

        ${
          examMicPaused
            ? `<div class="alert alert-info" role="status">
                <strong>الاستماع متوقف مؤقتًا أثناء القياس:</strong> يرجى الثبات حتى يثبت القياس وينتهي ${PRODUCT_IDENTITY.publicNameAr} من عرض النتائج.
              </div>`
            : ''
        }

        ${
          active
            ? `<div class="product-exam-stepper" aria-label="خطوات الفحص التجريبي">
                ${stepperSteps
                  .map((st, idx) => {
                    const cls =
                      st.status === 'accepted'
                        ? 'is-done'
                        : st.status === 'skipped'
                          ? 'is-skipped'
                          : st.status === 'pending'
                            ? ''
                            : 'is-active';
                    const suffix = st.status === 'skipped' ? ' (تم التخطي)' : '';
                    return `<div class="product-exam-step ${cls}"><span class="product-exam-step-num">${idx + 1}</span><span>${escapeHtml((stepLabelsByKey[st.key] || st.key) + suffix)}</span></div>`;
                  })
                  .join('')}
              </div>`
            : ''
        }

        ${
          guidedProg?.timedOut
            ? `<div class="alert alert-warn" role="status">
                <strong>تعذّر تثبيت القراءة خلال المهلة:</strong> ${escapeHtml(guidedProg.instruction)}
              </div>`
            : ''
        }

        ${
          hasPartialAccepted
            ? `<div class="alert alert-info" role="status">
                <strong>نتائج فحص جزئية متاحة:</strong> تم حفظ القياسات المستقرة أعلاه، ويمكنك استكمال القياس المتبقي أو إنهاء الفحص بهذه النتائج الجزئية.
              </div>`
            : ''
        }

        ${
          state.sessionError
            ? `<div class="alert alert-danger" role="alert">${escapeHtml(state.sessionError)}</div>`
            : ''
        }

        <div class="session-meta-bar">
          ${
            active
              ? `<span class="pill pill-ok">حالة الجلسة: ${escapeHtml(formatSessionStatus(active.status))}</span>
                 <span class="meta-chip" dir="ltr">Session: ${escapeHtml(shortId(active.id))}</span>
                 <span class="meta-chip">البدء: ${escapeHtml(formatUtcTimestamp(active.startedAtUtc))}</span>
                 <span class="meta-chip">قراءات الجلسة: ${sessionReadings.length}</span>`
              : `<span class="pill pill-neutral">
                  لا توجد جلسة نشطة حاليًا${latestDeviceReading ? ' — تُعرض آخر قراءة عامة للجهاز' : ''}
                </span>`
          }
          <span class="pill ${reliabilityCls}">الجودة: ${escapeHtml(formatReliability(assessment.reliability))}</span>
        </div>

        ${
          assessment.reliability === 'unreliable' && assessment.reason
            ? `<div class="alert alert-danger" role="alert"><strong>تنبيه موثوقية القياس:</strong> ${escapeHtml(assessment.reason)}</div>`
            : ''
        }

        ${
          assessment.reliability === 'partial'
            ? `<div class="alert alert-warn" role="status">
                <strong>قياسات ناقصة:</strong> الحقول التالية غير متاحة في آخر قراءة (${escapeHtml(
                  assessment.missingFields.map(formatFieldName).join('، '),
                )}) ولا تُفترض طبيعية.
              </div>`
            : ''
        }

        ${
          !displayedReading && !hasPartialAccepted
            ? `<div class="empty-state">
                ${
                  active
                    ? 'الجلسة نشطة وبانتظار وصول أول قراءة تجريبية عبر HTTP أو MQTT مرتبطة بمعرّف الجلسة.'
                    : 'لا توجد قراءات مسجلة لهذا الجهاز بعد.'
                }
              </div>`
            : ''
        }

        <div class="metrics-grid" aria-label="المؤشرات الحيوية التجريبية">
          <article class="metric-card">
            <div class="metric-top">
              <span class="metric-title-wrap">${sensorIcon('temperature')}<span class="metric-label">حرارة السطح</span></span>
              <span class="pill ${tempTag.cls}">${tempTag.text}</span>
            </div>
            <div class="metric-value" dir="ltr">${escapeHtml(formatMetricValue(shownTemp, '°C', 1))}</div>
            <p class="metric-hint">قراءة سطحية بالأشعة تحت الحمراء وليست حرارة الجسم الأساسية</p>
          </article>

          <article class="metric-card">
            <div class="metric-top">
              <span class="metric-title-wrap">${sensorIcon('pulse')}<span class="metric-label">معدل النبض</span></span>
              <span class="pill ${hrTag.cls}">${hrTag.text}</span>
            </div>
            <div class="metric-value">${escapeHtml(formatMetricValue(shownHr, 'نبضة/دقيقة'))}</div>
            <p class="metric-hint">ضع إصبعك بهدوء وثبات على حساس النبض حتى يستقر القياس</p>
          </article>

          <article class="metric-card">
            <div class="metric-top">
              <span class="metric-title-wrap">${sensorIcon('oxygen')}<span class="metric-label">تقدير تشبع الأكسجين</span></span>
              <span class="pill ${spo2Tag.cls}">${spo2Tag.text}</span>
            </div>
            <div class="metric-value" dir="ltr">${escapeHtml(formatMetricValue(shownSpo2, '%'))}</div>
            <p class="metric-hint">تقدير تجريبي للأكسجين لأغراض التوعية الأولية فقط</p>
          </article>

          <article class="metric-card">
            <div class="metric-top">
              <span class="metric-title-wrap">${sensorIcon('scale')}<span class="metric-label">الوزن</span></span>
              <span class="pill ${weightTag.cls}">${weightTag.text}</span>
            </div>
            <div class="metric-value" dir="ltr">${escapeHtml(formatMetricValue(shownWeight, 'kg', 2))}</div>
            <p class="metric-hint">${escapeHtml(userScaleStatus.label)} — قياس مباشر بالكيلوغرام عند الوقوف بثبات على الميزان</p>
          </article>

          <article class="metric-card">
            <div class="metric-top">
              <span class="metric-title-wrap">${sensorIcon('presence')}<span class="metric-label">وجود الهدف أمام الحساس</span></span>
              <span class="pill ${objTag.cls}">${objTag.text}</span>
            </div>
            <div class="metric-value">${escapeHtml(formatObjectDetected(displayedReading?.objectDetected))}</div>
            <p class="metric-hint">يكشف وجود الهدف أمام حساس الحرارة فقط دون قياس المسافة</p>
          </article>
        </div>

        ${
          displayedReading
            ? `<footer class="reading-footer">
                <span>آخر تحديث: ${escapeHtml(formatUtcTimestamp(displayedReading.receivedAtUtc))}${active ? `<span id="reading-age" data-received="${escapeHtml(displayedReading.receivedAtUtc)}"></span>` : ''}</span>
                <span>المصدر: ${
                  displayedReading.source === 'simulation'
                    ? 'محاكاة (simulation)'
                    : escapeHtml(displayedReading.source)
                }</span>
                <span dir="ltr">ID: ${escapeHtml(shortId(displayedReading.id))}</span>
              </footer>`
            : ''
        }
      </section>
    `;
  }

  function formatSummaryStatus(status) {
    if (status === 'completed') return { text: 'مكتمل', cls: 'pill-ok' };
    if (status === 'in_progress') return { text: 'جارٍ التحديث', cls: 'pill-info' };
    return { text: 'غير مكتمل', cls: 'pill-warn' };
  }

  function formatDurationArabic(seconds) {
    const s = Math.max(0, Number(seconds) || 0);
    if (s < 60) return `${s} ث`;
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return rem > 0 ? `${m} د ${rem} ث` : `${m} دقيقة`;
  }

  function renderSummariesSection() {
    const list = state.conversationSummaries ?? [];
    const detail = state.selectedSummaryDetail;
    const autoSaveOn = Boolean(state.userPreferences?.autoSaveVoiceSummaries);

    return `
      <div class="summary-toolbar">
        <input
          type="search"
          id="summary-search-input"
          class="summary-search-input"
          placeholder="ابحث في ملخصات محادثاتك السابقة..."
          value="${escapeHtml(state.conversationSummaryQuery)}"
          aria-label="البحث في ملخصات المحادثات"
        />
        <button type="button" class="btn btn-secondary btn-sm" data-action="refresh-summaries" ${state.summaryLoading ? 'disabled' : ''}>
          ${state.summaryLoading ? 'جارٍ التحديث...' : 'تحديث'}
        </button>
      </div>

      ${
        !autoSaveOn
          ? `<div class="alert alert-info" role="status">
              الحفظ التلقائي لملخصات المحادثات الصوتية غير مفعّل حاليًا. يمكنك تفعيله في أي وقت من الإعدادات للاحتفاظ بملخصات منظمة دون حفظ الصوت أو النص الحرفي.
            </div>`
          : ''
      }
      ${
        state.summaryError
          ? `<div class="alert alert-danger" role="alert">${escapeHtml(state.summaryError)}</div>`
          : ''
      }

      ${
        list.length === 0
          ? `<div class="empty-state">${
              state.conversationSummaryQuery
                ? 'لا توجد ملخصات مطابقة لعبارة البحث.'
                : 'لا توجد ملخصات محادثات محفوظة بعد.'
            }</div>`
          : `<div class="summary-grid">
              <ul class="summary-list" aria-label="قائمة ملخصات المحادثات">
                ${list
                  .map((item) => {
                    const isSelected = item.id === state.selectedSummaryId;
                    const st = formatSummaryStatus(item.status);
                    return `
                      <li>
                        <button
                          type="button"
                          class="summary-card-btn ${isSelected ? 'summary-card-selected' : ''}"
                          data-action="select-summary"
                          data-summary-id="${escapeHtml(item.id)}"
                          aria-pressed="${isSelected}"
                        >
                          <div class="summary-card-top">
                            <strong>${escapeHtml(item.title)}</strong>
                            <span class="pill ${st.cls}">${escapeHtml(st.text)}</span>
                          </div>
                          <div class="summary-card-meta">
                            <span>${escapeHtml(formatUtcTimestamp(item.startedAtUtc))}</span>
                            <span>المدة: ${escapeHtml(formatDurationArabic(item.durationSeconds))}</span>
                            ${item.linkedExamIds?.length ? `<span>فحوصات مرتبطة: ${item.linkedExamIds.length}</span>` : ''}
                          </div>
                          <span class="muted-text">${escapeHtml(item.conciseSummary)}</span>
                        </button>
                      </li>
                    `;
                  })
                  .join('')}
              </ul>

              <div>
                ${
                  !detail
                    ? `<div class="empty-state">اختر ملخص محادثة من القائمة لعرض تفاصيله أو متابعة الحديث مع الروبوت.</div>`
                    : `<article class="summary-detail-card" aria-label="تفاصيل ملخص المحادثة">
                        <div class="summary-card-top">
                          <div>
                            <h3>${escapeHtml(detail.summary.title)}</h3>
                            <span class="muted-text">${escapeHtml(detail.summary.topic)} • ${escapeHtml(formatUtcTimestamp(detail.summary.startedAtUtc))} • المدة ${escapeHtml(formatDurationArabic(detail.summary.durationSeconds))}</span>
                          </div>
                          <span class="pill ${formatSummaryStatus(detail.summary.status).cls}">${escapeHtml(formatSummaryStatus(detail.summary.status).text)}</span>
                        </div>

                        <div class="summary-detail-section">
                          <h4>ملخص المحادثة</h4>
                          <p>${escapeHtml(detail.summary.conciseSummary)}</p>
                        </div>

                        ${
                          detail.summary.reportedSymptoms?.length
                            ? `<div class="summary-detail-section">
                                <h4>أعراض ذكرتها أثناء الحديث (غير مؤكدة سريريًا)</h4>
                                <div class="summary-symptom-chips">
                                  ${detail.summary.reportedSymptoms.map((s) => `<span class="pill pill-warn">${escapeHtml(s)}</span>`).join('')}
                                </div>
                              </div>`
                            : ''
                        }

                        <div class="summary-detail-section">
                          <h4>التوجيه التوعوي المقدم</h4>
                          <p>${escapeHtml(detail.summary.guidanceProvided)}</p>
                        </div>

                        ${
                          detail.summary.followUpRecommendations?.length
                            ? `<div class="summary-detail-section">
                                <h4>توصيات المتابعة</h4>
                                <ul>
                                  ${detail.summary.followUpRecommendations.map((r) => `<li>${escapeHtml(r)}</li>`).join('')}
                                </ul>
                              </div>`
                            : ''
                        }

                        ${
                          detail.linkedExams?.length
                            ? `<div class="summary-detail-section">
                                <h4>نتائج الفحص المرتبطة (سجل تاريخي)</h4>
                                ${detail.linkedExams
                                  .map(
                                    (ex) => `
                                      <div class="summary-exam-box">
                                        <div><strong>${escapeHtml(formatUtcTimestamp(ex.startedAtUtc))}</strong> • ${escapeHtml(formatSessionStatus(ex.sessionStatus))}</div>
                                        <div>
                                          ${ex.surfaceTemperatureC ? `حرارة السطح: <strong dir="ltr">${escapeHtml(formatMetricValue(ex.surfaceTemperatureC.value, '°C', 1))}</strong>` : ''}
                                          ${ex.heartRateBpm ? ` • النبض: <strong>${escapeHtml(formatMetricValue(ex.heartRateBpm.value, 'نبضة/د'))}</strong>` : ''}
                                          ${ex.spo2Percent ? ` • الأكسجين: <strong dir="ltr">${escapeHtml(formatMetricValue(ex.spo2Percent.value, '%'))}</strong>` : ''}
                                          ${!ex.hasAnyAcceptedMeasurement ? 'لا توجد قياسات مقبولة في هذه الجلسة.' : ''}
                                        </div>
                                      </div>
                                    `,
                                  )
                                  .join('')}
                              </div>`
                            : ''
                        }

                        <div class="summary-detail-actions">
                          <button type="button" class="btn btn-primary btn-sm" data-action="continue-summary" data-summary-id="${escapeHtml(detail.summary.id)}">
                            متابعة المحادثة مع الروبوت
                          </button>
                          <button type="button" class="btn btn-outline-danger btn-sm" data-action="delete-summary" data-summary-id="${escapeHtml(detail.summary.id)}">
                            حذف الملخص
                          </button>
                        </div>
                      </article>`
                }
              </div>
            </div>`
      }
    `;
  }

  function formatExamScopeLabel(scope) {
    if (scope === 'temperature') return 'قياس الحرارة';
    if (scope === 'pulse') return 'النبض والأكسجين';
    if (scope === 'weight') return 'قياس الوزن';
    return 'فحص شامل';
  }

  function formatExamCompletionBadge(status) {
    switch (status) {
      case 'complete':
        return { text: 'مكتمل', cls: 'pill-ok' };
      case 'partial':
        return { text: 'جزئي', cls: 'pill-warn' };
      case 'cancelled':
        return { text: 'ملغى', cls: 'pill-neutral' };
      case 'active':
        return { text: 'نشط', cls: 'pill-info' };
      default:
        return { text: 'دون قياسات مؤكدة', cls: 'pill-neutral' };
    }
  }

  function renderPersonalExamDetailBox() {
    if (state.personalExamDetailLoading) {
      return '<div class="empty-state">جارٍ تحميل تفاصيل الفحص...</div>';
    }
    const detail = state.selectedPersonalExamDetail;
    if (!detail || !detail.record) {
      return '<div class="empty-state">اختر أي فحص من السجل لعرض تفاصيله ومقارنته أو طباعة تقرير PDF.</div>';
    }
    const rec = detail.record;
    const badge = formatExamCompletionBadge(rec.completionStatus);
    const cmp = detail.previousComparison;
    const missingNames = (rec.missingFields ?? []).map(formatFieldName);
    const unrequested = Array.isArray(rec.unrequestedFields)
      ? rec.unrequestedFields
      : rec.examScope === 'temperature'
        ? ['heartRateBpm', 'spo2Percent', 'weightKg']
        : rec.examScope === 'pulse'
          ? ['temperatureC', 'weightKg']
          : rec.examScope === 'weight'
            ? ['temperatureC', 'heartRateBpm', 'spo2Percent']
            : [];
    const unrequestedNames = unrequested.map(formatFieldName);

    const fmtVal = (field, metric, unit, decimals) => {
      if (unrequested.includes(field)) return 'غير مطلوب';
      return metric && metric.value != null ? formatMetricValue(Number(metric.value), unit, decimals) : 'غير متاح';
    };
    const fmtSub = (field, metric) => {
      if (unrequested.includes(field)) return 'خارج نطاق الفحص';
      return metric ? formatUtcTimestamp(metric.capturedAtUtc) : 'غير متاح';
    };

    const bc = rec.bodyComposition && typeof rec.bodyComposition === 'object' ? rec.bodyComposition : null;
    const verifiedBodyCompItems = bc
      ? [
          ['دهون الجسم', bc.bodyFatPercent, '%', 1],
          ['كتلة العضلات', bc.muscleMassKg, 'kg', 2],
          ['ماء الجسم', bc.bodyWaterPercent, '%', 1],
          ['كتلة العظام', bc.boneMassKg, 'kg', 2],
          ['الكتلة الخالية من الدهون', bc.fatFreeMassKg, 'kg', 2],
          ['الأيض الأساسي', bc.basalMetabolicRateKcal, 'kcal', 0],
        ].filter(([, val]) => val !== null && val !== undefined && Number.isFinite(Number(val)))
      : [];

    const metricsHtml =
      rec.examScope === 'weight'
        ? `<div class="product-home-metric">
            <span>الوزن (قياس مباشر)</span>
            <strong dir="ltr">${escapeHtml(rec.weightKg?.value != null ? formatMetricValue(Number(rec.weightKg.value), 'kg', 2) : 'غير متاح')}</strong>
            <small>${escapeHtml(rec.weightKg ? formatUtcTimestamp(rec.weightKg.capturedAtUtc) : 'غير متاح')}</small>
          </div>
          ${
            rec.bmi?.value != null
              ? `<div class="product-home-metric">
                  <span>مؤشر كتلة الجسم (محسوب)</span>
                  <strong dir="ltr">${escapeHtml(formatMetricValue(Number(rec.bmi.value), 'kg/m²', 1))}</strong>
                  <small>${rec.heightCmUsedForBmi != null ? `من الطول ${Number(rec.heightCmUsedForBmi).toFixed(1)} سم` : 'محسوب بالخادم'}</small>
                </div>`
              : `<div class="product-home-metric">
                  <span>مؤشر كتلة الجسم</span>
                  <strong dir="rtl">غير محسوب</strong>
                  <small>أضف طولك في الملف الصحي لحسابه</small>
                </div>`
          }`
        : `<div class="product-home-metric">
            <span>حرارة السطح</span>
            <strong dir="${unrequested.includes('temperatureC') ? 'rtl' : 'ltr'}">${escapeHtml(fmtVal('temperatureC', rec.surfaceTemperatureC, '°C', 1))}</strong>
            <small>${escapeHtml(fmtSub('temperatureC', rec.surfaceTemperatureC))}</small>
          </div>
          <div class="product-home-metric">
            <span>نبض القلب</span>
            <strong dir="rtl">${escapeHtml(fmtVal('heartRateBpm', rec.heartRateBpm, 'نبضة/د', 0))}</strong>
            <small>${escapeHtml(fmtSub('heartRateBpm', rec.heartRateBpm))}</small>
          </div>
          <div class="product-home-metric">
            <span>تشبع الأكسجين</span>
            <strong dir="${unrequested.includes('spo2Percent') ? 'rtl' : 'ltr'}">${escapeHtml(fmtVal('spo2Percent', rec.spo2Percent, '%', 0))}</strong>
            <small>${escapeHtml(fmtSub('spo2Percent', rec.spo2Percent))}</small>
          </div>
          ${
            !unrequested.includes('weightKg')
              ? `<div class="product-home-metric">
                  <span>الوزن (قياس مباشر)</span>
                  <strong dir="ltr">${escapeHtml(fmtVal('weightKg', rec.weightKg, 'kg', 2))}</strong>
                  <small>${escapeHtml(fmtSub('weightKg', rec.weightKg))}</small>
                </div>
                ${
                  rec.bmi?.value != null
                    ? `<div class="product-home-metric">
                        <span>مؤشر كتلة الجسم (محسوب)</span>
                        <strong dir="ltr">${escapeHtml(formatMetricValue(Number(rec.bmi.value), 'kg/m²', 1))}</strong>
                        <small>${rec.heightCmUsedForBmi != null ? `من الطول ${Number(rec.heightCmUsedForBmi).toFixed(1)} سم` : 'محسوب بالخادم'}</small>
                      </div>`
                    : ''
                }`
              : ''
          }`;

    return `<article class="personal-exam-detail" id="personal-exam-detail-card">
      <div class="summary-detail-head">
        <div>
          <h3>${escapeHtml(formatExamScopeLabel(rec.examScope))}</h3>
          <p class="muted-text">${escapeHtml(formatUtcTimestamp(rec.endedAtUtc ?? rec.startedAtUtc))} • ${rec.readingCount} قراءة</p>
        </div>
        <span class="pill ${badge.cls}">${escapeHtml(badge.text)}</span>
      </div>

      <div class="personal-exam-metrics">
        ${metricsHtml}
      </div>

      ${
        verifiedBodyCompItems.length > 0
          ? `<div class="personal-exam-compare-box">
              <strong>تقديرات تركيب الجسم المتوفرة من الميزان (توعوية غير سريرية):</strong>
              <div class="personal-exam-deltas">
                ${verifiedBodyCompItems
                  .map(([lbl, val, unit, dec]) => `<span>${escapeHtml(lbl)}: <b dir="ltr">${escapeHtml(formatMetricValue(Number(val), unit, dec))}</b></span>`)
                  .join('')}
              </div>
            </div>`
          : ''
      }

      ${
        missingNames.length > 0
          ? `<div class="alert alert-warn" role="status">
              <strong>قياسات مطلوبة غير متاحة:</strong> ${escapeHtml(missingNames.join('، '))} — لا يُفترض غياب القياس صفرًا أو قيمة طبيعية.
            </div>`
          : ''
      }
      ${
        unrequestedNames.length > 0
          ? `<p class="muted-text">مؤشرات لم تُطلب ضمن نطاق هذا الفحص: ${escapeHtml(unrequestedNames.join('، '))}.</p>`
          : ''
      }

      ${
        cmp
          ? `<div class="personal-exam-compare-box">
              <strong>مقارنة مع الفحص المؤكد السابق (${escapeHtml(formatUtcTimestamp(cmp.previousEndedAtUtc))}):</strong>
              <div class="personal-exam-deltas">
                ${cmp.surfaceTemperatureC?.delta != null ? `<span>حرارة السطح: <b dir="ltr">${cmp.surfaceTemperatureC.delta > 0 ? '+' : ''}${cmp.surfaceTemperatureC.delta} °C</b></span>` : ''}
                ${cmp.heartRateBpm?.delta != null ? `<span>النبض: <b dir="ltr">${cmp.heartRateBpm.delta > 0 ? '+' : ''}${cmp.heartRateBpm.delta} نبضة/د</b></span>` : ''}
                ${cmp.spo2Percent?.delta != null ? `<span>الأكسجين: <b dir="ltr">${cmp.spo2Percent.delta > 0 ? '+' : ''}${cmp.spo2Percent.delta} %</b></span>` : ''}
                ${cmp.weightKg?.delta != null ? `<span>الوزن: <b dir="ltr">${cmp.weightKg.delta > 0 ? '+' : ''}${Number(cmp.weightKg.delta).toFixed(2)} kg</b></span>` : ''}
                ${cmp.bmi?.delta != null ? `<span>مؤشر كتلة الجسم: <b dir="ltr">${cmp.bmi.delta > 0 ? '+' : ''}${Number(cmp.bmi.delta).toFixed(1)}</b></span>` : ''}
              </div>
            </div>`
          : ''
      }

      <div class="personal-exam-actions">
        <button type="button" class="btn btn-primary btn-sm" data-action="open-health-report" data-session-id="${escapeHtml(rec.sessionId)}">
          معاينة وطباعة تقرير PDF
        </button>
        <button type="button" class="btn btn-secondary btn-sm" data-action="discuss-personal-exam" data-session-id="${escapeHtml(rec.sessionId)}">
          مناقشة هذا الفحص مع ${PRODUCT_IDENTITY.publicNameAr}
        </button>
      </div>
    </article>`;
  }

  function renderPersonalExamsSection() {
    const f = state.personalExamFilters;
    const items = state.personalExams ?? [];
    const totalPages = Math.max(1, Math.ceil((state.personalExamsTotal || 0) / state.personalExamsPageSize));

    return `
      <div class="health-filters-bar" aria-label="تصفية سجل الفحوصات الشخصي">
        <input
          type="search"
          id="exam-search-input"
          class="summary-search-input"
          placeholder="ابحث بالتاريخ أو نوع الفحص أو العرض..."
          value="${escapeHtml(f.q)}"
          aria-label="البحث في سجل الفحوصات"
        />
        <select id="exam-filter-type" class="health-filter-select" aria-label="تصفية حسب نوع الفحص">
          <option value="all" ${f.examType === 'all' ? 'selected' : ''}>كل الأنواع</option>
          <option value="full" ${f.examType === 'full' ? 'selected' : ''}>فحص شامل</option>
          <option value="temperature" ${f.examType === 'temperature' ? 'selected' : ''}>قياس الحرارة</option>
          <option value="pulse" ${f.examType === 'pulse' ? 'selected' : ''}>النبض والأكسجين</option>
          <option value="weight" ${f.examType === 'weight' ? 'selected' : ''}>قياس الوزن</option>
        </select>
        <select id="exam-filter-status" class="health-filter-select" aria-label="تصفية حسب الحالة">
          <option value="all" ${f.status === 'all' ? 'selected' : ''}>كل الحالات</option>
          <option value="completed" ${f.status === 'completed' ? 'selected' : ''}>مكتمل</option>
          <option value="partial" ${f.status === 'partial' ? 'selected' : ''}>جزئي</option>
          <option value="cancelled" ${f.status === 'cancelled' ? 'selected' : ''}>ملغى</option>
          <option value="active" ${f.status === 'active' ? 'selected' : ''}>نشط</option>
        </select>
        <input type="date" id="exam-filter-from" class="health-filter-date" value="${escapeHtml(f.from)}" aria-label="من تاريخ" title="من تاريخ" />
        <input type="date" id="exam-filter-to" class="health-filter-date" value="${escapeHtml(f.to)}" aria-label="إلى تاريخ" title="إلى تاريخ" />
        <button type="button" class="btn btn-secondary btn-sm" data-action="refresh-personal-exams" ${state.personalExamsLoading ? 'disabled' : ''}>
          ${state.personalExamsLoading ? 'جارٍ التحديث...' : 'تحديث'}
        </button>
      </div>

      ${state.personalExamsError ? `<div class="alert alert-danger" role="alert">${escapeHtml(state.personalExamsError)}</div>` : ''}

      ${
        items.length === 0
          ? `<div class="empty-state">${
              f.q || f.status !== 'all' || f.examType !== 'all' || f.from || f.to
                ? 'لا توجد فحوصات شخصية مطابقة لمعايير البحث والتصفية.'
                : 'لا توجد فحوصات شخصية مسجلة لحسابك بعد.'
            }</div>`
          : `<div class="summary-grid personal-exams-grid">
              <div class="personal-exams-list-col">
                <ul class="session-list" aria-label="سجل الفحوصات الشخصية">
                  ${items
                    .map((item) => {
                      const isSel = item.sessionId === state.selectedPersonalExamId;
                      const badge = formatExamCompletionBadge(item.completionStatus);
                      const tempTxt = item.surfaceTemperatureC ? formatMetricValue(Number(item.surfaceTemperatureC.value), '°C', 1) : 'غير متاح';
                      const hrTxt = item.heartRateBpm ? formatMetricValue(Number(item.heartRateBpm.value), 'نبضة/د', 0) : 'غير متاح';
                      const spo2Txt = item.spo2Percent ? formatMetricValue(Number(item.spo2Percent.value), '%', 0) : 'غير متاح';
                      return `<li>
                        <button
                          type="button"
                          class="session-item-btn ${isSel ? 'session-item-selected' : ''}"
                          data-action="select-session"
                          data-session-id="${escapeHtml(item.sessionId)}"
                          aria-pressed="${isSel}"
                        >
                          <div class="session-item-top">
                            <strong>${escapeHtml(formatExamScopeLabel(item.examScope))}</strong>
                            <span class="pill ${badge.cls}">${escapeHtml(badge.text)}</span>
                          </div>
                          <div class="session-item-dates">
                            <span>${escapeHtml(formatUtcTimestamp(item.endedAtUtc ?? item.startedAtUtc))}</span>
                          </div>
                          <div class="personal-exam-mini-metrics">
                            ${
                              item.examScope === 'weight'
                                ? `<span dir="ltr">الوزن: ${escapeHtml(item.weightKg ? formatMetricValue(Number(item.weightKg.value), 'kg', 2) : 'غير متاح')}</span>
                                   ${item.bmi ? `<span dir="ltr">BMI: ${escapeHtml(Number(item.bmi.value).toFixed(1))}</span>` : ''}`
                                : `<span dir="ltr">حرارة: ${escapeHtml(tempTxt)}</span>
                                   <span dir="rtl">نبض: ${escapeHtml(hrTxt)}</span>
                                   <span dir="ltr">أكسجين: ${escapeHtml(spo2Txt)}</span>
                                   ${
                                     item.examScope === 'full'
                                       ? `<span dir="ltr">الوزن: ${escapeHtml(item.weightKg ? formatMetricValue(Number(item.weightKg.value), 'kg', 2) : 'غير متاح')}</span>`
                                       : ''
                                   }`
                            }
                          </div>
                        </button>
                      </li>`;
                    })
                    .join('')}
                </ul>
                ${
                  totalPages > 1
                    ? `<div class="health-pagination">
                        <button type="button" class="btn btn-secondary btn-sm" data-action="personal-exams-page" data-page="${state.personalExamsPage - 1}" ${state.personalExamsPage <= 1 ? 'disabled' : ''}>السابق</button>
                        <span>صفحة ${state.personalExamsPage} من ${totalPages} (${state.personalExamsTotal} فحص)</span>
                        <button type="button" class="btn btn-secondary btn-sm" data-action="personal-exams-page" data-page="${state.personalExamsPage + 1}" ${!state.personalExamsHasMore ? 'disabled' : ''}>التالي</button>
                      </div>`
                    : ''
                }
              </div>
              <div class="personal-exam-detail-col">
                ${renderPersonalExamDetailBox()}
              </div>
            </div>`
      }
    `;
  }

  function renderAnalyticsSection() {
    const data = state.analyticsData;
    const confirmedList = (state.personalExams ?? []).filter(
      (e) => e.sessionStatus === 'completed' && e.hasConfirmedStableMeasurement,
    );
    const examA = confirmedList.find((e) => e.sessionId === state.compareExamAId) ?? confirmedList[0] ?? null;
    const examB =
      confirmedList.find((e) => e.sessionId === state.compareExamBId && e.sessionId !== examA?.sessionId) ??
      confirmedList.find((e) => e.sessionId !== examA?.sessionId) ??
      null;

    return `
      <div class="health-analytics-toolbar" aria-label="تصفية التحليلات الصحية">
        <div class="segmented" role="tablist" aria-label="النطاق الزمني">
          ${[
            ['7d', '7 أيام'],
            ['30d', '30 يومًا'],
            ['90d', '90 يومًا'],
            ['all', 'الكل'],
          ]
            .map(
              ([rng, lbl]) =>
                `<button type="button" role="tab" aria-selected="${state.analyticsRange === rng}" class="seg-btn ${
                  state.analyticsRange === rng ? 'seg-btn-active' : ''
                }" data-action="analytics-range" data-range="${rng}">${lbl}</button>`,
            )
            .join('')}
        </div>
        <select id="analytics-filter-type" class="health-filter-select" aria-label="تصفية التحليلات حسب نوع الفحص">
          <option value="all" ${state.analyticsExamType === 'all' ? 'selected' : ''}>كل أنواع الفحص</option>
          <option value="full" ${state.analyticsExamType === 'full' ? 'selected' : ''}>فحص شامل</option>
          <option value="temperature" ${state.analyticsExamType === 'temperature' ? 'selected' : ''}>قياس الحرارة</option>
          <option value="pulse" ${state.analyticsExamType === 'pulse' ? 'selected' : ''}>النبض والأكسجين</option>
          <option value="weight" ${state.analyticsExamType === 'weight' ? 'selected' : ''}>قياس الوزن</option>
        </select>
        <button type="button" class="btn btn-secondary btn-sm" data-action="refresh-analytics" ${state.analyticsLoading ? 'disabled' : ''}>
          ${state.analyticsLoading ? 'جارٍ التحميل...' : 'تحديث'}
        </button>
      </div>

      ${state.analyticsError ? `<div class="alert alert-danger" role="alert">${escapeHtml(state.analyticsError)}</div>` : ''}

      <div class="alert alert-info" role="status">
        تعرض هذه الرسوم البيانية قياساتك التجريبية المؤكدة فقط (كل مؤشر بمقياس مستقل ومع إظهار الفراغات دون اختلاق قيم)، ولا تمثل تشخيصًا أو تقييمًا طبيًا قطعيًا.
      </div>

      ${
        state.analyticsLoading && !data
          ? '<div class="empty-state">جارٍ تحميل الرسوم البيانية الصحية...</div>'
          : `<div class="health-charts-grid">
              ${renderMetricChartCard({
                id: 'heart-rate',
                title: 'معدل نبض القلب',
                subtitle: 'حساس النبض والأكسجين البصري (MAX30100)',
                unit: 'نبضة/د',
                decimals: 0,
                color: '#0b7b82',
                series: data?.heartRateSeries ?? [],
                stats: data?.heartRateStats ?? null,
              })}
              ${renderMetricChartCard({
                id: 'spo2',
                title: 'تقدير تشبع الأكسجين',
                subtitle: 'حساس النبض والأكسجين البصري (MAX30100)',
                unit: '%',
                decimals: 0,
                color: '#1b6ca8',
                series: data?.spo2Series ?? [],
                stats: data?.spo2Stats ?? null,
                maxHint: 100,
              })}
              ${renderMetricChartCard({
                id: 'temperature',
                title: 'حرارة السطح',
                subtitle: 'حساس الأشعة تحت الحمراء (MLX90614 — ليست حرارة الجسم الأساسية)',
                unit: '°C',
                decimals: 1,
                color: '#c26d1f',
                series: data?.temperatureSeries ?? [],
                stats: data?.temperatureStats ?? null,
              })}
              ${renderMetricChartCard({
                id: 'weight',
                title: 'الوزن',
                subtitle: 'الميزان الذكي (قياس مباشر بالكيلوغرام)',
                unit: 'kg',
                decimals: 2,
                color: '#2d7a4f',
                series: data?.weightSeries ?? [],
                stats: data?.weightStats ?? null,
              })}
              ${
                (data?.bmiStats?.count ?? 0) > 0
                  ? renderMetricChartCard({
                      id: 'bmi',
                      title: 'مؤشر كتلة الجسم (BMI)',
                      subtitle: 'محسوب بالخادم من الوزن المؤكد والطول المسجل (توعوي فقط)',
                      unit: 'kg/m²',
                      decimals: 1,
                      color: '#6b4fa3',
                      series: data?.bmiSeries ?? [],
                      stats: data?.bmiStats ?? null,
                    })
                  : ''
              }
            </div>

            <section class="health-compare-section" aria-label="مقارنة بين فحصين">
              <div class="health-compare-head">
                <h3>مقارنة بين فحصين مؤكدين</h3>
                ${
                  confirmedList.length >= 2
                    ? `<div class="health-compare-pickers">
                        <select id="compare-exam-a" class="health-filter-select" aria-label="الفحص الأول">
                          ${confirmedList
                            .map(
                              (e) =>
                                `<option value="${escapeHtml(e.sessionId)}" ${examA?.sessionId === e.sessionId ? 'selected' : ''}>${escapeHtml(formatUtcTimestamp(e.endedAtUtc ?? e.startedAtUtc))} — ${escapeHtml(formatExamScopeLabel(e.examScope))}</option>`,
                            )
                            .join('')}
                        </select>
                        <select id="compare-exam-b" class="health-filter-select" aria-label="الفحص الثاني">
                          ${confirmedList
                            .map(
                              (e) =>
                                `<option value="${escapeHtml(e.sessionId)}" ${examB?.sessionId === e.sessionId ? 'selected' : ''}>${escapeHtml(formatUtcTimestamp(e.endedAtUtc ?? e.startedAtUtc))} — ${escapeHtml(formatExamScopeLabel(e.examScope))}</option>`,
                            )
                            .join('')}
                        </select>
                      </div>`
                    : ''
                }
              </div>
              ${renderExamComparisonCard(examA, examB)}
            </section>`
      }
    `;
  }

  function renderHealthProfileSection() {
    const p = state.healthProfile;
    return `
      <form id="health-profile-form" class="health-profile-form" novalidate>
        <p class="muted-text">
          معلومات اختيارية لتخصيص تجربتك وتضمينها في تقريرك الصحي عند طلبك فقط. <strong>لا يُرسل الملف الصحي تلقائيًا إلى أي مزود ذكاء اصطناعي خارجي.</strong>
        </p>
        ${state.healthProfileMessage ? `<div class="alert alert-ok" role="status">${escapeHtml(state.healthProfileMessage)}</div>` : ''}
        ${state.healthProfileError ? `<div class="alert alert-danger" role="alert">${escapeHtml(state.healthProfileError)}</div>` : ''}

        <div class="health-profile-grid">
          <label class="field-label">
            <span>الاسم المفضل (اختياري)</span>
            <input type="text" id="profile-preferred-name" maxlength="60" placeholder="مثال: أبو أحمد" value="${escapeHtml(p?.preferredName ?? '')}" />
          </label>
          <label class="field-label">
            <span>العمر بالسنوات (اختياري)</span>
            <input type="number" id="profile-age" min="1" max="120" placeholder="مثال: 45" value="${p?.ageYears != null ? escapeHtml(String(p.ageYears)) : ''}" />
          </label>
          <label class="field-label">
            <span>الطول بالسنتيمتر (اختياري — لحساب BMI)</span>
            <input type="number" id="profile-height-cm" min="50" max="250" step="0.1" placeholder="مثال: 172" value="${p?.heightCm != null ? escapeHtml(String(p.heightCm)) : ''}" />
          </label>
          <label class="field-label">
            <span>تاريخ الميلاد (اختياري)</span>
            <input type="date" id="profile-birth-date" value="${escapeHtml(p?.birthDate ?? '')}" />
          </label>
        </div>

        <label class="field-label">
          <span>حالات صحية مزمنة تختار مشاركتها (اختياري)</span>
          <textarea id="profile-chronic" rows="2" maxlength="400" placeholder="مثال: ارتفاع ضغط الدم، السكري...">${escapeHtml(p?.chronicConditions ?? '')}</textarea>
        </label>
        <label class="field-label">
          <span>حساسيات معروفة (اختياري)</span>
          <textarea id="profile-allergies" rows="2" maxlength="400" placeholder="مثال: حساسية البنسلين...">${escapeHtml(p?.allergies ?? '')}</textarea>
        </label>
        <label class="field-label">
          <span>الأدوية الحالية (اختياري)</span>
          <textarea id="profile-medications" rows="2" maxlength="400" placeholder="مثال: دواء الضغط اليومي...">${escapeHtml(p?.currentMedications ?? '')}</textarea>
        </label>

        <label class="voice-toggle">
          <input type="checkbox" id="profile-share-ai" ${p?.shareWithAiConsent ? 'checked' : ''} />
          <span>موافقة صريحة: السماح بإرسال العمر والملاحظات الصحية الاختيارية (الحالات المزمنة، الحساسيات، الأدوية) إلى مزود الذكاء الاصطناعي الخارجي لتحسين التوعية. يتم استبعاد اسم المستخدم والاسم المفضّل وتاريخ الميلاد تلقائيًا، ويُرجى تجنّب كتابة بيانات تعريفية شخصية داخل النصوص الحرة (مُعطّل افتراضيًا).</span>
        </label>

        <div class="health-profile-actions">
          <button type="submit" class="btn btn-primary btn-sm" ${state.healthProfileSaving ? 'disabled' : ''}>
            ${state.healthProfileSaving ? 'جارٍ الحفظ...' : 'حفظ الملف الصحي'}
          </button>
          ${
            p
              ? `<button type="button" class="btn btn-outline-danger btn-sm" data-action="delete-health-profile" ${state.healthProfileSaving ? 'disabled' : ''}>
                  حذف الملف الصحي
                </button>`
              : ''
          }
        </div>
      </form>
    `;
  }

  function renderHistoryPanel() {
    const sess = selectedSession();
    const sessionReadings = state.selectedSessionDetails?.readings ?? [];
    const activeReadings =
      state.historyView === 'session' ? sessionReadings : state.deviceReadingsHistory;
    const showingSummaries = state.historySection === 'summaries';
    const showingAnalytics = productExperience && state.historySection === 'analytics';

    return `
      <section class="card" aria-labelledby="history-heading">
        <div class="card-header">
          <div>
            <h2 id="history-heading">${
              showingSummaries
                ? 'ملخصات المحادثات السابقة'
                : showingAnalytics
                  ? 'التحليلات والمتابعة الصحية'
                  : productExperience
                    ? 'سجل الفحوصات الشخصي'
                    : 'سجل الجلسات والقياسات'
            }</h2>
            <p class="muted-text">${
              showingSummaries
                ? 'ملخصات منظمة لمحادثاتك الصوتية ونتائج الفحوصات المرتبطة بها (دون تسجيلات صوتية).'
                : showingAnalytics
                  ? 'اتجاهات قياساتك المؤكدة والمقارنة بين الفحوصات ضمن حسابك الشخصي فقط.'
                  : productExperience
                    ? 'أرشيف فحوصاتك الشخصية المعزول لحسابك مع التصفية والتقارير القابلة للطباعة.'
                    : 'أرشيف جلسات الفحص مستقل عن آخر 100 قراءة عامة للجهاز.'
            }</p>
          </div>
          <div class="segmented" role="tablist" aria-label="أقسام السجل">
            <button type="button" role="tab" aria-selected="${showingSummaries}" class="seg-btn ${
              showingSummaries ? 'seg-btn-active' : ''
            }" data-action="history-section" data-section="summaries">
              ملخصات المحادثات (${state.conversationSummaries.length})
            </button>
            ${
              productExperience
                ? `<button type="button" role="tab" aria-selected="${showingAnalytics}" class="seg-btn ${
                    showingAnalytics ? 'seg-btn-active' : ''
                  }" data-action="history-section" data-section="analytics">
                    التحليلات والرسوم
                  </button>`
                : ''
            }
            <button type="button" role="tab" aria-selected="${!showingSummaries && !showingAnalytics}" class="seg-btn ${
              !showingSummaries && !showingAnalytics ? 'seg-btn-active' : ''
            }" data-action="history-section" data-section="exams">
              نتائج الفحوصات (${productExperience ? state.personalExamsTotal || state.sessions.length : state.sessions.length})
            </button>
          </div>
        </div>
        ${
          showingSummaries
            ? renderSummariesSection()
            : showingAnalytics
              ? renderAnalyticsSection()
              : productExperience
                ? renderPersonalExamsSection()
                : `
        <div class="segmented history-sub-tabs" role="tablist" aria-label="نوع سجل القياسات">
          <button type="button" role="tab" aria-selected="${state.historyView === 'session'}" class="seg-btn ${
            state.historyView === 'session' ? 'seg-btn-active' : ''
          }" data-action="history-view" data-view="session">
            قراءات الجلسة المحددة (${sessionReadings.length})
          </button>
          <button type="button" role="tab" aria-selected="${state.historyView === 'device'}" class="seg-btn ${
            state.historyView === 'device' ? 'seg-btn-active' : ''
          }" data-action="history-view" data-view="device">
            سجل الجهاز العام (${state.deviceReadingsHistory.length})
          </button>
        </div>

        <div class="history-layout">
          <div class="sessions-column">
            <h3>جلسات الفحص (${state.sessions.length})</h3>
            ${
              state.sessions.length === 0
                ? `<div class="empty-state">${
                    state.selectedDeviceId ? 'لا توجد جلسات مسجلة لهذا الجهاز.' : 'اختر جهازًا لعرض جلساته.'
                  }</div>`
                : `<ul class="session-list">
                    ${state.sessions
                      .map((s) => {
                        const isSelected = s.id === sess?.id;
                        const statusCls =
                          s.status === 'active'
                            ? 'pill-ok'
                            : s.status === 'completed'
                              ? 'pill-info'
                              : 'pill-neutral';
                        return `
                          <li>
                            <button type="button" class="session-item-btn ${
                              isSelected ? 'session-item-selected' : ''
                            }" data-action="select-session" data-session-id="${escapeHtml(s.id)}" aria-pressed="${isSelected}">
                              <div class="session-item-top">
                                ${
                                  productExperience
                                    ? `<strong>جلسة فحص</strong>`
                                    : `<span class="mono" dir="ltr">${escapeHtml(shortId(s.id))}</span>`
                                }
                                <span class="pill ${statusCls}">${escapeHtml(formatSessionStatus(s.status))}</span>
                              </div>
                              <div class="session-item-dates">
                                <span>البدء: ${escapeHtml(formatUtcTimestamp(s.startedAtUtc))}</span>
                                ${
                                  s.endedAtUtc
                                    ? `<span>النهاية: ${escapeHtml(formatUtcTimestamp(s.endedAtUtc))}</span>`
                                    : ''
                                }
                              </div>
                            </button>
                          </li>
                        `;
                      })
                      .join('')}
                  </ul>`
            }
          </div>

          <div class="readings-column">
            <h3>
              ${
                state.historyView === 'session'
                  ? state.selectedSessionDetails
                    ? productExperience
                      ? 'قراءات الجلسة المحددة'
                      : `قراءات الجلسة ${escapeHtml(shortId(state.selectedSessionDetails.session.id))}`
                    : 'اختر جلسة لعرض قراءاتها'
                  : productExperience
                    ? 'السجل العام للقراءات'
                    : `السجل العام للجهاز ${escapeHtml(state.selectedDeviceId ?? '')}`
              }
            </h3>
            ${
              activeReadings.length === 0
                ? `<div class="empty-state">لا توجد قراءات في هذا السجل.</div>`
                : `<div class="table-wrap">
                    <table class="readings-table">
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
                        ${activeReadings
                          .map(
                            (r) => `
                              <tr>
                                <td>${escapeHtml(formatUtcTimestamp(r.receivedAtUtc))}</td>
                                <td dir="ltr">${escapeHtml(formatMetricValue(r.temperatureC, '°C', 1))}</td>
                                <td>${escapeHtml(formatMetricValue(r.heartRateBpm, 'نبضة/د'))}</td>
                                <td dir="ltr">${escapeHtml(formatMetricValue(r.spo2Percent, '%'))}</td>
                                <td>${escapeHtml(formatObjectDetected(r.objectDetected))}</td>
                                <td><span class="pill pill-info">${escapeHtml(productExperience && r.source === 'simulation' ? 'تجريبي' : r.source)}</span></td>
                              </tr>
                            `,
                          )
                          .join('')}
                      </tbody>
                    </table>
                  </div>`
            }
          </div>
        </div>`
        }
      </section>
    `;
  }

  function buildVoiceConsentControlsHtml() {
    return `
      <label class="voice-toggle" id="slot-voice-consent-wrap" hidden>
        <input type="checkbox" id="voice-external-ai-consent-toggle" />
        <span>السماح بإرسال نص كلامي وملخص القياسات التجريبية (دون بيانات شخصية) إلى مزود الذكاء الاصطناعي (Groq).</span>
      </label>
      <label class="voice-toggle" id="slot-auto-save-summaries-wrap">
        <input type="checkbox" id="auto-save-summaries-toggle" />
        <span>حفظ ملخصات منظمة لمحادثاتي الصوتية للرجوع إليها لاحقًا (لا يُحفظ الصوت أو النص الحرفي).</span>
      </label>
      ${productExperience ? '<label class="voice-toggle" id="slot-cloud-speech-wrap" hidden><input type="checkbox" id="cloud-speech-consent-toggle" /> <span>استخدام صوت نورة العربي من Groq كخيار صوتي (قد تُحتسب تكلفة؛ الصوت المحلي بديل).</span></label>' : ''}
    `;
  }

  function buildVoiceAssistantShellHtml() {
    if (productExperience) {
      return `
        <section class="card" id="voice-assistant-card" aria-labelledby="voice-assistant-heading">
          ${robotStage()}
          <div class="card-header" id="slot-voice-assistant-header"></div>
          <div class="product-controls-dock">
            <div class="voice-controls-row" id="slot-voice-assistant-controls"></div>
            <div class="product-exam-links" id="product-exam-links"></div>
          </div>
          <div id="slot-voice-assistant-alerts"></div>
          <div class="chat-thread" id="slot-voice-assistant-thread" aria-live="polite" aria-label="سجل المساعد الصوتي"></div>
        </section>
        <div class="product-consent-sheet" id="product-consent-sheet" hidden role="dialog" aria-modal="true" aria-labelledby="consent-sheet-title">
          <div class="product-consent-dialog">
            <h3 id="consent-sheet-title">تفضيلات الخصوصية والمحادثة</h3>
            <p>يمكنك اختيار تفضيلاتك مرة واحدة هنا وتعديلها لاحقًا في أي وقت من الإعدادات. لا يُحفظ أي تسجيل صوتي أو نص حرفي كامل لمحادثاتك.</p>
            <label class="consent-option-row">
              <input type="checkbox" id="consent-sheet-ai-check" checked />
              <span>تفعيل الردود الذكية عبر المساعد السحابي (دون بيانات شخصية).</span>
            </label>
            <label class="consent-option-row">
              <input type="checkbox" id="consent-sheet-summary-check" />
              <span>حفظ ملخصات منظمة لمحادثاتي الصوتية للرجوع إليها في قسم «النتائج».</span>
            </label>
            <div class="chat-form-actions">
              <button type="button" class="btn btn-primary" data-action="accept-voice-consent">حفظ التفضيلات والبدء</button>
              <button type="button" class="btn btn-secondary" data-action="dismiss-voice-consent">المتابعة محليًا فقط</button>
            </div>
          </div>
        </div>
      `;
    }
    return `
      <section class="card" id="voice-assistant-card" aria-labelledby="voice-assistant-heading">
        <div class="card-header" id="slot-voice-assistant-header"></div>
        <div class="voice-controls-row" id="slot-voice-assistant-controls"></div>
        ${buildVoiceConsentControlsHtml()}
        <p class="muted-text">
          مساعد صوتي مستقل عن الدردشة النصية بسجل منفصل • يستخدم ميكروفون وسماعة الجهاز عبر المتصفح ولا يرفع الصوت الخام إلى Groq • إرشادات الفحص الحتمية محلية بالكامل.
        </p>
        <div id="slot-voice-assistant-alerts"></div>
        <div class="chat-thread" id="slot-voice-assistant-thread" aria-live="polite" aria-label="سجل المساعد الصوتي"></div>
      </section>
    `;
  }

  function formatVoiceAssistantStatus(status) {
    switch (status) {
      case 'listening':
        return { text: 'الميكروفون نشط — يستمع...', cls: 'pill-danger' };
      case 'processing':
        return { text: 'جارٍ معالجة رد المساعد...', cls: 'pill-warn' };
      case 'speaking':
        return { text: 'يتحدث المساعد...', cls: 'pill-info' };
      case 'confirming':
        return { text: 'بانتظار تأكيد الأمر الصوتي', cls: 'pill-warn' };
      case 'muted':
        return { text: 'مكتوم', cls: 'pill-neutral' };
      case 'ready':
        return { text: 'مفعّل وجاهز', cls: 'pill-ok' };
      default:
        return { text: 'غير مفعّل', cls: 'pill-neutral' };
    }
  }

  function updateVoiceAssistantPanel() {
    const sess = selectedSession();
    const dev = selectedDevice();
    const sid = sess?.id ?? null;
    const voiceMsgs = getCombinedSessionMessages(
      sid,
      state.voicePersistedBySession,
      state.voiceTransientBySession,
    );
    const voiceTurns = countPersistedUserTurns(voiceMsgs);
    const voiceCaps = voice.getCapabilities();
    const statusBadge = formatVoiceAssistantStatus(state.voiceAssistantStatus);
    const externalConsentRequired = Boolean(state.capabilities?.aiExternalConsentRequired);

    const headerHtml = `
      <div>
        <h2 id="voice-assistant-heading">المساعد الصوتي التوعوي وإرشاد الفحص</h2>
        <p class="muted-text">
          ${
            dev
              ? `الجهاز: ${escapeHtml(dev.deviceId)} (${escapeHtml(formatDeviceConnectionStatus(dev.connectionStatus))})${
                  sess ? ` • الجلسة ${escapeHtml(shortId(sess.id))} (${escapeHtml(formatSessionStatus(sess.status))})` : ''
                }`
              : 'اختر جهازًا لتفعيل المساعد الصوتي وإرشادات الفحص.'
          }
        </p>
      </div>
      <div class="chat-badges">
        <span class="pill ${statusBadge.cls}" id="voice-assistant-status-pill">${escapeHtml(statusBadge.text)}</span>
        <span class="pill pill-neutral">سجل الصوت: ${voiceTurns} / ${MAX_NORMAL_TURNS}</span>
      </div>
    `;
    setHtmlIfChanged(root.querySelector('#slot-voice-assistant-header'), headerHtml);

    const isListening = state.voiceAssistantStatus === 'listening' || state.voiceAssistantStatus === 'user_speaking';
    const isSpeaking = state.voiceAssistantStatus === 'speaking';
    const isProcessing = state.voiceAssistantStatus === 'processing' || state.voiceAssistantStatus === 'transcribing';
    const activateLabel = productExperience
      ? (state.voiceAssistantActive ? 'إيقاف' : 'ابدأ المحادثة')
      : (state.voiceAssistantActive ? 'إيقاف المساعد الصوتي' : 'تفعيل المساعد الصوتي');
    const activateBtnCls = productExperience
      ? (state.voiceAssistantActive ? 'btn-subtle' : 'btn-primary')
      : (state.voiceAssistantActive ? 'btn-outline-danger' : 'btn-primary');
    const controlsHtml = `
      <div class="chat-form-actions">
        <button type="button" class="btn ${activateBtnCls}" id="voice-activate-btn" data-action="voice-toggle-active">
          ${activateLabel}
        </button>
        <button type="button" class="btn ${isListening ? 'btn-danger' : 'btn-secondary'}" id="voice-mic-btn" data-action="voice-mic-toggle" ${
          !state.voiceAssistantActive || isProcessing || !voiceCaps.sttSupported ? 'disabled' : ''
        }>
          ${isListening ? 'إيقاف الاستماع' : 'تحدث الآن'}
        </button>
        <button type="button" class="btn ${productExperience ? 'btn-subtle' : 'btn-secondary'}" id="voice-mute-btn" data-action="voice-toggle-mute" ${
          !state.voiceAssistantActive ? 'disabled' : ''
        }>
          ${state.voiceAssistantMuted ? 'إلغاء الكتم' : 'كتم الصوت'}
        </button>
        <button type="button" class="btn btn-outline-danger" id="voice-stop-btn" data-action="voice-stop-all" ${
          !state.voiceAssistantActive || (productExperience ? (!isSpeaking && !isProcessing) : (!isSpeaking && !isListening)) ? 'disabled' : ''
        }>
          ${productExperience ? 'قاطع وتحدث' : 'إيقاف النطق/الاستماع'}
        </button>
      </div>
    `;
    setHtmlIfChanged(root.querySelector('#slot-voice-assistant-controls'), controlsHtml);

    const consentWrap = root.querySelector('#slot-voice-consent-wrap');
    const consentInput = root.querySelector('#voice-external-ai-consent-toggle');
    if (consentWrap) consentWrap.hidden = !externalConsentRequired;
    if (consentInput) consentInput.checked = productExperience ? state.voiceExternalAiConsent : state.externalAiConsent;

    const autoSaveInput = root.querySelector('#auto-save-summaries-toggle');
    if (autoSaveInput) autoSaveInput.checked = Boolean(state.userPreferences.autoSaveVoiceSummaries);

    const cloudWrap = root.querySelector('#slot-cloud-speech-wrap');
    const cloudInput = root.querySelector('#cloud-speech-consent-toggle');
    if (cloudWrap) cloudWrap.hidden = !state.capabilities?.cloudSpeechAvailable;
    if (cloudInput) cloudInput.checked = state.cloudSpeechConsent;

    const pendingConf = state.voicePendingConfirmation;
    const alertsHtml = `
      ${
        state.voiceInterimTranscript
          ? `<div class="alert alert-info" role="status"><strong>يتم الالتقاط صوتيًا:</strong> ${escapeHtml(state.voiceInterimTranscript)}</div>`
          : ''
      }
      ${
        pendingConf
          ? `<div class="alert alert-warn" role="alert">
              <strong>تأكيد أمر صوتي:</strong> ${escapeHtml(pendingConf.prompt)}
              <div class="chat-form-actions">
                <button type="button" class="btn btn-primary btn-sm" data-action="voice-confirm-yes">تأكيد الأمر</button>
                <button type="button" class="btn btn-secondary btn-sm" data-action="voice-confirm-no">تراجع</button>
              </div>
            </div>`
          : ''
      }
      ${
        state.voiceLastGuidance
          ? `<div class="alert alert-info" role="status"><strong>إرشاد الفحص الصوتي:</strong> ${escapeHtml(state.voiceLastGuidance)}</div>`
          : ''
      }
      ${
        state.voiceAssistantError
          ? `<div class="alert alert-danger" role="alert"><strong>تنبيه المساعد الصوتي:</strong> ${escapeHtml(state.voiceAssistantError)}</div>`
          : ''
      }
    `;
    setHtmlIfChanged(root.querySelector('#slot-voice-assistant-alerts'), alertsHtml);

    if (productExperience) updateProductRobot();
    const threadHtml =
      voiceMsgs.length === 0
        ? `<div class="empty-state">${
            state.voiceAssistantActive
              ? 'سجل المساعد الصوتي فارغ لهذه الجلسة. يمكنك التحدث أو قول «ابدأ الفحص» أو طرح سؤال صحي.'
              : 'اضغط «تفعيل المساعد الصوتي» لتشغيل الترحيب التلقائي عند اتصال الجهاز والاستماع الصوتي المستقل.'
          }</div>`
        : voiceMsgs
            .map(
              (m) => `
                <article class="chat-bubble ${m.role === 'user' ? 'chat-user' : 'chat-assistant'} ${
                  m.isEmergency ? 'chat-emergency' : ''
                }">
                  <div class="chat-meta">
                    <strong>${m.role === 'user' ? 'أنت (صوتي)' : m.isEmergency ? 'تنبيه طوارئ فوري' : 'المساعد الصوتي'}</strong>
                    <span>${escapeHtml(formatUtcTimestamp(m.createdAtUtc))}</span>
                  </div>
                  <p class="chat-body">${escapeHtml(m.content)}</p>
                </article>
              `,
            )
            .join('');

    const voiceThreadEl = root.querySelector('#slot-voice-assistant-thread');
    setHtmlIfChanged(voiceThreadEl, threadHtml);
    const lastVoiceMsg = voiceMsgs[voiceMsgs.length - 1];
    const voiceThreadKey = `${sid ?? ''}:${voiceMsgs.length}:${lastVoiceMsg?.id ?? ''}`;
    if (voiceThreadEl && voiceThreadKey !== lastRenderedVoiceThreadKey) {
      lastRenderedVoiceThreadKey = voiceThreadKey;
      voiceThreadEl.scrollTop = voiceThreadEl.scrollHeight;
    }
  }

  function buildChatShellHtml() {
    return `
      <section class="card chat-card" aria-labelledby="chat-heading">
        <div class="card-header" id="slot-chat-header"></div>

        <div class="voice-toolbar" aria-label="إعدادات الصوت">
          <div id="slot-voice-pills" class="chat-badges"></div>
          <label class="voice-toggle" id="slot-auto-speak-wrap">
            <input type="checkbox" id="auto-speak-toggle" />
            <span>قراءة الرد تلقائيًا</span>
          </label>
        </div>

        ${
          productExperience
            ? ''
            : `<p class="muted-text">
          حدود الخصوصية ودعم المتصفح: لا يبدأ ${PRODUCT_IDENTITY.publicNameAr} التسجيل تلقائيًا ولا يحفظ الصوت أو يرفعه لخادمه أو لمزود مدفوع، لكن قد يعالج المتصفح الكلام عبر خدمة Web Speech الخاصة به، كما يختلف دعم العربية وجودة النطق حسب المتصفح ونظام التشغيل.
        </p>`
        }

        <div id="slot-chat-alerts"></div>
        <div class="chat-thread" id="slot-chat-thread" aria-live="polite" aria-label="سجل المحادثة"></div>

        <form class="chat-form" id="chat-form" novalidate>
          <label class="sr-only" for="assistant-message-input">رسالتك إلى المساعد الصحي</label>
          <textarea
            id="assistant-message-input"
            rows="2"
            maxlength="${MAX_MESSAGE_LENGTH}"
          ></textarea>
          <label class="voice-toggle" id="slot-external-consent-wrap" hidden>
            <input type="checkbox" id="external-ai-consent-toggle" />
            <span id="external-ai-consent-label">أوافق على إرسال سياق القراءات التجريبية (دون بيانات شخصية) إلى مزود الذكاء الاصطناعي الخارجي (Groq).</span>
          </label>
          <div class="chat-form-footer">
            <span class="muted-text">
              <span id="chat-char-count">0</span> / ${MAX_MESSAGE_LENGTH} حرف • يوقف التسجيل تلقائيًا عند تبديل الجلسة أو مغادرة المحادثة
            </span>
            <div class="chat-form-actions">
              <button type="button" class="btn btn-secondary" id="chat-stt-btn" data-action="start-stt">
                تحدث بالعربية
              </button>
              <button type="submit" class="btn btn-primary" id="chat-submit-btn">
                إرسال السؤال
              </button>
            </div>
          </div>
        </form>
      </section>
    `;
  }

  function updateChatPanel() {
    const sess = selectedSession();
    const sid = sess?.id ?? null;
    const messages = getCombinedSessionMessages(
      sid,
      state.persistedBySession,
      state.transientBySession,
    );
    const persistedTurns = countPersistedUserTurns(messages);
    const limitReached = persistedTurns >= MAX_NORMAL_TURNS;
    const aiAvailable = state.capabilities?.ai ?? false;
    const aiMode = state.capabilities?.aiMode ?? 'unavailable';
    const aiModel = state.capabilities?.aiModel ?? '';
    const externalConsentRequired = Boolean(state.capabilities?.aiExternalConsentRequired);
    const aiBadgeLabel = !aiAvailable
      ? 'المزود غير متاح (الطوارئ تعمل)'
      : aiMode === 'groq-external'
        ? `Groq AI${aiModel ? ` (${aiModel})` : ''}`
        : 'Fake Provider محلي';
    const voiceCaps = voice.getCapabilities();
    const draft = sid ? (state.draftsBySession[sid] ?? '') : '';
    const isSending = sid !== null && state.sendingSessionId === sid;

    const headerHtml = productExperience
      ? `
      <div>
        <h2 id="chat-heading">الدردشة الصحية مع ${PRODUCT_IDENTITY.publicNameAr}</h2>
        <p class="muted-text">
          ${
            sess
              ? `محادثة كتابية مستقلة مرتبطة بآخر جلسة فحص (${escapeHtml(formatSessionStatus(sess.status))}) — لا تُحفظ فيها المحادثات الصوتية الخام.`
              : 'ابدأ فحصًا أو اختر جلسة من السجل لطرح أسئلتك الكتابية حول القراءات.'
          }
        </p>
      </div>
      <div class="chat-badges">
        <span class="pill ${limitReached ? 'pill-warn' : 'pill-neutral'}">
          الرسائل: ${persistedTurns} / ${MAX_NORMAL_TURNS}
        </span>
        ${
          state.speakingMessageId !== null
            ? `<button type="button" class="btn btn-outline-danger btn-sm" data-action="stop-tts">إيقاف الصوت</button>`
            : ''
        }
      </div>
    `
      : `
      <div>
        <h2 id="chat-heading">المساعد الصحي التوعوي (نصي وصوتي — محاكاة)</h2>
        <p class="muted-text">
          ${
            sess
              ? `مرتبط بالجلسة ${escapeHtml(shortId(sess.id))} (${escapeHtml(formatSessionStatus(sess.status))}) • الجهاز ${escapeHtml(sess.deviceId)}`
              : 'ابدأ أو اختر جلسة فحص للتحدث مع المساعد حول قراءاتها التجريبية.'
          }
        </p>
      </div>
      <div class="chat-badges">
        <span class="pill ${limitReached ? 'pill-warn' : 'pill-neutral'}">
          الحد العادي: ${persistedTurns} / ${MAX_NORMAL_TURNS}
        </span>
        <span class="pill ${aiAvailable ? 'pill-info' : 'pill-warn'}">
          ${escapeHtml(aiBadgeLabel)}
        </span>
        ${
          state.speakingMessageId !== null
            ? `<button type="button" class="btn btn-outline-danger btn-sm" data-action="stop-tts">إيقاف الصوت</button>`
            : ''
        }
      </div>
    `;
    setHtmlIfChanged(root.querySelector('#slot-chat-header'), headerHtml);

    const voicePillsHtml = `
      <span class="pill ${voiceCaps.sttSupported ? 'pill-ok' : 'pill-neutral'}">
        إدخال صوتي (STT): ${voiceCaps.sttSupported ? 'مدعوم (Push-to-talk)' : 'غير مدعوم في هذا المتصفح'}
      </span>
      <span class="pill ${voiceCaps.ttsSupported ? 'pill-ok' : 'pill-neutral'}">
        نطق الرد (TTS): ${voiceCaps.ttsSupported ? 'مدعوم' : 'غير مدعوم في هذا المتصفح'}
      </span>
    `;
    setHtmlIfChanged(root.querySelector('#slot-voice-pills'), voicePillsHtml);

    const autoSpeakWrap = root.querySelector('#slot-auto-speak-wrap');
    const autoSpeakInput = root.querySelector('#auto-speak-toggle');
    if (autoSpeakWrap) autoSpeakWrap.hidden = !voiceCaps.ttsSupported;
    if (autoSpeakInput) autoSpeakInput.checked = state.autoSpeakReplies;

    const consentWrap = root.querySelector('#slot-external-consent-wrap');
    const consentInput = root.querySelector('#external-ai-consent-toggle');
    if (consentWrap) consentWrap.hidden = !externalConsentRequired;
    if (consentInput) consentInput.checked = state.externalAiConsent;

    const alertsHtml = `
      ${
        !voiceCaps.sttSupported || !voiceCaps.ttsSupported
          ? `<div class="alert alert-info" role="status">بعض ميزات الصوت غير مدعومة في هذا المتصفح؛ يبقى الإدخال والقراءة النصية متاحين بالكامل.</div>`
          : ''
      }
      ${
        !aiAvailable
          ? `<div class="alert alert-warn" role="status">مزود الذكاء الاصطناعي غير متاح حاليًا؛ تبقى القراءات المحلية وإرشادات الطوارئ الحتمية متاحة.</div>`
          : ''
      }
      ${
        limitReached
          ? `<div class="alert alert-warn" role="status">تم بلوغ حد المحادثة العادية لهذه الجلسة (${MAX_NORMAL_TURNS} رسالة). تبقى إرشادات الطوارئ متاحة عند ذكر أعراض طارئة، دون حفظ إضافي في السجل.</div>`
          : ''
      }
      ${
        state.isListening
          ? `<div class="alert alert-listening" role="status" aria-live="assertive">
              <div class="alert-row">
                <div>
                  <strong>${
                    state.isStoppingListening
                      ? 'جارٍ إنهاء التسجيل وتثبيت النص النهائي...'
                      : 'جارٍ الاستماع للميكروفون (عربي)...'
                  }</strong>
                  <p class="muted-text">تحدث بوضوح. سيظهر النص داخل مربع الرسالة لتراجعه وتعدّله قبل الإرسال (لا يُحفظ الصوت تلقائيًا).</p>
                </div>
                <div class="confirm-inline">
                  <button type="button" class="btn btn-primary btn-sm" data-action="finish-stt" ${
                    state.isStoppingListening ? 'disabled' : ''
                  }>${state.isStoppingListening ? 'جارٍ التثبيت...' : 'إنهاء التسجيل'}</button>
                  <button type="button" class="btn btn-secondary btn-sm" data-action="cancel-stt">إلغاء التسجيل</button>
                </div>
              </div>
            </div>`
          : ''
      }
      ${
        state.voiceError
          ? `<div class="alert alert-warn" role="alert">
              <div class="alert-row">
                <span><strong>تنبيه الصوت:</strong> ${escapeHtml(state.voiceError)}</span>
                <button type="button" class="btn btn-secondary btn-sm" data-action="dismiss-voice-error">إغلاق</button>
              </div>
            </div>`
          : ''
      }
      ${
        isSending
          ? `<div class="chat-typing-status" role="status" aria-live="polite">جارٍ إعداد رد ${PRODUCT_IDENTITY.publicNameAr}...</div>`
          : ''
      }
      ${
        state.chatError
          ? `<div class="alert alert-danger" role="alert">${escapeHtml(state.chatError)}</div>`
          : ''
      }
      ${
        state.chatLocalError
          ? `<div class="alert alert-warn" role="alert">${escapeHtml(state.chatLocalError)}</div>`
          : ''
      }
    `;
    setHtmlIfChanged(root.querySelector('#slot-chat-alerts'), alertsHtml);

    const threadHtml = !sess
      ? `<div class="empty-state">لا توجد جلسة محددة للمحادثة. ابدأ جلسة فحص أولًا أو اختر جلسة من السجل.</div>`
      : messages.length === 0
        ? `<div class="empty-state">اكتب سؤالك بالعربية أو اضغط «تحدث بالعربية» لشرح القراءات التجريبية لهذه الجلسة.</div>`
        : messages
            .map((msg) => {
              const isUser = msg.role === 'user';
              const isTransientEmergency = msg.isEmergency && !msg.persisted;
              const isSpeakingThis = state.speakingMessageId === msg.id;
              const bubbleCls = isUser
                ? 'chat-bubble-user'
                : msg.isEmergency
                  ? 'chat-bubble-emergency'
                  : 'chat-bubble-assistant';
              return `
                <article class="chat-bubble ${bubbleCls}">
                  <div class="chat-meta">
                    <strong>${
                      isUser
                        ? 'أنت'
                        : msg.isEmergency
                          ? 'إرشاد طوارئ حتمي'
                          : 'المساعد التوعوي (محاكاة)'
                    }</strong>
                    <div class="chat-meta-tags">
                      ${
                        isTransientEmergency
                          ? `<span class="pill pill-danger">رد طوارئ غير محفوظ (تم بلوغ حد 20 رسالة)</span>`
                          : ''
                      }
                      ${
                        !isUser && msg.isEmergency && msg.persisted
                          ? `<span class="pill pill-danger">تنبيه طوارئ فوري</span>`
                          : ''
                      }
                      ${
                        !isUser && !msg.isEmergency
                          ? `<span class="pill pill-info">${escapeHtml(msg.provider)}</span>`
                          : ''
                      }
                      ${
                        !isUser
                          ? `<button type="button" class="btn btn-sm ${
                              isSpeakingThis ? 'btn-danger' : 'btn-secondary'
                            }" data-action="speak-message" data-message-id="${escapeHtml(msg.id)}" ${
                              !voiceCaps.ttsSupported ? 'disabled' : ''
                            }>${isSpeakingThis ? 'إيقاف الصوت' : 'تشغيل الصوت'}</button>`
                          : ''
                      }
                      <span class="chat-time">${escapeHtml(formatUtcTimestamp(msg.createdAtUtc))}</span>
                    </div>
                  </div>
                  <p class="chat-content">${escapeHtml(msg.content)}</p>
                  ${
                    isTransientEmergency
                      ? `<p class="transient-note">ملاحظة: عُرض هذا التوجيه الفوري للسلامة دون استدعاء مزود AI ودون إضافته إلى سجل الجلسة المحفوظ لبلوغ الحد الأقصى، ولن يظهر بعد إعادة تحميل الصفحة.</p>`
                      : ''
                  }
                </article>
              `;
            })
            .join('');
    const threadEl = root.querySelector('#slot-chat-thread');
    setHtmlIfChanged(threadEl, threadHtml);
    const lastMsg = messages.length > 0 ? messages[messages.length - 1] : null;
    const threadKey = `${sid ?? ''}:${messages.length}:${lastMsg?.id ?? ''}`;
    if (threadEl && threadKey !== lastRenderedThreadKey) {
      lastRenderedThreadKey = threadKey;
      threadEl.scrollTop = threadEl.scrollHeight;
    }

    // Update persistent composer in-place without destroying focus, caret, or unsaved text.
    const textarea = root.querySelector('#assistant-message-input');
    const counter = root.querySelector('#chat-char-count');
    const sttBtn = root.querySelector('#chat-stt-btn');
    const submitBtn = root.querySelector('#chat-submit-btn');

    if (textarea) {
      const nextPlaceholder = sess
        ? 'اكتب سؤالك بالعربية أو استخدم زر «تحدث بالعربية» ثم راجع النص قبل الإرسال...'
        : 'اختر جلسة فحص أولًا...';
      if (textarea.placeholder !== nextPlaceholder) {
        textarea.placeholder = nextPlaceholder;
      }
      textarea.disabled = !sess;
      textarea.readOnly = isSending;
      if (lastSyncedComposerSessionId !== sid) {
        textarea.value = draft;
        lastSyncedComposerSessionId = sid;
      }
      if (counter) counter.textContent = String(textarea.value.trim().length);
    }

    if (sttBtn) {
      sttBtn.className = `btn ${state.isListening ? 'btn-danger' : 'btn-secondary'}`;
      sttBtn.dataset.action = state.isListening ? 'finish-stt' : 'start-stt';
      sttBtn.disabled = !sess || isSending || !voiceCaps.sttSupported || state.isStoppingListening;
      sttBtn.textContent = state.isStoppingListening
        ? 'جارٍ إنهاء التسجيل...'
        : state.isListening
          ? 'إنهاء التسجيل'
          : 'تحدث بالعربية';
    }

    if (submitBtn) {
      submitBtn.disabled = !sess || isSending;
      submitBtn.textContent = isSending ? 'جارٍ الإرسال...' : 'إرسال السؤال';
    }
  }

  function disposeProductRobot() {
    avatarMountGeneration++;
    avatarLoading = false;
    avatarScene?.dispose();
    avatarScene = null;
    if (typeof window !== 'undefined' && '__yaraaniRobotStats' in window) {
      delete window.__yaraaniRobotStats;
    }
  }

  function updateProductRobot() {
    if (!productExperience) return;
    const host = root.querySelector('#product-avatar');
    if (!host) return;
    const visible = state.mobileTab === 'voice';
    if (!avatarScene && !avatarLoading && visible) {
      avatarLoading = true;
      const generation = avatarMountGeneration;
      import('./robotScene.js').then(({ mountRobotScene }) => {
        if (destroyed || generation !== avatarMountGeneration || !host.isConnected) return;
        avatarScene = mountRobotScene(host);
        if (typeof window !== 'undefined') {
          window.__yaraaniRobotStats = () => avatarScene?.getPerformanceStats?.() ?? null;
        }
        avatarLoading = false;
        updateProductRobot();
      }).catch(() => {
        if (generation !== avatarMountGeneration) return;
        host.dataset.renderer = 'unavailable';
        // Avoid retries on every telemetry event.
      });
    }
    const device = selectedDevice();
    const online = Boolean(device?.active && device.connectionStatus === 'online');
    const active = activeSession();
    const showLiveExam = Boolean(active && online);
    const results = [];
    // Pure read-only projection of exam state — NEVER calls examGuidance.evaluate() during render!
    const syncedProgress = examGuidance.progress?.();
    const liveSnap = showLiveExam && state.selectedSessionDetails?.session?.id === active.id
      ? state.selectedSessionDetails.snapshot
      : null;
    const histSnap = !active && state.showHistoricalResults && state.lastCompletedSnapshot?.deviceId === device?.deviceId
      ? state.lastCompletedSnapshot
      : null;

    const liveScope = syncedProgress?.scope ?? 'full';
    const histScope = histSnap
      ? (state.conversationExamSessionId === histSnap.sessionId ? state.lastCompletedExamScope : 'full')
      : 'full';
    const liveScoped = showLiveExam
      ? extractAuthoritativeScopedMetrics(liveSnap, liveScope)
      : null;
    const histScoped = !showLiveExam && histSnap
      ? extractAuthoritativeScopedMetrics(histSnap, histScope)
      : null;

    const resolvedMetrics = showLiveExam
      ? {
          temperatureC:
            liveScoped?.values.temperatureC ??
            (syncedProgress?.sessionId === active.id && liveScoped?.requiredFields.includes('temperatureC')
              ? syncedProgress.results.temperatureC
              : null),
          heartRateBpm:
            liveScoped?.values.heartRateBpm ??
            (syncedProgress?.sessionId === active.id && liveScoped?.requiredFields.includes('heartRateBpm')
              ? syncedProgress.results.heartRateBpm
              : null),
          spo2Percent:
            liveScoped?.values.spo2Percent ??
            (syncedProgress?.sessionId === active.id && liveScoped?.requiredFields.includes('spo2Percent')
              ? syncedProgress.results.spo2Percent
              : null),
          weightKg:
            liveScoped?.values.weightKg ??
            (syncedProgress?.sessionId === active.id && liveScoped?.requiredFields.includes('weightKg')
              ? syncedProgress.results.weightKg
              : null),
          bmi: liveScoped?.values.bmi ?? null,
        }
      : histScoped
        ? histScoped.values
        : { temperatureC: null, heartRateBpm: null, spo2Percent: null, weightKg: null, bmi: null };

    for (const [field, label, unit, decimals] of [
      ['temperatureC', 'حرارة السطح', '°C', 1],
      ['heartRateBpm', 'النبض', 'نبضة/د', 0],
      ['spo2Percent', 'الأكسجين', '%', 0],
      ['weightKg', 'الوزن', 'kg', 2],
      ['bmi', 'مؤشر كتلة الجسم', 'kg/m²', 1],
    ]) {
      const val = resolvedMetrics[field];
      if (val !== null && val !== undefined && Number.isFinite(Number(val))) {
        results.push(`<div>${label}<strong>${escapeHtml(formatMetricValue(Number(val), unit, decimals))}</strong></div>`);
      }
    }

    // Never display disconnected examination banners over the robot during ordinary conversation.
    const guidance = root.querySelector('#product-guided-progress');
    if (guidance) {
      const current = showLiveExam && syncedProgress?.sessionId === active.id && !syncedProgress.offline && !state.voiceEmergencyActive;
      guidance.hidden = !current;
      if (current) {
        const step = syncedProgress.step;
        const totalSteps = Math.max(1, syncedProgress.totalSteps ?? 4);
        const finishFailed = state.examFinishFailedSessionId === active.id;
        const heading = finishFailed
          ? 'تعذر إنهاء الجلسة — القياسات محفوظة'
          : step >= totalSteps
            ? 'تم القياس بنجاح'
            : syncedProgress.timedOut
              ? `الخطوة ${step + 1} من ${totalSteps} — تعذّر التثبيت`
              : syncedProgress.acquiringBanner
                ? `الخطوة ${step + 1} من ${totalSteps} — ${syncedProgress.acquiringBanner}`
                : `الخطوة ${step + 1} من ${totalSteps}`;
        const showSkipBtn = Boolean(
          !finishFailed &&
          step < totalSteps &&
          (syncedProgress.timedOut ||
            (syncedProgress.currentStepKey === 'weight' && syncedProgress.scaleConnected === false) ||
            (syncedProgress.currentStepKey === 'pulse' &&
              syncedProgress.results?.heartRateBpm != null &&
              syncedProgress.results?.spo2Percent == null)),
        );
        const retryBtn = finishFailed
          ? ' <button type="button" class="btn btn-secondary btn-xs" data-action="retry-finish-exam">إعادة محاولة إنهاء الفحص</button>'
          : syncedProgress.timedOut
            ? ' <button type="button" class="btn btn-secondary btn-xs" data-action="retry-exam-step">إعادة المحاولة</button>'
            : '';
        const skipBtn = showSkipBtn
          ? ' <button type="button" class="btn btn-secondary btn-xs" data-action="skip-exam-step">تخطي الخطوة</button>'
          : '';
        const trackDots = Array.from({ length: totalSteps }, (_, i) =>
          `<i class="${i < step ? 'done' : i === step ? 'current' : ''}"></i>`).join('');
        const posCue =
          syncedProgress.currentStepKey === 'presence' || syncedProgress.currentStepKey === 'temperature'
            ? formatPositioningGuidanceAr(latestPositioningTelemetry())
            : null;
        const posHtml = posCue
          ? `<small class="product-positioning-cue product-positioning-${escapeHtml(posCue.tone || 'neutral')}">${escapeHtml(posCue.text)}</small>`
          : '';
        setHtmlIfChanged(guidance, `<strong>${heading}</strong><span>${escapeHtml(syncedProgress.instruction)}${retryBtn}${skipBtn}</span>${posHtml}<div class="product-guided-track" aria-hidden="true">${trackDots}</div>`);
      } else setHtmlIfChanged(guidance, '');
    }
    const result = root.querySelector('#product-result');
    if (result) {
      result.hidden = results.length === 0;
      const isJustCompleted = !showLiveExam && Boolean(histSnap) && state.conversationExamSessionId === histSnap.sessionId;
      const isHistorical = !showLiveExam && Boolean(histSnap) && !isJustCompleted;
      const expectedTotal = showLiveExam
        ? (liveScoped?.requiredFields.length ?? 4)
        : (histScoped?.requiredFields.length ?? 4);
      const isPartial = results.length > 0 && results.length < expectedTotal;
      const headerHtml = isJustCompleted
        ? `<div class="product-result-head"><span>${isPartial ? 'نتائج الفحص (جزئية)' : 'نتائج الفحص'}</span><button type="button" class="product-result-close" data-action="dismiss-result-card" aria-label="إخفاء النتائج">×</button></div>`
        : isHistorical
          ? `<div class="product-result-head"><span>${isPartial ? 'نتائج فحص سابق (جزئية)' : 'نتائج فحص سابق'}</span><button type="button" class="product-result-close" data-action="dismiss-result-card" aria-label="إخفاء النتائج">×</button></div>`
          : `<div class="product-result-head"><span>${isPartial ? 'قياسات مباشرة (جزئية)' : 'قياسات مباشرة'}</span></div>`;
      const reportActionHtml =
        isJustCompleted && histSnap?.sessionId
          ? ` <button type="button" class="btn btn-secondary btn-xs" data-action="open-health-report" data-session-id="${escapeHtml(histSnap.sessionId)}">عرض التقرير الكامل</button>`
          : '';
      const resultFoot = isJustCompleted
        ? 'قياسات مثبتة من الجلسة الحالية'
        : isHistorical
          ? 'سجل تاريخي — ليست قراءة حالية'
          : 'قياسات تجريبية مباشرة';
      setHtmlIfChanged(result, headerHtml + results.join('') + `<small>${resultFoot}${reportActionHtml}</small>`);
    }
    const isExamMicPaused = micSuspension.isExamSuspended();

    const activeExamStepKey =
      state.voiceExamStep === 'greeting'
        ? 'greeting'
        : state.examVoiceCyclePhase === 'narrating_results'
          ? 'complete'
          : showLiveExam && syncedProgress?.sessionId === active.id && !syncedProgress.offline
            ? syncedProgress.currentStepKey
            : results.length > 0
              ? 'complete'
              : null;
    const isConnectionRecovering =
      state.realtimeStatus === 'reconnecting' ||
      Boolean(active && !online);
    const isOffline = state.realtimeStatus === 'disconnected' && !online;
    const micUnavailable = Boolean(state.voiceAssistantError) || state.voiceAssistantStatus === 'unsupported';
    const resolvedAnimState = resolveRobotAnimationState({
      voiceStatus: state.voiceAssistantStatus,
      examStep: activeExamStepKey,
      hasActiveExam: Boolean(showLiveExam),
      hasResults: results.length > 0,
      isEmergency: Boolean(state.voiceEmergencyActive),
      isInterrupted: serverNowMs() < state.voiceInterruptedUntilMs,
      isConnectionRecovering,
      isOffline,
      micAvailable: !micUnavailable,
      micSuspended: Boolean(isExamMicPaused),
    });
    avatarScene?.setExamStep?.(activeExamStepKey);
    avatarScene?.setAnimationState?.(resolvedAnimState, state.voiceAssistantStatus, {
      isOffline,
      isWarning: Boolean(state.voiceEmergencyActive || micUnavailable),
    });
    if (!avatarScene?.setAnimationState) {
      avatarScene?.setState(state.voiceAssistantStatus, results.length > 0);
    }
    avatarScene?.setSpeechLevelSource(() => localSpeech.level() ?? cloudSpeech.level() ?? voice.getSpeechLevel?.() ?? 0);
    avatarScene?.setVisible(visible);
    setHtmlIfChanged(root.querySelector('#product-device-state'), `<span class="product-status ${online?'on':''}"><i></i>${online?'الجهاز متصل':'الجهاز غير متصل'}</span>`);
    const physicalAudioActive = isPhysicalAudioOwnerActive();
    const statuses = physicalAudioActive
      ? {inactive:'صوت الروبوت جاهز', ready:'صوت الروبوت جاهز', listening:'الروبوت يستمع', user_speaking:'الروبوت يستمع', transcribing:'جارٍ الفهم', processing:'الروبوت يفكر', thinking:'الروبوت يفكر', speaking:'الروبوت يتحدث', confirming:'بانتظار التأكيد', muted:'مكتوم'}
      : {inactive: state.voiceUserStopped ? 'متوقف' : 'جاهز للبدء', ready:'جاهز', listening:'أستمع إليك', user_speaking:'أستمع إليك', transcribing:'جارٍ الفهم', processing:'أفكر', thinking:'أفكر', speaking:'أتحدث إليك', confirming:'بانتظار التأكيد', muted:'مكتوم'};
    const voiceBadgeLabel = isExamMicPaused
      ? 'الاستماع متوقف مؤقتًا أثناء القياس'
      : micUnavailable && !physicalAudioActive
        ? 'الميكروفون غير متاح'
        : (statuses[state.voiceAssistantStatus] ?? (physicalAudioActive ? 'صوت الروبوت جاهز' : 'جاهز'));
    const voiceBadgeActive = (physicalAudioActive || state.voiceAssistantActive) && !state.voiceAssistantMuted && !isExamMicPaused && !micUnavailable;
    const voiceBadgeClass = `product-status ${voiceBadgeActive ? 'on' : ''}${isExamMicPaused || (micUnavailable && !physicalAudioActive) ? ' is-exam-paused' : ''}`;
    setHtmlIfChanged(root.querySelector('#product-voice-state'), `<span class="${voiceBadgeClass}"><i></i>${voiceBadgeLabel}</span>`);
    const caption = root.querySelector('#product-spoken-caption');
    const captionToggle = root.querySelector('#product-caption-toggle');
    if (captionToggle) captionToggle.setAttribute('aria-pressed', String(state.showVoiceCaptions));
    if (caption) {
      caption.hidden = !state.showVoiceCaptions;
      const defaultMsg = state.voiceNeedsGesture
        ? PRODUCT_IDENTITY.defaultCaptionGestureAr
        : state.voiceUserStopped
          ? PRODUCT_IDENTITY.defaultCaptionStoppedAr
          : PRODUCT_IDENTITY.defaultCaptionReadyAr;
      const message = state.voiceCaption || defaultMsg;
      if (caption.textContent !== message) caption.textContent = message;
    }
    const diagEl = root.querySelector('#product-speech-diagnostics');
    if (diagEl) {
      setHtmlIfChanged(
        diagEl,
        renderDualEsp32DiagnosticsSection({
          station: state.stations[0] ?? null,
          devices: state.devices,
          speechDiagnostics: state.speechDiagnostics,
          suspendedReasons: micSuspension.getReasons(),
          latestReading: latestPositioningTelemetry(),
        }),
      );
    }
    const consentSheet = root.querySelector('#product-consent-sheet');
    if (consentSheet) consentSheet.hidden = !state.voiceConsentModalOpen;
    const continueChipHtml = state.continueSummaryTitle
      ? `<span class="product-continue-chip">متابعة: ${escapeHtml(state.continueSummaryTitle)} <button type="button" class="product-result-close" data-action="clear-continue-summary" aria-label="إلغاء المتابعة">×</button></span>`
      : '';
    const discussExamChipHtml = state.discussExamSessionId && !active
      ? `<span class="product-continue-chip">مناقشة فحص سابق: ${escapeHtml(state.discussExamLabel || 'فحص مؤكد')} <button type="button" class="product-result-close" data-action="clear-discuss-exam" aria-label="إلغاء ربط الفحص">×</button></span>`
      : '';
    const clearEmergencyBtn = state.voiceEmergencyActive
      ? '<button type="button" class="btn btn-secondary" data-action="clear-emergency-state">إنهاء حالة الطوارئ</button>'
      : '';
    const emergencyEscapeBtn = state.voiceEmergencyActive
      ? clearEmergencyBtn
      : '<button type="button" class="btn btn-outline-danger btn-emergency-escape" data-action="trigger-emergency-help">طوارئ / مساعدة</button>';
    setHtmlIfChanged(root.querySelector('#product-exam-links'), continueChipHtml + discussExamChipHtml + (active
      ? `<button type="button" class="btn btn-secondary" data-action="mobile-tab" data-tab="exam">عرض الفحص</button>
         <button type="button" class="btn btn-outline-danger" data-action="cancel-session" ${state.busyAction !== null ? 'disabled' : ''}>إلغاء الفحص</button>
         ${emergencyEscapeBtn}`
      : `<button type="button" class="btn btn-primary" data-action="start-session" ${!online || state.busyAction !== null?'disabled':''}>بدء فحص</button>${clearEmergencyBtn}`));
  }

  function ensureShell(targetMode) {
    if (mountedShellMode === targetMode) return;
    disposeProductRobot();
    mountedShellMode = targetMode;
    lastSyncedComposerSessionId = null;
    lastRenderedThreadKey = null;

    let mainSkeleton = '';
    if (targetMode === 'loading') {
      mainSkeleton = `<div class="card"><div class="empty-state">جارٍ التحقق من حالة الخادم والمصادقة...</div></div>`;
    } else if (targetMode === 'login') {
      mainSkeleton = buildLoginShellHtml();
    } else {
      const canManage = targetMode === 'dashboard:admin';
      mainSkeleton = `
        <nav class="mobile-tabs" id="slot-mobile-tabs" aria-label="التنقل بين الأقسام"></nav>
        <main class="dashboard-grid">
          <div class="col-primary">
            ${productExperience ? `<div class="panel-slot" id="panel-slot-home">${productHome()}</div><div class="panel-slot" id="panel-slot-about">${productAbout()}</div>` : ''}
            <div class="panel-slot" id="panel-slot-exam"><div id="slot-exam-dashboard"></div></div>
            <div class="panel-slot" id="panel-slot-voice">${buildVoiceAssistantShellHtml()}</div>
            <div class="panel-slot" id="panel-slot-chat">${buildChatShellHtml()}</div>
          </div>
          <div class="col-secondary">
            <div class="panel-slot" id="panel-slot-devices">${productExperience ? `<div class="card product-settings-intro">
              <div class="product-settings-head">
                <h2>الإعدادات والملف الصحي والخصوصية</h2>
                <nav class="product-settings-quicknav" aria-label="أقسام الإعدادات">
                  <a class="settings-jump-pill" href="#settings-sec-profile">الملف الصحي</a>
                  <a class="settings-jump-pill" href="#settings-sec-reminders">التذكيرات</a>
                  <a class="settings-jump-pill" href="#settings-sec-privacy">الخصوصية</a>
                  <a class="settings-jump-pill" href="#settings-sec-station">المحطة والصوت</a>
                  <a class="settings-jump-pill" href="#settings-sec-team">المطورون</a>
                </nav>
              </div>
              <div class="product-settings-section" id="settings-sec-profile">
                <h3>الملف الصحي الشخصي (اختياري)</h3>
                <div id="slot-health-profile"></div>
              </div>
              <div class="product-settings-section" id="settings-sec-reminders">
                <h3>التذكيرات والإشعارات والخصوصية</h3>
                <div id="slot-reminder-preferences"></div>
              </div>
              <div class="product-settings-section" id="settings-sec-privacy">
                <h3>الخصوصية والملخصات</h3>
                <div class="product-settings-privacy">${buildVoiceConsentControlsHtml()}</div>
                <p class="muted-text">لا تُحفظ التسجيلات الصوتية أو النصوص الحرفية الكاملة أبدًا؛ تُحفظ ملخصات منظمة فقط عند تفعيل الخيار أعلاه.</p>
              </div>
              <div class="product-settings-section">
                <h3>تفضيلات العرض والصوت</h3>
                <label class="voice-toggle">
                  <input type="checkbox" id="settings-captions-toggle" />
                  <span>إظهار النص المرافق لصوت ${PRODUCT_IDENTITY.publicNameAr} أثناء المحادثة.</span>
                </label>
              </div>
              <div class="product-settings-section" id="settings-sec-station">
                <h3>محطة يرعاني ومخرج الصوت</h3>
                <div id="slot-station-binding"></div>
              </div>
              <div class="product-settings-section" id="settings-sec-team">
                ${productTeamCredits()}
              </div>
              <details class="settings-advanced-details" data-technical-diagnostics="true">
                <summary>خيارات متقدمة وإدارة الأجهزة والتشخيص التقني</summary>
                <div class="settings-advanced-body">
                  <div id="product-speech-diagnostics" class="product-speech-diag"></div>
                  ${buildDevicesShellHtml(canManage)}
                  <a class="settings-admin-link" href="?view=management">فتح لوحة الإدارة التقنية الكاملة</a>
                </div>
              </details>
            </div>` : buildDevicesShellHtml(canManage)}</div>
            <div class="panel-slot" id="panel-slot-history"><div id="slot-history"></div></div>
          </div>
        </main>
        ${productExperience ? '<div id="slot-health-report"></div>' : ''}
      `;
    }

    const shellClasses = ['app-shell'];
    if (productExperience && targetMode.startsWith('dashboard:')) shellClasses.push('product-experience');
    if (productExperience && targetMode === 'login') shellClasses.push('product-login-page');
    root.innerHTML = `<div class="${shellClasses.join(' ')}"><div id="slot-top-banner"></div>${mainSkeleton}</div>`;
  }

  function updateMobileTabsAndSlots() {
    const tabsHtml = `
      <button type="button" class="mobile-tab ${state.mobileTab === 'exam' ? 'mobile-tab-active' : ''}" data-action="mobile-tab" data-tab="exam">الفحص المباشر</button>
      <button type="button" class="mobile-tab ${state.mobileTab === 'voice' ? 'mobile-tab-active' : ''}" data-action="mobile-tab" data-tab="voice">المساعد الصوتي</button>
      <button type="button" class="mobile-tab ${state.mobileTab === 'chat' ? 'mobile-tab-active' : ''}" data-action="mobile-tab" data-tab="chat">المحادثة</button>
      <button type="button" class="mobile-tab ${state.mobileTab === 'history' ? 'mobile-tab-active' : ''}" data-action="mobile-tab" data-tab="history">السجل</button>
      <button type="button" class="mobile-tab ${state.mobileTab === 'devices' ? 'mobile-tab-active' : ''}" data-action="mobile-tab" data-tab="devices">الأجهزة</button>
    `;
    setHtmlIfChanged(root.querySelector('#slot-mobile-tabs'), productExperience ? productNav(state.mobileTab) : tabsHtml);

    for (const tabName of ['exam', 'voice', 'chat', 'history', 'devices', 'home', 'about']) {
      const slot = root.querySelector(`#panel-slot-${tabName}`);
      if (slot) {
        slot.classList.toggle('slot-active', state.mobileTab === tabName);
      }
    }
  }

  function render() {
    if (destroyed) return;
    const targetMode = !state.authChecked
      ? 'loading'
      : !state.auth
        ? 'login'
        : state.auth.role === 'admin'
          ? 'dashboard:admin'
          : 'dashboard:user';

    ensureShell(targetMode);
    setHtmlIfChanged(root.querySelector('#slot-top-banner'), renderTopBanner());

    if (targetMode === 'login') {
      updateLoginPanel();
    } else if (targetMode.startsWith('dashboard:')) {
      updateMobileTabsAndSlots();
      if (productExperience) {
        const dev = selectedDevice();
        const hasActiveDevice = Boolean(dev?.active);
        const deviceOnline = Boolean(dev?.active && dev.connectionStatus === 'online');
        const authoritativeLatest =
          dev?.deviceId &&
          state.latestConfirmedExam &&
          state.latestConfirmedExam.deviceId === dev.deviceId &&
          state.latestConfirmedExam.sessionStatus === 'completed'
            ? {
                ...state.latestConfirmedExam.values,
                sessionId: state.latestConfirmedExam.sessionId,
                dateLabel: formatUtcTimestamp(state.latestConfirmedExam.endedAtUtc),
              }
            : null;
        const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
        const activeInReminderForm =
          state.reminderFormOpen &&
          Boolean(activeEl?.closest?.('#reminder-form')) &&
          ['INPUT', 'SELECT', 'TEXTAREA'].includes(activeEl?.tagName || '');
        if (!activeInReminderForm) {
          const editingRem = state.editingReminderId
            ? state.reminders.find((r) => r.id === state.editingReminderId) ?? null
            : null;
          setHtmlIfChanged(
            root.querySelector('#panel-slot-home'),
            productHome({
              username: state.healthProfile?.preferredName || state.auth?.username || '',
              hasActiveDevice,
              deviceOnline,
              scaleConnected: dev?.scaleConnected ?? null,
              scaleState: dev?.scaleState ?? dev?.diagnostics?.scaleState ?? null,
              activeExam: Boolean(activeSession()),
              summariesCount: state.conversationSummaries.length,
              latestConfirmed: authoritativeLatest,
              latestConfirmedStatus: state.latestConfirmedExamStatus,
              latestConfirmedError: state.latestConfirmedExamError,
              examNotice: deviceOnline ? null : state.homeExamNotice,
              reminders: state.reminders,
              reminderFormOpen: state.reminderFormOpen,
              editingReminder: editingRem,
              reminderBusy: state.reminderBusy,
              reminderError: state.reminderError,
              reminderMessage: state.reminderMessage,
              defaultTimeZoneId: state.userPreferences?.preferredTimeZoneId || detectBrowserTimeZoneId(),
              followUp: state.followUp,
              followUpError: state.followUpError,
              followUpMessage: state.followUpMessage,
            }),
          );
        }
        const notifCaps = getNotificationCapabilities();
        setHtmlIfChanged(
          root.querySelector('#slot-reminder-preferences'),
          renderReminderPreferencesSection({
            preferences: state.userPreferences,
            notificationPermission: notifCaps.permission,
            notificationSupported: notifCaps.supported,
            notificationError: state.notificationError,
          }),
        );
        const capSettingsInput = root.querySelector('#settings-captions-toggle');
        if (capSettingsInput) capSettingsInput.checked = Boolean(state.showVoiceCaptions);
        setHtmlIfChanged(
          root.querySelector('#slot-station-binding'),
          renderStationControlSection({
            station: state.stations[0] ?? null,
            busy: state.stationBusy,
            error: state.stationError,
            message: state.stationMessage,
          }),
        );
        // Preserve active focus inside health profile form inputs during live telemetry updates
        const activeInProfile =
          typeof document !== 'undefined' &&
          Boolean(document.activeElement?.closest?.('#health-profile-form'));
        if (!activeInProfile) {
          setHtmlIfChanged(root.querySelector('#slot-health-profile'), renderHealthProfileSection());
        }
        setHtmlIfChanged(
          root.querySelector('#slot-health-report'),
          renderHealthReportModal({
            open: state.reportModalOpen,
            loading: state.reportLoading,
            error: state.reportError,
            report: state.reportData,
            includeProfile: state.reportIncludeProfile,
            includeSummary: state.reportIncludeSummary,
          }),
        );
      }
      setHtmlIfChanged(root.querySelector('#slot-exam-dashboard'), renderExamDashboard());
      updateReadingAge();
      const activeSearchId =
        typeof document !== 'undefined' &&
        (document.activeElement?.id === 'summary-search-input' || document.activeElement?.id === 'exam-search-input')
          ? {
              id: document.activeElement.id,
              start: document.activeElement.selectionStart,
              end: document.activeElement.selectionEnd,
            }
          : null;
      setHtmlIfChanged(root.querySelector('#slot-history'), renderHistoryPanel());
      if (activeSearchId) {
        const searchEl = root.querySelector(`#${activeSearchId.id}`);
        if (searchEl) {
          searchEl.focus();
          try { searchEl.setSelectionRange(activeSearchId.start, activeSearchId.end); } catch {}
        }
      }
      updateDevicesPanel();
      updateVoiceAssistantPanel();
      updateChatPanel();
    }
  }

  function handleClick(event) {
    const target = event.target.closest('[data-action]');
    if (!target || !root.contains(target)) return;
    const action = target.dataset.action;

    switch (action) {
      case 'resync':
        void resyncAll();
        break;
      case 'reconnect-realtime':
        realtimeStarted = false;
        startRealtimeIfNeeded();
        break;
      case 'logout':
        void handleLogout();
        break;
      case 'start-scoped-exam': {
        const rawScope = target.dataset.examScope;
        const scope =
          rawScope === 'temperature' || rawScope === 'pulse' || rawScope === 'weight'
            ? rawScope
            : 'full';
        void launchScopedProductExam(scope, { fromUserGesture: true });
        break;
      }
      case 'dismiss-home-notice':
        state.homeExamNotice = null;
        render();
        break;
      case 'mobile-tab': {
        const nextTab = target.dataset.tab;
        if (nextTab && nextTab !== state.mobileTab) {
          clearExamOffer();
          if (nextTab !== 'chat' && activeSttOp?.owner === 'text-chat') {
            cancelListeningOps(false);
          }
          // Preserve active exam cycle & full-cycle mic suspension across tab switches!
          if (productExperience && nextTab !== 'voice' && state.voiceAssistantActive && !isExamCycleInProgress()) {
            state.voiceAssistantActive = false;
            state.voicePendingConfirmation = null;
            voiceConfirm.clear();
            finalizeActiveHybridConversation(authEpoch, nextTab === 'history' && state.historySection === 'summaries');
            stopVoiceAssistantActivity('inactive');
          } else if (nextTab === 'history' && state.historySection === 'summaries') {
            finalizeActiveHybridConversation(authEpoch, true);
          }
          state.mobileTab = nextTab;
          render();
          if (productExperience && nextTab === 'voice' && !state.voiceUserStopped && !state.voiceAssistantMuted && !state.voiceAssistantActive) {
            void autoInitializeVoiceExperience(authEpoch, { fromUserGesture: true });
          }
        }
        break;
      }
      case 'voice-toggle-active':
        handleActivateVoiceAssistant();
        break;
      case 'accept-voice-consent': {
        const aiChecked = root.querySelector('#consent-sheet-ai-check')?.checked ?? true;
        const summaryChecked = root.querySelector('#consent-sheet-summary-check')?.checked ?? false;
        state.voiceExternalAiConsent = Boolean(aiChecked);
        if (aiChecked) state.externalAiConsent = true;
        if (aiChecked && state.capabilities?.cloudSpeechAvailable) state.cloudSpeechConsent = true;
        state.voiceConsentModalOpen = false;
        void saveUserPreferencesPatch({
          externalAiConsentDefault: Boolean(aiChecked),
          autoSaveVoiceSummaries: Boolean(summaryChecked),
          voicePrivacyPromptCompleted: true,
        });
        syncVoiceSocketConfig();
        if (!state.voiceAssistantActive) handleActivateVoiceAssistant(true);
        else render();
        break;
      }
      case 'dismiss-voice-consent':
        state.voiceConsentModalOpen = false;
        void saveUserPreferencesPatch({
          externalAiConsentDefault: false,
          autoSaveVoiceSummaries: false,
          voicePrivacyPromptCompleted: true,
        });
        if (!state.voiceAssistantActive) handleActivateVoiceAssistant(true);
        else render();
        break;
      case 'history-section':
        if (
          target.dataset.section === 'summaries' ||
          target.dataset.section === 'exams' ||
          target.dataset.section === 'analytics'
        ) {
          state.historySection = target.dataset.section;
          if (state.historySection === 'summaries') {
            void loadConversationSummaries(state.conversationSummaryQuery);
          } else if (state.historySection === 'analytics') {
            void loadHealthAnalytics();
            if (state.personalExams.length === 0) void loadPersonalExams(authEpoch, 1);
          } else if (productExperience) {
            void loadPersonalExams(authEpoch, state.personalExamsPage);
          }
          render();
        }
        break;
      case 'refresh-personal-exams':
        void loadPersonalExams(authEpoch, state.personalExamsPage);
        break;
      case 'personal-exams-page': {
        const nextPage = Number(target.dataset.page);
        if (Number.isFinite(nextPage) && nextPage >= 1) {
          void loadPersonalExams(authEpoch, nextPage);
        }
        break;
      }
      case 'analytics-range':
        if (target.dataset.range) {
          state.analyticsRange = target.dataset.range;
          void loadHealthAnalytics();
          render();
        }
        break;
      case 'refresh-analytics':
        void loadHealthAnalytics();
        break;
      case 'delete-health-profile':
        void handleDeleteHealthProfile();
        break;
      case 'open-reminder-form':
        state.reminderFormOpen = true;
        state.editingReminderId = null;
        state.reminderError = null;
        state.reminderMessage = null;
        render();
        break;
      case 'close-reminder-form':
        state.reminderFormOpen = false;
        state.editingReminderId = null;
        state.reminderError = null;
        render();
        break;
      case 'edit-reminder':
        if (target.dataset.reminderId) {
          state.reminderFormOpen = true;
          state.editingReminderId = target.dataset.reminderId;
          state.reminderError = null;
          state.reminderMessage = null;
          render();
        }
        break;
      case 'complete-reminder':
      case 'snooze-reminder':
      case 'dismiss-reminder':
      case 'toggle-reminder-enabled':
      case 'delete-reminder':
        if (target.dataset.reminderId) {
          void handleReminderQuickAction(action, target.dataset.reminderId, target.dataset);
        }
        break;
      case 'followup-checkin':
        void handleFollowUpCheckIn(target.dataset);
        break;
      case 'request-notification-permission':
        void requestBrowserNotificationPermission();
        break;
      case 'open-health-report':
        if (target.dataset.sessionId) {
          void openHealthReport(target.dataset.sessionId);
        }
        break;
      case 'close-health-report':
        state.reportModalOpen = false;
        state.reportData = null;
        state.reportError = null;
        render();
        break;
      case 'print-health-report':
        if (typeof window !== 'undefined' && typeof window.print === 'function') {
          window.print();
        }
        break;
      case 'discuss-personal-exam': {
        const sid = target.dataset.sessionId;
        if (sid) {
          const rec = state.personalExams.find((e) => e.sessionId === sid);
          state.discussExamSessionId = sid;
          state.conversationExamSessionId = sid;
          state.discussExamLabel = rec
            ? `${formatExamScopeLabel(rec.examScope)} (${formatUtcTimestamp(rec.endedAtUtc ?? rec.startedAtUtc)})`
            : 'فحص سابق';
          state.mobileTab = 'voice';
          syncVoiceSocketConfig();
          render();
          if (productExperience && !state.voiceAssistantActive && !state.voiceUserStopped && !state.voiceAssistantMuted) {
            void autoInitializeVoiceExperience(authEpoch, { fromUserGesture: true });
          }
        }
        break;
      }
      case 'clear-discuss-exam':
        state.discussExamSessionId = null;
        state.discussExamLabel = null;
        if (!activeSession()) state.conversationExamSessionId = null;
        syncVoiceSocketConfig();
        updateProductRobot();
        break;
      case 'refresh-summaries':
        void loadConversationSummaries(state.conversationSummaryQuery);
        break;
      case 'select-summary':
        if (target.dataset.summaryId) {
          void openConversationSummaryDetail(target.dataset.summaryId);
        }
        break;
      case 'continue-summary': {
        const sid = target.dataset.summaryId;
        const matched = state.conversationSummaries.find((s) => s.id === sid);
        if (sid) {
          state.continueSummaryId = sid;
          state.continueSummaryTitle = matched?.title ?? 'محادثة سابقة';
          state.mobileTab = 'voice';
          syncVoiceSocketConfig();
          render();
          if (productExperience && !state.voiceAssistantActive && !state.voiceUserStopped && !state.voiceAssistantMuted) {
            void autoInitializeVoiceExperience(authEpoch, { fromUserGesture: true });
          }
        }
        break;
      }
      case 'clear-continue-summary':
        state.continueSummaryId = null;
        state.continueSummaryTitle = null;
        syncVoiceSocketConfig();
        updateProductRobot();
        break;
      case 'delete-summary':
        if (target.dataset.summaryId) {
          void deleteConversationSummaryById(target.dataset.summaryId);
        }
        break;
      case 'toggle-captions':
        state.showVoiceCaptions = !state.showVoiceCaptions;
        updateProductRobot();
        break;
      case 'dismiss-result-card':
        state.showHistoricalResults = false;
        updateProductRobot();
        break;
      case 'voice-mic-toggle':
        if (state.voiceAssistantStatus === 'listening') {
          stopVoiceAssistantActivity('ready');
          render();
        } else if (state.voiceAssistantActive) {
          state.voiceAssistantMuted = false;
          voiceSocket.setMuted(false);
          if (!voiceSocket.isMicActive?.()) startVoiceAssistantListening();
        }
        break;
      case 'voice-toggle-mute':
        if (state.voiceAssistantActive) {
          state.voiceAssistantMuted = !state.voiceAssistantMuted;
          if (state.voiceAssistantMuted) {
            micSuspension.suspend(MIC_SUSPEND_REASONS.USER_MUTE);
            finalizeActiveHybridConversation(authEpoch);
            stopVoiceAssistantActivity('muted');
          } else {
            micSuspension.resume(MIC_SUSPEND_REASONS.USER_MUTE);
            voiceSocket.setMuted(false);
            if (!micSuspension.isSuspended()) {
              voiceSocket.setSuspended?.(false);
              state.voiceAssistantStatus = voiceSocket.isMicActive?.() ? 'listening' : 'ready';
              coordinator.setState(state.voiceAssistantStatus);
              if (productExperience) scheduleVoiceAutoResume(authEpoch, voiceModeSeq);
            } else {
              state.voiceAssistantStatus = 'ready';
              coordinator.setState('ready');
            }
          }
          render();
        }
        break;
      case 'voice-stop-all':
        if (productExperience) { interruptVoiceReply(); break; }
        if (state.voiceAssistantActive) {
          stopVoiceAssistantActivity(state.voiceAssistantMuted ? 'muted' : 'ready');
          render();
        }
        break;
      case 'voice-confirm-yes': {
        const res = voiceConfirm.resolve('confirm_yes', serverNowMs());
        if (res.status === 'confirmed') {
          void executeConfirmedVoiceCommand(res.action, authEpoch);
        }
        break;
      }
      case 'voice-confirm-no':
        voiceConfirm.clear();
        state.voicePendingConfirmation = null;
        if (state.voiceAssistantActive) {
          speakVoiceAssistant('تم التراجع عن الأمر الصوتي.', { resumeAfter: true });
        } else {
          render();
        }
        break;
      case 'select-device': {
        const deviceId = target.dataset.deviceId;
        if (deviceId && deviceId !== state.selectedDeviceId) {
          clearExamOffer();
          resetSessionVoiceAndErrors();
          latestConfirmedLoadSeq += 1;
          state.latestConfirmedExam = null;
          state.latestConfirmedExamStatus = 'loading';
          state.latestConfirmedExamError = null;
          state.homeExamNotice = null;
          state.deviceError = null;
          state.sessionError = null;
          state.chatError = null;
          state.selectedDeviceId = deviceId;
          state.selectedSessionId = null;
          void loadDeviceContext(deviceId);
        }
        break;
      }
      case 'dismiss-device-key':
        state.oneTimeRegistration = null;
        render();
        break;
      case 'ask-revoke':
        state.confirmRevokeId = target.dataset.deviceId ?? null;
        render();
        break;
      case 'cancel-revoke':
        state.confirmRevokeId = null;
        render();
        break;
      case 'bind-station': {
        const stationId = target.dataset.stationId || 'station-01';
        const sensorDeviceId = resolvePreferredSensorDeviceId();
        state.stationBusy = true;
        state.stationError = null;
        state.stationMessage = null;
        render();
        void api
          .bindStation(stationId, {
            ...(sensorDeviceId ? { sensorDeviceId } : {}),
            leaseMode: 'timed_session',
            audioOwnerPreference: 'hybrid',
          })
          .then((snap) => {
            if (destroyed) return;
            state.stations = [snap];
            syncPhysicalAudioRouting(authEpoch);
            state.stationMessage = 'تم ربط محطة يرعاني بحسابك بنجاح.';
          })
          .catch((err) => {
            if (!destroyed) state.stationError = err instanceof Error ? err.message : 'تعذر ربط المحطة.';
          })
          .finally(() => {
            if (!destroyed) {
              state.stationBusy = false;
              render();
            }
          });
        break;
      }
      case 'unbind-station': {
        const stationId = target.dataset.stationId || 'station-01';
        state.stationBusy = true;
        state.stationError = null;
        state.stationMessage = null;
        render();
        void api
          .unbindStation(stationId)
          .then(() => api.listStations().catch(() => []))
          .then((list) => {
            if (destroyed) return;
            state.stations = Array.isArray(list) ? list : [];
            syncPhysicalAudioRouting(authEpoch);
            state.stationMessage = 'تم فك ربط المحطة عن حسابك.';
          })
          .catch((err) => {
            if (!destroyed) state.stationError = err instanceof Error ? err.message : 'تعذر فك ربط المحطة.';
          })
          .finally(() => {
            if (!destroyed) {
              state.stationBusy = false;
              render();
            }
          });
        break;
      }
      case 'confirm-revoke':
        if (target.dataset.deviceId) void handleRevokeDevice(target.dataset.deviceId);
        break;
      case 'start-session':
        if (productExperience) {
          void launchScopedProductExam('full', { fromUserGesture: true });
        } else {
          void handleStartSession({ preserveVoiceConversation: false, scope: 'full' });
        }
        break;
      case 'retry-exam-step': {
        executeRetryExamStep();
        break;
      }
      case 'skip-exam-step': {
        executeSkipExamStep();
        break;
      }
      case 'retry-finish-exam': {
        const act = activeSession();
        if (act && !state.voiceEmergencyActive) {
          state.examFinishFailedSessionId = null;
          void completeExamAndNarrateResults(act.id, authEpoch);
        }
        break;
      }
      case 'clear-emergency-state': {
        state.voiceEmergencyActive = false;
        state.voiceCaption = 'تم إغلاق تنبيه الطوارئ. يمكنك متابعة الحديث أو إلغاء الفحص إذا رغبت.';
        render();
        break;
      }
      case 'trigger-emergency-help': {
        // Immediate deterministic safety escape control: halts automatic exam progression & conflicting speech.
        clearExamOffer();
        voiceConfirm.clear();
        state.voicePendingConfirmation = null;
        state.voiceEmergencyActive = true;
        state.examVoiceCyclePhase = null;
        clearExamSpeakWatchdog();
        speakCycleSeq += 1;
        activeExamSpeak = null;
        pendingWsSpeakToken = null;
        examGuidance.setInstructionSpeaking?.(false, serverNowMs());
        state.showVoiceCaptions = true;
        state.voiceCaption = LOCAL_EMERGENCY_GUIDANCE_AR;
        syncExamMicSuspension(false);
        if (state.voiceAssistantActive && !state.voiceAssistantMuted) {
          speakVoiceAssistant(LOCAL_EMERGENCY_GUIDANCE_AR, {
            resumeAfter: true,
            allowCloud: false,
            priority: SPEECH_PRIORITY.EMERGENCY,
            cacheable: true,
          });
        }
        render();
        break;
      }
      case 'finish-session':
        void handleEndSession('completed');
        break;
      case 'cancel-session':
        void handleEndSession('cancelled');
        break;
      case 'history-view':
        if (target.dataset.view === 'session' || target.dataset.view === 'device') {
          state.historyView = target.dataset.view;
          render();
        }
        break;
      case 'select-session': {
        const sid = target.dataset.sessionId;
        if (productExperience && state.historySection === 'exams') {
          if (sid) void loadPersonalExamDetail(sid);
        } else if (sid && sid !== state.selectedSessionId) {
          resetSessionVoiceAndErrors();
          state.chatError = null;
          state.selectedSessionId = sid;
          void loadSessionContext(sid);
        }
        break;
      }
      case 'start-stt':
        handleStartPushToTalk();
        break;
      case 'finish-stt':
        handleFinishListening();
        break;
      case 'cancel-stt':
        cancelListeningOps(true);
        render();
        break;
      case 'stop-tts':
        stopTtsOps();
        render();
        break;
      case 'dismiss-voice-error':
        state.voiceError = null;
        render();
        break;
      case 'speak-message': {
        const msgId = target.dataset.messageId;
        const sid = currentSessionId();
        if (msgId && sid) {
          const all = getCombinedSessionMessages(
            sid,
            state.persistedBySession,
            state.transientBySession,
          );
          const msg = all.find((m) => m.id === msgId);
          if (msg) speakMessage(sid, msg.id, msg.content);
        }
        break;
      }
    }
  }

  function handleSubmit(event) {
    const form = event.target;
    if (form.id === 'login-form') {
      event.preventDefault();
      const userInput = form.querySelector('#login-username');
      const passInput = form.querySelector('#login-password');
      void handleLogin(userInput?.value ?? '', passInput?.value ?? '');
    } else if (form.id === 'register-device-form') {
      event.preventDefault();
      void handleRegisterDevice();
    } else if (form.id === 'chat-form') {
      event.preventDefault();
      void handleSendChat();
    } else if (form.id === 'health-profile-form') {
      event.preventDefault();
      void handleSaveHealthProfile(form);
    } else if (form.id === 'reminder-form') {
      event.preventDefault();
      void handleSaveReminderForm(form);
    }
  }

  function handleInput(event) {
    const target = event.target;
    if (target.id === 'new-device-id') {
      state.newDeviceId = target.value;
    } else if (target.id === 'login-username') {
      state.loginUsername = target.value;
    } else if (target.id === 'summary-search-input') {
      state.conversationSummaryQuery = target.value;
      clearSummarySearchDebounce();
      const queryVal = target.value;
      const opEpoch = authEpoch;
      summarySearchDebounceId = setTimeout(() => {
        summarySearchDebounceId = null;
        if (!destroyed && opEpoch === authEpoch) {
          void loadConversationSummaries(queryVal, opEpoch);
        }
      }, 180);
    } else if (target.id === 'exam-search-input') {
      state.personalExamFilters = { ...state.personalExamFilters, q: target.value };
      if (examSearchDebounceId !== null) clearTimeout(examSearchDebounceId);
      const opEpoch = authEpoch;
      examSearchDebounceId = setTimeout(() => {
        examSearchDebounceId = null;
        if (!destroyed && opEpoch === authEpoch) {
          void loadPersonalExams(opEpoch, 1);
        }
      }, 200);
    } else if (target.id === 'assistant-message-input') {
      const sid = currentSessionId();
      if (sid) {
        state.draftsBySession[sid] = target.value;
        const counter = root.querySelector('#chat-char-count');
        if (counter) counter.textContent = String(target.value.trim().length);
      }
    }
  }

  function handleChange(event) {
    if (event.target.id === 'cloud-speech-consent-toggle') {
      state.cloudSpeechConsent = Boolean(event.target.checked);
      if (state.cloudSpeechConsent) cloudSpeech.prepare();
      else {
        if (state.voiceAssistantActive) { stopVoiceAssistantActivity('ready'); scheduleVoiceAutoResume(authEpoch, voiceModeSeq); }
        cloudSpeech.dispose();
      }
      syncVoiceSocketConfig();
      render();
    } else if (event.target.id === 'auto-speak-toggle') {
      state.autoSpeakReplies = Boolean(event.target.checked);
    } else if (event.target.id === 'settings-captions-toggle') {
      state.showVoiceCaptions = Boolean(event.target.checked);
      updateProductRobot();
    } else if (event.target.id === 'station-audio-owner-select') {
      const stationId = event.target.dataset.stationId || 'station-01';
      const pref = event.target.value;
      state.stationBusy = true;
      state.stationError = null;
      state.stationMessage = null;
      render();
      void api
        .setStationAudioOwner(stationId, pref)
        .then((snap) => {
          if (destroyed) return;
          state.stations = [snap];
          syncPhysicalAudioRouting(authEpoch);
          state.stationMessage = 'تم تحديث مخرج الصوت النشط بنجاح.';
        })
        .catch((err) => {
          if (!destroyed) state.stationError = err instanceof Error ? err.message : 'تعذر تحديث مخرج الصوت.';
        })
        .finally(() => {
          if (!destroyed) {
            state.stationBusy = false;
            render();
          }
        });
    } else if (event.target.id === 'exam-filter-type') {
      state.personalExamFilters = { ...state.personalExamFilters, examType: event.target.value };
      void loadPersonalExams(authEpoch, 1);
    } else if (event.target.id === 'exam-filter-status') {
      state.personalExamFilters = { ...state.personalExamFilters, status: event.target.value };
      void loadPersonalExams(authEpoch, 1);
    } else if (event.target.id === 'exam-filter-from') {
      state.personalExamFilters = { ...state.personalExamFilters, from: event.target.value };
      void loadPersonalExams(authEpoch, 1);
    } else if (event.target.id === 'exam-filter-to') {
      state.personalExamFilters = { ...state.personalExamFilters, to: event.target.value };
      void loadPersonalExams(authEpoch, 1);
    } else if (event.target.id === 'analytics-filter-type') {
      state.analyticsExamType = event.target.value;
      void loadHealthAnalytics();
    } else if (event.target.id === 'compare-exam-a') {
      state.compareExamAId = event.target.value;
      render();
    } else if (event.target.id === 'compare-exam-b') {
      state.compareExamBId = event.target.value;
      render();
    } else if (event.target.id === 'report-include-profile') {
      state.reportIncludeProfile = Boolean(event.target.checked);
      if (state.reportExamId) void openHealthReport(state.reportExamId);
    } else if (event.target.id === 'report-include-summary') {
      state.reportIncludeSummary = Boolean(event.target.checked);
      if (state.reportExamId) void openHealthReport(state.reportExamId);
    } else if (event.target.id === 'auto-save-summaries-toggle') {
      void saveUserPreferencesPatch({ autoSaveVoiceSummaries: Boolean(event.target.checked) });
    } else if (event.target.id === 'pref-proactive-reminders') {
      void saveUserPreferencesPatch({ proactiveRemindersEnabled: Boolean(event.target.checked) });
    } else if (event.target.id === 'pref-browser-notifications') {
      const want = Boolean(event.target.checked);
      if (want) {
        const { supported, permission } = getNotificationCapabilities();
        if (supported && permission !== 'granted') {
          void requestBrowserNotificationPermission();
        } else {
          void saveUserPreferencesPatch({ browserNotificationsEnabled: true });
        }
      } else {
        void saveUserPreferencesPatch({ browserNotificationsEnabled: false });
      }
    } else if (event.target.id === 'pref-sensitive-preview') {
      void saveUserPreferencesPatch({ sensitiveNotificationPreview: Boolean(event.target.checked) });
    } else if (event.target.id === 'pref-share-reminders-ai') {
      void saveUserPreferencesPatch({ shareRemindersWithAiConsent: Boolean(event.target.checked) });
    } else if (
      event.target.id === 'external-ai-consent-toggle' ||
      event.target.id === 'voice-external-ai-consent-toggle'
    ) {
      const voiceConsent = productExperience && event.target.id === 'voice-external-ai-consent-toggle';
      if (voiceConsent) {
        state.voiceExternalAiConsent = Boolean(event.target.checked);
        void saveUserPreferencesPatch({ externalAiConsentDefault: state.voiceExternalAiConsent });
      } else {
        state.externalAiConsent = Boolean(event.target.checked);
      }
      if (voiceConsent && !state.voiceExternalAiConsent) {
        ephemeralVoiceHistory = [];
        if (state.voiceAssistantActive) { stopVoiceAssistantActivity('ready'); scheduleVoiceAutoResume(authEpoch, voiceModeSeq); }
      }
      syncVoiceSocketConfig();
      if (event.target.checked) {
        state.chatError = null;
        state.voiceAssistantError = null;
      }
      render();
    }
  }

  function handleVisibilityChange() {
    if (typeof document !== 'undefined' && document.hidden) {
      if (activeSttOp) {
        cancelListeningOps(false);
      }
      if (state.voiceAssistantActive) {
        if (productExperience) {
          state.voiceAssistantActive = false;
          voiceConfirm.clear();
          state.voicePendingConfirmation = null;
          stopVoiceAssistantActivity('inactive');
        } else stopVoiceAssistantActivity(state.voiceAssistantMuted ? 'muted' : 'ready');
      }
      render();
    } else if (
      typeof document !== 'undefined' &&
      !document.hidden &&
      productExperience &&
      state.auth &&
      state.mobileTab === 'voice' &&
      !state.voiceAssistantActive &&
      !state.voiceUserStopped &&
      !state.voiceAssistantMuted
    ) {
      void autoInitializeVoiceExperience(authEpoch, { fromUserGesture: false });
    }
  }

  function handleKeyDown(event) {
    if (event.key === 'Escape' && state.reportModalOpen) {
      event.preventDefault();
      state.reportModalOpen = false;
      state.reportData = null;
      render();
      return;
    }
    if (event.key === 'Escape' && state.voiceConsentModalOpen) {
      event.preventDefault();
      state.voiceConsentModalOpen = false;
      render();
    }
  }

  root.addEventListener('click', handleClick);
  root.addEventListener('submit', handleSubmit);
  root.addEventListener('input', handleInput);
  root.addEventListener('change', handleChange);
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', handleVisibilityChange);
    document.addEventListener('keydown', handleKeyDown);
  }

  render();
  void resyncAll();

  return {
    destroy() {
      destroyed = true;
      disposeProductRobot();
      stopConnectivityTimer();
      clearSummarySearchDebounce();
      clearExamSpeakWatchdog();
      clearVoiceResumeTimer();
      stopVoiceAssistantActivity('inactive');
      voice.dispose();
      cloudSpeech.dispose();
      localSpeech.dispose();
      voiceSocket.disconnect();
      void realtime.stop();
      root.removeEventListener('click', handleClick);
      root.removeEventListener('submit', handleSubmit);
      root.removeEventListener('input', handleInput);
      root.removeEventListener('change', handleChange);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
        document.removeEventListener('keydown', handleKeyDown);
      }
    },
  };
}
