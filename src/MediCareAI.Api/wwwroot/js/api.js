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

/**
 * Pure Same-Origin REST client using HttpOnly cookie sessions.
 * Never embeds or sends secret admin/device keys from browser JavaScript.
 */
export function createApiClient(baseUrl = '', fetchImpl = (...args) => globalThis.fetch(...args)) {
  async function request(path, init = {}, timeoutMs = 25000) {
    const headers = new Headers(init.headers);
    if (init.body !== undefined && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }

    let timeoutId = null;
    let timedOut = false;
    let combinedSignal = init.signal;
    let onCallerAbort = null;
    const AbortCtrl = typeof globalThis.AbortController === 'function' ? globalThis.AbortController : null;
    if (AbortCtrl && timeoutMs > 0) {
      const controller = new AbortCtrl();
      if (init.signal) {
        if (init.signal.aborted) {
          controller.abort(init.signal.reason);
        } else {
          onCallerAbort = () => controller.abort(init.signal.reason);
          init.signal.addEventListener('abort', onCallerAbort, { once: true });
        }
      }
      timeoutId = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);
      combinedSignal = controller.signal;
    }

    let response;
    try {
      response = await fetchImpl(`${baseUrl}${path}`, {
        ...init,
        signal: combinedSignal,
        headers,
        credentials: 'same-origin',
        cache: 'no-store',
      });
    } catch {
      if (timedOut) {
        throw new ApiError(504, 'انتهت مهلة الاتصال بالخادم المحلي. يرجى المحاولة مجددًا.');
      }
      throw new ApiError(0, 'تعذر الاتصال بالخادم المحلي. تحقق من تشغيل MediCareAI.Api.');
    } finally {
      if (timeoutId !== null) clearTimeout(timeoutId);
      if (onCallerAbort && init.signal) init.signal.removeEventListener('abort', onCallerAbort);
    }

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
    getSpeechStatus: () =>
      request('/api/v1/assistant/speech-status'),
    synthesizeLocalSpeech: async (text, language = 'ar', signal) => {
      const response = await fetchImpl(`${baseUrl}/api/v1/assistant/local-speech`, {
        method: 'POST', credentials: 'same-origin', cache: 'no-store', signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, language }),
      });
      if (!response.ok) throw new ApiError(response.status, 'تعذر تشغيل الصوت المحلي.');
      return response.arrayBuffer();
    },
    startSession: (deviceId) =>
      request('/api/v1/simulation/sessions', {
        method: 'POST',
        body: JSON.stringify({ deviceId }),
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
    synthesizeSpeech: async (text, signal) => {
      const response = await fetchImpl(`${baseUrl}/api/v1/assistant/speech`, {
        method: 'POST', credentials: 'same-origin', cache: 'no-store', signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, externalSpeechConsent: true }),
      });
      if (!response.ok) throw new ApiError(response.status, 'تعذر تشغيل الصوت السحابي.');
      return response.arrayBuffer();
    },
    sendVoiceConversation: (payload, signal) =>
      request('/api/v1/assistant/voice', {
        method: 'POST',
        body: JSON.stringify(payload),
        signal,
      }),
    sendAssistantChat: (payload) =>
      request('/api/v1/assistant/chat', {
        method: 'POST',
        body: JSON.stringify(payload),
      }),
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
  };
}
