export const DEFAULT_DEVICE_ONLINE_WINDOW_MS = 60 * 1000;

export function sortDevices(list) {
  return [...list].sort((a, b) => a.deviceId.localeCompare(b.deviceId));
}

export function evaluateDeviceConnectionStatus(
  device,
  nowMs = Date.now(),
  onlineWindowMs = DEFAULT_DEVICE_ONLINE_WINDOW_MS,
) {
  if (!device?.lastSeenUtc) return 'never_seen';
  if (!device.active) return 'offline';
  const seenMs = Date.parse(device.lastSeenUtc);
  if (Number.isNaN(seenMs)) return device.connectionStatus ?? 'offline';
  return nowMs - seenMs <= onlineWindowMs ? 'online' : 'offline';
}

/**
 * Monotonically merges an incoming DeviceInfo with existing client state so
 * late REST responses or out-of-order SignalR frames can never regress lastSeenUtc.
 */
export function mergeDevice(
  existing,
  incoming,
  nowMs = Date.now(),
  onlineWindowMs = DEFAULT_DEVICE_ONLINE_WINDOW_MS,
) {
  if (!existing) {
    return {
      ...incoming,
      lastSeenUtc: incoming.lastSeenUtc ?? null,
      connectionStatus:
        incoming.connectionStatus ??
        evaluateDeviceConnectionStatus(incoming, nowMs, onlineWindowMs),
    };
  }

  const existingMs = existing.lastSeenUtc ? Date.parse(existing.lastSeenUtc) : Number.NaN;
  const incomingMs = incoming.lastSeenUtc ? Date.parse(incoming.lastSeenUtc) : Number.NaN;
  const existingIsNewer =
    !Number.isNaN(existingMs) && (Number.isNaN(incomingMs) || existingMs > incomingMs);

  const effectiveLastSeenUtc = existingIsNewer
    ? existing.lastSeenUtc
    : (incoming.lastSeenUtc ?? null);

  // Device revocation is irreversible: stale REST/SignalR payloads cannot re-activate a revoked device.
  const effectiveActive = existing.active === false ? false : Boolean(incoming.active);

  let connectionStatus;
  if (!effectiveActive) {
    connectionStatus = effectiveLastSeenUtc ? 'offline' : 'never_seen';
  } else if (existingIsNewer) {
    connectionStatus = evaluateDeviceConnectionStatus(
      { ...incoming, active: effectiveActive, lastSeenUtc: effectiveLastSeenUtc },
      nowMs,
      onlineWindowMs,
    );
  } else {
    connectionStatus =
      incoming.connectionStatus ??
      evaluateDeviceConnectionStatus(
        { ...incoming, active: effectiveActive, lastSeenUtc: effectiveLastSeenUtc },
        nowMs,
        onlineWindowMs,
      );
  }

  return {
    ...existing,
    ...incoming,
    active: effectiveActive,
    lastSeenUtc: effectiveLastSeenUtc,
    connectionStatus,
    scaleConnected: incoming.scaleConnected !== undefined ? incoming.scaleConnected : (existing.scaleConnected ?? null),
    scaleState: incoming.scaleState !== undefined ? incoming.scaleState : (incoming.diagnostics?.scaleState ?? existing.scaleState ?? existing.diagnostics?.scaleState ?? null),
    scaleProtocol: incoming.scaleProtocol !== undefined ? incoming.scaleProtocol : (existing.scaleProtocol ?? null),
    scaleCapabilities: incoming.scaleCapabilities !== undefined ? incoming.scaleCapabilities : (existing.scaleCapabilities ?? null),
    diagnostics: incoming.diagnostics !== undefined ? incoming.diagnostics : (existing.diagnostics ?? null),
  };
}

export function upsertDevice(
  list,
  device,
  nowMs = Date.now(),
  onlineWindowMs = DEFAULT_DEVICE_ONLINE_WINDOW_MS,
) {
  const existing = list.find((d) => d.deviceId === device.deviceId) ?? null;
  const merged = mergeDevice(existing, device, nowMs, onlineWindowMs);
  const next = existing
    ? list.map((d) => (d.deviceId === device.deviceId ? merged : d))
    : [...list, merged];
  return sortDevices(next);
}

export function mergeDeviceLists(
  existingList,
  incomingList,
  nowMs = Date.now(),
  onlineWindowMs = DEFAULT_DEVICE_ONLINE_WINDOW_MS,
) {
  const byId = new Map(existingList.map((d) => [d.deviceId, d]));
  const merged = incomingList.map((inc) =>
    mergeDevice(byId.get(inc.deviceId) ?? null, inc, nowMs, onlineWindowMs),
  );
  return sortDevices(merged);
}

export function refreshDeviceConnectivity(
  list,
  nowMs = Date.now(),
  onlineWindowMs = DEFAULT_DEVICE_ONLINE_WINDOW_MS,
) {
  let changed = false;
  const devices = list.map((device) => {
    const nextStatus = evaluateDeviceConnectionStatus(device, nowMs, onlineWindowMs);
    if (nextStatus !== device.connectionStatus) {
      changed = true;
      return { ...device, connectionStatus: nextStatus };
    }
    return device;
  });
  return { changed, devices };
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

/** Merge REST and SignalR without losing newer readings or mixing device/session IDs. */
export function mergeReadings(deviceId, sessionId, ...lists) {
  if (!deviceId) return [];
  const byId = new Map();
  for (const list of lists) {
    for (const reading of list) {
      if (reading.deviceId !== deviceId) continue;
      if (sessionId && reading.sessionId !== sessionId) continue;
      if (!byId.has(reading.id)) byId.set(reading.id, reading);
    }
  }
  // Newest server receipt time last. Missing/invalid timestamps sort first.
  const time = (r) => {
    const value = Date.parse(r.receivedAtUtc);
    return Number.isFinite(value) ? value : -Infinity;
  };
  return [...byId.values()].sort((a, b) => {
    const at = time(a), bt = time(b);
    return at === bt ? 0 : at < bt ? -1 : 1;
  });
}

export function applyDeviceReading(selectedDeviceId, history, reading) {
  if (!selectedDeviceId || reading.deviceId !== selectedDeviceId) return history;
  if (history.some((r) => r.id === reading.id)) return history;
  return mergeReadings(selectedDeviceId, null, [...history].reverse(), [reading])
    .reverse().slice(0, 100);
}

export function applySessionReading(selectedDeviceId, selectedSessionId, sessionDetails, reading) {
  if (!selectedDeviceId || reading.deviceId !== selectedDeviceId) return sessionDetails;
  if (!reading.sessionId || reading.sessionId !== selectedSessionId) return sessionDetails;
  if (!sessionDetails || sessionDetails.session.id !== reading.sessionId) return sessionDetails;
  if (sessionDetails.readings.some((r) => r.id === reading.id)) return sessionDetails;
  return {
    ...sessionDetails,
    readings: mergeReadings(selectedDeviceId, selectedSessionId, sessionDetails.readings, [reading]),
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
