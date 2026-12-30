export class ApiError extends Error {
  constructor(status, message, payload) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.payload = payload;
  }
}

function extractErrorMessage(status, payload) {
  if (payload?.error) return payload.error;
  if (payload?.errors) {
    const first = Object.values(payload.errors).flat()[0];
    if (first) return first;
  }
  if (payload?.title) return payload.title;
  if (status === 401) {
    return 'يلزم تسجيل الدخول أو انتهت صلاحية الجلسة (401).';
  }
  if (status === 403) {
    return 'الوصول مرفوض (403): لا تملك الصلاحية المطلوبة أو أن المصدر/البروتوكول غير مصرح به.';
  }
  if (status === 404) return 'المورد المطلوب غير موجود (404).';
  if (status === 409) return 'تعارض في حالة المورد (409). يرجى تحديث البيانات والمحاولة مجددًا.';
  if (status === 429) return 'تم بلوغ حد الرسائل المسموح به في هذه الجلسة (20 رسالة للمحادثة العادية).';
  if (status === 503 || status === 504) return 'الخدمة غير متاحة مؤقتًا؛ تبقى البيانات المحلية قابلة للوصول.';
  return `تعذر إتمام الطلب (HTTP ${status}).`;
}

export const API_TIMEOUTS_MS = Object.freeze({
  default: 25000,
  ai: 35000,
  stationSpeech: 180000, // Includes device playback acknowledgement after synthesis.
  localSpeech: 40000, // Safely above server SpeechWorkerClient's 30s SILMA synthesis timeout
  cloudSpeech: 25000,
});

function createAbortError() {
  const err = new Error('Request aborted.');
  err.name = 'AbortError';
  return err;
}

/**
 * Pure Same-Origin REST client using HttpOnly cookie sessions.
 * Never embeds or sends secret admin/device keys from browser JavaScript.
 */
export function createApiClient(baseUrl = '', fetchImpl = (...args) => globalThis.fetch(...args), timeoutOverrides = {}) {
  const timeouts = {
    default: timeoutOverrides.default ?? API_TIMEOUTS_MS.default,
    ai: timeoutOverrides.ai ?? API_TIMEOUTS_MS.ai,
    localSpeech: timeoutOverrides.localSpeech ?? API_TIMEOUTS_MS.localSpeech,
    stationSpeech: timeoutOverrides.stationSpeech ?? API_TIMEOUTS_MS.stationSpeech,
    cloudSpeech: timeoutOverrides.cloudSpeech ?? API_TIMEOUTS_MS.cloudSpeech,
  };

  async function executeWithTimeout(path, init, { timeoutMs, readBody, timeoutMessage, networkMessage }) {
    const callerSignal = init.signal ?? null;
    if (callerSignal?.aborted) {
      throw createAbortError();
    }

    let timeoutId = null;
    let timedOut = false;
    let callerAborted = false;
    let onCallerAbort = null;
    let rejectAbort = null;

    const AbortCtrl = typeof globalThis.AbortController === 'function' ? globalThis.AbortController : null;
    const controller = AbortCtrl ? new AbortCtrl() : null;
    const abortGuard = new Promise((_resolve, reject) => {
      rejectAbort = reject;
    });
    // Prevent unhandled rejection if abortGuard fires right as fetch/readBody rejects first.
    abortGuard.catch(() => {});

    const triggerAbort = (isTimeout) => {
      if (isTimeout) {
        if (callerAborted) return;
        timedOut = true;
      } else {
        callerAborted = true;
      }
      try { controller?.abort(); } catch {}
      rejectAbort?.(isTimeout ? new ApiError(504, timeoutMessage) : createAbortError());
    };

    if (callerSignal) {
      onCallerAbort = () => triggerAbort(false);
      callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }
    if (timeoutMs > 0) {
      timeoutId = setTimeout(() => triggerAbort(true), timeoutMs);
    }

    const effectiveSignal = controller ? controller.signal : callerSignal ?? undefined;
    try {
      let response;
      try {
        response = await Promise.race([
          fetchImpl(`${baseUrl}${path}`, {
            ...init,
            signal: effectiveSignal,
            credentials: 'same-origin',
            cache: 'no-store',
          }),
          abortGuard,
        ]);
      } catch (err) {
        if (callerAborted || callerSignal?.aborted || err?.name === 'AbortError') {
          throw createAbortError();
        }
        if (timedOut) {
          throw new ApiError(504, timeoutMessage);
        }
        if (err instanceof ApiError) throw err;
        throw new ApiError(0, networkMessage);
      }

      if (callerAborted || callerSignal?.aborted) {
        throw createAbortError();
      }
      if (timedOut) {
        throw new ApiError(504, timeoutMessage);
      }

      try {
        return await Promise.race([readBody(response), abortGuard]);
      } catch (err) {
        if (callerAborted || callerSignal?.aborted || err?.name === 'AbortError') {
          throw createAbortError();
        }
        if (timedOut) {
          throw new ApiError(504, timeoutMessage);
        }
        if (err instanceof ApiError) throw err;
        throw new ApiError(0, networkMessage);
      }
    } finally {
      if (timeoutId !== null) clearTimeout(timeoutId);
      if (onCallerAbort && callerSignal) {
        callerSignal.removeEventListener('abort', onCallerAbort);
      }
    }
  }

  async function request(path, init = {}, timeoutMs = timeouts.default) {
    const headers = new Headers(init.headers);
    if (init.body !== undefined && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }

    return executeWithTimeout(
      path,
      { ...init, headers },
      {
        timeoutMs,
        timeoutMessage: 'انتهت مهلة الاتصال بالخادم المحلي. يرجى المحاولة مجددًا.',
        networkMessage: 'تعذر الاتصال بالخادم المحلي. تحقق من تشغيل MediCareAI.Api.',
        readBody: async (response) => {
          if (response.status === 204) {
            return undefined;
          }
          const text = await response.text();
          let parsed;
          if (text) {
            try {
              parsed = JSON.parse(text);
            } catch {
              parsed = undefined;
            }
          }
          if (!response.ok) {
            throw new ApiError(response.status, extractErrorMessage(response.status, parsed), parsed);
          }
          return parsed;
        },
      },
    );
  }

  async function requestSpeechBinary(path, body, signal, { timeoutMs, errorMessage, timeoutMessage }) {
    return executeWithTimeout(
      path,
      {
        method: 'POST',
        signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
      {
        timeoutMs,
        timeoutMessage,
        networkMessage: errorMessage,
        readBody: async (response) => {
          if (!response.ok) {
            throw new ApiError(response.status, errorMessage);
          }
          return response.arrayBuffer();
        },
      },
    );
  }

  return {
    getHealth: () => request('/health'),
    getCapabilities: () => request('/api/v1/capabilities'),
    getCurrentAuth: async () => {
      try {
        return await request('/api/v1/auth/me');
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) return null;
        throw err;
      }
    },
    login: (username, password) =>
      request('/api/v1/auth/login', {
        method: 'POST',
        body: JSON.stringify({ username, password }),
      }),
    logout: () =>
      request('/api/v1/auth/logout', {
        method: 'POST',
      }),
    listDevices: () => request('/api/v1/devices'),
    registerDevice: (deviceId) =>
      request('/api/v1/devices', {
        method: 'POST',
        body: JSON.stringify({ deviceId }),
      }),
    revokeDevice: (deviceId) =>
      request(`/api/v1/devices/${encodeURIComponent(deviceId)}/revoke`, {
        method: 'POST',
      }),
    getLatestReading: async (deviceId) => {
      try {
        return await request(`/api/v1/simulation/readings/${encodeURIComponent(deviceId)}/latest`);
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) return null;
        throw err;
      }
    },
    getReadingHistory: (deviceId, limit = 50) =>
      request(`/api/v1/simulation/readings/${encodeURIComponent(deviceId)}/history?limit=${limit}`),
    listSessions: (deviceId) => {
      const query = deviceId ? `?deviceId=${encodeURIComponent(deviceId)}` : '';
      return request(`/api/v1/simulation/sessions${query}`);
    },
    getSessionDetails: (sessionId) =>
      request(`/api/v1/simulation/sessions/${encodeURIComponent(sessionId)}`),
    getSessionSnapshot: (sessionId) =>
      request(`/api/v1/simulation/sessions/${encodeURIComponent(sessionId)}/snapshot`),
    getLatestConfirmedExam: (deviceId = null) => {
      const qs = deviceId ? `?deviceId=${encodeURIComponent(deviceId)}` : '';
      return request(`/api/v1/health-records/latest-confirmed${qs}`);
    },
    listPersonalExams: ({ deviceId, status, examType, from, to, q, page = 1, pageSize = 15 } = {}) => {
      const params = new URLSearchParams();
      if (deviceId) params.set('deviceId', deviceId);
      if (status && status !== 'all') params.set('status', status);
      if (examType && examType !== 'all') params.set('examType', examType);
      if (from) params.set('from', from);
      if (to) params.set('to', to);
      if (q && q.trim()) params.set('q', q.trim());
      params.set('page', String(page));
      params.set('pageSize', String(pageSize));
      return request(`/api/v1/health-records/exams?${params.toString()}`);
    },
    getPersonalExamDetail: (sessionId) =>
      request(`/api/v1/health-records/exams/${encodeURIComponent(sessionId)}`),
    getExamReport: (sessionId, { includeSummary = false, includeProfile = false } = {}) => {
      const params = new URLSearchParams();
      params.set('includeSummary', includeSummary ? 'true' : 'false');
      params.set('includeProfile', includeProfile ? 'true' : 'false');
      return request(`/api/v1/health-records/exams/${encodeURIComponent(sessionId)}/report?${params.toString()}`);
    },
    getHealthAnalytics: ({ range = '30d', deviceId = null, examType = 'all' } = {}) => {
      const params = new URLSearchParams();
      params.set('range', range);
      if (deviceId) params.set('deviceId', deviceId);
      if (examType && examType !== 'all') params.set('examType', examType);
      return request(`/api/v1/health-records/analytics?${params.toString()}`);
    },
    getHealthProfile: () => request('/api/v1/health-profile'),
    saveHealthProfile: (payload) =>
      request('/api/v1/health-profile', {
        method: 'PUT',
        body: JSON.stringify(payload),
      }),
    deleteHealthProfile: () =>
      request('/api/v1/health-profile', {
        method: 'DELETE',
      }),
    listReminders: ({ status = 'all', includeCompleted = true } = {}) => {
      const params = new URLSearchParams();
      if (status && status !== 'all') params.set('status', status);
      params.set('includeCompleted', includeCompleted ? 'true' : 'false');
      return request(`/api/v1/reminders?${params.toString()}`);
    },
    getDueReminders: (unannouncedOnly = false) =>
      request(`/api/v1/reminders/due?unannouncedOnly=${unannouncedOnly ? 'true' : 'false'}`),
    claimDueReminders: (reminderIds = null) =>
      request('/api/v1/reminders/due/claim', {
        method: 'POST',
        body: JSON.stringify(reminderIds ? { reminderIds } : {}),
      }),
    reserveDueReminders: (reminderIds = null, reservationSeconds = 45) =>
      request('/api/v1/reminders/due/reserve', {
        method: 'POST',
        body: JSON.stringify({
          ...(reminderIds ? { reminderIds } : {}),
          reservationSeconds,
        }),
      }),
    ackReminderDelivery: (reservationToken, reminderIds = null) =>
      request('/api/v1/reminders/due/ack', {
        method: 'POST',
        body: JSON.stringify({
          reservationToken,
          ...(reminderIds ? { reminderIds } : {}),
        }),
      }),
    releaseReminderReservation: (reservationToken, reminderIds = null) =>
      request('/api/v1/reminders/due/release', {
        method: 'POST',
        body: JSON.stringify({
          reservationToken,
          ...(reminderIds ? { reminderIds } : {}),
        }),
      }),
    getSessionCapacity: () => request('/api/v1/health-records/capacity'),
    createReminder: (payload) =>
      request('/api/v1/reminders', {
        method: 'POST',
        body: JSON.stringify(payload),
      }),
    updateReminder: (id, payload) =>
      request(`/api/v1/reminders/${encodeURIComponent(id)}`, {
        method: 'PUT',
        body: JSON.stringify(payload),
      }),
    completeReminder: (id) =>
      request(`/api/v1/reminders/${encodeURIComponent(id)}/complete`, {
        method: 'POST',
      }),
    snoozeReminder: (id, minutes = 15) =>
      request(`/api/v1/reminders/${encodeURIComponent(id)}/snooze`, {
        method: 'POST',
        body: JSON.stringify({ minutes }),
      }),
    dismissReminder: (id) =>
      request(`/api/v1/reminders/${encodeURIComponent(id)}/dismiss`, {
        method: 'POST',
      }),
    setReminderEnabled: (id, enabled) =>
      request(`/api/v1/reminders/${encodeURIComponent(id)}/enabled`, {
        method: 'POST',
        body: JSON.stringify({ enabled: Boolean(enabled) }),
      }),
    deleteReminder: (id) =>
      request(`/api/v1/reminders/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      }),
    getPersonalFollowUp: (deviceId = null) => {
      const qs = deviceId ? `?deviceId=${encodeURIComponent(deviceId)}` : '';
      return request(`/api/v1/health-followup${qs}`);
    },
    recordSymptomCheckIn: (payload) =>
      request('/api/v1/health-followup/check-in', {
        method: 'POST',
        body: JSON.stringify(payload),
      }),
    getSpeechStatus: () =>
      request('/api/v1/assistant/speech-status'),
    synthesizeLocalSpeech: (text, language = 'ar', signal) =>
      requestSpeechBinary(
        '/api/v1/assistant/local-speech',
        { text, language },
        signal,
        {
          timeoutMs: timeouts.localSpeech,
          errorMessage: 'تعذر تشغيل الصوت المحلي.',
          timeoutMessage: 'انتهت مهلة توليد الصوت المحلي. يرجى المحاولة مجددًا.',
        },
      ),
    startSession: (deviceId, scope = 'full') =>
      request('/api/v1/simulation/sessions', {
        method: 'POST',
        body: JSON.stringify({ deviceId, scope }),
      }),
    finishSession: (sessionId) =>
      request(`/api/v1/simulation/sessions/${encodeURIComponent(sessionId)}/finish`, {
        method: 'POST',
      }),
    cancelSession: (sessionId) =>
      request(`/api/v1/simulation/sessions/${encodeURIComponent(sessionId)}/cancel`, {
        method: 'POST',
      }),
    getAssistantMessages: (sessionId, channel = 'text') => {
      const query = channel && channel !== 'text' ? `?channel=${encodeURIComponent(channel)}` : '';
      return request(`/api/v1/assistant/sessions/${encodeURIComponent(sessionId)}/messages${query}`);
    },
    synthesizeSpeech: (text, signal) =>
      requestSpeechBinary(
        '/api/v1/assistant/speech',
        { text, externalSpeechConsent: true },
        signal,
        {
          timeoutMs: timeouts.cloudSpeech,
          errorMessage: 'تعذر تشغيل الصوت السحابي.',
          timeoutMessage: 'انتهت مهلة توليد الصوت السحابي. يرجى المحاولة مجددًا.',
        },
      ),
    sendVoiceConversation: (payload, signal) =>
      request(
        '/api/v1/assistant/voice',
        {
          method: 'POST',
          body: JSON.stringify(payload),
          signal,
        },
        timeouts.ai,
      ),
    sendAssistantChat: (payload) =>
      request(
        '/api/v1/assistant/chat',
        {
          method: 'POST',
          body: JSON.stringify(payload),
        },
        timeouts.ai,
      ),
    getPreferences: () => request('/api/v1/preferences'),
    updatePreferences: (payload) =>
      request('/api/v1/preferences', {
        method: 'PUT',
        body: JSON.stringify(payload),
      }),
    listConversationSummaries: (q = '', limit = 50) => {
      const params = new URLSearchParams({ limit: String(limit) });
      if (q && q.trim()) params.set('q', q.trim());
      return request(`/api/v1/conversations/summaries?${params.toString()}`);
    },
    getConversationSummary: (id) =>
      request(`/api/v1/conversations/summaries/${encodeURIComponent(id)}`),
    deleteConversationSummary: (id) =>
      request(`/api/v1/conversations/summaries/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      }),
    finalizeConversationSummary: (id) =>
      request(`/api/v1/conversations/summaries/${encodeURIComponent(id)}/finalize`, {
        method: 'POST',
      }),
    linkExamToConversationSummary: (id, sessionId) =>
      request(`/api/v1/conversations/summaries/${encodeURIComponent(id)}/link-exam`, {
        method: 'POST',
        body: JSON.stringify({ sessionId }),
      }),
    listStations: () => request('/api/v1/stations'),
    bindStation: (stationId = 'station-01', payload = {}) =>
      request(`/api/v1/stations/${encodeURIComponent(stationId)}/bind`, {
        method: 'POST',
        body: JSON.stringify(payload),
      }),
    unbindStation: (stationId = 'station-01') =>
      request(`/api/v1/stations/${encodeURIComponent(stationId)}/unbind`, {
        method: 'POST',
      }),
    setStationAudioOwner: (stationId = 'station-01', audioOwnerPreference = 'auto') =>
      request(`/api/v1/stations/${encodeURIComponent(stationId)}/audio-owner`, {
        method: 'PATCH',
        body: JSON.stringify({ audioOwnerPreference }),
      }),
    speakOnStation: (stationId = 'station-01', payload = {}, signal = undefined) =>
      request(
        `/api/v1/stations/${encodeURIComponent(stationId)}/speak`,
        {
          method: 'POST',
          body: JSON.stringify(payload),
          signal,
        },
        timeouts.stationSpeech,
      ),
    sendStationVoiceTurn: (stationId = 'station-01', payload = {}, signal = undefined) =>
      request(
        `/api/v1/stations/${encodeURIComponent(stationId)}/voice-turn`,
        {
          method: 'POST',
          body: JSON.stringify(payload),
          signal,
        },
        timeouts.stationSpeech,
      ),
  };
}
