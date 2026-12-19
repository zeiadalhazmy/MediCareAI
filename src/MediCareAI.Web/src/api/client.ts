import type {
  AssistantChatRequest,
  AssistantChatResponse,
  AssistantHistoryResponse,
  AuthSessionInfo,
  CapabilitiesResponse,
  DeviceInfo,
  DeviceRegistrationResponse,
  ExamDetails,
  ExamSession,
  HealthResponse,
  Reading,
} from '../types/api';

export interface ApiErrorPayload {
  error?: string;
  title?: string;
  errors?: Record<string, string[]>;
  provider?: string;
  providerStatus?: string;
  simulation?: boolean;
  localDataAvailable?: boolean;
}

export class ApiError extends Error {
  readonly status: number;
  readonly payload?: ApiErrorPayload;

  constructor(status: number, message: string, payload?: ApiErrorPayload) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.payload = payload;
  }
}

export interface MediCareApiClient {
  getHealth(): Promise<HealthResponse>;
  getCapabilities(): Promise<CapabilitiesResponse>;
  getCurrentAuth(): Promise<AuthSessionInfo | null>;
  login(username: string, password: string): Promise<AuthSessionInfo>;
  logout(): Promise<void>;
  listDevices(): Promise<DeviceInfo[]>;
  registerDevice(deviceId: string): Promise<DeviceRegistrationResponse>;
  revokeDevice(deviceId: string): Promise<void>;
  getLatestReading(deviceId: string): Promise<Reading | null>;
  getReadingHistory(deviceId: string, limit?: number): Promise<Reading[]>;
  listSessions(deviceId?: string): Promise<ExamSession[]>;
  getSessionDetails(sessionId: string): Promise<ExamDetails>;
  startSession(deviceId: string): Promise<ExamSession>;
  finishSession(sessionId: string): Promise<ExamSession>;
  cancelSession(sessionId: string): Promise<ExamSession>;
  getAssistantMessages(sessionId: string): Promise<AssistantHistoryResponse>;
  sendAssistantChat(request: AssistantChatRequest): Promise<AssistantChatResponse>;
}

function extractErrorMessage(status: number, payload?: ApiErrorPayload): string {
  if (payload?.error) return payload.error;
  if (payload?.errors) {
    const first = Object.values(payload.errors).flat()[0];
    if (first) return first;
  }
  if (payload?.title) return payload.title;
  if (status === 401) {
    return 'يلزم تسجيل الدخول أو التحقق من المصادقة (401).';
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

export function createApiClient(baseUrl = ''): MediCareApiClient {
  async function request<T>(path: string, init?: RequestInit): Promise<T> {
    const headers = new Headers(init?.headers);
    if (init?.body !== undefined && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }

    let response: Response;
    try {
      response = await fetch(`${baseUrl}${path}`, {
        ...init,
        headers,
        credentials: 'same-origin',
        cache: 'no-store',
      });
    } catch {
      throw new ApiError(0, 'تعذر الاتصال بالخادم المحلي. تحقق من تشغيل MediCareAI.Api.');
    }

    if (response.status === 204) {
      return undefined as T;
    }

    const text = await response.text();
    let parsed: unknown;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = undefined;
      }
    }

    if (!response.ok) {
      const payload = parsed as ApiErrorPayload | undefined;
      throw new ApiError(response.status, extractErrorMessage(response.status, payload), payload);
    }

    return parsed as T;
  }

  return {
    getHealth: () => request<HealthResponse>('/health'),
    getCapabilities: () => request<CapabilitiesResponse>('/api/v1/capabilities'),
    getCurrentAuth: async () => {
      try {
        return await request<AuthSessionInfo>('/api/v1/auth/me');
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) return null;
        throw err;
      }
    },
    login: (username, password) =>
      request<AuthSessionInfo>('/api/v1/auth/login', {
        method: 'POST',
        body: JSON.stringify({ username, password }),
      }),
    logout: () =>
      request<void>('/api/v1/auth/logout', {
        method: 'POST',
      }),
    listDevices: () => request<DeviceInfo[]>('/api/v1/devices'),
    registerDevice: (deviceId) =>
      request<DeviceRegistrationResponse>('/api/v1/devices', {
        method: 'POST',
        body: JSON.stringify({ deviceId }),
      }),
    revokeDevice: (deviceId) =>
      request<void>(`/api/v1/devices/${encodeURIComponent(deviceId)}/revoke`, {
        method: 'POST',
      }),
    getLatestReading: async (deviceId) => {
      try {
        return await request<Reading>(
          `/api/v1/simulation/readings/${encodeURIComponent(deviceId)}/latest`,
        );
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) return null;
        throw err;
      }
    },
    getReadingHistory: (deviceId, limit = 20) =>
      request<Reading[]>(
        `/api/v1/simulation/readings/${encodeURIComponent(deviceId)}/history?limit=${limit}`,
      ),
    listSessions: (deviceId) => {
      const query = deviceId ? `?deviceId=${encodeURIComponent(deviceId)}` : '';
      return request<ExamSession[]>(`/api/v1/simulation/sessions${query}`);
    },
    getSessionDetails: (sessionId) =>
      request<ExamDetails>(`/api/v1/simulation/sessions/${encodeURIComponent(sessionId)}`),
    startSession: (deviceId) =>
      request<ExamSession>('/api/v1/simulation/sessions', {
        method: 'POST',
        body: JSON.stringify({ deviceId }),
      }),
    finishSession: (sessionId) =>
      request<ExamSession>(`/api/v1/simulation/sessions/${encodeURIComponent(sessionId)}/finish`, {
        method: 'POST',
      }),
    cancelSession: (sessionId) =>
      request<ExamSession>(`/api/v1/simulation/sessions/${encodeURIComponent(sessionId)}/cancel`, {
        method: 'POST',
      }),
    getAssistantMessages: (sessionId) =>
      request<AssistantHistoryResponse>(
        `/api/v1/assistant/sessions/${encodeURIComponent(sessionId)}/messages`,
      ),
    sendAssistantChat: (payload) =>
      request<AssistantChatResponse>('/api/v1/assistant/chat', {
        method: 'POST',
        body: JSON.stringify(payload),
      }),
  };
}
