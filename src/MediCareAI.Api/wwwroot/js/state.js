export function sortDevices(list) {
  return [...list].sort((a, b) => a.deviceId.localeCompare(b.deviceId));
}

export function upsertDevice(list, device) {
  const exists = list.some((d) => d.deviceId === device.deviceId);
  const next = exists
    ? list.map((d) => (d.deviceId === device.deviceId ? device : d))
    : [...list, device];
  return sortDevices(next);
}

export function upsertSession(list, session) {
  const exists = list.some((s) => s.id === session.id);
  const next = exists
    ? list.map((s) => (s.id === session.id ? session : s))
    : [session, ...list];
  return next.sort(
    (a, b) => new Date(b.startedAtUtc).getTime() - new Date(a.startedAtUtc).getTime(),
  );
}

/**
 * Device-scoped reading append so readings from different devices never mix.
 */
export function applyDeviceReading(selectedDeviceId, history, reading) {
  if (!selectedDeviceId || reading.deviceId !== selectedDeviceId) return history;
  if (history.some((r) => r.id === reading.id)) return history;
  return [reading, ...history].slice(0, 100);
}

export function applySessionReading(selectedDeviceId, selectedSessionId, sessionDetails, reading) {
  if (!selectedDeviceId || reading.deviceId !== selectedDeviceId) return sessionDetails;
  if (!reading.sessionId || reading.sessionId !== selectedSessionId) return sessionDetails;
  if (!sessionDetails || sessionDetails.session.id !== reading.sessionId) return sessionDetails;
  if (sessionDetails.readings.some((r) => r.id === reading.id)) return sessionDetails;
  return {
    ...sessionDetails,
    readings: [...sessionDetails.readings, reading],
  };
}

export function toPersistedChatMessage(record) {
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

export function createTransientEmergencyMessages(userMessage, response) {
  const isEmergency =
    (response.safetyFlags ?? []).includes('emergency_escalation') ||
    response.providerStatus === 'emergency_override';
  return [
    {
      id: `transient-user-${response.replyId}`,
      role: 'user',
      content: userMessage,
      provider: response.provider,
      createdAtUtc: response.createdAtUtc,
      persisted: false,
      isEmergency: false,
    },
    {
      id: response.replyId,
      role: 'assistant',
      content: response.reply,
      provider: response.provider,
      createdAtUtc: response.createdAtUtc,
      persisted: false,
      isEmergency,
      safetyFlags: response.safetyFlags,
      providerStatus: response.providerStatus,
    },
  ];
}

export function getCombinedSessionMessages(sessionId, persistedBySession, transientBySession) {
  if (!sessionId) return [];
  return [...(persistedBySession[sessionId] ?? []), ...(transientBySession[sessionId] ?? [])];
}

export function countPersistedUserTurns(messages) {
  return messages.filter((m) => m.role === 'user' && m.persisted).length;
}
