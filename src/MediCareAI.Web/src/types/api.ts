export interface HealthResponse {
  status: string;
  mode: string;
  version: string;
  networkMode?: string;
}

export interface CapabilitiesResponse {
  mode: string;
  networkMode?: string;
  httpsRequired?: boolean;
  webAuth?: boolean;
  realPatientData: boolean;
  mqtt: boolean;
  mqttTls?: boolean;
  mqttMode: string;
  persistence: boolean;
  deviceAuthentication: boolean;
  examSessions: boolean;
  realtime: boolean;
  ai: boolean;
  aiMode: string;
  voice: boolean;
  voiceMode?: string;
  measurements: string[];
}

export type AppRole = 'admin' | 'user';

export interface AuthSessionInfo {
  authenticated: boolean;
  username: string;
  role: AppRole;
  authMethod: 'cookie' | 'admin-key';
  expiresAtUtc?: string | null;
}

export interface DeviceInfo {
  deviceId: string;
  active: boolean;
}

export interface DeviceRegistrationResponse {
  deviceId: string;
  deviceKey: string;
}

export interface Reading {
  id: string;
  deviceId: string;
  receivedAtUtc: string;
  temperatureC: number | null;
  heartRateBpm: number | null;
  spo2Percent: number | null;
  objectDetected: boolean | null;
  source: string;
  sessionId: string | null;
}

export type SessionStatus = 'active' | 'completed' | 'cancelled';

export interface ExamSession {
  id: string;
  deviceId: string;
  status: SessionStatus;
  startedAtUtc: string;
  endedAtUtc: string | null;
  source: string;
}

export interface ExamDetails {
  session: ExamSession;
  readings: Reading[];
}

export interface AssistantMessageRecord {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  provider: string;
  createdAtUtc: string;
}

export interface AssistantHistoryResponse {
  sessionId: string;
  deviceId: string;
  messages: AssistantMessageRecord[];
}

export type ReadingReliability = 'none' | 'unreliable' | 'partial' | 'simulation_ok';

export interface SessionContextSummary {
  sessionStatus: string;
  readingCount: number;
  latestReadingId: string | null;
  latestReadingAtUtc: string | null;
  reliability: ReadingReliability;
  isStale: boolean;
  missingFields: string[];
  unreliableFields: string[];
}

export interface AssistantChatRequest {
  sessionId: string;
  message: string;
  deviceId?: string;
}

export interface AssistantChatResponse {
  replyId: string;
  sessionId: string;
  deviceId: string;
  language: string;
  reply: string;
  provider: string;
  providerStatus: string;
  simulation: boolean;
  createdAtUtc: string;
  contextSummary: SessionContextSummary;
  safetyFlags: string[];
  persisted: boolean;
}

export interface ChatUiMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  provider: string;
  createdAtUtc: string;
  persisted: boolean;
  isEmergency: boolean;
  safetyFlags?: string[];
  providerStatus?: string;
}

export type RealtimeStatus = 'connecting' | 'connected' | 'reconnecting' | 'disconnected';
