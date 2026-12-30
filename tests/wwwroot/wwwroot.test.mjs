import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ApiError, createApiClient } from '../../src/MediCareAI.Api/wwwroot/js/api.js';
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
} from '../../src/MediCareAI.Api/wwwroot/js/format.js';
import { createSimulationHubClient } from '../../src/MediCareAI.Api/wwwroot/js/realtime.js';
import { assessReading } from '../../src/MediCareAI.Api/wwwroot/js/reliability.js';
import {
  applyDeviceReading,
  applySessionReading,
  countPersistedUserTurns,
  createTransientEmergencyMessages,
  evaluateDeviceConnectionStatus,
  getCombinedSessionMessages,
  mergeDeviceLists,
  mergeReadings,
  refreshDeviceConnectivity,
  toPersistedChatMessage,
  upsertDevice,
  upsertSession,
} from '../../src/MediCareAI.Api/wwwroot/js/state.js';
import { createBrowserVoiceAdapter, mapSttError, selectPreferredVoice } from '../../src/MediCareAI.Api/wwwroot/js/voice.js';
import { detectSpokenLang, formatTextForSpeech, splitSpeechChunks } from '../../src/MediCareAI.Api/wwwroot/js/speechFormat.js';
import { createGuidedExamController } from '../../src/MediCareAI.Api/wwwroot/js/guidedExam.js';
import { createExamGuidanceController } from '../../src/MediCareAI.Api/wwwroot/js/examGuidance.js';
import { createConfirmationGuard, detectOfferedExamScope, hasEmergencySymptoms, parseVoiceCommand } from '../../src/MediCareAI.Api/wwwroot/js/voiceCommands.js';
import { buildAuthoritativeResultNarration } from '../../src/MediCareAI.Api/wwwroot/js/examNarration.js';
import { renderHealthReportDocument } from '../../src/MediCareAI.Api/wwwroot/js/healthReport.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WWWROOT = path.resolve(__dirname, '../../src/MediCareAI.Api/wwwroot');

test('static security: index.html is Arabic RTL, offline (no CDN), and CSP-safe (no inline scripts)', () => {
  const html = fs.readFileSync(path.join(WWWROOT, 'index.html'), 'utf8');
  assert.match(html, /<html[^>]*lang="ar"[^>]*dir="rtl"/i);
  assert.match(html, /src="\/vendor\/signalr\.min\.js"/);
  assert.match(html, /type="module"[^>]*src="\/js\/main\.js"/);

  for (const forbidden of [
    'http://',
    'https://',
    'unpkg.com',
    'jsdelivr.net',
    'cdnjs.cloudflare.com',
    'fonts.googleapis.com',
  ]) {
    assert.equal(html.includes(forbidden), false, `index.html must not contain ${forbidden}`);
  }

  const scripts = [...html.matchAll(/<script\b([^>]*)>/gi)];
  assert.ok(scripts.length >= 2);
  for (const [, attrs] of scripts) {
    assert.match(attrs, /\bsrc="/i, 'inline <script> violates strict CSP script-src self');
  }

  const signalrPath = path.join(WWWROOT, 'vendor', 'signalr.min.js');
  assert.equal(fs.existsSync(signalrPath), true);
  assert.ok(fs.statSync(signalrPath).size > 20_000);

  const noticePath = path.join(WWWROOT, 'vendor', 'SIGNALR-NOTICE.md');
  assert.equal(fs.existsSync(noticePath), true);
  const notice = fs.readFileSync(noticePath, 'utf8');
  assert.match(notice, /@microsoft\/signalr/);
  assert.match(notice, /8\.0\.29/);
  assert.match(notice, /MIT License/);
});

test('static security: wwwroot JS modules contain zero secret keys or admin header injection', () => {
  const jsDir = path.join(WWWROOT, 'js');
  const files = fs.readdirSync(jsDir).filter((f) => f.endsWith('.js'));
  assert.ok(files.length >= 8);

  const forbiddenPatterns = [
    /X-Admin-Key/i,
    /X-Device-Key/i,
    /MEDICARE_ADMIN_KEY/i,
    /MEDICARE_AUTH_ADMIN_PASSWORD/i,
    /MEDICARE_AUTH_USER_PASSWORD/i,
    /dev-admin-key/i,
  ];

  for (const file of files) {
    const content = fs.readFileSync(path.join(jsDir, file), 'utf8');
    for (const pattern of forbiddenPatterns) {
      assert.equal(
        pattern.test(content),
        false,
        `wwwroot/js/${file} must not contain secret or admin key pattern ${pattern}`,
      );
    }
  }
});

test('format: distinguishes numeric 0 from null and escapes HTML against XSS', () => {
  assert.equal(formatMetricValue(0, 'bpm', 0), '0 bpm');
  assert.equal(formatMetricValue(null, 'bpm', 0), 'غير متاح');
  assert.equal(formatMetricValue(undefined, '°C', 1), 'غير متاح');
  assert.equal(formatMetricValue(36.84, '°C', 1), '36.8 °C');

  assert.equal(formatObjectDetected(true), 'تم رصد جسم');
  assert.equal(formatObjectDetected(false), 'لا يوجد جسم');
  assert.equal(formatObjectDetected(null), 'غير متاح');

  const xss = `<script>alert("x&'y'")</script>`;
  const escaped = escapeHtml(xss);
  assert.equal(escaped.includes('<script>'), false);
  assert.equal(escaped, '&lt;script&gt;alert(&quot;x&amp;&#39;y&#39;&quot;)&lt;/script&gt;');

  assert.equal(formatSessionStatus('active'), 'نشطة');
  assert.equal(formatSessionStatus('completed'), 'مكتملة');
  assert.equal(formatSessionStatus('cancelled'), 'ملغاة');
  assert.equal(formatRealtimeStatus('connected'), 'متصل لحظيًا (SignalR)');
  assert.equal(formatDeviceConnectionStatus('online'), 'متصل الآن');
  assert.equal(formatDeviceConnectionStatus('offline'), 'غير متصل');
  assert.equal(formatDeviceConnectionStatus('never_seen'), 'لم يتصل بعد');
  assert.equal(formatReliability('simulation_ok'), 'محاكاة مكتملة (غير معايرة طبيًا)');
  assert.equal(formatFieldName('spo2Percent'), 'تشبع الأكسجين');
  assert.equal(shortId('abcdef1234567890'), 'abcdef12…');
  assert.notEqual(formatUtcTimestamp('2026-12-19T10:00:00Z'), 'غير متاح');
});

test('reliability: mirrors backend domain assessment for missing, unreliable, stale, and valid readings', () => {
  const now = Date.parse('2026-12-19T12:00:00Z');

  assert.equal(assessReading(null, now).reliability, 'none');

  const noObject = assessReading(
    {
      temperatureC: 36.8,
      heartRateBpm: 75,
      spo2Percent: 98,
      objectDetected: false,
      receivedAtUtc: '2026-12-19T11:59:30Z',
    },
    now,
  );
  // P31: HW-511 is an auxiliary positioning cue (no longer a mandatory hard blocker on MLX90614).
  // Valid MLX90614, MAX30100, and BLE readings are evaluated on their own bounds.
  assert.equal(noObject.reliability, 'simulation_ok');
  assert.deepEqual(noObject.unreliableFields, []);

  const implausibleZero = assessReading(
    {
      temperatureC: 12.0,
      heartRateBpm: 0,
      spo2Percent: 98,
      objectDetected: true,
      receivedAtUtc: '2026-12-19T11:59:30Z',
    },
    now,
  );
  assert.equal(implausibleZero.reliability, 'unreliable');
  assert.deepEqual(implausibleZero.unreliableFields, ['temperatureC', 'heartRateBpm']);

  const stale = assessReading(
    {
      temperatureC: 36.8,
      heartRateBpm: 75,
      spo2Percent: 98,
      objectDetected: true,
      receivedAtUtc: '2026-12-19T11:50:00Z',
    },
    now,
  );
  assert.equal(stale.reliability, 'unreliable');
  assert.equal(stale.isStale, true);

  const partial = assessReading(
    {
      temperatureC: 36.8,
      heartRateBpm: null,
      spo2Percent: 98,
      objectDetected: true,
      receivedAtUtc: '2026-12-19T11:59:30Z',
    },
    now,
  );
  assert.equal(partial.reliability, 'partial');
  assert.deepEqual(partial.missingFields, ['heartRateBpm']);

  const ok = assessReading(
    {
      temperatureC: 36.8,
      heartRateBpm: 75,
      spo2Percent: 98,
      objectDetected: true,
      receivedAtUtc: '2026-12-19T11:59:30Z',
    },
    now,
  );
  assert.equal(ok.reliability, 'simulation_ok');
  assert.equal(ok.missingFields.length, 0);
  assert.equal(ok.unreliableFields.length, 0);
});

test('api: enforces same-origin cookie credentials without secret headers and maps Arabic errors', async () => {
  const calls = [];
  const mockFetch = async (url, init) => {
    calls.push({ url, init });
    if (url === '/api/v1/auth/me') {
      return new Response(
        JSON.stringify({ authenticated: true, username: 'operator', role: 'user' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url === '/api/v1/devices') {
      return new Response('', { status: 403 });
    }
    if (url === '/api/v1/assistant/chat') {
      return new Response('', { status: 429 });
    }
    return new Response('', { status: 404 });
  };

  const client = createApiClient('', mockFetch);
  const me = await client.getCurrentAuth();
  assert.equal(me.username, 'operator');
  assert.equal(me.role, 'user');

  assert.equal(calls[0].url, '/api/v1/auth/me');
  assert.equal(calls[0].init.credentials, 'same-origin');
  assert.equal(calls[0].init.headers.has('X-Admin-Key'), false);
  assert.equal(calls[0].init.headers.has('X-Device-Key'), false);

  await assert.rejects(
    () => client.registerDevice('sim-01'),
    (err) => {
      assert.ok(err instanceof ApiError);
      assert.equal(err.status, 403);
      assert.match(err.message, /403/);
      return true;
    },
  );

  await assert.rejects(
    () => client.sendAssistantChat({ sessionId: 's1', message: 'مرحبا' }),
    (err) => {
      assert.ok(err instanceof ApiError);
      assert.equal(err.status, 429);
      assert.match(err.message, /20/);
      return true;
    },
  );

  // 404 on latest reading returns null gracefully
  const latest = await client.getLatestReading('missing-dev');
  assert.equal(latest, null);
});

test('state: isolates readings per device and excludes non-persisted emergency turns from quota', () => {
  const foreign = applyDeviceReading('dev-a', [], {
    id: 1,
    deviceId: 'dev-b',
    temperatureC: 37.1,
  });
  assert.equal(foreign.length, 0);

  const own = applyDeviceReading('dev-a', [], {
    id: 2,
    deviceId: 'dev-a',
    temperatureC: 36.7,
  });
  assert.equal(own.length, 1);

  const details = {
    session: { id: 's1', deviceId: 'dev-a', status: 'active' },
    readings: [],
  };
  const updatedDetails = applySessionReading('dev-a', 's1', details, {
    id: 3,
    deviceId: 'dev-a',
    sessionId: 's1',
    temperatureC: 36.9,
  });
  assert.equal(updatedDetails.readings.length, 1);

  const ignoredForeignSessionReading = applySessionReading('dev-a', 's1', updatedDetails, {
    id: 4,
    deviceId: 'dev-b',
    sessionId: 's1',
    temperatureC: 39.5,
  });
  assert.equal(ignoredForeignSessionReading.readings.length, 1);

  const persisted = [
    toPersistedChatMessage({
      id: 'm1',
      role: 'user',
      content: 'كيف القراءات؟',
      provider: 'fake',
      createdAtUtc: '2026-12-19T10:00:00Z',
    }),
    toPersistedChatMessage({
      id: 'm2',
      role: 'assistant',
      content: 'القراءات طبيعية ضمن المحاكاة.',
      provider: 'fake',
      createdAtUtc: '2026-12-19T10:00:01Z',
    }),
  ];
  const transient = createTransientEmergencyMessages('أشعر بألم شديد في الصدر', {
    replyId: 'em-1',
    reply: 'تواصل مع الطوارئ فورًا.',
    provider: 'policy',
    providerStatus: 'emergency_override',
    safetyFlags: ['emergency_escalation'],
    createdAtUtc: '2026-12-19T10:05:00Z',
  });

  assert.equal(transient.length, 2);
  assert.equal(transient[0].persisted, false);
  assert.equal(transient[1].persisted, false);
  assert.equal(transient[1].isEmergency, true);

  const combined = getCombinedSessionMessages('s1', { s1: persisted }, { s1: transient });
  assert.equal(combined.length, 4);
  assert.equal(countPersistedUserTurns(combined), 1);

  const devices = upsertDevice([], { deviceId: 'sim-02', status: 'active' });
  const devices2 = upsertDevice(devices, { deviceId: 'sim-01', status: 'active' });
  assert.deepEqual(
    devices2.map((d) => d.deviceId),
    ['sim-01', 'sim-02'],
  );

  const sessions = upsertSession(
    [{ id: 's1', startedAtUtc: '2026-12-19T09:00:00Z' }],
    { id: 's2', startedAtUtc: '2026-12-19T10:00:00Z' },
  );
  assert.equal(sessions[0].id, 's2');

  // Monotonic lastSeenUtc guard + automatic offline window transition (P09-B1-FIX-01)
  const tNew = '2026-12-19T12:00:10.000Z';
  const tOld = '2026-12-19T12:00:02.000Z';
  const nowInside = Date.parse('2026-12-19T12:00:13.000Z');
  const nowExpired = Date.parse('2026-12-19T12:00:20.000Z');
  const winMs = 5000;

  let list = upsertDevice(
    [],
    { deviceId: 'sim-hb', active: true, lastSeenUtc: tNew, connectionStatus: 'online' },
    nowInside,
    winMs,
  );
  // Stale REST / SignalR payload with older or null lastSeenUtc must NOT regress lastSeenUtc
  list = upsertDevice(
    list,
    { deviceId: 'sim-hb', active: true, lastSeenUtc: tOld, connectionStatus: 'offline' },
    nowInside,
    winMs,
  );
  assert.equal(list[0].lastSeenUtc, tNew);
  assert.equal(list[0].connectionStatus, 'online');

  list = mergeDeviceLists(
    list,
    [{ deviceId: 'sim-hb', active: true, lastSeenUtc: null, connectionStatus: 'never_seen' }],
    nowInside,
    winMs,
  );
  assert.equal(list[0].lastSeenUtc, tNew);
  assert.equal(list[0].connectionStatus, 'online');

  // Automatic transition to offline once onlineWindow elapses (active remains true)
  const beforeExpiry = refreshDeviceConnectivity(list, nowInside, winMs);
  assert.equal(beforeExpiry.changed, false);
  const afterExpiry = refreshDeviceConnectivity(list, nowExpired, winMs);
  assert.equal(afterExpiry.changed, true);
  assert.equal(afterExpiry.devices[0].active, true);
  assert.equal(afterExpiry.devices[0].connectionStatus, 'offline');
  assert.equal(afterExpiry.devices[0].lastSeenUtc, tNew);

  // Revocation marks offline while preserving newer lastSeenUtc AND cannot be undone by stale REST/SignalR active=true
  const revoked = upsertDevice(
    list,
    { deviceId: 'sim-hb', active: false, lastSeenUtc: tOld, connectionStatus: 'offline' },
    nowInside,
    winMs,
  );
  assert.equal(revoked[0].active, false);
  assert.equal(revoked[0].lastSeenUtc, tNew);
  assert.equal(evaluateDeviceConnectionStatus(revoked[0], nowInside, winMs), 'offline');

  const afterStaleActiveEvent = upsertDevice(
    revoked,
    { deviceId: 'sim-hb', active: true, lastSeenUtc: tNew, connectionStatus: 'online' },
    nowInside,
    winMs,
  );
  assert.equal(afterStaleActiveEvent[0].active, false, 'Stale DeviceChanged must never re-activate a revoked device');
  assert.equal(afterStaleActiveEvent[0].connectionStatus, 'offline');

  const afterStaleRestList = mergeDeviceLists(
    revoked,
    [{ deviceId: 'sim-hb', active: true, lastSeenUtc: tNew, connectionStatus: 'online' }],
    nowInside,
    winMs,
  );
  assert.equal(afterStaleRestList[0].active, false, 'Stale GET /devices must never re-activate a revoked device');
  assert.equal(afterStaleRestList[0].connectionStatus, 'offline');

  // Server-clock evaluation remains accurate under large client clock skew (+5 minutes client skew)
  const skewedClientNow = Date.parse('2026-12-19T12:05:13.000Z');
  const serverNow = Date.parse('2026-12-19T12:00:13.000Z');
  const offsetMs = serverNow - skewedClientNow;
  assert.equal(evaluateDeviceConnectionStatus(list[0], skewedClientNow + offsetMs, winMs), 'online');
  assert.equal(evaluateDeviceConnectionStatus(list[0], skewedClientNow + offsetMs + 6000, winMs), 'offline');
});

test('voice: Arabic PTT, half-duplex anti-overlap, permission errors, and stale callback isolation', () => {
  const createdRecognitions = [];
  class FakeSpeechRecognition {
    constructor() {
      this.lang = '';
      this.continuous = true;
      this.interimResults = false;
      this.maxAlternatives = 0;
      this.started = false;
      this.aborted = false;
      this.stopped = false;
      createdRecognitions.push(this);
    }
    start() {
      this.started = true;
    }
    stop() {
      this.stopped = true;
    }
    abort() {
      this.aborted = true;
    }
  }

  const spokenUtterances = [];
  let cancelCount = 0;
  const fakeSynth = {
    cancel() {
      cancelCount += 1;
    },
    speak(utt) {
      spokenUtterances.push(utt);
    },
    getVoices() {
      return [{ lang: 'ar-SA', name: 'Arabic Voice' }];
    },
  };
  class FakeUtterance {
    constructor(text) {
      this.text = text;
      this.lang = '';
      this.voice = null;
      this.rate = 1;
      this.onstart = null;
      this.onend = null;
      this.onerror = null;
    }
  }

  const adapter = createBrowserVoiceAdapter({
    SpeechRecognition: FakeSpeechRecognition,
    speechSynthesis: fakeSynth,
    SpeechSynthesisUtterance: FakeUtterance,
  });

  const caps = adapter.getCapabilities();
  assert.equal(caps.sttSupported, true);
  assert.equal(caps.ttsSupported, true);
  assert.equal(caps.hasArabicVoice, true);

  // Start TTS first
  const ttsEvents = [];
  adapter.speak('رد المساعد التجريبي', {
    onStart: () => ttsEvents.push('start'),
    onEnd: () => ttsEvents.push('end'),
    onError: (e) => ttsEvents.push(`err:${e.code}`),
  });
  assert.equal(spokenUtterances.length, 1);
  assert.equal(spokenUtterances[0].lang, 'ar-SA');

  // Starting STT must cancel active TTS (half-duplex anti-overlap)
  const sttEvents = [];
  adapter.startListening({
    onResult: (t, f) => sttEvents.push(`${f ? 'final' : 'interim'}:${t}`),
    onError: (e) => sttEvents.push(`err:${e.code}`),
    onEnd: () => sttEvents.push('end'),
  });
  assert.ok(cancelCount >= 2);
  assert.equal(createdRecognitions.length, 1);
  const rec1 = createdRecognitions[0];
  assert.equal(rec1.lang, 'ar-SA');
  assert.equal(rec1.continuous, false);
  assert.equal(rec1.interimResults, true);

  // Late TTS callback from cancelled utterance must be ignored
  spokenUtterances[0].onend?.();
  assert.deepEqual(ttsEvents, []);

  // Cancel STT (e.g. user switched session) and fire stale callbacks
  adapter.cancelListening();
  assert.equal(rec1.aborted, true);
  rec1.onresult?.({
    results: [{ 0: { transcript: 'نص متأخر من جلسة قديمة' }, isFinal: true }],
  });
  rec1.onend?.();
  assert.deepEqual(sttEvents, [], 'stale callbacks after cancelListening must be dropped');

  // Normal finish (stopListening) MUST accept final transcript arriving before onend
  const finishEvents = [];
  adapter.startListening({
    onResult: (t, f) => finishEvents.push(`${f ? 'final' : 'interim'}:${t}`),
    onError: (e) => finishEvents.push(`err:${e.code}`),
    onEnd: () => finishEvents.push('end'),
  });
  const rec2 = createdRecognitions[1];
  adapter.stopListening();
  assert.equal(rec2.stopped, true);
  assert.equal(rec2.aborted, false);
  rec2.onresult?.({
    results: [{ 0: { transcript: 'نص نهائي بعد إنهاء التسجيل' }, isFinal: true }],
  });
  rec2.onend?.();
  assert.deepEqual(finishEvents, ['final:نص نهائي بعد إنهاء التسجيل', 'end']);

  // Permission error mapping
  const permErr = mapSttError('not-allowed');
  assert.equal(permErr.code, 'permission-denied');
  assert.match(permErr.message, /إذن الميكروفون/);

  // Unsupported browser fallback
  const unsupported = createBrowserVoiceAdapter({});
  assert.equal(unsupported.getCapabilities().sttSupported, false);
  assert.equal(unsupported.getCapabilities().ttsSupported, false);
  let unsupportedErr = null;
  unsupported.startListening({ onError: (e) => (unsupportedErr = e) });
  assert.equal(unsupportedErr.code, 'stt-unsupported');
});

test('realtime: wires SignalR events, resyncs on reconnect, and ignores callbacks after stop', async () => {
  const handlers = new Map();
  let reconnectingCb = null;
  let reconnectedCb = null;
  let closedCb = null;
  let stopped = false;

  const fakeConnection = {
    on(name, cb) {
      handlers.set(name, cb);
    },
    onreconnecting(cb) {
      reconnectingCb = cb;
    },
    onreconnected(cb) {
      reconnectedCb = cb;
    },
    onclose(cb) {
      closedCb = cb;
    },
    async start() {},
    async stop() {
      stopped = true;
    },
  };

  let configuredUrl = null;
  const fakeSignalR = {
    HttpTransportType: { WebSockets: 1 },
    LogLevel: { Warning: 4 },
    HubConnectionBuilder: class {
      withUrl(url) {
        configuredUrl = url;
        return this;
      }
      withAutomaticReconnect() {
        return this;
      }
      configureLogging() {
        return this;
      }
      build() {
        return fakeConnection;
      }
    },
  };

  const statuses = [];
  const readings = [];
  let reconnectedCalls = 0;
  let closedCalls = 0;

  const client = createSimulationHubClient('/hubs/simulation', () => fakeSignalR);

  await client.start({
    onStatusChange: (s) => statuses.push(s),
    onReadingReceived: (r) => readings.push(r),
    onSessionChanged: () => {},
    onDeviceChanged: () => {},
    onReconnected: () => {
      reconnectedCalls += 1;
    },
    onClosed: () => {
      closedCalls += 1;
    },
  });

  assert.equal(configuredUrl, '/hubs/simulation');
  assert.deepEqual(statuses, ['connecting', 'connected']);

  handlers.get('ReadingReceived')({ id: 1, deviceId: 'sim-01' });
  assert.equal(readings.length, 1);

  reconnectingCb();
  reconnectedCb();
  assert.equal(reconnectedCalls, 1);

  closedCb(new Error('session revoked'));
  assert.equal(closedCalls, 1);

  await client.stop();
  assert.equal(stopped, true);
  // Events after stop must be ignored
  handlers.get('ReadingReceived')({ id: 2, deviceId: 'sim-01' });
  assert.equal(readings.length, 1);
});

test('late reading and REST snapshots cannot roll live metrics back or mix sessions', () => {
  const r = (id, time, deviceId = 'a', sessionId = 's') => ({
    id, deviceId, sessionId, receivedAtUtc: time, temperatureC: 31,
  });
  const old = r('old', '2026-12-22T11:00:00Z');
  const latest = r('latest', '2026-12-22T11:00:02Z');
  const other = r('other', '2026-12-22T11:00:03Z', 'b');
  const otherSession = r('other-session', '2026-12-22T11:00:04Z', 'a', 's2');
  assert.deepEqual(mergeReadings('a', 's', [old], [latest, old, other, otherSession]), [old, latest]);
  assert.deepEqual(applyDeviceReading('a', [latest], old), [latest, old]);
  const details = { session: { id: 's' }, readings: [latest] };
  assert.deepEqual(applySessionReading('a', 's', details, old).readings, [old, latest]);
});

test('speechFormat: strips Markdown, tables, URLs and normalizes Arabic/English units and chunks', () => {
  const mdArabic = [
    '<think>hidden thought</think>',
    '### **ملخص القراءة**',
    '| المؤشر | القيمة |',
    '|---|---|',
    '| الحرارة | 36.8°C |',
    '| النبض | 78 bpm |',
    '| الأكسجين | 98% |',
    '- راجع [الدليل](https://example.com/guide) أو https://example.org/raw',
  ].join('\n');

  const spokenAr = formatTextForSpeech(mdArabic, 'ar-SA');
  assert.doesNotMatch(spokenAr, /[*#|`~<>]|https?:\/\/|---/);
  assert.match(spokenAr, /36 فاصلة 8 درجة مئوية/);
  assert.match(spokenAr, /78 نبضة في الدقيقة/);
  assert.match(spokenAr, /98 بالمئة/);
  assert.match(spokenAr, /الدليل/);

  const spokenEn = formatTextForSpeech('**Temp:** 36.9°C, HR 72 bpm, SpO2 99% https://a.test', 'en-US');
  assert.doesNotMatch(spokenEn, /\*\*|https?:\/\//);
  assert.match(spokenEn, /36\.9 degrees Celsius/);
  assert.match(spokenEn, /72 beats per minute/);
  assert.match(spokenEn, /99 percent/);

  assert.equal(detectSpokenLang('مرحبا بك'), 'ar-SA');
  assert.equal(detectSpokenLang('Hello there'), 'en-US');

  const chunks = splitSpeechChunks('الجملة الأولى قصيرة. الجملة الثانية أطول قليلًا وتشرح القياس التجريبي. الجملة الثالثة للتأكد من التجزئة.', 45);
  assert.ok(chunks.length >= 2);
  assert.ok(chunks.every((c) => c.length <= 45));

  // Preferred Arabic voice ranking prefers Neural/exact ar-SA
  const chosen = selectPreferredVoice(
    [
      { lang: 'en-US', name: 'English' },
      { lang: 'ar-EG', name: 'Basic Arabic' },
      { lang: 'ar-SA', name: 'Microsoft Hamed Online (Natural) - Arabic (Saudi Arabia)' },
    ],
    'ar-SA',
  );
  assert.equal(chosen?.lang, 'ar-SA');
});

test('examGuidance: deterministic guidance, cooldown/dedup suppression, and no distance claims', () => {
  const guidance = createExamGuidanceController({ cooldownMs: 15000 });
  const devOnline = { deviceId: 'esp32-1', connectionStatus: 'online' };
  const devOffline = { deviceId: 'esp32-1', connectionStatus: 'offline' };
  const activeSess = { id: 's-1', status: 'active' };
  const closedSess = { id: 's-1', status: 'completed' };

  // Silent when no active session
  assert.equal(guidance.evaluate({ device: devOnline, session: closedSess, latestReading: null, nowMs: 1000 }), null);

  // First cue on active session with no readings
  const c1 = guidance.evaluate({ device: devOnline, session: activeSess, latestReading: null, nowMs: 1000 });
  assert.equal(c1?.key, 'awaiting_first_reading');
  // Immediate repeat suppressed
  assert.equal(guidance.evaluate({ device: devOnline, session: activeSess, latestReading: null, nowMs: 2000 }), null);

  // objectDetected=false within cooldown suppressed first, then fires after cooldown without claiming distance/movement
  const noObjReading = { receivedAtUtc: new Date(5000).toISOString(), temperatureC: 36.5, objectDetected: false };
  assert.equal(guidance.evaluate({ device: devOnline, session: activeSess, latestReading: noObjReading, nowMs: 5000 }), null);
  const c2 = guidance.evaluate({ device: devOnline, session: activeSess, latestReading: noObjReading, nowMs: 17000 });
  assert.equal(c2?.key, 'position_target');
  assert.doesNotMatch(c2.text, /سم|سنتيمتر|مسافة|حركة/);

  // Missing pulse/SpO2 cue after cooldown
  const partialReading = { receivedAtUtc: new Date(33000).toISOString(), temperatureC: 36.7, objectDetected: true };
  const c3 = guidance.evaluate({ device: devOnline, session: activeSess, latestReading: partialReading, nowMs: 34000 });
  assert.equal(c3?.key, 'missing_pulse');

  // Stable reading announced ONCE per session
  const stableReading = {
    receivedAtUtc: new Date(50000).toISOString(),
    temperatureC: 36.8,
    heartRateBpm: 76,
    spo2Percent: 98,
    objectDetected: true,
  };
  const c4 = guidance.evaluate({ device: devOnline, session: activeSess, latestReading: stableReading, nowMs: 51000 });
  assert.equal(c4?.key, 'readings_stable');
  assert.equal(guidance.evaluate({ device: devOnline, session: activeSess, latestReading: stableReading, nowMs: 90000 }), null);

  // Device offline cue after cooldown
  const c5 = guidance.evaluate({ device: devOffline, session: activeSess, latestReading: stableReading, nowMs: 70000 });
  assert.equal(c5?.key, 'device_offline');
});

test('voiceCommands: parses exam commands cleanly and enforces two-step confirmation with timeout', () => {
  assert.equal(parseVoiceCommand('ابدأ الفحص')?.type, 'start_exam');
  assert.equal(parseVoiceCommand('أنهِ الفحص')?.type, 'finish_exam');
  assert.equal(parseVoiceCommand('ألغِ الفحص')?.type, 'cancel_exam');
  assert.equal(parseVoiceCommand('finish exam')?.type, 'finish_exam');
  assert.equal(parseVoiceCommand('نعم')?.type, 'confirm_yes');
  assert.equal(parseVoiceCommand('لا')?.type, 'confirm_no');
  assert.equal(parseVoiceCommand('توقف')?.type, 'stop_speaking');
  assert.equal(parseVoiceCommand('اكتم الصوت')?.type, 'mute');
  // Normal health questions must NOT be misclassified as exam commands
  assert.equal(parseVoiceCommand('ما هي القراءات الطبيعية لمعدل النبض أثناء الفحص في هذه الجلسة التعليمية؟'), null);

  const guard = createConfirmationGuard({ timeoutMs: 10000 });
  const req = guard.request('finish_exam', 'sess-1', 1000);
  assert.equal(req.actionType, 'finish_exam');
  assert.match(req.prompt, /تأكيد إنهاء/);

  // Confirm within timeout
  const confirmed = guard.resolve('confirm_yes', 5000);
  assert.equal(confirmed.status, 'confirmed');
  assert.equal(confirmed.action.targetId, 'sess-1');
  assert.equal(guard.getPending(5000), null);

  // Cancel confirmation
  guard.request('cancel_exam', 'sess-2', 6000);
  assert.equal(guard.resolve('confirm_no', 7000).status, 'cancelled');
  assert.equal(guard.getPending(7000), null);

  // Expiry clears pending confirmation
  guard.request('start_exam', 'dev-1', 10000);
  assert.equal(guard.getPending(25000), null);
});

test('product guided exam: ordered fresh observations, no skipping, isolated results and resets', () => {
  const g = createGuidedExamController();
  const device = { deviceId: 'd', active: true, connectionStatus: 'online' };
  const session = { id: 's', deviceId: 'd', status: 'active' };
  const run = (n, fields = {}, sessionOverride = session) => g.evaluate({
    device, session: sessionOverride, nowMs: n * 1000,
    latestReading: { id: String(n), receivedAtUtc: new Date(n * 1000).toISOString(),
      deviceId: 'd', sessionId: 's', objectDetected: true, temperatureC: 35,
      heartRateBpm: 75, spo2Percent: 98, ...fields }
  });
  assert.equal(run(1).key, 'presence');
  assert.match(g.progress().instruction, /حساس الأجسام/);
  assert.equal(run(2, {sessionId:'wrong'}), null);
  assert.equal(run(3), null);
  assert.equal(run(3), null);
  assert.equal(run(4).key, 'temperature');
  assert.match(g.progress().instruction, /حساس الحرارة/);
  assert.deepEqual(g.progress().results, {});
  assert.equal(run(5), null);
  assert.equal(run(6,{temperatureC:40}), null);
  assert.equal(run(7,{temperatureC:40.1}).key, 'pulse');
  assert.deepEqual(g.progress().results, {temperatureC:40.1});
  assert.equal(run(8,{heartRateBpm:null}), null);
  assert.equal(run(9), null);
  assert.equal(run(10).key, 'weight');
  assert.match(g.progress().instruction, /الميزان/);
  assert.deepEqual(g.progress().results, {temperatureC:40.1,heartRateBpm:75,spo2Percent:98});
  assert.equal(run(11,{weightKg:60.1,weightStable:false}), null);
  assert.equal(run(12,{weightKg:60.2,weightStable:true}).key, 'complete');
  assert.match(g.progress().instruction, /إنهاء الفحص/);
  assert.deepEqual(g.progress().results, {temperatureC:40.1,heartRateBpm:75,spo2Percent:98,weightKg:60.2});
  assert.equal(run(13,{}, {...session,status:'completed'}), null);
  assert.deepEqual(g.progress().results, {});
});
test('Arabic voice prefers a known female voice when available, without requiring it', () => {
  const voices = [{lang:'ar-SA',name:'Microsoft Hamed Online (Natural)'},{lang:'ar-EG',name:'Microsoft Salma Online (Natural)'}];
  assert.equal(selectPreferredVoice(voices).name, voices[1].name);
  assert.equal(selectPreferredVoice(voices.slice(0,1)).name, voices[0].name);
});


test('acoustic interruption ignores warmup and short noises; requires sustained activity', async () => {
  const { createSpeechActivityGate } = await import('../../src/MediCareAI.Api/wwwroot/js/bargeIn.js');
  const gate = createSpeechActivityGate();
  assert.equal(gate.update(0.9, 0), false);
  assert.equal(gate.update(0.9, 300), false);
  assert.equal(gate.update(0.1, 400), false);
  assert.equal(gate.update(0.01, 500), false);
  assert.equal(gate.update(0.1, 600), false);
  assert.equal(gate.update(0.1, 800), false);
  assert.equal(gate.update(0.1, 840), true);
});

test('interruption monitor releases delayed microphone grant and rejects missing echo cancellation', async () => {
  const { createBargeInMonitor } = await import('../../src/MediCareAI.Api/wwwroot/js/bargeIn.js');
  let resolveGrant, stops = 0;
  const track = { stop: () => stops++, getSettings: () => ({ echoCancellation: false }) };
  const media = { getTracks: () => [track], getAudioTracks: () => [track] };
  const host = { AudioContext: class {}, navigator: { mediaDevices: {
    getUserMedia: () => new Promise(resolve => { resolveGrant = resolve; })
  }}};
  const monitor = createBargeInMonitor(host);
  const pending = monitor.start(() => assert.fail('unexpected interruption'));
  monitor.stop();
  resolveGrant(media);
  assert.equal(await pending, false);
  assert.equal(stops, 1);
  const rejected = monitor.start(() => assert.fail('unexpected interruption'));
  resolveGrant(media);
  assert.equal(await rejected, false);
  assert.equal(stops, 2);
});

test('cloud speech falls back without AudioContext and ignores aborted synthesis', async () => {
  const { createCloudSpeechPlayer } = await import('../../src/MediCareAI.Api/wwwroot/js/cloudSpeech.js');
  let fallback = '', calls = 0;
  const noAudio = createCloudSpeechPlayer(async () => { calls++; }, {});
  await noAudio.speak('مرحبًا', { onFallback: t => fallback = t });
  assert.equal(fallback, 'مرحبًا'); assert.equal(calls, 0);
  let resolve, passedSignal;
  class Context {
    state = 'running';
    resume() { return Promise.resolve(); }
    close() { return Promise.resolve(); }
    decodeAudioData() { return Promise.resolve({}); }
  }
  const player = createCloudSpeechPlayer((text, signal) => {
    passedSignal = signal; return new Promise(r => { resolve = r; });
  }, { AudioContext: Context });
  player.prepare();
  const task = player.speak('مرحبًا', { onFallback: () => assert.fail('cancelled speech must not fall back') });
  player.stop();
  assert.equal(passedSignal.aborted, true);
  resolve(new ArrayBuffer(1));
  await task;
  assert.equal(player.level(), null);
  player.dispose();
});

test('cloud speech measures actual playback and falls back only for unplayed chunks', async () => {
  const { createCloudSpeechPlayer } = await import('../../src/MediCareAI.Api/wwwroot/js/cloudSpeech.js');
  const sources = [], requested = [];
  class Context {
    state = 'running'; destination = {};
    resume() { return Promise.resolve(); }
    close() { return Promise.resolve(); }
    decodeAudioData(data) { return Promise.resolve(data); }
    createAnalyser() { return { fftSize: 512, connect() {}, disconnect() {}, getFloatTimeDomainData(a) { a.fill(0.1); } }; }
    createBufferSource() {
      const source = { connect() {}, disconnect() {}, start() {}, stop() { source.onended?.(); } };
      sources.push(source); return source;
    }
  }
  const player = createCloudSpeechPlayer(async text => {
    requested.push(text);
    if (requested.length > 1) throw Error('rate limit');
    return new ArrayBuffer(8);
  }, { AudioContext: Context });
  player.prepare();
  const long = 'هذه جملة توضيحية قصيرة. '.repeat(12);
  let fallback, started = 0;
  const done = player.speak(long, { onStart: () => started++, onFallback: t => fallback = t });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(started, 1);
  assert.ok(player.level() > 0.4);
  assert.equal(requested.length, 2);
  assert.ok(requested.every(t => t.length <= 190));
  sources[0].onended();
  await done;
  assert.equal(fallback, requested[1]);
  assert.equal(player.level(), null);
  player.dispose();
});

test('desktop buffered interruption transfers the microphone and delayed track exactly once', async () => {
  const { createBargeInMonitor, supportsBufferedInterruption } = await import('../../src/MediCareAI.Api/wwwroot/js/bargeIn.js');
  let tick, now = 0, closed = 0, micStops = 0, delayedStops = 0, timeout;
  const mic = { stop() { micStops++; }, getSettings: () => ({echoCancellation:true}) };
  const delayed = { readyState: 'live', stop() { delayedStops++; } };
  const stream = track => ({getTracks: () => [track], getAudioTracks: () => [track]});
  const delay = {delayTime: {}, connect() {}};
  const host = {
    navigator: {userAgent:'Mozilla Chrome/151.0 Windows', mediaDevices:{getUserMedia: async () => stream(mic)}},
    SpeechRecognition: class {},
    AudioContext: class {
      async resume() {}
      async close() { closed++; }
      createMediaStreamSource() { return {connect() {}}; }
      createAnalyser() { return {fftSize:0, getFloatTimeDomainData(a) {a.fill(0.1);}}; }
      createDelay() { return delay; }
      createMediaStreamDestination() { return {stream:stream(delayed)}; }
    },
    setInterval(fn) { tick = fn; return 1; }, clearInterval() {},
    setTimeout(fn) { timeout = fn; return 2; }, clearTimeout() {},
    performance:{now:()=>now}
  };
  assert.equal(supportsBufferedInterruption(host), true);
  assert.equal(supportsBufferedInterruption({...host,navigator:{userAgent:'Chrome/151 Android Mobile'}}), false);
  const monitor = createBargeInMonitor(host);
  let lease;
  assert.equal(await monitor.start(value => { lease=value; }), true);
  assert.equal(delay.delayTime.value, 1.2);
  for (const t of [0,400,650]) {now=t;tick();}
  assert.equal(lease.track, delayed);
  monitor.stop();
  assert.deepEqual([micStops,delayedStops,closed],[0,0,0]);
  lease.release(); lease.release(); timeout();
  assert.deepEqual([micStops,delayedStops,closed],[1,1,1]);
});

test('recognition consumes a live delayed track and releases it on cancel or errors', () => {
  let rec, releases = 0, errors = [];
  const track = {readyState:'live'};
  class Recognition {
    constructor(){rec=this;}
    start(input){this.input=input;}
    abort(){}
  }
  const adapter = createBrowserVoiceAdapter({SpeechRecognition:Recognition});
  const callbacks = {onError:e=>errors.push(e.code),onResult(){}};
  const lease = () => ({track,release(){releases++;}});
  adapter.startListening(callbacks,'ar-SA',lease());
  assert.equal(rec.input,track);
  adapter.cancelListening();
  assert.equal(releases,1);
  rec.onend();
  assert.equal(releases,1);
  adapter.startListening(callbacks,'ar-SA',lease());
  rec.onerror({error:'audio-capture'});
  assert.deepEqual(errors,['track-unavailable']);
  assert.equal(releases,2);
  track.readyState='ended';
  adapter.startListening(callbacks,'ar-SA',lease());
  assert.deepEqual(errors,['track-unavailable','track-unavailable']);
  assert.equal(releases,3);
  adapter.dispose();
});

test('P13-08C: cloudSpeech awaits async AudioContext.resume() and caches static prompts in RAM', async () => {
  const { createCloudSpeechPlayer } = await import('../../src/MediCareAI.Api/wwwroot/js/cloudSpeech.js');
  let fetches = 0;
  let started = 0;
  let ended = 0;
  let fallbacks = 0;
  const sources = [];
  class AsyncResumeContext {
    state = 'suspended';
    destination = {};
    resume() {
      return Promise.resolve().then(() => { this.state = 'running'; });
    }
    close() { this.state = 'closed'; return Promise.resolve(); }
    decodeAudioData(buf) { return Promise.resolve({ duration: 0.5, buf }); }
    createAnalyser() { return { fftSize: 512, connect() {}, disconnect() {}, getFloatTimeDomainData(a) { a.fill(0.08); } }; }
    createBufferSource() {
      const s = { connect() {}, disconnect() {}, start() { setTimeout(() => s.onended?.(), 0); }, stop() {} };
      sources.push(s);
      return s;
    }
  }
  const player = createCloudSpeechPlayer(async () => {
    fetches++;
    return new ArrayBuffer(64);
  }, { AudioContext: AsyncResumeContext });

  player.prepare(); // intentionally not awaited — mimics synchronous click handler
  await player.speak('مرحبًا بك في المساعد الصوتي.', {
    onStart: () => started++,
    onEnd: () => ended++,
    onFallback: () => fallbacks++,
  }, { cacheable: true });
  assert.equal(fallbacks, 0, 'Must await async AudioContext.resume() instead of falling back immediately');
  assert.equal(started, 1);
  assert.equal(ended, 1);
  assert.equal(fetches, 1);

  // Second playback of identical static prompt must hit RAM cache (0 extra network fetches)
  await player.speak('مرحبًا بك في المساعد الصوتي.', {
    onStart: () => started++,
    onEnd: () => ended++,
    onFallback: () => fallbacks++,
  }, { cacheable: true });
  assert.equal(fetches, 1, 'Static prompt should be served from RAM cache');
  assert.equal(ended, 2);

  player.dispose(); // clears RAM cache cleanly
});

test('P13-08C: guidedExam Step 3 accepts valid MAX30100 pulse/SpO2 independently of binary IR sensor', async () => {
  const { createGuidedExamController } = await import('../../src/MediCareAI.Api/wwwroot/js/guidedExam.js');
  const exam = createGuidedExamController({ cooldownMs: 15000 });
  const dev = { deviceId: 'esp32-01', active: true, connectionStatus: 'online' };
  const sess = { id: 's-1', deviceId: 'esp32-01', status: 'active' };
  let t = 1_700_000_000_000;
  const iso = (ms) => new Date(ms).toISOString();

  exam.evaluate({ device: dev, session: sess, latestReading: null, nowMs: t });
  t += 1000;
  exam.evaluate({ device: dev, session: sess, latestReading: { id: 'r1', deviceId: 'esp32-01', sessionId: 's-1', receivedAtUtc: iso(t), objectDetected: true, temperatureC: null, heartRateBpm: null, spo2Percent: null }, nowMs: t });
  t += 1000;
  assert.equal(exam.evaluate({ device: dev, session: sess, latestReading: { id: 'r2', deviceId: 'esp32-01', sessionId: 's-1', receivedAtUtc: iso(t), objectDetected: true, temperatureC: null, heartRateBpm: null, spo2Percent: null }, nowMs: t })?.key, 'temperature');
  t += 1000;
  exam.evaluate({ device: dev, session: sess, latestReading: { id: 'r3', deviceId: 'esp32-01', sessionId: 's-1', receivedAtUtc: iso(t), objectDetected: true, temperatureC: 26.23001, heartRateBpm: null, spo2Percent: null }, nowMs: t });
  t += 1000;
  assert.equal(exam.evaluate({ device: dev, session: sess, latestReading: { id: 'r4', deviceId: 'esp32-01', sessionId: 's-1', receivedAtUtc: iso(t), objectDetected: true, temperatureC: 26.23001, heartRateBpm: null, spo2Percent: null }, nowMs: t })?.key, 'pulse');

  // Step 3: finger on MAX30100 with separate HW-511 IR sensor unblocked (objectDetected: false) -> advances to weight step
  t += 1000;
  exam.evaluate({ device: dev, session: sess, latestReading: { id: 'r5', deviceId: 'esp32-01', sessionId: 's-1', receivedAtUtc: iso(t), objectDetected: false, temperatureC: null, heartRateBpm: 76, spo2Percent: 98 }, nowMs: t });
  t += 1000;
  const weightCue = exam.evaluate({ device: dev, session: sess, latestReading: { id: 'r6', deviceId: 'esp32-01', sessionId: 's-1', receivedAtUtc: iso(t), objectDetected: false, temperatureC: null, heartRateBpm: 76, spo2Percent: 98 }, nowMs: t });
  assert.equal(weightCue?.key, 'weight');
  assert.equal(exam.progress().results.heartRateBpm, 76);
  assert.equal(exam.progress().results.spo2Percent, 98);
  assert.equal(formatMetricValue(exam.progress().results.temperatureC, '°C', 1), '26.2 °C');
});

test('P13-08C: conversationCoordinator enforces priority, blocks reminders during user speech, and recovers STT errors', async () => {
  const { createConversationCoordinator, SPEECH_PRIORITY } = await import('../../src/MediCareAI.Api/wwwroot/js/conversationCoordinator.js');
  const coord = createConversationCoordinator({ reminderSilenceMs: 5000, maxConsecutiveSttRetries: 2 });
  coord.setState('listening');
  coord.noteUserActivity(10_000);

  // Reminder blocked during active user speech grace window
  assert.equal(coord.requestSpeech({ priority: SPEECH_PRIORITY.REMINDER, text: 'تذكير', nowMs: 12_000, isListeningActive: true }).action, 'drop');
  // Allowed once user has been silent >= 5s
  assert.equal(coord.requestSpeech({ priority: SPEECH_PRIORITY.REMINDER, text: 'تذكير', nowMs: 16_000, isListeningActive: true }).action, 'speak');
  // Emergency preempts even active speaking
  coord.setState('speaking', SPEECH_PRIORITY.USER_REPLY);
  assert.equal(coord.requestSpeech({ priority: SPEECH_PRIORITY.EMERGENCY, text: 'طوارئ', nowMs: 16_500 }).action, 'speak');
  // New exam stage queues politely while user is thinking
  coord.setState('thinking');
  assert.equal(coord.requestSpeech({ priority: SPEECH_PRIORITY.EXAM_STAGE, text: 'الخطوة التالية', key: 'pulse', nowMs: 17_000 }).action, 'queue');
  assert.equal(coord.consumeQueuedCue()?.key, 'pulse');
  // Transient STT errors retry cleanly before pausing; permission-denied deactivates
  assert.equal(coord.handleSttError('network').action, 'retry');
  assert.equal(coord.handleSttError('network').action, 'retry');
  assert.equal(coord.handleSttError('network').action, 'pause_ready');
  assert.equal(coord.handleSttError('permission-denied').action, 'deactivate');
});

test('P13-08D: cloudSpeech gapless streaming queue schedules ordered segments with zero gap and cancels stale audio immediately', async () => {
  const { createCloudSpeechPlayer } = await import('../../src/MediCareAI.Api/wwwroot/js/cloudSpeech.js');
  const startedAt = [];
  const stoppedSources = [];
  let ctxTime = 1.0;

  class FakeStreamAudioContext {
    constructor() { this.state = 'running'; }
    get currentTime() { return ctxTime; }
    resume() { return Promise.resolve(); }
    close() { this.state = 'closed'; return Promise.resolve(); }
    createAnalyser() { return { fftSize: 512, connect() {}, disconnect() {}, getFloatTimeDomainData() {} }; }
    decodeAudioData(buf) {
      const view = new Uint8Array(buf);
      return Promise.resolve({ duration: view[0] === 1 ? 1.5 : 2.0 });
    }
    createBufferSource() {
      const src = {
        buffer: null,
        onended: null,
        connect() {},
        disconnect() {},
        start(when) { startedAt.push({ when, dur: this.buffer.duration }); },
        stop() { stoppedSources.push(this); },
      };
      return src;
    }
  }

  const player = createCloudSpeechPlayer(() => Promise.reject(new Error('unused')), { AudioContext: FakeStreamAudioContext });
  let onStartCount = 0;
  let onEndCount = 0;
  const tok = player.beginStream({ onStart: () => { onStartCount++; }, onEnd: () => { onEndCount++; } });

  const wav1 = new Uint8Array(64); wav1[0] = 1;
  const wav2 = new Uint8Array(64); wav2[0] = 2;
  player.enqueueWavBuffer(wav1.buffer, tok);
  player.enqueueWavBuffer(wav2.buffer, tok);
  player.endStream(tok);
  await new Promise((r) => setTimeout(r, 25));

  assert.equal(onStartCount, 1);
  assert.equal(startedAt.length, 2);
  // Segment 2 must be scheduled sample-accurately right at Segment 1's end (0 ms inter-segment gap)
  assert.ok(Math.abs(startedAt[1].when - (startedAt[0].when + startedAt[0].dur)) < 1e-6);

  // Barge-in stop immediately cancels all active sources and prevents late segment playback
  player.stop();
  assert.equal(stoppedSources.length, 2);
  assert.equal(onEndCount, 0, 'Stopped stream must not fire onEnd');
  assert.equal(player.enqueueWavBuffer(wav1.buffer, tok), false, 'Stale token must be rejected');
  player.dispose();
});

test('P13-08D: voiceSocket suppresses self-echo grace/spikes, requires sustained barge-in, preserves pre-roll, and streams chunks immediately', async () => {
  const { createVoiceSocketClient } = await import('../../src/MediCareAI.Api/wwwroot/js/voiceSocket.js');
  let now = 1000;
  const sent = [];
  let wsInstance = null;
  let audioProc = null;

  class FakeWebSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 1;
      wsInstance = this;
    }
    send(data) { sent.push(data); }
    close() { this.readyState = 3; }
  }
  class FakeMicContext {
    constructor() { this.state = 'running'; this.sampleRate = 16000; }
    resume() { return Promise.resolve(); }
    close() { return Promise.resolve(); }
    createMediaStreamSource() { return { connect() {} }; }
    createGain() { return { gain: { value: 0 }, connect() {} }; }
    createScriptProcessor() {
      audioProc = { connect() {}, disconnect() {}, onaudioprocess: null };
      return audioProc;
    }
  }

  const fakeHost = {
    location: { protocol: 'https:', host: '127.0.0.1:5443' },
    performance: { now: () => now },
    setTimeout,
    clearTimeout,
    WebSocket: FakeWebSocket,
    AudioContext: FakeMicContext,
    navigator: {
      mediaDevices: {
        getUserMedia: () => Promise.resolve({ getTracks: () => [{ stop() {}, onended: null }] }),
      },
    },
  };

  const client = createVoiceSocketClient(fakeHost);
  const chunksReceived = [];
  let bargeInCount = 0;

  const connectPromise = client.connect({
    onAudioChunk: (buf, turnId) => chunksReceived.push({ bytes: buf.byteLength, turnId }),
    onBargeIn: () => { bargeInCount++; },
  });
  wsInstance.onmessage({ data: JSON.stringify({ type: 'ready', localSpeechAvailable: true, sttEngine: 'faster-whisper', ttsEngine: 'silma-tts-v1' }) });
  await connectPromise;
  assert.equal(await client.startMicCapture(), true);

  // Verify incremental streaming: binary WAV arrives via onAudioChunk BEFORE audio_end
  wsInstance.onmessage({ data: JSON.stringify({ type: 'audio_start', turnId: 7, provider: 'silma-tts-v1' }) });
  wsInstance.onmessage({ data: new ArrayBuffer(128) });
  assert.equal(chunksReceived.length, 1);
  assert.equal(chunksReceived[0].turnId, 7);

  // Simulate robot speaking -> brief spike during 240ms grace must NOT trigger barge-in
  client.setRobotSpeaking(true);
  const loudFrame = new Float32Array(2048).fill(0.25);
  const quietFrame = new Float32Array(2048).fill(0.002);
  now += 100; // within 240ms grace
  audioProc.onaudioprocess({ inputBuffer: { getChannelData: () => loudFrame } });
  assert.equal(bargeInCount, 0, 'Must ignore echo during startup playback grace');

  // After grace: single transient spike (< 180ms) must NOT trigger barge-in
  now += 300;
  audioProc.onaudioprocess({ inputBuffer: { getChannelData: () => loudFrame } });
  now += 50;
  audioProc.onaudioprocess({ inputBuffer: { getChannelData: () => quietFrame } });
  assert.equal(bargeInCount, 0, 'Single transient frame must not trigger false barge-in');

  // Sustained genuine human speech (>= 180ms) MUST trigger barge-in + flush pre-roll binary PCM!
  const beforeSent = sent.length;
  now += 100;
  audioProc.onaudioprocess({ inputBuffer: { getChannelData: () => loudFrame } });
  now += 100;
  audioProc.onaudioprocess({ inputBuffer: { getChannelData: () => loudFrame } });
  now += 100;
  audioProc.onaudioprocess({ inputBuffer: { getChannelData: () => loudFrame } });
  assert.equal(bargeInCount, 1, 'Sustained user speech must trigger barge-in');
  assert.ok(sent.slice(beforeSent).some((item) => typeof item === 'string' && item.includes('"barge_in"')));
  assert.ok(sent.slice(beforeSent).some((item) => item instanceof ArrayBuffer), 'Pre-roll PCM must flush on barge-in');

  client.disconnect();
});

test('P13-08D: guidedExam announces disconnect only once and recovers cleanly on reconnect', async () => {
  const { createGuidedExamController } = await import('../../src/MediCareAI.Api/wwwroot/js/guidedExam.js');
  const exam = createGuidedExamController({ cooldownMs: 25000 });
  const devOn = { deviceId: 'esp32-01', active: true, connectionStatus: 'online' };
  const devOff = { deviceId: 'esp32-01', active: true, connectionStatus: 'offline' };
  const sess = { id: 's-disc', deviceId: 'esp32-01', status: 'active' };

  assert.equal(exam.evaluate({ device: devOn, session: sess, latestReading: null, nowMs: 1000 })?.key, 'presence');
  assert.equal(exam.evaluate({ device: devOff, session: sess, latestReading: null, nowMs: 2000 })?.key, 'offline');
  // Subsequent heartbeats while offline must NOT repeatedly announce disconnection
  assert.equal(exam.evaluate({ device: devOff, session: sess, latestReading: null, nowMs: 30000 }), null);
  assert.equal(exam.evaluate({ device: devOff, session: sess, latestReading: null, nowMs: 90000 }), null);
  // Reconnecting resumes the examination step cleanly
  assert.equal(exam.evaluate({ device: devOn, session: sess, latestReading: null, nowMs: 95000 })?.key, 'presence');
});

test('P13-08E: voiceSocket protects thinking/synthesizing state (robotBusy) from ambient noise false cancellation', async () => {
  const { createVoiceSocketClient } = await import('../../src/MediCareAI.Api/wwwroot/js/voiceSocket.js');
  let now = 2000;
  const sent = [];
  let wsInstance = null;
  let audioProc = null;

  class FakeWebSocket {
    constructor(url) { this.url = url; this.readyState = 1; wsInstance = this; }
    send(data) { sent.push(data); }
    close() { this.readyState = 3; }
  }
  class FakeMicContext {
    constructor() { this.state = 'running'; this.sampleRate = 16000; }
    resume() { return Promise.resolve(); }
    close() { return Promise.resolve(); }
    createMediaStreamSource() { return { connect() {} }; }
    createGain() { return { gain: { value: 0 }, connect() {} }; }
    createScriptProcessor() { audioProc = { connect() {}, disconnect() {}, onaudioprocess: null }; return audioProc; }
  }

  const fakeHost = {
    location: { protocol: 'https:', host: '127.0.0.1:5443' },
    performance: { now: () => now },
    setTimeout,
    clearTimeout,
    WebSocket: FakeWebSocket,
    AudioContext: FakeMicContext,
    navigator: { mediaDevices: { getUserMedia: () => Promise.resolve({ getTracks: () => [{ stop() {}, onended: null }] }) } },
  };

  const client = createVoiceSocketClient(fakeHost);
  let bargeIns = 0;
  const p = client.connect({ onBargeIn: () => { bargeIns++; } });
  wsInstance.onmessage({ data: JSON.stringify({ type: 'ready', localSpeechAvailable: true }) });
  await p;
  assert.equal(await client.startMicCapture(), true);

  // While robot is busy (thinking / synthesizing Segment 0), low-level ambient noise (0.035) MUST NOT trigger onset or speech_end!
  client.setRobotBusy(true);
  const ambientNoise = new Float32Array(2048).fill(0.035);
  for (let i = 0; i < 6; i++) {
    now += 100;
    audioProc.onaudioprocess({ inputBuffer: { getChannelData: () => ambientNoise } });
  }
  assert.equal(bargeIns, 0, 'Ambient noise during robotBusy must not trigger barge-in');
  assert.equal(sent.filter((x) => typeof x === 'string' && (x.includes('speech_end') || x.includes('barge_in'))).length, 0);

  // Genuine sustained loud user speech during robotBusy MUST still interrupt cleanly
  const loudSpeech = new Float32Array(2048).fill(0.22);
  for (let i = 0; i < 4; i++) {
    now += 100;
    audioProc.onaudioprocess({ inputBuffer: { getChannelData: () => loudSpeech } });
  }
  assert.equal(bargeIns, 1, 'Genuine sustained user speech during robotBusy must trigger barge-in');
  client.disconnect();
});

test('P13-09: cloudSpeech fires onSegmentStart synchronized to scheduled startAt and cancels timers on stop()', async () => {
  const { createCloudSpeechPlayer } = await import('../../src/MediCareAI.Api/wwwroot/js/cloudSpeech.js');
  let ctxTime = 5.0;
  const scheduledTimers = [];
  const clearedTimers = new Set();
  let nextTid = 1;

  class SyncAudioContext {
    constructor() { this.state = 'running'; }
    get currentTime() { return ctxTime; }
    resume() { return Promise.resolve(); }
    close() { this.state = 'closed'; return Promise.resolve(); }
    createAnalyser() { return { fftSize: 512, connect() {}, disconnect() {}, getFloatTimeDomainData() {} }; }
    decodeAudioData(buf) {
      const view = new Uint8Array(buf);
      return Promise.resolve({ duration: view[0] === 1 ? 1.2 : 0.8 });
    }
    createBufferSource() {
      return { buffer: null, onended: null, connect() {}, disconnect() {}, start() {}, stop() {} };
    }
  }

  const fakeHost = {
    AudioContext: SyncAudioContext,
    setTimeout: (fn, delay) => {
      const id = nextTid++;
      scheduledTimers.push({ id, fn, delay });
      return id;
    },
    clearTimeout: (id) => clearedTimers.add(id),
  };

  const player = createCloudSpeechPlayer(() => Promise.reject(new Error('unused')), fakeHost);
  const shownSegments = [];
  const tok = player.beginStream({
    onSegmentStart: (idx, text) => shownSegments.push({ idx, text }),
  });

  const wav1 = new Uint8Array(64); wav1[0] = 1;
  const wav2 = new Uint8Array(64); wav2[0] = 2;
  player.enqueueWavBuffer(wav1.buffer, tok, { index: 0, text: 'الجملة الأولى.' });
  player.enqueueWavBuffer(wav2.buffer, tok, { index: 1, text: 'الجملة الثانية.' });
  await new Promise((r) => setTimeout(r, 25));

  // Segment 0 starts immediately (~8ms <= 12ms); Segment 1 is delayed ~1208ms until Segment 0 finishes!
  assert.deepEqual(shownSegments, [{ idx: 0, text: 'الجملة الأولى.' }]);
  assert.equal(scheduledTimers.length, 1);
  assert.ok(scheduledTimers[0].delay >= 1180 && scheduledTimers[0].delay <= 1250);

  // If user interrupts before Segment 1 begins, stop() MUST clear Segment 1's caption timer!
  player.stop();
  assert.ok(clearedTimers.has(scheduledTimers[0].id));
  scheduledTimers[0].fn(); // even if host fired late, token mismatch drops it
  assert.equal(shownSegments.length, 1, 'Cancelled segment caption must never appear');
  player.dispose();
});

test('P13-09: voiceSocket uses 1024-sample frames, adaptive endpointing (430ms vs 560ms), and forwards audio_segment + metrics', async () => {
  const { createVoiceSocketClient } = await import('../../src/MediCareAI.Api/wwwroot/js/voiceSocket.js');
  let now = 5000;
  let capturedBufferSize = 0;
  const sent = [];
  let wsInstance = null;
  let audioProc = null;

  class FakeWebSocket {
    constructor(url) { this.url = url; this.readyState = 1; wsInstance = this; }
    send(data) { sent.push(data); }
    close() { this.readyState = 3; }
  }
  class FakeMicContext {
    constructor() { this.state = 'running'; this.sampleRate = 16000; }
    resume() { return Promise.resolve(); }
    close() { return Promise.resolve(); }
    createMediaStreamSource() { return { connect() {} }; }
    createGain() { return { gain: { value: 0 }, connect() {} }; }
    createScriptProcessor(size) {
      capturedBufferSize = size;
      audioProc = { connect() {}, disconnect() {}, onaudioprocess: null };
      return audioProc;
    }
  }

  const fakeHost = {
    location: { protocol: 'https:', host: '127.0.0.1:5443' },
    performance: { now: () => now },
    setTimeout,
    clearTimeout,
    WebSocket: FakeWebSocket,
    AudioContext: FakeMicContext,
    navigator: { mediaDevices: { getUserMedia: () => Promise.resolve({ getTracks: () => [{ stop() {}, onended: null }] }) } },
  };

  const segments = [];
  const metrics = [];
  const client = createVoiceSocketClient(fakeHost);
  const conn = client.connect({
    onAudioSegment: (m) => segments.push(m),
    onMetrics: (m) => metrics.push(m),
  });
  wsInstance.onmessage({ data: JSON.stringify({ type: 'ready', localSpeechAvailable: true }) });
  await conn;
  assert.equal(await client.startMicCapture(), true);
  assert.equal(capturedBufferSize, 1024, 'Must use 1024-sample frames for lower capture latency');

  // Verify audio_segment and metrics forwarding
  wsInstance.onmessage({ data: JSON.stringify({ type: 'audio_start', turnId: 9, provider: 'silma-tts-v1' }) });
  wsInstance.onmessage({ data: JSON.stringify({ type: 'audio_segment', turnId: 9, index: 0, text: 'أهلًا بك.' }) });
  wsInstance.onmessage({ data: JSON.stringify({ type: 'metrics', turnId: 9, llmTtftMs: 180, firstAudioMs: 920 }) });
  assert.equal(segments.length, 1);
  assert.equal(segments[0].text, 'أهلًا بك.');
  assert.equal(metrics.length, 1);
  assert.equal(metrics[0].firstAudioMs, 920);

  // Brief utterance (100ms speech): a 450ms natural Arabic pause must NOT prematurely trigger speech_end (< 560ms)
  const speech = new Float32Array(1024).fill(0.15);
  const silence = new Float32Array(1024).fill(0.001);
  now += 25; audioProc.onaudioprocess({ inputBuffer: { getChannelData: () => speech } });
  now += 25; audioProc.onaudioprocess({ inputBuffer: { getChannelData: () => speech } }); // onset after 2 frames
  now += 50; audioProc.onaudioprocess({ inputBuffer: { getChannelData: () => speech } });
  now += 450; audioProc.onaudioprocess({ inputBuffer: { getChannelData: () => silence } });
  assert.equal(sent.filter((x) => typeof x === 'string' && x.includes('speech_end')).length, 0, 'Natural pause after brief opening must not cut off early');

  // Continuing past 560ms finishes brief utterance
  now += 140; audioProc.onaudioprocess({ inputBuffer: { getChannelData: () => silence } });
  assert.equal(sent.filter((x) => typeof x === 'string' && x.includes('speech_end')).length, 1);

  // Longer utterance (>= 420ms speech): endpoints snappily at 430ms silence!
  now += 50; audioProc.onaudioprocess({ inputBuffer: { getChannelData: () => speech } });
  now += 25; audioProc.onaudioprocess({ inputBuffer: { getChannelData: () => speech } });
  now += 500; audioProc.onaudioprocess({ inputBuffer: { getChannelData: () => speech } });
  now += 440; audioProc.onaudioprocess({ inputBuffer: { getChannelData: () => silence } });
  assert.equal(sent.filter((x) => typeof x === 'string' && x.includes('speech_end')).length, 2, 'Substantive utterance must endpoint promptly around 430ms');

  client.disconnect();
});

test('P14: centralized Yaraani identity is consistent across identity.js, index.html, and Arabic/Yemeni self-intro queries', async () => {
  const { PRODUCT_IDENTITY } = await import('../../src/MediCareAI.Api/wwwroot/js/identity.js');
  assert.equal(PRODUCT_IDENTITY.publicNameAr, 'يرعاني');
  assert.equal(PRODUCT_IDENTITY.sloganAr, 'نرعاك بين أهلك');
  assert.equal(PRODUCT_IDENTITY.selfIntroductionAr, 'أنا يرعاني، رفيقك الصحي الذكي. نرعاك بين أهلك.');

  const html = fs.readFileSync(path.join(WWWROOT, 'index.html'), 'utf8');
  assert.ok(html.includes('يرعاني'), 'index.html must include public product name يرعاني');
  assert.ok(html.includes('نرعاك بين أهلك'), 'index.html must include approved slogan نرعاك بين أهلك');

  for (const q of ['من أنت', 'مين انت؟', 'ايش اسمك', 'وش اسمك؟', 'عرفني بنفسك', 'who are you?']) {
    assert.equal(PRODUCT_IDENTITY.identityQuestionPattern.test(q), true, `Expected identity match for: ${q}`);
  }
  for (const nonId of ['ايش سبب الصداع؟', 'راسي يوجعني من الصباح', 'كم حرارة السطح؟']) {
    assert.equal(PRODUCT_IDENTITY.identityQuestionPattern.test(nonId), false, `Must not hijack health query: ${nonId}`);
  }
});

test('P15: robotStateMachine resolves all 11 interaction states with strict priority and adaptive render tiers', async () => {
  const { ROBOT_STATES, resolveRobotAnimationState, detectRenderTier } = await import(
    '../../src/MediCareAI.Api/wwwroot/js/robotStateMachine.js'
  );

  // Verify all 11 required interaction states are distinct and reachable
  const allStates = Object.values(ROBOT_STATES);
  assert.equal(allStates.length, 11);

  assert.equal(resolveRobotAnimationState({}), ROBOT_STATES.IDLE);
  assert.equal(resolveRobotAnimationState({ examStep: 'greeting' }), ROBOT_STATES.GREETING);
  assert.equal(resolveRobotAnimationState({ voiceStatus: 'listening' }), ROBOT_STATES.LISTENING);
  assert.equal(resolveRobotAnimationState({ voiceStatus: 'processing' }), ROBOT_STATES.THINKING);
  assert.equal(resolveRobotAnimationState({ voiceStatus: 'speaking' }), ROBOT_STATES.SPEAKING);
  assert.equal(resolveRobotAnimationState({ isInterrupted: true, voiceStatus: 'speaking' }), ROBOT_STATES.INTERRUPTED);
  assert.equal(resolveRobotAnimationState({ hasActiveExam: true, examStep: 'presence' }), ROBOT_STATES.GUIDING_EXAM);
  assert.equal(resolveRobotAnimationState({ hasActiveExam: true, examStep: 'pulse' }), ROBOT_STATES.WAITING_MEASUREMENTS);
  assert.equal(resolveRobotAnimationState({ hasResults: true, hasActiveExam: false }), ROBOT_STATES.PRESENTING_RESULTS);
  assert.equal(resolveRobotAnimationState({ isConnectionRecovering: true, voiceStatus: 'listening' }), ROBOT_STATES.CONNECTION_RECOVERY);
  // Emergency overrides every other active state
  assert.equal(
    resolveRobotAnimationState({ isEmergency: true, isInterrupted: true, isConnectionRecovering: true, voiceStatus: 'speaking' }),
    ROBOT_STATES.EMERGENCY,
  );

  // Adaptive render tiers for weak / mobile / desktop hardware
  assert.equal(detectRenderTier({ navigator: { deviceMemory: 2, hardwareConcurrency: 2, userAgent: 'Mobile' }, innerWidth: 390, devicePixelRatio: 3 }).tier, 'low');
  assert.equal(detectRenderTier({ navigator: { deviceMemory: 4, hardwareConcurrency: 4, userAgent: 'Android Mobile' }, innerWidth: 390, devicePixelRatio: 3 }).tier, 'balanced');
  assert.equal(detectRenderTier({ navigator: { deviceMemory: 8, hardwareConcurrency: 8, userAgent: 'Windows Chrome' }, innerWidth: 1280, devicePixelRatio: 2 }).tier, 'high');

  // Verify offline design tokens stylesheet exists with zero external CDN URLs
  const tokensCss = fs.readFileSync(path.join(WWWROOT, 'css/tokens.css'), 'utf8');
  assert.ok(tokensCss.includes('--yr-teal-600') && tokensCss.includes('prefers-reduced-motion'));
  assert.equal(/https?:\/\//i.test(tokensCss), false, 'tokens.css must have zero external URLs');
});

test('P15-B: original self-hosted Yaraani GLB parses cleanly with full articulated rig, provenance, and safe error handling', async () => {
  const { parseGlbArrayBuffer, buildThreeRigFromGlb, loadYaraaniGlb } = await import(
    '../../src/MediCareAI.Api/wwwroot/js/glbLoader.js'
  );
  const THREE = await import('../../src/MediCareAI.Api/wwwroot/vendor/three.module.min.js');

  const glbPath = path.join(WWWROOT, 'models', 'yaraani-character.glb');
  assert.equal(fs.existsSync(glbPath), true, 'Self-hosted GLB asset must exist');
  const glbBytes = fs.readFileSync(glbPath);
  assert.ok(glbBytes.byteLength > 50_000, 'GLB asset should contain rich articulated geometry');
  assert.ok(glbBytes.byteLength <= 3 * 1024 * 1024, `GLB must be <= 3 MB, got ${glbBytes.byteLength} bytes`);

  const provenancePath = path.join(WWWROOT, 'models', 'YARAANI-MODEL-PROVENANCE.md');
  assert.equal(fs.existsSync(provenancePath), true, 'Model provenance file must exist');
  const provenance = fs.readFileSync(provenancePath, 'utf8');
  assert.match(provenance, /generate_yaraani_glb\.py/);

  const arrayBuffer = glbBytes.buffer.slice(glbBytes.byteOffset, glbBytes.byteOffset + glbBytes.byteLength);
  const parsed = parseGlbArrayBuffer(arrayBuffer);
  assert.equal(parsed.gltf.asset.version, '2.0');
  assert.ok(parsed.gltf.nodes.length >= 30, 'Expected articulated multi-node rig');
  assert.ok(parsed.gltf.meshes.length >= 20, 'Expected distinct sculpted parts');

  const faceTex = new THREE.DataTexture(new Uint8Array(16), 2, 2);
  const visorMat = new THREE.MeshBasicMaterial({ map: faceTex });
  const rig = buildThreeRigFromGlb(arrayBuffer, { visorMaterial: visorMat });

  // Verify every named articulation & visual part required by robotScene.js exists
  for (const requiredNode of [
    'YaraaniRoot',
    'BodyGroup',
    'TorsoShell',
    'ChestCrest',
    'HoverHalo',
    'HeadGroup',
    'HeadShell',
    'FaceVisor',
    'EarRingL',
    'EarRingR',
    'ShoulderL',
    'ShoulderR',
    'ElbowL',
    'ElbowR',
    'HandL',
    'HandR',
    'FingersL',
    'FingersR',
    'ThumbL',
    'ThumbR',
  ]) {
    assert.ok(rig.nodesByName.has(requiredNode), `Missing required GLB rig node: ${requiredNode}`);
  }

  // Verify visor mesh receives the live digital face texture and has UVs
  const visorNode = rig.nodesByName.get('FaceVisor');
  const visorMesh = visorNode.children.find((c) => c.isMesh);
  assert.ok(visorMesh, 'FaceVisor node must contain a Mesh');
  assert.ok(visorMesh.geometry.getAttribute('uv'), 'FaceVisor must include UV coordinates');
  assert.equal(visorMesh.material, visorMat, 'FaceVisor must bind the live digital face visorMaterial');

  // Verify complete disposal tracks all geometries & materials cleanly
  assert.ok(rig.geometries.size >= 20);
  assert.ok(rig.materials.size >= 5);
  rig.geometries.forEach((g) => g.dispose());
  rig.materials.forEach((m) => m.dispose());
  visorMat.dispose();
  faceTex.dispose();

  // Verify corrupt/truncated GLB buffers throw clean descriptive errors
  assert.throws(() => parseGlbArrayBuffer(new ArrayBuffer(8)), /Invalid GLB/i);
  assert.throws(() => parseGlbArrayBuffer(new Uint8Array(32).buffer), /corrupt GLB|Unsupported/i);

  // Verify HTTP failure rejects cleanly so robotScene.js can engage graceful fallback
  const failingFetch = async () => new Response('Not Found', { status: 404 });
  await assert.rejects(
    () => loadYaraaniGlb('/models/missing.glb', { fetchImpl: failingFetch }),
    /HTTP 404/,
  );
});

test('P16: guidedExam supports independent HR/SpO2, timeout without auto-advance, explicit retry, out-of-order rejection, and partial-result preservation across finger removal & reconnect', () => {
  const g = createGuidedExamController({ cooldownMs: 15000, stepTimeoutMs: 30000 });
  const devOn = { deviceId: 'esp32-p16', active: true, connectionStatus: 'online' };
  const devOff = { deviceId: 'esp32-p16', active: true, connectionStatus: 'offline' };
  const sess = { id: 'sess-p16', deviceId: 'esp32-p16', status: 'active' };

  const mk = (sec, fields = {}, id = `r-${sec}`) => ({
    id,
    receivedAtUtc: new Date(sec * 1000).toISOString(),
    deviceId: 'esp32-p16',
    sessionId: 'sess-p16',
    objectDetected: true,
    temperatureC: null,
    heartRateBpm: null,
    spo2Percent: null,
    ...fields,
  });

  // Step 0: presence requires 2 fresh observations after instruction
  assert.equal(g.evaluate({ device: devOn, session: sess, latestReading: null, nowMs: 1000 })?.key, 'presence');
  assert.equal(g.evaluate({ device: devOn, session: sess, latestReading: mk(2), nowMs: 2000 }), null);
  assert.equal(g.evaluate({ device: devOn, session: sess, latestReading: mk(3), nowMs: 3000 })?.key, 'temperature');

  // Step 1: unstable temperature jump resets window, then 2 consistent readings lock surface temperature
  assert.equal(g.evaluate({ device: devOn, session: sess, latestReading: mk(4, { temperatureC: 36.2 }), nowMs: 4000 }), null);
  assert.equal(g.evaluate({ device: devOn, session: sess, latestReading: mk(5, { temperatureC: 39.8 }), nowMs: 5000 }), null); // jump > 1.5 C
  assert.equal(g.evaluate({ device: devOn, session: sess, latestReading: mk(6, { temperatureC: 36.6 }), nowMs: 6000 }), null);
  // Out-of-order delayed frame (older timestamp sec=4.5) must be ignored and not break stability!
  assert.equal(g.evaluate({ device: devOn, session: sess, latestReading: mk(4.5, { temperatureC: 25.0 }, 'delayed-old'), nowMs: 6500 }), null);
  assert.equal(g.evaluate({ device: devOn, session: sess, latestReading: mk(7, { temperatureC: 36.7 }), nowMs: 7000 })?.key, 'pulse');
  assert.equal(g.progress().results.temperatureC, 36.7);

  // Disconnect & reconnect mid-exam MUST preserve accepted temperatureC and resume Step 3 (pulse)!
  assert.equal(g.evaluate({ device: devOff, session: sess, latestReading: null, nowMs: 8000 })?.key, 'offline');
  assert.equal(g.progress().results.temperatureC, 36.7);
  assert.equal(g.evaluate({ device: devOn, session: sess, latestReading: null, nowMs: 9000 })?.key, 'pulse');
  assert.equal(g.progress().step, 2);
  assert.equal(g.progress().results.temperatureC, 36.7);

  // Step 2 (pulse): MAX30100 heart rate locks independently even with objectDetected=false and spo2Percent=null!
  assert.equal(
    g.evaluate({ device: devOn, session: sess, latestReading: mk(10, { objectDetected: false, heartRateBpm: 74, spo2Percent: null }), nowMs: 10000 }),
    null,
  );
  assert.equal(
    g.evaluate({ device: devOn, session: sess, latestReading: mk(11, { objectDetected: false, heartRateBpm: 75, spo2Percent: null }), nowMs: 11000 }),
    null,
  );
  assert.equal(g.progress().results.heartRateBpm, 75, 'Valid HR must lock independently even when SpO2 is still acquiring');
  assert.equal(g.progress().partialResultsAvailable, true);
  assert.equal(g.progress().completionStatus, 'partial');
  assert.deepEqual(g.progress().missingFields, ['spo2Percent', 'weightKg']);

  // Finger removal (all null) MUST NOT erase accepted temperatureC or heartRateBpm!
  assert.equal(
    g.evaluate({ device: devOn, session: sess, latestReading: mk(12, { objectDetected: false, temperatureC: null, heartRateBpm: null, spo2Percent: null }), nowMs: 12000 }),
    null,
  );
  assert.equal(g.progress().results.temperatureC, 36.7);
  assert.equal(g.progress().results.heartRateBpm, 75);

  // Timeout elapses without SpO2: NEVER advances step automatically; sets timedOut=true with clear cue
  const toCue = g.evaluate({ device: devOn, session: sess, latestReading: null, nowMs: 42000 });
  assert.equal(toCue?.key, 'timeout');
  assert.equal(g.progress().step, 2, 'Timeout must never silently advance step without valid measurement');
  assert.equal(g.progress().timedOut, true);
  assert.equal(g.progress().metricStates.spo2Percent, 'timed_out');
  assert.equal(g.progress().metricStates.heartRateBpm, 'accepted');

  // Explicit retryStep clears timeout while preserving previously accepted temperatureC & heartRateBpm!
  const retryCue = g.retryStep(43000);
  assert.equal(retryCue?.key, 'pulse');
  assert.equal(g.progress().timedOut, false);
  assert.equal(g.progress().results.temperatureC, 36.7);
  assert.equal(g.progress().results.heartRateBpm, 75);

  // Two valid SpO2 readings advance to weight step, then stable weight completes the full examination cleanly!
  assert.equal(g.evaluate({ device: devOn, session: sess, latestReading: mk(44, { objectDetected: false, spo2Percent: 98 }), nowMs: 44000 }), null);
  const weightCue = g.evaluate({ device: devOn, session: sess, latestReading: mk(45, { objectDetected: false, spo2Percent: 98 }), nowMs: 45000 });
  assert.equal(weightCue?.key, 'weight');
  const doneCue = g.evaluate({ device: devOn, session: sess, latestReading: mk(46, { objectDetected: false, weightKg: 60.2, weightStable: true }), nowMs: 46000 });
  assert.equal(doneCue?.key, 'complete');
  assert.equal(g.progress().completionStatus, 'complete');
  assert.deepEqual(g.progress().results, { temperatureC: 36.7, heartRateBpm: 75, spo2Percent: 98, weightKg: 60.2 });
  assert.equal(g.progress().isAcquiringMeasurement, false, 'Completed exam must exit measurement suspension');
});

test('P16: micSuspension isolates exam_measurement from user_mute, user_stop, logout, and permission_revoked with epoch safety', async () => {
  const { createMicSuspensionController, MIC_SUSPEND_REASONS } = await import(
    '../../src/MediCareAI.Api/wwwroot/js/micSuspension.js'
  );

  const ctrl = createMicSuspensionController();
  assert.equal(ctrl.isSuspended(), false);
  assert.equal(ctrl.canListen(), true);

  // Idempotent suspend & automatic recovery when exam_measurement is the sole reason
  assert.equal(ctrl.suspend(MIC_SUSPEND_REASONS.EXAM_MEASUREMENT).changed, true);
  assert.equal(ctrl.suspend(MIC_SUSPEND_REASONS.EXAM_MEASUREMENT).changed, false);
  assert.equal(ctrl.isExamSuspended(), true);
  assert.equal(ctrl.isExamOnly(), true);
  const rec = ctrl.resume(MIC_SUSPEND_REASONS.EXAM_MEASUREMENT);
  assert.equal(rec.changed, true);
  assert.equal(rec.canListen, true);
  assert.equal(ctrl.resume(MIC_SUSPEND_REASONS.EXAM_MEASUREMENT).changed, false);

  // Explicit user mute BEFORE or DURING measurement MUST NOT be overridden when exam ends
  ctrl.suspend(MIC_SUSPEND_REASONS.USER_MUTE);
  ctrl.suspend(MIC_SUSPEND_REASONS.EXAM_MEASUREMENT);
  assert.equal(ctrl.isExamOnly(), false);
  const afterExamWhileMuted = ctrl.resume(MIC_SUSPEND_REASONS.EXAM_MEASUREMENT);
  assert.equal(afterExamWhileMuted.isSuspended, true);
  assert.equal(afterExamWhileMuted.canListen, false);
  assert.deepEqual(afterExamWhileMuted.reasons, [MIC_SUSPEND_REASONS.USER_MUTE]);
  assert.equal(ctrl.resume(MIC_SUSPEND_REASONS.USER_MUTE).canListen, true);

  // Explicit voice stop, logout, and revoked permission are likewise never overridden by exam resume
  for (const stickyReason of [
    MIC_SUSPEND_REASONS.USER_STOP,
    MIC_SUSPEND_REASONS.LOGOUT,
    MIC_SUSPEND_REASONS.PERMISSION_REVOKED,
    MIC_SUSPEND_REASONS.PRIVACY_RESTRICTED,
  ]) {
    ctrl.reset();
    ctrl.suspend(stickyReason);
    ctrl.suspend(MIC_SUSPEND_REASONS.EXAM_MEASUREMENT);
    const after = ctrl.resume(MIC_SUSPEND_REASONS.EXAM_MEASUREMENT);
    assert.equal(after.canListen, false, `Resuming exam must NEVER override ${stickyReason}`);
    assert.equal(ctrl.has(stickyReason), true);
  }

  // Stale epoch events are ignored cleanly
  ctrl.reset();
  const oldEpoch = ctrl.getEpoch();
  ctrl.bumpEpoch();
  assert.equal(ctrl.suspend(MIC_SUSPEND_REASONS.EXAM_MEASUREMENT, { expectedEpoch: oldEpoch }).changed, false);
  assert.equal(ctrl.isSuspended(), false);
});

test('P16: voiceSocket setSuspended stops PCM/VAD/barge-in forwarding, clears pre-roll, keeps WSS+TTS open, and resumes cleanly without stale audio', async () => {
  const { createVoiceSocketClient } = await import('../../src/MediCareAI.Api/wwwroot/js/voiceSocket.js');
  let now = 10000;
  const sentJson = [];
  let sentBinaryCount = 0;
  let bargeInFired = 0;
  let speechStartFired = 0;
  let getUserMediaCalls = 0;
  let wsInstance = null;
  let audioProc = null;

  class FakeWebSocket {
    constructor(url) { this.url = url; this.readyState = 1; wsInstance = this; }
    send(data) {
      if (typeof data === 'string') sentJson.push(JSON.parse(data));
      else sentBinaryCount += 1;
    }
    close() { this.readyState = 3; }
  }
  class FakeMicContext {
    constructor() { this.state = 'running'; this.sampleRate = 16000; }
    resume() { return Promise.resolve(); }
    close() { return Promise.resolve(); }
    createMediaStreamSource() { return { connect() {} }; }
    createGain() { return { gain: { value: 0 }, connect() {} }; }
    createScriptProcessor() {
      audioProc = { connect() {}, disconnect() {}, onaudioprocess: null };
      return audioProc;
    }
  }

  const fakeHost = {
    location: { protocol: 'https:', host: '127.0.0.1:5443' },
    performance: { now: () => now },
    setTimeout,
    clearTimeout,
    WebSocket: FakeWebSocket,
    AudioContext: FakeMicContext,
    navigator: {
      mediaDevices: {
        getUserMedia: () => {
          getUserMediaCalls += 1;
          return Promise.resolve({ getTracks: () => [{ stop() {}, onended: null }] });
        },
      },
    },
  };

  const client = createVoiceSocketClient(fakeHost);
  const conn = client.connect({
    onBargeIn: () => { bargeInFired += 1; },
    onUserSpeechStart: () => { speechStartFired += 1; },
  });
  wsInstance.onmessage({ data: JSON.stringify({ type: 'ready', localSpeechAvailable: true }) });
  await conn;
  assert.equal(await client.startMicCapture(), true);
  assert.equal(getUserMediaCalls, 1);

  const loudSpeech = new Float32Array(1024).fill(0.25);
  const silence = new Float32Array(1024).fill(0.001);

  // Pre-roll buffer accumulates one quiet/noisy frame right before measurement begins
  now += 25; audioProc.onaudioprocess({ inputBuffer: { getChannelData: () => loudSpeech } });

  // Enter exam measurement suspension -> sends suspend_mic, clears pre-roll, keeps WSS + mic stream open!
  client.setSuspended(true, 'exam_measurement');
  assert.equal(client.isSuspended(), true);
  assert.equal(client.isConnected(), true);
  assert.equal(client.isMicActive(), true);
  assert.equal(sentJson.at(-1).type, 'suspend_mic');

  // Background speech, loud noise, and robot speaking during measurement MUST NOT forward PCM, trigger barge-in, or send speech_end
  client.setRobotSpeaking(true);
  for (let i = 0; i < 12; i++) {
    now += 40;
    audioProc.onaudioprocess({ inputBuffer: { getChannelData: () => loudSpeech } });
  }
  assert.equal(sentBinaryCount, 0, 'Zero PCM audio frames may be forwarded while suspended');
  assert.equal(bargeInFired, 0, 'Acoustic barge-in must be suspended during measurement');
  assert.equal(speechStartFired, 0, 'VAD speech onset must be suspended during measurement');
  assert.equal(sentJson.filter((m) => m.type === 'speech_end').length, 0, 'Zero STT speech_end triggers while suspended');

  // Concurrent TTS examination instruction (`speak_local`) still works cleanly while mic is suspended!
  client.speakLocal('جارٍ القياس، يرجى الثبات.', false);
  assert.equal(sentJson.at(-1).type, 'speak_local');
  client.setRobotSpeaking(false);
  client.setRobotBusy(false);

  // Resume automatically after measurement: NO second getUserMedia prompt, NO socket reconnect, NO stale audio!
  now += 500;
  client.setSuspended(false);
  assert.equal(client.isSuspended(), false);
  assert.equal(getUserMediaCalls, 1, 'Resuming must NOT re-prompt browser microphone permission');
  assert.equal(sentJson.at(-1).type, 'resume_mic');

  // Quiet frames after resume must NOT flush stale pre-roll audio from before suspension!
  for (let i = 0; i < 5; i++) {
    now += 25;
    audioProc.onaudioprocess({ inputBuffer: { getChannelData: () => silence } });
  }
  assert.equal(sentBinaryCount, 0, 'Zero stale audio may flush after resume');

  // Fresh genuine user speech after resume works immediately!
  now += 25; audioProc.onaudioprocess({ inputBuffer: { getChannelData: () => loudSpeech } });
  now += 25; audioProc.onaudioprocess({ inputBuffer: { getChannelData: () => loudSpeech } });
  assert.equal(speechStartFired, 1, 'Fresh user speech must be detected immediately after recovery');
  assert.ok(sentBinaryCount >= 1, 'Fresh PCM frames must stream after recovery');

  client.disconnect();
});

test('P17: Arabic/Yemeni deterministic intent parser supports direct full & single-metric exams and rejects negations, questions, and robot echoes', async () => {
  const { parseVoiceCommand, isExamOfferText, isLikelyRobotEcho } = await import(
    '../../src/MediCareAI.Api/wwwroot/js/voiceCommands.js'
  );
  const { PRODUCT_IDENTITY } = await import('../../src/MediCareAI.Api/wwwroot/js/identity.js');

  // Exact approved P17 greeting & offer detection
  assert.equal(
    PRODUCT_IDENTITY.welcomeGreetingAr,
    'مرحبًا بك، أنا يرعاني، رفيقك الصحي الذكي. هل ترغب في إجراء فحص صحي، أم لديك مشكلة صحية تود الحديث عنها؟',
  );
  assert.equal(isExamOfferText(PRODUCT_IDENTITY.welcomeGreetingAr), true);
  assert.equal(isExamOfferText('يمكننا أخذ بعض القياسات الأولية. هل ترغب في بدء جلسة فحص؟'), true);
  assert.equal(isExamOfferText('أتمنى لك العافية. منذ متى بدأت تشعر بهذا الصداع؟'), false);

  // Explicit full-exam requests (MSA + Yemeni/Gulf dialects)
  for (const phrase of [
    'فحص',
    'الفحص',
    'اشتي أفحص',
    'أشتي فحص',
    'أبغى أفحص',
    'اعمل لي فحص',
    'ابدأ الفحص',
    'خلينا نفحص',
    'أريد إجراء فحص صحي',
  ]) {
    const cmd = parseVoiceCommand(phrase);
    assert.deepEqual(cmd, { type: 'start_exam', scope: 'full', direct: true }, `Failed full exam parse: ${phrase}`);
  }

  // Targeted single-metric requests (must NOT force full exam!)
  for (const phrase of ['أريد أقيس الحرارة', 'اشتي أقيس الحرارة', 'قيس الحرارة', 'قياس حرارة السطح']) {
    const cmd = parseVoiceCommand(phrase);
    assert.deepEqual(cmd, { type: 'start_exam', scope: 'temperature', direct: true }, `Failed temp parse: ${phrase}`);
  }
  for (const phrase of ['أريد أقيس النبض', 'اشتي أقيس النبض', 'قيس الأكسجين', 'قياس النبض والأكسجين']) {
    const cmd = parseVoiceCommand(phrase);
    assert.deepEqual(cmd, { type: 'start_exam', scope: 'pulse', direct: true }, `Failed pulse parse: ${phrase}`);
  }

  // Contextual short affirmatives
  for (const ok of ['نعم', 'أيوه', 'ايوه', 'تمام', 'موافق', 'طيب']) {
    assert.deepEqual(parseVoiceCommand(ok), { type: 'confirm_yes' }, `Failed affirmative: ${ok}`);
  }

  // Negations, questions, casual mentions, and robot self-speech MUST NEVER trigger start_exam!
  for (const rejected of [
    'لا أريد أن أبدأ الفحص',
    'ما أشتي أفحص الآن',
    'مش عايز فحص',
    'لا تبدأ الفحص',
    'هل أبدأ الفحص؟',
    'هل أحتاج فحص؟',
    'كيف يتم الفحص؟',
    'إيش هو الفحص؟',
    'عندي صداع وأحس بسخونة من الصباح',
    'أمس عملت فحص عند الطبيب في العيادة وقال كل شيء طيب',
    PRODUCT_IDENTITY.welcomeGreetingAr,
    PRODUCT_IDENTITY.examStartPhraseAr,
  ]) {
    assert.equal(parseVoiceCommand(rejected), null, `Must NOT trigger command for: ${rejected}`);
  }

  assert.equal(isLikelyRobotEcho('بالتأكيد، لنبدأ الفحص. سأرشدك خطوة بخطوة.', ''), true);
  assert.equal(
    isLikelyRobotEcho('وجّه الهدف أمام حساس الحرارة وابقَ ثابتًا', 'تم رصد وجودك. وجّه الهدف أمام حساس الحرارة وابقَ ثابتًا قليلًا حتى أنتهي من القياس.'),
    true,
  );
  assert.equal(isLikelyRobotEcho('عندي صداع', PRODUCT_IDENTITY.welcomeGreetingAr), false);
});

test('P17: render path never consumes examGuidance.evaluate() and readings arriving during instruction TTS never skip steps', async () => {
  // Static invariant: updateProductRobot() MUST NEVER call examGuidance.evaluate()!
  const appSource = fs.readFileSync(path.join(WWWROOT, 'js', 'app.js'), 'utf8');
  const updateRobotIdx = appSource.indexOf('function updateProductRobot()');
  const ensureShellIdx = appSource.indexOf('function ensureShell(', updateRobotIdx);
  assert.ok(updateRobotIdx > 0 && ensureShellIdx > updateRobotIdx, 'Could not locate updateProductRobot()');
  const updateRobotBody = appSource
    .slice(updateRobotIdx, ensureShellIdx)
    .replace(/\/\/[^\n]*/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal(
    updateRobotBody.includes('examGuidance.evaluate'),
    false,
    'DEFECT REGRESSION: updateProductRobot() must NEVER call examGuidance.evaluate()!',
  );

  // Behavioral check: readings arriving while instructionSpeaking=true MUST NOT skip presence/temperature/pulse!
  const g = createGuidedExamController({ cooldownMs: 15000, stepTimeoutMs: 45000 });
  const dev = { deviceId: 'esp32-p17', active: true, connectionStatus: 'online' };
  const sess = { id: 'sess-p17-1', deviceId: 'esp32-p17', status: 'active' };
  const mk = (sec, fields = {}) => ({
    id: `m-${sec}`,
    receivedAtUtc: new Date(sec * 1000).toISOString(),
    deviceId: 'esp32-p17',
    sessionId: 'sess-p17-1',
    objectDetected: true,
    temperatureC: 36.6,
    heartRateBpm: 75,
    spo2Percent: 98,
    ...fields,
  });

  // Step 0 instruction emitted; Yaraani begins speaking it
  const c0 = g.evaluate({ device: dev, session: sess, latestReading: null, nowMs: 1000 });
  assert.equal(c0?.key, 'presence');
  g.setInstructionSpeaking(true, 1000);
  // 3 valid readings arrive DURING instruction TTS -> MUST NOT skip Step 0!
  assert.equal(g.evaluate({ device: dev, session: sess, latestReading: mk(2), nowMs: 2000 }), null);
  assert.equal(g.evaluate({ device: dev, session: sess, latestReading: mk(3), nowMs: 3000 }), null);
  assert.equal(g.evaluate({ device: dev, session: sess, latestReading: mk(4), nowMs: 4000 }), null);
  assert.equal(g.progress().step, 0, 'Readings during instruction TTS must NOT advance step');

  // Instruction TTS finishes -> next 2 fresh readings advance cleanly to temperature!
  g.setInstructionSpeaking(false, 4500);
  assert.equal(g.evaluate({ device: dev, session: sess, latestReading: mk(5), nowMs: 5000 }), null);
  const c1 = g.evaluate({ device: dev, session: sess, latestReading: mk(6), nowMs: 6000 });
  assert.equal(c1?.key, 'temperature');
  assert.equal(g.progress().isExamCycleActive, true);

  // Targeted single-metric scope ('temperature') completes after temperature without forcing pulse!
  g.reset();
  g.setScope('temperature');
  const sessTemp = { id: 'sess-p17-temp', deviceId: 'esp32-p17', status: 'active' };
  const mkT = (sec, fields = {}) => ({ ...mk(sec, fields), sessionId: 'sess-p17-temp' });
  assert.equal(g.evaluate({ device: dev, session: sessTemp, latestReading: null, nowMs: 10000 })?.key, 'presence');
  assert.equal(g.evaluate({ device: dev, session: sessTemp, latestReading: mkT(11), nowMs: 11000 }), null);
  assert.equal(g.evaluate({ device: dev, session: sessTemp, latestReading: mkT(12), nowMs: 12000 })?.key, 'temperature');
  assert.equal(g.evaluate({ device: dev, session: sessTemp, latestReading: mkT(13, { temperatureC: 36.4 }), nowMs: 13000 }), null);
  assert.equal(g.evaluate({ device: dev, session: sessTemp, latestReading: mkT(14, { temperatureC: 36.5 }), nowMs: 14000 })?.key, 'complete');
  assert.deepEqual(g.progress().results, { temperatureC: 36.5 });
  assert.equal(g.progress().totalSteps, 2);

  // Targeted single-metric scope ('pulse') starts directly at pulse without forcing IR/temperature!
  g.reset();
  g.setScope('pulse');
  const sessPulse = { id: 'sess-p17-pulse', deviceId: 'esp32-p17', status: 'active' };
  const mkP = (sec, fields = {}) => ({ ...mk(sec, fields), sessionId: 'sess-p17-pulse', objectDetected: false });
  assert.equal(g.evaluate({ device: dev, session: sessPulse, latestReading: null, nowMs: 20000 })?.key, 'pulse');
  assert.equal(g.evaluate({ device: dev, session: sessPulse, latestReading: mkP(21, { heartRateBpm: 72, spo2Percent: 99 }), nowMs: 21000 }), null);
  assert.equal(g.evaluate({ device: dev, session: sessPulse, latestReading: mkP(22, { heartRateBpm: 73, spo2Percent: 99 }), nowMs: 22000 })?.key, 'complete');
  assert.deepEqual(g.progress().results, { heartRateBpm: 73, spo2Percent: 99 });
  assert.equal(g.progress().totalSteps, 1);

  // Repeated exam starts clean with zero leaked results from prior exam!
  g.reset();
  assert.deepEqual(g.progress().results, {});
});

test('P17: authoritative snapshot narrator enforces confirmed_stable, exact units, surface-temp distinction, missing-field honesty, and pre-exam symptom continuity', async () => {
  const { buildAuthoritativeResultNarration, extractRecentSymptomsAr } = await import(
    '../../src/MediCareAI.Api/wwwroot/js/examNarration.js'
  );

  // Extract Yemeni/Arabic symptoms from pre-exam conversation
  const symptoms = extractRecentSymptomsAr([
    { role: 'user', content: 'عندي صداع وراسي يوجعني وأحس بسخونة من الصباح' },
    { role: 'assistant', content: 'أتمنى لك العافية.' },
  ]);
  assert.ok(symptoms.includes('الصداع') && symptoms.includes('الشعور بالسخونة'));

  // Confirmed stable full snapshot -> exact values + units + surface-temp boundary + symptom follow-up
  const fullSnap = {
    surfaceTemperatureC: { value: 36.7, provenance: 'confirmed_stable' },
    heartRateBpm: { value: 76, provenance: 'confirmed_stable' },
    spo2Percent: { value: 98, provenance: 'confirmed_stable' },
  };
  const narFull = buildAuthoritativeResultNarration(fullSnap, { scope: 'full', reportedSymptoms: symptoms });
  assert.equal(narFull.hasConfirmedResults, true);
  assert.match(narFull.spokenText, /36 فاصلة 7 درجة مئوية/);
  assert.match(narFull.spokenText, /76 نبضة في الدقيقة/);
  assert.match(narFull.spokenText, /98 بالمئة/);
  assert.match(narFull.spokenText, /حرارة السطح لا تعادل حرارة الجسم الأساسية/);
  assert.match(narFull.spokenText, /الصداع/);
  assert.match(narFull.spokenText, /الشعور بالسخونة/);

  // Single unconfirmed reading MUST NOT be narrated as confirmed completed results!
  const unstableSnap = {
    surfaceTemperatureC: { value: 36.7, provenance: 'single_reading' },
    heartRateBpm: null,
    spo2Percent: null,
  };
  const narUnstable = buildAuthoritativeResultNarration(unstableSnap, { scope: 'full' });
  assert.equal(narUnstable.hasConfirmedResults, false);
  assert.match(narUnstable.spokenText, /دون تثبيت قراءات مستقرة/);

  // Partial snapshot reports missing metrics honestly without claiming they are normal
  const partialSnap = {
    surfaceTemperatureC: { value: 36.4, provenance: 'confirmed_stable' },
    heartRateBpm: { value: 74, provenance: 'confirmed_stable' },
    spo2Percent: null,
  };
  const narPartial = buildAuthoritativeResultNarration(partialSnap, { scope: 'full' });
  assert.equal(narPartial.hasConfirmedResults, true);
  assert.match(narPartial.spokenText, /لم تكتمل قراءة نسبة الأكسجين/);
  assert.match(narPartial.spokenText, /لا يمكن افتراض أنها طبيعية/);
});

test('P17: voiceSocket preserves suspend_mic automatically across WebSocket reconnect', async () => {
  const { createVoiceSocketClient } = await import('../../src/MediCareAI.Api/wwwroot/js/voiceSocket.js');
  const sentFrames = [];
  let wsInstances = [];
  let scheduledReconnect = null;

  class ReconnectWs {
    constructor(url) {
      this.url = url;
      this.readyState = 1;
      wsInstances.push(this);
    }
    send(data) {
      if (typeof data === 'string') sentFrames.push(JSON.parse(data));
    }
    close() { this.readyState = 3; }
  }

  const fakeHost = {
    location: { protocol: 'https:', host: '127.0.0.1:5443' },
    performance: { now: () => 1000 },
    setTimeout: (fn, delay) => {
      if (delay >= 1000 && delay < 4500) scheduledReconnect = fn;
      return 1;
    },
    clearTimeout: () => {},
    WebSocket: ReconnectWs,
  };

  const client = createVoiceSocketClient(fakeHost);
  const p = client.connect({});
  wsInstances[0].onmessage({ data: JSON.stringify({ type: 'ready', localSpeechAvailable: true }) });
  await p;

  client.setSuspended(true, 'exam_measurement');
  assert.equal(sentFrames.at(-1).type, 'suspend_mic');

  // Simulate abrupt WSS drop & reconnect while exam is still active
  wsInstances[0].onclose();
  assert.ok(scheduledReconnect, 'Expected automatic WSS reconnect timer');
  scheduledReconnect();
  wsInstances[1].onmessage({ data: JSON.stringify({ type: 'ready', localSpeechAvailable: true }) });

  // Reconnect MUST immediately re-send suspend_mic so server stays isolated!
  const afterReconnect = sentFrames.slice(-2);
  assert.ok(afterReconnect.some((m) => m.type === 'suspend_mic'), `Expected suspend_mic re-sent on reconnect: ${JSON.stringify(afterReconnect)}`);
  assert.equal(client.isSuspended(), true);
  client.disconnect();
});

test('P17-R01: intent parser rejects treatment/explanation/Yemeni-negation queries and enforces emergency priority over mixed exam commands', async () => {
  const { parseVoiceCommand, hasEmergencySymptoms } = await import(
    '../../src/MediCareAI.Api/wwwroot/js/voiceCommands.js'
  );

  // Confirmed audit false positives MUST NEVER trigger temperature or full exam start
  for (const nonExam of [
    'أريد علاج السخونة',
    'أريد أعرف لماذا عندي حرارة',
    'أريد أن أخفض الحرارة',
    'ما أريدش أقيس الحرارة',
    'ما اشتيش أفحص',
    'مشتيش فحص',
    'ما أبغاش أقيس النبض',
    'لا تقيس الحرارة الآن',
    'أريد دواء للصداع والحرارة',
    'كيف أنزل الحرارة في البيت',
  ]) {
    assert.equal(parseVoiceCommand(nonExam), null, `Audit regression: must NOT start exam for "${nonExam}"`);
  }

  // Confirmed audit emergency + exam mixed utterances MUST route to emergency policy, NEVER start_exam!
  for (const urgent of [
    'عندي ألم شديد في الصدر ابدأ الفحص',
    'عندي ضيق تنفس ابدأ الفحص',
    'لا أستطيع التنفس اشتي أفحص',
    'صدري يوجعني أفحصني',
    'ما أقدر أتنفس قيس الأكسجين',
  ]) {
    assert.equal(hasEmergencySymptoms(urgent), true, `Expected emergency detection for "${urgent}"`);
    assert.equal(parseVoiceCommand(urgent), null, `Emergency MUST preempt exam command for "${urgent}"`);
  }

  // Explicit requests MUST remain fully supported
  assert.deepEqual(parseVoiceCommand('فحص'), { type: 'start_exam', scope: 'full', direct: true });
  assert.deepEqual(parseVoiceCommand('اشتي أفحص'), { type: 'start_exam', scope: 'full', direct: true });
  assert.deepEqual(parseVoiceCommand('أريد أقيس الحرارة'), { type: 'start_exam', scope: 'temperature', direct: true });
  assert.deepEqual(parseVoiceCommand('أريد أقيس النبض'), { type: 'start_exam', scope: 'pulse', direct: true });
});

test('P17-R01: guidedExam enforces chronological acquisitionFloorTsMs and sticky timed_out state until explicit retryStep()', async () => {
  const g = createGuidedExamController({ cooldownMs: 15000, stepTimeoutMs: 20000 });
  const dev = { deviceId: 'esp32-r01', active: true, connectionStatus: 'online' };
  const sess = { id: 'sess-r01', deviceId: 'esp32-r01', status: 'active' };
  const mk = (tsMs, id, fields = {}) => ({
    id,
    receivedAtUtc: new Date(tsMs).toISOString(),
    deviceId: 'esp32-r01',
    sessionId: 'sess-r01',
    objectDetected: true,
    temperatureC: 36.6,
    heartRateBpm: 74,
    spo2Percent: 98,
    ...fields,
  });

  // Exact independent audit scenario:
  // Instruction starts at T+1000ms and finishes speaking at T+5000ms.
  // Delayed readings captured at T+3000ms and T+4000ms arrive AFTER T+5000ms (at T+5100ms & T+5200ms).
  // Both MUST be rejected because capturedTs < acquisitionFloorTsMs (5000ms)!
  const c0 = g.evaluate({ device: dev, session: sess, latestReading: null, nowMs: 1000 });
  assert.equal(c0?.key, 'presence');
  g.setInstructionSpeaking(true, 1000);
  g.setInstructionSpeaking(false, 5000);
  assert.equal(g.progress().acquisitionFloorTsMs, 5000);

  assert.equal(g.evaluate({ device: dev, session: sess, latestReading: mk(3000, 'late-3s'), nowMs: 5100 }), null);
  assert.equal(g.evaluate({ device: dev, session: sess, latestReading: mk(4000, 'late-4s'), nowMs: 5200 }), null);
  assert.equal(g.progress().step, 0, 'Delayed readings captured during TTS MUST NOT advance step');

  // Fresh readings captured AFTER T+5000ms advance Step 0 -> Step 1 (temperature) cleanly!
  assert.equal(g.evaluate({ device: dev, session: sess, latestReading: mk(5300, 'fresh-1'), nowMs: 5300 }), null);
  const c1 = g.evaluate({ device: dev, session: sess, latestReading: mk(5600, 'fresh-2'), nowMs: 5600 });
  assert.equal(c1?.key, 'temperature');
  assert.equal(g.progress().step, 1);

  // Trigger timeout on Step 1 at T+26000ms (5600 + 20000 = 25600)
  const toCue = g.evaluate({ device: dev, session: sess, latestReading: null, nowMs: 26000 });
  assert.equal(toCue?.key, 'timeout');
  assert.equal(g.progress().status, 'timed_out');

  // Audit defect #3: arriving valid readings after timed_out MUST NOT advance step without retryStep()!
  assert.equal(g.evaluate({ device: dev, session: sess, latestReading: mk(26500, 'post-to-1', { temperatureC: 36.6 }), nowMs: 26500 }), null);
  assert.equal(g.evaluate({ device: dev, session: sess, latestReading: mk(27000, 'post-to-2', { temperatureC: 36.6 }), nowMs: 27000 }), null);
  assert.equal(g.progress().step, 1, 'timed_out MUST remain stable until explicit retryStep()');
  assert.equal(g.progress().timedOut, true);
  assert.equal(g.progress().results.temperatureC, undefined);

  // Explicit retryStep() anchors new acquisitionFloorTsMs=28000, rejects older readings, accepts fresh ones!
  const retryCue = g.retryStep(28000);
  assert.equal(retryCue?.key, 'temperature');
  assert.equal(g.progress().timedOut, false);
  assert.equal(g.evaluate({ device: dev, session: sess, latestReading: mk(27500, 'pre-retry', { temperatureC: 36.6 }), nowMs: 28100 }), null);
  assert.equal(g.evaluate({ device: dev, session: sess, latestReading: mk(28500, 'after-retry-1', { temperatureC: 36.7 }), nowMs: 28500 }), null);
  const c2 = g.evaluate({ device: dev, session: sess, latestReading: mk(29000, 'after-retry-2', { temperatureC: 36.7 }), nowMs: 29000 });
  assert.equal(c2?.key, 'pulse');
  assert.equal(g.progress().results.temperatureC, 36.7);
});

test('P17-R01: extractRecentSymptomsAr ignores negated & interrogative symptoms while preserving confirmed symptoms', async () => {
  const { extractRecentSymptomsAr } = await import('../../src/MediCareAI.Api/wwwroot/js/examNarration.js');

  // Exact independent audit failure case
  assert.deepEqual(
    extractRecentSymptomsAr([{ role: 'user', content: 'ما عندي صداع ولا دوخة' }]),
    [],
    'Negated symptoms MUST NOT be extracted as confirmed symptoms',
  );
  assert.deepEqual(
    extractRecentSymptomsAr([{ role: 'user', content: 'الحمد لله لا يوجد لدي حمى ولا كحة ولا تعب' }]),
    [],
  );
  assert.deepEqual(
    extractRecentSymptomsAr([{ role: 'user', content: 'ما أسباب الدوخة؟ وما عندي سخونة ولا كحة' }]),
    [],
    'Conjoined Arabic negation (وما عندي) must also prevent false symptom extraction',
  );
  assert.deepEqual(
    extractRecentSymptomsAr([{ role: 'user', content: 'هل الصداع خطير؟ وما أسباب الدوخة؟' }]),
    [],
    'General questions without self-assertion must not become confirmed symptoms',
  );
  // Mixed positive + negated clauses
  assert.deepEqual(
    extractRecentSymptomsAr([{ role: 'user', content: 'عندي صداع بس ما عندي دوخة ولا سخونة' }]),
    ['الصداع'],
  );
  assert.deepEqual(
    extractRecentSymptomsAr([{ role: 'user', content: 'ما عندي صداع، لكن عندي سخونة وتعب' }]),
    ['الشعور بالسخونة', 'الإرهاق والتعب'],
  );
});

test('P17-R01: targeted scope narration & card projection strictly respect requested scope and reject unconfirmed single readings', async () => {
  const { buildAuthoritativeResultNarration, extractAuthoritativeScopedMetrics } = await import(
    '../../src/MediCareAI.Api/wwwroot/js/examNarration.js'
  );

  const fullSnap = {
    surfaceTemperatureC: { value: 36.7, provenance: 'confirmed_stable' },
    heartRateBpm: { value: 76, provenance: 'confirmed_stable' },
    spo2Percent: { value: 98, provenance: 'confirmed_stable' },
  };

  // Scope = temperature: MUST narrate & project ONLY surface temperature (NEVER pulse/SpO2!)
  const tempProj = extractAuthoritativeScopedMetrics(fullSnap, 'temperature');
  assert.equal(tempProj.allRequiredConfirmed, true);
  assert.equal(tempProj.isPartial, false);
  assert.equal(tempProj.values.temperatureC, 36.7);
  assert.equal(tempProj.values.heartRateBpm, null);
  assert.equal(tempProj.values.spo2Percent, null);
  assert.equal(tempProj.values.weightKg, null);
  const tempNar = buildAuthoritativeResultNarration(fullSnap, { scope: 'temperature' });
  assert.equal(tempNar.allRequiredConfirmed, true);
  assert.match(tempNar.spokenText, /36 فاصلة 7 درجة مئوية/);
  assert.equal(tempNar.spokenText.includes('76'), false, 'Targeted temperature exam must NOT narrate unrequested heart rate');
  assert.equal(tempNar.spokenText.includes('98'), false, 'Targeted temperature exam must NOT narrate unrequested SpO2');
  assert.equal(tempNar.spokenText.includes('لم تكتمل'), false, 'Unrequested metrics must NOT be reported as missing');

  // Scope = pulse with confirmed HR + missing SpO2 -> NEVER mentions unrequested temperature!
  const pulsePartialSnap = {
    surfaceTemperatureC: { value: 36.5, provenance: 'confirmed_stable' },
    heartRateBpm: { value: 74, provenance: 'confirmed_stable' },
    spo2Percent: null,
  };
  const pulseNar = buildAuthoritativeResultNarration(pulsePartialSnap, { scope: 'pulse' });
  assert.equal(pulseNar.hasConfirmedResults, true);
  assert.equal(pulseNar.allRequiredConfirmed, false);
  assert.match(pulseNar.spokenText, /74 نبضة في الدقيقة/);
  assert.match(pulseNar.spokenText, /نسبة الأكسجين/);
  assert.equal(pulseNar.spokenText.includes('حرارة السطح'), false, 'Pulse scope must NOT narrate unrequested temperature');

  // Single unconfirmed reading MUST NOT appear in scoped card projection or confirmed narration
  const singleSnap = {
    surfaceTemperatureC: { value: 36.8, provenance: 'single_reading' },
    heartRateBpm: null,
    spo2Percent: null,
  };
  const singleProj = extractAuthoritativeScopedMetrics(singleSnap, 'temperature');
  assert.equal(singleProj.hasConfirmedResults, false);
  assert.equal(singleProj.values.temperatureC, null);
  const singleNar = buildAuthoritativeResultNarration(singleSnap, { scope: 'temperature' });
  assert.equal(singleNar.hasConfirmedResults, false);
  assert.match(singleNar.spokenText, /دون تثبيت قراءات مستقرة/);
});

test('P17-R01: voice lifecycle guards stale tokens, recovers stuck exam TTS failures, and preserves measurements on finish failure', () => {
  const appSource = fs.readFileSync(path.join(WWWROOT, 'js', 'app.js'), 'utf8');
  assert.ok(appSource.includes('if (modeSeq !== voiceModeSeq) return;'), 'finishVoiceSpeakingCycle must reject stale modeSeq');
  assert.ok(appSource.includes('expectedSpeakToken !== speakCycleSeq'), 'finishVoiceSpeakingCycle must reject stale speakToken');
  assert.ok(appSource.includes('recoverActiveExamSpeakOnFailure'), 'Must recover active exam speak & mic suspension on TTS failure');
  assert.ok(appSource.includes('armExamSpeakWatchdog'), 'Must guard WSS speak_local against indefinite stall');
  assert.ok(appSource.includes('state.examFinishFailedSessionId = sessionId'), 'Server finish failure must preserve measurements instead of resetting exam');
});

test('P18: Arabic speech formatter normalizes medical abbreviations, Arabic/English numerals, significant decimal zeros, ranges, and preserves all words across chunks', async () => {
  const { formatTextForSpeech, splitSpeechChunks } = await import(
    '../../src/MediCareAI.Api/wwwroot/js/speechFormat.js'
  );

  // Medical abbreviations & units (ASCII + Arabic-Indic digits; SpO2 strictly distinct from O2)
  const medAr = formatTextForSpeech('SpO2: 98% وO2 متاح وHR: 76 BPM وحرارة MLX90614 هي 36.05°C (المدى 60-100 bpm).', 'ar-SA');
  assert.match(medAr, /تشبع الأكسجين: 98 بالمئة/);
  assert.match(medAr, /والأكسجين متاح/);
  assert.match(medAr, /معدل النبض/);
  assert.match(medAr, /76 نبضة في الدقيقة/);
  assert.match(medAr, /حساس الحرارة/);
  assert.match(medAr, /36 فاصلة صفر 5 درجة مئوية/, `Significant leading zero in 36.05 must be preserved: ${medAr}`);
  assert.match(medAr, /من 60 إلى 100 نبضة في الدقيقة/);
  assert.equal(/\b(?:SpO2|O2|HR|BPM|MLX90614)\b/i.test(medAr), false, `Raw Latin abbreviation leaked: ${medAr}`);

  // Arabic-Indic numerals & Arabic decimal/percent symbols
  const indicAr = formatTextForSpeech('حرارة السطح ٣٦٫٠٥°C وتشبع الأكسجين ٩٨٪ والنبض ٧٤ نبضة/د.', 'ar-SA');
  assert.match(indicAr, /36 فاصلة صفر 5 درجة مئوية/);
  assert.match(indicAr, /98 بالمئة/);
  assert.match(indicAr, /74 نبضة في الدقيقة/);

  // Significant zero preservation cases: 36.005, 36.0, 36.50, 0.05
  assert.match(formatTextForSpeech('36.005°C', 'ar-SA'), /36 فاصلة صفر صفر 5 درجة مئوية/);
  assert.match(formatTextForSpeech('36.0°C', 'ar-SA'), /36 فاصلة 0 درجة مئوية/);
  assert.match(formatTextForSpeech('36.50°C', 'ar-SA'), /36 فاصلة 50 درجة مئوية/);
  assert.match(formatTextForSpeech('0.05%', 'ar-SA'), /0 فاصلة صفر 5 بالمئة/);

  // English preservation (SpO2 vs O2 distinct)
  const medEn = formatTextForSpeech('SpO2 is 98%, O2 flow is 2 L, HR is 76 bpm, surface temp 36.05°C.', 'en-US');
  assert.match(medEn, /oxygen saturation is 98 percent/i);
  assert.match(medEn, /oxygen flow is 2 L/i);
  assert.match(medEn, /heart rate is 76 beats per minute/i);
  assert.match(medEn, /36\.05 degrees Celsius/i);

  // Multi-sentence chunking must preserve every word without silent loss
  const multi =
    'مرحبًا بك، أنا يرعاني، رفيقك الصحي الذكي. ' +
    'تظهر قراءة الجلسة حرارة السطح 36 فاصلة 7 درجة مئوية ومعدل النبض 76 نبضة في الدقيقة وتشبع الأكسجين 98 بالمئة. ' +
    'تُعد هذه القياسات مستقرة هندسيًا للتوعية الأولية ولا تغني عن جهاز طبي معاير أو استشارة الطبيب المختص. ' +
    'هل ما زال الصداع مستمرًا الآن؟';
  const chunks = splitSpeechChunks(multi, 95);
  assert.ok(chunks.length >= 3, `Expected multiple chunks, got ${chunks.length}`);
  assert.equal(chunks.join(' ').replace(/\s+/g, ' ').trim(), multi.replace(/\s+/g, ' ').trim(), 'Chunking dropped or altered words!');

  // Static playback-sync invariants in app.js
  const appSource = fs.readFileSync(path.join(WWWROOT, 'js', 'app.js'), 'utf8');
  assert.ok(appSource.includes('lastFinishedWsTurnId'), 'onReply must guard against reverting state after turn playback ends');
  assert.ok(appSource.includes('pendingWsUnsentText'), 'Partial mid-stream TTS failures must surface remaining unsentText cleanly');
});

test('P18-R01: shared cross-language speech numeric integrity parity cases match JS formatter exactly', async () => {
  const { formatTextForSpeech } = await import('../../src/MediCareAI.Api/wwwroot/js/speechFormat.js');
  const casesPath = path.resolve(WWWROOT, '../../../tests/speech/speech_normalization_cases.json');
  const cases = JSON.parse(fs.readFileSync(casesPath, 'utf8'));
  assert.ok(Array.isArray(cases) && cases.length >= 20, 'Expected comprehensive shared parity fixture');

  for (const tc of cases) {
    const langTag = tc.lang === 'en' ? 'en-US' : 'ar-SA';
    const actual = formatTextForSpeech(tc.input, langTag);
    assert.equal(
      actual,
      tc.expectedCSharpJs,
      `JS parity mismatch for case "${tc.id}" (${tc.input}): got "${actual}", expected "${tc.expectedCSharpJs}"`,
    );
  }
});

test('P20: voiceSocket emits recoverable ws_reconnect_exhausted error after max reconnect attempts', async () => {
  const { createVoiceSocketClient } = await import('../../src/MediCareAI.Api/wwwroot/js/voiceSocket.js');
  const timers = [];
  const errors = [];
  const sockets = [];
  class DroppingWebSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 1;
      sockets.push(this);
    }
    send() {}
    close() { this.readyState = 3; }
  }
  const host = {
    location: { protocol: 'https:', host: 'localhost:5443' },
    WebSocket: DroppingWebSocket,
    setTimeout: (fn) => { timers.push(fn); return timers.length; },
    clearTimeout: () => {},
    performance: { now: () => 1000 },
  };
  const client = createVoiceSocketClient(host);
  const connPromise = client.connect({
    onError: (msg) => errors.push(msg),
  });
  // Initial handshake opens then drops cleanly -> exhausts all 5 reconnect attempts
  sockets[0].onmessage({ data: JSON.stringify({ type: 'ready', localSpeechAvailable: true }) });
  await connPromise;

  sockets[0].onclose();
  for (let i = 0; i < 6; i++) {
    const nextTimer = timers.pop();
    if (nextTimer) nextTimer();
    const latest = sockets[sockets.length - 1];
    if (latest && latest.onclose) latest.onclose();
  }
  assert.ok(
    errors.some((e) => e.code === 'ws_reconnect_exhausted' && e.recoverable === true),
    `Expected ws_reconnect_exhausted error callback, got: ${JSON.stringify(errors)}`,
  );
  client.disconnect();
});

test('P20: api client aborts hung requests with Arabic 504 timeout error instead of hanging indefinitely', async () => {
  const hungFetch = (_url, init) =>
    new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    });
  const client = createApiClient('', hungFetch, { default: 15 });
  await assert.rejects(
    () => client.getHealth(),
    (err) => err?.status === 504 && /انتهت مهلة الاتصال/.test(err?.message ?? ''),
  );
});

test('P20-R01: api client enforces end-to-end timeout across headers AND text/binary body reads while preserving explicit caller cancellation', async () => {
  const { API_TIMEOUTS_MS } = await import('../../src/MediCareAI.Api/wwwroot/js/api.js');
  // SILMA local speech timeout must safely exceed server SpeechWorkerClient's 30s TTS budget
  assert.ok(API_TIMEOUTS_MS.localSpeech >= 35000, `Expected localSpeech timeout >= 35s, got ${API_TIMEOUTS_MS.localSpeech}`);
  assert.ok(API_TIMEOUTS_MS.cloudSpeech >= 20000);

  // 1. Text body stalls AFTER headers resolve -> must still time out with 504 (never hang!)
  const hungTextBodyFetch = async () => ({
    ok: true,
    status: 200,
    text: () => new Promise(() => {}),
  });
  const clientTextHang = createApiClient('', hungTextBodyFetch, { default: 20 });
  await assert.rejects(
    () => clientTextHang.getCapabilities(),
    (err) => err?.status === 504 && /انتهت مهلة الاتصال/.test(err?.message ?? ''),
    'Stalled response.text() after headers MUST trigger 504 timeout',
  );

  // 2. Direct REST local SILMA speech stalls BEFORE headers AND AFTER headers (arrayBuffer hangs)
  const hungHeadersSpeech = (_url, init) =>
    new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    });
  const clientLocalSpeechHdrHang = createApiClient('', hungHeadersSpeech, { localSpeech: 20, cloudSpeech: 20 });
  await assert.rejects(
    () => clientLocalSpeechHdrHang.synthesizeLocalSpeech('مرحبًا بك'),
    (err) => err?.status === 504 && /الصوت المحلي/.test(err?.message ?? ''),
  );
  await assert.rejects(
    () => clientLocalSpeechHdrHang.synthesizeSpeech('مرحبًا بك'),
    (err) => err?.status === 504 && /الصوت السحابي/.test(err?.message ?? ''),
  );

  const hungBinaryBodyFetch = async () => ({
    ok: true,
    status: 200,
    arrayBuffer: () => new Promise(() => {}),
  });
  const clientBinaryHang = createApiClient('', hungBinaryBodyFetch, { localSpeech: 20, cloudSpeech: 20 });
  await assert.rejects(
    () => clientBinaryHang.synthesizeLocalSpeech('مرحبًا بك'),
    (err) => err?.status === 504 && /الصوت المحلي/.test(err?.message ?? ''),
    'Stalled local speech arrayBuffer() after headers MUST trigger 504 timeout',
  );
  await assert.rejects(
    () => clientBinaryHang.synthesizeSpeech('مرحبًا بك'),
    (err) => err?.status === 504 && /الصوت السحابي/.test(err?.message ?? ''),
    'Stalled cloud speech arrayBuffer() after headers MUST trigger 504 timeout',
  );

  // 3. Explicit caller cancellation (before headers AND mid-body) rejects with AbortError (NOT 504)
  //    and does not mix or interfere with a subsequent concurrent request.
  let callIndex = 0;
  const wavPayload = new Uint8Array([82, 73, 70, 70, 0, 0, 0, 0]).buffer;
  const mixedFetch = async (_url, init) => {
    const id = ++callIndex;
    if (id === 1) {
      // Request 1 hangs before headers until explicitly cancelled
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
      });
    }
    if (id === 2) {
      // Request 2 resolves headers immediately then stalls in arrayBuffer() until explicitly cancelled
      return { ok: true, status: 200, arrayBuffer: () => new Promise(() => {}) };
    }
    // Request 3 succeeds cleanly while requests 1 and 2 were cancelled
    return { ok: true, status: 200, arrayBuffer: async () => wavPayload };
  };
  const clientCancel = createApiClient('', mixedFetch, { localSpeech: 5000 });

  const ac1 = new AbortController();
  const p1 = clientCancel.synthesizeLocalSpeech('قديم 1', 'ar', ac1.signal);
  setTimeout(() => ac1.abort(), 10);
  await assert.rejects(() => p1, (err) => err?.name === 'AbortError');

  const ac2 = new AbortController();
  const p2 = clientCancel.synthesizeLocalSpeech('قديم 2', 'ar', ac2.signal);
  setTimeout(() => ac2.abort(), 10);
  await assert.rejects(() => p2, (err) => err?.name === 'AbortError');

  const ac3 = new AbortController();
  const okBuf = await clientCancel.synthesizeLocalSpeech('جديد 3', 'ar', ac3.signal);
  assert.equal(okBuf.byteLength, 8);
});

test('P22: product experience 2.0 unifies 5-tab navigation, real Home service hub, confirmed-only latest results, and GPU-friendly render tiers', async () => {
  const { productNav, productHome } = await import('../../src/MediCareAI.Api/wwwroot/js/productExperience.js');
  const { detectRenderTier } = await import('../../src/MediCareAI.Api/wwwroot/js/robotStateMachine.js');

  const navHtml = productNav('voice');
  for (const label of ['الرئيسية', 'الدردشة', 'يرعاني', 'السجل', 'الإعدادات']) {
    assert.ok(navHtml.includes(label), `Navigation missing expected Arabic label: ${label}`);
  }

  // Home with NO confirmed results must show honest empty state (NEVER fake numbers or unsupported sensors!)
  const emptyHome = productHome({ username: 'أحمد', deviceOnline: true, activeExam: false, summariesCount: 2, latestConfirmed: null });
  assert.ok(emptyHome.includes('لا توجد نتائج فحص مؤكدة بعد'));
  for (const svc of ['فحص شامل', 'قياس الحرارة', 'قياس نبض القلب', 'قياس تشبع الأكسجين', 'قياس الوزن', 'الدردشة الصحية', 'السجل والملخصات']) {
    assert.ok(emptyHome.includes(svc), `Home missing real service card: ${svc}`);
  }
  assert.equal(/ضغط الدم|المسافة بالسنتيمتر|تخطيط القلب|السكر/.test(emptyHome), false, 'Home must NOT advertise unsupported hardware features');

  // Home with confirmed results renders actual values & date with correct RTL direction on Arabic pulse unit
  const populatedHome = productHome({
    username: 'أحمد',
    deviceOnline: true,
    activeExam: false,
    summariesCount: 3,
    latestConfirmed: { temperatureC: 36.6, heartRateBpm: 74, spo2Percent: 98, dateLabel: '27 ديسمبر، 12:13 ص' },
  });
  assert.ok(populatedHome.includes('36.6 °C'));
  assert.ok(populatedHome.includes('<strong dir="rtl">74 نبضة/د</strong>'));
  assert.ok(populatedHome.includes('98 %'));
  assert.ok(populatedHome.includes('27 ديسمبر، 12:13 ص'));

  // GPU budget guard: high-tier WebGL caps DPR <= 1.5 and activeFps <= 45 to protect SILMA & Faster-Whisper
  const highTier = detectRenderTier({ navigator: { deviceMemory: 16, hardwareConcurrency: 12, userAgent: 'Chrome' }, innerWidth: 1920, devicePixelRatio: 2 });
  assert.ok(highTier.maxDpr <= 1.5 && highTier.activeFps <= 45, `Unexpected GPU budget: ${JSON.stringify(highTier)}`);
});

test('P22-R01 (FIX-02): authoritative latest confirmed examination validates device/status/endedAt, bounds requests, blocks stale races, and distinguishes empty vs error', async () => {
  const {
    validateConfirmedCompletedSnapshot,
    getCompletedSessionCandidates,
    resolveLatestConfirmedExam,
  } = await import('../../src/MediCareAI.Api/wwwroot/js/examNarration.js');

  const mkSnap = (overrides = {}) => ({
    sessionId: 'sess-ok',
    deviceId: 'esp32-a',
    sessionStatus: 'completed',
    startedAtUtc: '2026-12-26T10:00:00Z',
    endedAtUtc: '2026-12-26T10:02:00Z',
    surfaceTemperatureC: { value: 36.6, provenance: 'confirmed_stable' },
    heartRateBpm: { value: 74, provenance: 'confirmed_stable' },
    spo2Percent: { value: 98, provenance: 'confirmed_stable' },
    ...overrides,
  });

  // 1. Strict validation rejects active, cancelled, wrong device, missing endedAt, and unconfirmed single_reading
  assert.equal(validateConfirmedCompletedSnapshot(mkSnap({ sessionStatus: 'active' }), 'esp32-a').valid, false);
  assert.equal(validateConfirmedCompletedSnapshot(mkSnap({ sessionStatus: 'cancelled' }), 'esp32-a').valid, false);
  assert.equal(validateConfirmedCompletedSnapshot(mkSnap({ deviceId: 'esp32-other' }), 'esp32-a').valid, false);
  assert.equal(validateConfirmedCompletedSnapshot(mkSnap({ endedAtUtc: null }), 'esp32-a').valid, false);
  assert.equal(
    validateConfirmedCompletedSnapshot(
      mkSnap({
        surfaceTemperatureC: { value: 36.6, provenance: 'single_reading' },
        heartRateBpm: null,
        spo2Percent: null,
      }),
      'esp32-a',
    ).valid,
    false,
  );
  const validRes = validateConfirmedCompletedSnapshot(mkSnap(), 'esp32-a', {
    id: 'sess-ok',
    deviceId: 'esp32-a',
    status: 'completed',
    endedAtUtc: '2026-12-26T10:02:00Z',
  });
  assert.equal(validRes.valid, true);
  assert.equal(validRes.record.values.temperatureC, 36.6);
  assert.equal(validRes.record.values.heartRateBpm, 74);
  assert.equal(validRes.record.values.spo2Percent, 98);

  // 2. Picks newest completed confirmed session even when newer active/cancelled/empty sessions exist
  const sessions = [
    { id: 'sess-active', deviceId: 'esp32-a', status: 'active', startedAtUtc: '2026-12-26T12:00:00Z', endedAtUtc: null },
    { id: 'sess-cancel', deviceId: 'esp32-a', status: 'cancelled', startedAtUtc: '2026-12-26T11:30:00Z', endedAtUtc: '2026-12-26T11:31:00Z' },
    { id: 'sess-empty', deviceId: 'esp32-a', status: 'completed', startedAtUtc: '2026-12-26T11:00:00Z', endedAtUtc: '2026-12-26T11:01:00Z' },
    { id: 'sess-old', deviceId: 'esp32-a', status: 'completed', startedAtUtc: '2026-12-26T09:00:00Z', endedAtUtc: '2026-12-26T09:02:00Z' },
    { id: 'sess-newest-ok', deviceId: 'esp32-a', status: 'completed', startedAtUtc: '2026-12-26T10:00:00Z', endedAtUtc: '2026-12-26T10:02:00Z' },
    { id: 'sess-other-dev', deviceId: 'esp32-b', status: 'completed', startedAtUtc: '2026-12-26T13:00:00Z', endedAtUtc: '2026-12-26T13:02:00Z' },
  ];
  const candidates = getCompletedSessionCandidates(sessions, 'esp32-a', 6);
  assert.deepEqual(candidates.map((c) => c.id), ['sess-empty', 'sess-newest-ok', 'sess-old']);

  const fetchedIds = [];
  const resolved = await resolveLatestConfirmedExam('esp32-a', sessions, async (sid) => {
    fetchedIds.push(sid);
    if (sid === 'sess-empty') {
      return mkSnap({ sessionId: 'sess-empty', endedAtUtc: '2026-12-26T11:01:00Z', surfaceTemperatureC: null, heartRateBpm: null, spo2Percent: null });
    }
    if (sid === 'sess-newest-ok') {
      return mkSnap({ sessionId: 'sess-newest-ok', endedAtUtc: '2026-12-26T10:02:00Z' });
    }
    return mkSnap({ sessionId: 'sess-old', endedAtUtc: '2026-12-26T09:02:00Z', surfaceTemperatureC: { value: 35.1, provenance: 'confirmed_stable' } });
  });
  assert.equal(resolved.status, 'ready');
  assert.equal(resolved.record.sessionId, 'sess-newest-ok');
  assert.deepEqual(fetchedIds, ['sess-empty', 'sess-newest-ok'], 'Should stop immediately upon finding newest confirmed session');

  // 3. Bounded request cap (never fetches unbounded history)
  const manySessions = Array.from({ length: 12 }, (_, i) => ({
    id: `s-${i}`,
    deviceId: 'esp32-a',
    status: 'completed',
    startedAtUtc: `2026-12-26T0${i < 10 ? i : 9}:00:00Z`,
    endedAtUtc: `2026-12-26T${String(10 + i).padStart(2, '0')}:05:00Z`,
  }));
  let boundedCalls = 0;
  const emptyRes = await resolveLatestConfirmedExam(
    'esp32-a',
    manySessions,
    async (sid) => {
      boundedCalls += 1;
      return mkSnap({ sessionId: sid, surfaceTemperatureC: null, heartRateBpm: null, spo2Percent: null });
    },
    { maxCandidates: 4 },
  );
  assert.equal(boundedCalls, 4, 'Snapshot probing must be strictly bounded');
  assert.equal(emptyRes.status, 'incomplete_scan', 'Must not falsely claim empty when older completed sessions remain unchecked');
  assert.equal(emptyRes.hasMore, true);

  // 4. Stale race guard aborts mid-flight when device changes or user logs out
  let staleFlag = false;
  const staleRes = await resolveLatestConfirmedExam(
    'esp32-a',
    sessions,
    async (sid) => {
      staleFlag = true;
      return mkSnap({ sessionId: sid });
    },
    { isStale: () => staleFlag },
  );
  assert.equal(staleRes.status, 'stale');
  assert.equal(staleRes.record, null);

  // 5. Distinguishes network/server error from empty results, and rethrows 401
  const errRes = await resolveLatestConfirmedExam('esp32-a', [sessions[4]], async () => {
    throw new Error('HTTP 503');
  });
  assert.equal(errRes.status, 'error');
  assert.ok(errRes.error && errRes.error.includes('تعذر تحميل'));

  await assert.rejects(
    () =>
      resolveLatestConfirmedExam('esp32-a', [sessions[4]], async () => {
        const err = new Error('Unauthorized');
        err.status = 401;
        throw err;
      }),
    (err) => err?.status === 401,
  );
});

test('P22-R01 (FIX-03): Home distinguishes empty vs load-error results, clarifies shared Pulse+SpO2 sensor cycle, places services before latest card, and shows actionable offline notice', async () => {
  const { productHome } = await import('../../src/MediCareAI.Api/wwwroot/js/productExperience.js');

  const errorHome = productHome({
    username: 'أحمد',
    hasActiveDevice: true,
    deviceOnline: false,
    activeExam: false,
    latestConfirmed: null,
    latestConfirmedStatus: 'error',
    latestConfirmedError: 'تعذر تحميل آخر نتائج الفحص المؤكدة حاليًا.',
    examNotice: {
      kind: 'offline',
      message: 'جهاز الفحص غير متصل حاليًا. يرجى تشغيل الجهاز والتأكد من اتصاله بالشبكة ثم المحاولة مجددًا.',
    },
  });

  // Error state is distinct from empty state and offers retry
  assert.ok(errorHome.includes('product-home-latest-error'));
  assert.ok(errorHome.includes('تعذر تحميل آخر نتائج الفحص المؤكدة حاليًا.'));
  assert.equal(errorHome.includes('لا توجد نتائج فحص مؤكدة بعد'), false);

  // Shared Pulse + SpO2 sensor cycle is explicitly clarified on both cards
  assert.ok(errorHome.includes('يُقاس مع تشبع الأكسجين في دورة واحدة عبر حساس الإصبع المشترك'));
  assert.ok(errorHome.includes('يُقاس مع نبض القلب في دورة واحدة عبر حساس الإصبع المشترك'));
  assert.ok(errorHome.includes('حساس ودورة قياس مشتركة (النبض + الأكسجين)'));

  // Offline device notice is explicit and actionable
  assert.ok(errorHome.includes('id="home-exam-notice"'));
  assert.ok(errorHome.includes('فحص الإعدادات'));
  assert.ok(errorHome.includes('يتطلب اتصال الجهاز'));

  // Services grid is positioned BEFORE latest-results card so mobile users reach exam actions immediately
  assert.ok(
    errorHome.indexOf('class="product-service-grid"') < errorHome.indexOf('class="product-home-latest"'),
    'Exam service grid must appear before latest-results card for fast mobile access',
  );
});

test('P22-R01 (FIX-01): cloudSpeech.prepare() never hangs forever when AudioContext.resume() is blocked by browser autoplay policy', async () => {
  const { createCloudSpeechPlayer } = await import('../../src/MediCareAI.Api/wwwroot/js/cloudSpeech.js');

  class AutoplayBlockedAudioContext {
    constructor() {
      this.state = 'suspended';
    }
    resume() {
      // Simulates Chromium/Safari autoplay block where resume() stays pending indefinitely without a user gesture.
      return new Promise(() => {});
    }
  }

  const fakeHost = {
    AudioContext: AutoplayBlockedAudioContext,
    setTimeout,
    clearTimeout,
  };
  const player = createCloudSpeechPlayer(async () => new ArrayBuffer(0), fakeHost);
  const t0 = Date.now();
  const ready = await player.prepare(40);
  const elapsed = Date.now() - t0;
  assert.equal(ready, false, 'Blocked AudioContext must resolve false instead of hanging voiceInitInFlight forever');
  assert.ok(elapsed < 500, `Expected bounded prepare() resolution, got ${elapsed}ms`);
});

test('P23 (Track B): resolveLatestConfirmedExam flags incomplete_verification on newer-session error and incomplete_scan beyond cap', async () => {
  const { resolveLatestConfirmedExam } = await import('../../src/MediCareAI.Api/wwwroot/js/examNarration.js');

  const sessions = Array.from({ length: 8 }, (_, i) => ({
    id: `sess-${i}`,
    deviceId: 'esp32-p23',
    status: 'completed',
    startedAtUtc: `2026-12-26T0${i}:00:00Z`,
    endedAtUtc: `2026-12-26T${String(10 + i).padStart(2, '0')}:05:00Z`,
  }));

  // Case 1: Newest session (sess-7) fails to load, older session (sess-6) is valid -> MUST NOT report verified 'ready'!
  const incRes = await resolveLatestConfirmedExam('esp32-p23', sessions, async (sid) => {
    if (sid === 'sess-7') throw new Error('HTTP 503');
    return {
      sessionId: sid,
      deviceId: 'esp32-p23',
      sessionStatus: 'completed',
      startedAtUtc: '2026-12-26T06:00:00Z',
      endedAtUtc: '2026-12-26T16:05:00Z',
      surfaceTemperatureC: { value: 36.6, provenance: 'confirmed_stable' },
    };
  });
  assert.equal(incRes.status, 'incomplete_verification');
  assert.equal(incRes.verificationComplete, false);
  assert.ok(incRes.error && incRes.error.includes('تعذر التحقق من أحدث جلسة'));

  // Case 2: All 6 checked newest sessions are empty, but 2 older sessions exist beyond cap -> MUST NOT falsely report 'empty'!
  const scanRes = await resolveLatestConfirmedExam(
    'esp32-p23',
    sessions,
    async (sid) => ({
      sessionId: sid,
      deviceId: 'esp32-p23',
      sessionStatus: 'completed',
      startedAtUtc: '2026-12-26T00:00:00Z',
      endedAtUtc: '2026-12-26T12:05:00Z',
      surfaceTemperatureC: null,
      heartRateBpm: null,
      spo2Percent: null,
    }),
    { maxCandidates: 6 },
  );
  assert.equal(scanRes.status, 'incomplete_scan');
  assert.equal(scanRes.hasMore, true);
  assert.equal(scanRes.inspectedCount, 6);
  assert.equal(scanRes.totalCompletedCount, 8);
});

test('P23 (Track C & E): SVG health charts preserve null gaps on separate scales and Arabic RTL report enforces opt-in & honesty', async () => {
  const { buildGapAwareRuns, renderMetricChartCard, renderExamComparisonCard } = await import(
    '../../src/MediCareAI.Api/wwwroot/js/healthCharts.js'
  );
  const { renderHealthReportDocument } = await import(
    '../../src/MediCareAI.Api/wwwroot/js/healthReport.js'
  );

  // Gap splitting: [72, 74, null, 78, 80] -> 2 separate contiguous runs (never 0, never bridged!)
  const seriesWithGap = [
    { sessionId: 's1', timestampUtc: '2026-12-20T10:00:00Z', value: 72, source: 'simulation' },
    { sessionId: 's2', timestampUtc: '2026-12-21T10:00:00Z', value: 74, source: 'simulation' },
    { sessionId: 's3', timestampUtc: '2026-12-22T10:00:00Z', value: null, source: 'simulation' },
    { sessionId: 's4', timestampUtc: '2026-12-23T10:00:00Z', value: 78, source: 'simulation' },
    { sessionId: 's5', timestampUtc: '2026-12-24T10:00:00Z', value: 80, source: 'simulation' },
  ];
  const runs = buildGapAwareRuns(seriesWithGap);
  assert.equal(runs.length, 2);
  assert.deepEqual(runs[0].map((p) => p.value), [72, 74]);
  assert.deepEqual(runs[1].map((p) => p.value), [78, 80]);

  const chartHtml = renderMetricChartCard({
    id: 'heart-rate',
    title: 'معدل نبض القلب',
    unit: 'نبضة/د',
    decimals: 0,
    series: seriesWithGap,
  });
  assert.ok(chartHtml.includes('<svg'));
  assert.ok(chartHtml.includes('health-chart-gap'), 'Chart must render explicit gap marker for null readings');
  assert.equal((chartHtml.match(/<polyline /g) ?? []).length, 2, 'Null gap must split polyline into 2 runs');

  // Comparison honors missing values as غير متاح / غير قابل للمقارنة (never 0)
  const cmpHtml = renderExamComparisonCard(
    { endedAtUtc: '2026-12-24T10:00:00Z', surfaceTemperatureC: { value: 37.0 }, heartRateBpm: null, spo2Percent: { value: 98 } },
    { endedAtUtc: '2026-12-20T10:00:00Z', surfaceTemperatureC: { value: 36.6 }, heartRateBpm: { value: 74 }, spo2Percent: { value: 97 } },
  );
  assert.ok(cmpHtml.includes('غير متاح') && cmpHtml.includes('غير قابل للمقارنة'));
  assert.ok(cmpHtml.includes('+0.4 °C'));

  // Arabic RTL report renders identity, disclaimer, distinguishes unrequested vs missing metrics, and escapes XSS cleanly
  const reportHtml = renderHealthReportDocument({
    productNameAr: 'يرعاني',
    productSloganAr: 'نرعاك بين أهلك',
    generatedAtUtc: '2026-12-27T09:00:00Z',
    exam: {
      examScope: 'temperature',
      completionStatus: 'complete',
      startedAtUtc: '2026-12-27T08:50:00Z',
      endedAtUtc: '2026-12-27T08:52:00Z',
      surfaceTemperatureC: { value: 36.8, capturedAtUtc: '2026-12-27T08:51:00Z', provenance: 'confirmed_stable' },
      heartRateBpm: null,
      spo2Percent: null,
      unrequestedFields: ['heartRateBpm', 'spo2Percent'],
    },
    userProfile: { displayName: '<script>xss</script>أحمد', ageYears: 45 },
    reportedSymptoms: ['صداع'],
    linkedConversationSummary: null,
    previousComparison: null,
    missingMetrics: [],
    unrequestedMetrics: ['heartRateBpm', 'spo2Percent'],
    educationalDisclaimerAr: 'نموذج جامعي تعليمي لا يُعد تشخيصًا طبيًا.',
  });
  assert.ok(reportHtml.includes('dir="rtl"') && reportHtml.includes('يرعاني') && reportHtml.includes('نرعاك بين أهلك'));
  assert.ok(reportHtml.includes('36.8 °C') && reportHtml.includes('غير مطلوب في هذا الفحص'));
  assert.equal(reportHtml.includes('قياسات مطلوبة غير متاحة'), false, 'Complete temperature-only exam must not show missing-required warning');
  assert.equal(reportHtml.includes('<script>'), false, 'Report must escape user profile strings against XSS');
});

test('P23-R01: validateConfirmedCompletedSnapshot enforces exam scope and rejects out-of-scope measurements', async () => {
  const { validateConfirmedCompletedSnapshot } = await import('../../src/MediCareAI.Api/wwwroot/js/examNarration.js');

  const tempOnlyWithOutOfScope = validateConfirmedCompletedSnapshot(
    {
      sessionId: 'sess-temp-1',
      deviceId: 'esp32-1',
      examScope: 'temperature',
      sessionStatus: 'completed',
      startedAtUtc: '2026-12-27T08:00:00Z',
      endedAtUtc: '2026-12-27T08:02:00Z',
      surfaceTemperatureC: { value: 36.9, provenance: 'confirmed_stable' },
      heartRateBpm: { value: 88, provenance: 'confirmed_stable' },
      spo2Percent: { value: 98, provenance: 'confirmed_stable' },
    },
    'esp32-1',
  );
  assert.equal(tempOnlyWithOutOfScope.valid, true);
  assert.equal(tempOnlyWithOutOfScope.record.values.temperatureC, 36.9);
  assert.equal(tempOnlyWithOutOfScope.record.values.heartRateBpm, null, 'Out-of-scope HR must be excluded');
  assert.equal(tempOnlyWithOutOfScope.record.values.spo2Percent, null, 'Out-of-scope SpO2 must be excluded');
  assert.deepEqual(tempOnlyWithOutOfScope.record.missingFields, []);
  assert.deepEqual(tempOnlyWithOutOfScope.record.unrequestedFields, ['heartRateBpm', 'spo2Percent', 'weightKg']);

  const pulseOnlyWithOnlyOutOfScopeTemp = validateConfirmedCompletedSnapshot(
    {
      sessionId: 'sess-pulse-empty',
      deviceId: 'esp32-1',
      examScope: 'pulse',
      sessionStatus: 'completed',
      startedAtUtc: '2026-12-27T08:10:00Z',
      endedAtUtc: '2026-12-27T08:12:00Z',
      surfaceTemperatureC: { value: 36.8, provenance: 'confirmed_stable' },
      heartRateBpm: null,
      spo2Percent: null,
    },
    'esp32-1',
  );
  assert.equal(pulseOnlyWithOnlyOutOfScopeTemp.valid, false, 'Out-of-scope temp alone must NOT make pulse exam confirmed');
});

test('P24: Yemeni urgent safety, scoped exam offer detection, and newer-turn symptom correction override', async () => {
  const { detectOfferedExamScope, hasEmergencySymptoms, parseVoiceCommand } = await import(
    '../../src/MediCareAI.Api/wwwroot/js/voiceCommands.js'
  );
  const { extractRecentSymptomsAr } = await import(
    '../../src/MediCareAI.Api/wwwroot/js/examNarration.js'
  );

  // Yemeni urgent variants preempt exam commands
  assert.equal(hasEmergencySymptoms('صدري يعورني وثقل في الصدر'), true);
  assert.equal(hasEmergencySymptoms('ما اقدرش اتنفس ابدأ الفحص'), true);
  assert.equal(parseVoiceCommand('ما اقدرش اتنفس ابدأ الفحص'), null);

  // Scoped exam offer detection preserves exact suggested scope
  assert.equal(detectOfferedExamScope('هل ترغب في بدء قياس حرارة السطح الآن؟'), 'temperature');
  assert.equal(detectOfferedExamScope('هل تحب نقيس النبض والأكسجين الآن؟'), 'pulse');
  assert.equal(detectOfferedExamScope('يمكننا أخذ بعض القياسات الأولية. هل ترغب في بدء جلسة فحص؟'), 'full');
  assert.equal(detectOfferedExamScope('احرص على شرب الماء والراحة الليلة.'), null);

  // Newer user correction/negation overrides earlier turn symptom
  const corrected = extractRecentSymptomsAr([
    { role: 'user', content: 'راسي يعورني وفيني سخانة ومالي حيل' },
    { role: 'assistant', content: 'سلامتك، منذ متى؟' },
    { role: 'user', content: 'أقصد راحت السخونة، ما عنديش سخونة الحين، فقط صداع وتعب' },
  ]);
  assert.ok(corrected.includes('الصداع'));
  assert.ok(corrected.includes('الإرهاق والتعب'));
  assert.equal(corrected.includes('الشعور بالسخونة'), false, 'Later negation must remove earlier fever symptom');
});

test('P24-R01 (FIX-01 & FIX-02): attached-conjunction emergency precedence and clause-isolated exam offer scope', async () => {
  const { detectOfferedExamScope, hasEmergencySymptoms, isExamOfferText, parseVoiceCommand } = await import(
    '../../src/MediCareAI.Api/wwwroot/js/voiceCommands.js'
  );
  const { PRODUCT_IDENTITY } = await import('../../src/MediCareAI.Api/wwwroot/js/identity.js');

  // FIX-01: All independently reproduced attached-conjunction mixed-intent emergency inputs
  const urgentMixedCases = [
    'ابدأ الفحص وضيق نفس',
    'ابدأ الفحص وألم صدر',
    'ابدأ الفحص وصدري يوجعني',
    'ابدأ الفحص واغمي علي',
    'ابدأ الفحص وإغماء',
    'ابدأ الفحص وأَلَمٌ في الصَّدْر',
    'ابدأ الفحص وبضيق تنفس',
    'نعم وألم صدر',
    'أيوه وضيق نفس',
  ];
  for (const phrase of urgentMixedCases) {
    assert.equal(hasEmergencySymptoms(phrase), true, `Expected emergency detection for: ${phrase}`);
    assert.equal(parseVoiceCommand(phrase), null, `Emergency must preempt exam/confirm command for: ${phrase}`);
  }

  // Ordinary exam negations still do not start exams and do not falsely trigger emergency
  for (const neg of ['لا أريد أن أبدأ الفحص', 'ما أريدش أقيس الحرارة', 'ما اشتيش أفحص الحين']) {
    assert.equal(hasEmergencySymptoms(neg), false, `Ordinary negation must not trigger emergency: ${neg}`);
    assert.equal(parseVoiceCommand(neg), null, `Ordinary negation must not start exam: ${neg}`);
  }

  // FIX-02: All independently reproduced offered exam scope cases
  assert.equal(
    detectOfferedExamScope('ذكرت أن نبضك سريع. هل ترغب في بدء قياس حرارة السطح الآن؟'),
    'temperature',
    'Prior sentence mentioning pulse must not contaminate temperature offer',
  );
  assert.equal(
    detectOfferedExamScope('حرارة السطح غير متاحة. هل ترغب في قياس النبض؟'),
    'pulse',
    'Prior sentence mentioning temperature must not contaminate pulse offer',
  );
  assert.equal(
    detectOfferedExamScope('هل ترغب في بدء جلسة فحص حرارة السطح؟'),
    'temperature',
    'Targeted temperature session offer must preserve temperature scope',
  );
  assert.equal(
    detectOfferedExamScope('هل ترغب في قياس الحرارة أم النبض؟'),
    null,
    'Ambiguous alternative offer must require clarification, never expand to full',
  );
  assert.equal(isExamOfferText('هل ترغب في قياس الحرارة أم النبض؟'), false);
  assert.equal(
    detectOfferedExamScope('لا أنصحك الآن بقول هل ترغب في قياس الحرارة'),
    null,
    'Negated / meta-example phrase must not arm an actionable exam offer',
  );
  assert.equal(
    detectOfferedExamScope('مثال فقط: «هل ترغب في قياس حرارة السطح؟»'),
    null,
    'Quoted example phrase must not arm an actionable exam offer',
  );
  // Welcome greeting still resolves cleanly to full exam offer
  assert.equal(detectOfferedExamScope(PRODUCT_IDENTITY.welcomeGreetingAr), 'full');
});

test('P25 (G0, G3 & G5): shared safety fixtures, reminder voice parser, priority gate, and privacy-safe notifications', async () => {
  const { readFileSync } = await import('node:fs');
  const { detectOfferedExamScope, hasEmergencySymptoms, parseVoiceCommand } = await import(
    '../../src/MediCareAI.Api/wwwroot/js/voiceCommands.js'
  );
  const {
    buildSafeBrowserNotificationPayload,
    canAnnounceProactiveReminders,
    formatDueRemindersAnnouncementAr,
    parseReminderVoiceCommand,
  } = await import('../../src/MediCareAI.Api/wwwroot/js/reminderVoiceCommands.js');

  const fixtures = JSON.parse(
    readFileSync(new URL('../fixtures/safety_intent_fixtures.json', import.meta.url), 'utf8'),
  );

  // G0: Execute EVERY shared fixture case against frontend modules
  for (const item of fixtures.emergencyExpressions) {
    assert.equal(hasEmergencySymptoms(item.text), true, `Frontend missed emergency fixture: ${item.text}`);
    assert.equal(parseVoiceCommand(item.text), null, `Emergency must preempt exam command: ${item.text}`);
    assert.equal(parseReminderVoiceCommand(item.text), null, `Emergency must preempt reminder command: ${item.text}`);
  }
  for (const item of fixtures.negatedMeasurementScopes) {
    assert.equal(
      detectOfferedExamScope(item.reply),
      item.expectedScope,
      `Negated/scoped offer mismatch for '${item.reply}'`,
    );
  }
  for (const item of fixtures.ambiguousAndNonActionableOffers) {
    assert.equal(
      detectOfferedExamScope(item.reply),
      item.expectedScope,
      `Ambiguous/non-actionable offer mismatch for '${item.reply}'`,
    );
  }
  for (const item of fixtures.unclearMixedIntentCommands) {
    assert.equal(
      parseVoiceCommand(item.text),
      null,
      `Unclear mixed intent must NOT start exam: ${item.text}`,
    );
  }
  for (const item of fixtures.validDirectExamCommands) {
    const parsed = parseVoiceCommand(item.text);
    assert.equal(parsed?.type, 'start_exam', `Expected start_exam for '${item.text}'`);
    assert.equal(parsed?.scope, item.expectedScope, `Expected scope ${item.expectedScope} for '${item.text}'`);
  }

  // G3: Deterministic voice reminder intent parsing & ambiguity clarification
  const fixedNow = Date.parse('2026-06-15T06:00:00Z');
  const relCreate = parseReminderVoiceCommand('ذكرني بقياس الحرارة بعد ساعة', { nowMs: fixedNow, timeZoneId: 'Asia/Aden' });
  assert.equal(relCreate?.type, 'create_reminder');
  assert.equal(relCreate?.payload.category, 'examination');
  assert.equal(relCreate?.payload.examScope, 'temperature');
  assert.equal(relCreate?.payload.scheduledAtUtc, '2026-06-15T07:00:00.000Z');
  assert.ok(relCreate?.confirmationPromptAr.includes('هل أؤكد'));

  const dailyCreate = parseReminderVoiceCommand('ذكرني أتابع الصداع كل يوم الساعة 8 مساءً', { nowMs: fixedNow, timeZoneId: 'Asia/Aden' });
  assert.equal(dailyCreate?.type, 'create_reminder');
  assert.equal(dailyCreate?.payload.scheduleType, 'daily');
  assert.equal(dailyCreate?.payload.localTime, '20:00');

  const vagueTime = parseReminderVoiceCommand('ذكرني بقياس الحرارة لاحقًا', { nowMs: fixedNow });
  assert.equal(vagueTime?.type, 'clarify_reminder', 'Vague time must ask clarification instead of committing');

  const ambiguousMeridiem = parseReminderVoiceCommand('ذكرني بموعد العيادة غدًا الساعة 8', { nowMs: fixedNow });
  assert.equal(ambiguousMeridiem?.type, 'clarify_reminder', 'Ambiguous 12h clock without AM/PM must ask clarification');

  assert.equal(parseReminderVoiceCommand('ما هي تذكيراتي؟')?.type, 'list_reminders');
  assert.equal(parseReminderVoiceCommand('أكملت التذكير')?.type, 'complete_reminder');
  assert.deepEqual(parseReminderVoiceCommand('أجل التذكير 30 دقيقة'), { type: 'snooze_reminder', minutes: 30 });
  assert.equal(parseReminderVoiceCommand('تجاهل التذكير')?.type, 'dismiss_reminder');
  assert.equal(parseReminderVoiceCommand('ألغِ التذكير')?.type, 'cancel_reminder');

  // G3: Priority gate suppresses routine reminders during emergency, active exam, mic suspension, conversation, mute
  const baseAllowed = { proactiveEnabled: true, voiceActive: true };
  assert.equal(canAnnounceProactiveReminders(baseAllowed), true);
  assert.equal(canAnnounceProactiveReminders({ ...baseAllowed, proactiveEnabled: false }), false);
  assert.equal(canAnnounceProactiveReminders({ ...baseAllowed, emergencyActive: true }), false);
  assert.equal(canAnnounceProactiveReminders({ ...baseAllowed, activeExam: true }), false);
  assert.equal(canAnnounceProactiveReminders({ ...baseAllowed, micExamSuspended: true }), false);
  assert.equal(canAnnounceProactiveReminders({ ...baseAllowed, voiceThinking: true }), false);
  assert.equal(canAnnounceProactiveReminders({ ...baseAllowed, voiceSpeaking: true }), false);
  assert.equal(canAnnounceProactiveReminders({ ...baseAllowed, voiceMuted: true }), false);

  const spoken = formatDueRemindersAnnouncementAr([{ title: 'قياس حرارة السطح' }]);
  assert.ok(spoken.includes('قياس حرارة السطح'));

  // G5: Notification preview hides sensitive details by default
  const safeNotif = buildSafeBrowserNotificationPayload({ title: 'متابعة ألم الصداع الحاد' }, { sensitivePreview: false });
  assert.equal(safeNotif.body.includes('الصداع'), false, 'Default browser notification must NOT leak sensitive reminder title');
  const optInNotif = buildSafeBrowserNotificationPayload({ title: 'قياس الحرارة' }, { sensitivePreview: true });
  assert.equal(optInNotif.body.includes('قياس الحرارة'), true);
});

test('P26 (G0 & G3): authoritative conversation busy state (thinking + processing) and disconnect recovery across every exam phase', async () => {
  const { canAnnounceProactiveReminders, isConversationActive } = await import(
    '../../src/MediCareAI.Api/wwwroot/js/reminderVoiceCommands.js'
  );
  const { createGuidedExamController } = await import('../../src/MediCareAI.Api/wwwroot/js/guidedExam.js');

  // G0-4: Both 'thinking' AND 'processing' (plus active WS turn / TTS / chat request) MUST suppress routine reminders!
  for (const busyStatus of ['thinking', 'processing', 'speaking', 'confirming', 'listening_user']) {
    assert.equal(isConversationActive({ voiceStatus: busyStatus }), true, `Expected conversation active for status=${busyStatus}`);
    assert.equal(
      canAnnounceProactiveReminders({ proactiveEnabled: true, voiceActive: true, voiceStatus: busyStatus }),
      false,
      `Proactive reminders MUST be suppressed during voiceStatus=${busyStatus}`,
    );
  }
  assert.equal(
    canAnnounceProactiveReminders({ proactiveEnabled: true, voiceActive: true, voiceStatus: 'listening', activeWsTurnId: 42 }),
    false,
    'Active WSS turn must suppress routine reminders',
  );
  assert.equal(
    canAnnounceProactiveReminders({ proactiveEnabled: true, voiceActive: true, voiceStatus: 'ready' }),
    true,
    'Idle ready state allows proactive reminder reservation',
  );

  // G3: Disconnect during EVERY examination phase (Step 0 presence, Step 1 temp, Step 2 pulse) preserves accepted measurements & recovers cleanly!
  const g = createGuidedExamController({ cooldownMs: 15000, stepTimeoutMs: 30000 });
  const devOn = { deviceId: 'esp-p26', active: true, connectionStatus: 'online' };
  const devOff = { deviceId: 'esp-p26', active: true, connectionStatus: 'offline' };
  const sess = { id: 'sess-p26-disc', deviceId: 'esp-p26', status: 'active' };
  const mk = (sec, fields = {}) => ({
    id: `p26-r-${sec}`,
    receivedAtUtc: new Date(sec * 1000).toISOString(),
    deviceId: 'esp-p26',
    sessionId: 'sess-p26-disc',
    objectDetected: true,
    temperatureC: null,
    heartRateBpm: null,
    spo2Percent: null,
    ...fields,
  });

  // Phase 0 (presence): disconnect -> reconnect -> presence completes to temperature
  assert.equal(g.evaluate({ device: devOn, session: sess, latestReading: null, nowMs: 1000 })?.key, 'presence');
  assert.equal(g.evaluate({ device: devOff, session: sess, latestReading: null, nowMs: 2000 })?.key, 'offline');
  assert.equal(g.evaluate({ device: devOn, session: sess, latestReading: null, nowMs: 3000 })?.key, 'presence');
  assert.equal(g.evaluate({ device: devOn, session: sess, latestReading: mk(4), nowMs: 4000 }), null);
  assert.equal(g.evaluate({ device: devOn, session: sess, latestReading: mk(5), nowMs: 5000 })?.key, 'temperature');

  // Phase 1 (temperature): disconnect mid-step -> reconnect -> locks temperature
  assert.equal(g.evaluate({ device: devOff, session: sess, latestReading: null, nowMs: 6000 })?.key, 'offline');
  assert.equal(g.evaluate({ device: devOn, session: sess, latestReading: null, nowMs: 7000 })?.key, 'temperature');
  assert.equal(g.evaluate({ device: devOn, session: sess, latestReading: mk(8, { temperatureC: 36.5 }), nowMs: 8000 }), null);
  assert.equal(g.evaluate({ device: devOn, session: sess, latestReading: mk(9, { temperatureC: 36.6 }), nowMs: 9000 })?.key, 'pulse');
  assert.equal(g.progress().results.temperatureC, 36.6);

  // Phase 2 (pulse): disconnect mid-step -> reconnect -> accepted temperature preserved & advances to weight!
  assert.equal(g.evaluate({ device: devOff, session: sess, latestReading: null, nowMs: 10000 })?.key, 'offline');
  assert.equal(g.progress().results.temperatureC, 36.6, 'Disconnect during pulse must preserve accepted temperature');
  assert.equal(g.evaluate({ device: devOn, session: sess, latestReading: null, nowMs: 11000 })?.key, 'pulse');
  assert.equal(g.evaluate({ device: devOn, session: sess, latestReading: mk(12, { heartRateBpm: 74, spo2Percent: 98 }), nowMs: 12000 }), null);
  assert.equal(g.evaluate({ device: devOn, session: sess, latestReading: mk(13, { heartRateBpm: 75, spo2Percent: 98 }), nowMs: 13000 })?.key, 'weight');
  // Phase 3 (weight): disconnect mid-step -> reconnect -> accepted temp/HR/SpO2 preserved & stable weight completes!
  assert.equal(g.evaluate({ device: devOff, session: sess, latestReading: null, nowMs: 14000 })?.key, 'offline');
  assert.equal(g.evaluate({ device: devOn, session: sess, latestReading: null, nowMs: 15000 })?.key, 'weight');
  assert.equal(g.evaluate({ device: devOn, session: sess, latestReading: mk(16, { weightKg: 60.45, weightStable: true }), nowMs: 16000 })?.key, 'complete');
  assert.equal(g.progress().results.temperatureC, 36.6);
  assert.equal(g.progress().results.heartRateBpm, 75);
  assert.equal(g.progress().results.spo2Percent, 98);
  assert.equal(g.progress().results.weightKg, 60.45);
});

test('P26-R01 (FIX-02): reminder delivery acknowledges ONLY after actual audio playback starts and releases on decode/suspend/cancel/disconnect/stale callbacks', async () => {
  const { readFileSync } = await import('node:fs');
  const { createCloudSpeechPlayer } = await import('../../src/MediCareAI.Api/wwwroot/js/cloudSpeech.js');
  const { createReminderDeliveryTracker } = await import('../../src/MediCareAI.Api/wwwroot/js/reminderDelivery.js');

  // Static invariant: onAudioChunk in app.js MUST NEVER acknowledge reminder delivery upon chunk arrival.
  const appSrc = readFileSync(new URL('../../src/MediCareAI.Api/wwwroot/js/app.js', import.meta.url), 'utf8');
  const chunkBlock = appSrc.match(/onAudioChunk:\s*\([^)]*\)\s*=>\s*\{[\s\S]*?\n\s*\},/);
  assert.ok(chunkBlock, 'Expected onAudioChunk handler in app.js');
  assert.equal(/confirmPlaybackStarted|ackReminderDelivery|pendingReminderDelivery/.test(chunkBlock[0]), false,
    'FIX-02 VIOLATION: onAudioChunk must not acknowledge reminder delivery before audio decoding/playback');

  // 1. Invalid WAV bytes -> decode fails -> { acks: 0, starts: 0, errors: 1, releases: 1 }!
  {
    let acks = 0, starts = 0, errors = 0, releases = 0;
    const tracker = createReminderDeliveryTracker();
    const fakeHost = {
      AudioContext: class {
        constructor() { this.state = 'running'; this.currentTime = 0; }
        resume() { return Promise.resolve(); }
        createAnalyser() { return { fftSize: 512, connect() {} }; }
        decodeAudioData() { return Promise.reject(new Error('invalid_wav_bytes')); }
      },
      setTimeout, clearTimeout,
    };
    const player = createCloudSpeechPlayer(async () => new ArrayBuffer(0), fakeHost);
    tracker.arm({
      reservationToken: 'tok-invalid-wav',
      reminderIds: ['rem-1'],
      speakToken: 10,
      authEpoch: 1,
      onAck: () => { acks++; },
      onRelease: () => { releases++; },
    });
    tracker.bindTurn({ speakToken: 10, authEpoch: 1, turnId: 99 });
    const streamTok = player.beginStream({
      onStart: () => { starts++; tracker.confirmPlaybackStarted({ speakToken: 10, authEpoch: 1, turnId: 99 }); },
      onError: (e) => { errors++; tracker.abort({ speakToken: 10, authEpoch: 1, turnId: 99, reason: e.message }); },
    });
    // Use >=44-byte invalid WAV payload so enqueueWavBuffer enters decodeAudioData() and fails decoding.
    player.enqueueWavBuffer(new Uint8Array(64).buffer, streamTok, { index: 0, text: 'تذكير' });
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual({ acks, starts, errors, releases }, { acks: 0, starts: 0, errors: 1, releases: 1 });
  }

  // 2. Suspended AudioContext -> cannot resume -> { acks: 0, starts: 0, errors: 1, releases: 1 }!
  {
    let acks = 0, starts = 0, errors = 0, releases = 0;
    const tracker = createReminderDeliveryTracker();
    const fakeHost = {
      AudioContext: class {
        constructor() { this.state = 'suspended'; this.currentTime = 0; }
        resume() { return Promise.resolve(); } // stays suspended (autoplay blocked)
        createAnalyser() { return { fftSize: 512, connect() {} }; }
        decodeAudioData() { return Promise.resolve({ duration: 0.5 }); }
      },
      setTimeout, clearTimeout,
    };
    const player = createCloudSpeechPlayer(async () => new ArrayBuffer(0), fakeHost);
    tracker.arm({
      reservationToken: 'tok-suspended',
      reminderIds: ['rem-2'],
      speakToken: 11,
      authEpoch: 1,
      onAck: () => { acks++; },
      onRelease: () => { releases++; },
    });
    tracker.bindTurn({ speakToken: 11, authEpoch: 1, turnId: 100 });
    const streamTok = player.beginStream({
      onStart: () => { starts++; tracker.confirmPlaybackStarted({ speakToken: 11, authEpoch: 1, turnId: 100 }); },
      onError: (e) => { errors++; tracker.abort({ speakToken: 11, authEpoch: 1, turnId: 100, reason: e.message }); },
    });
    player.enqueueWavBuffer(new Uint8Array(64).buffer, streamTok, { index: 0, text: 'تذكير' });
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual({ acks, starts, errors, releases }, { acks: 0, starts: 0, errors: 1, releases: 1 });
  }

  // 3. Interrupted playback / connection loss before decode finishes -> { acks: 0, releases: 1 }!
  {
    let acks = 0, releases = 0;
    let resolveDecode;
    const tracker = createReminderDeliveryTracker();
    const fakeHost = {
      AudioContext: class {
        constructor() { this.state = 'running'; this.currentTime = 0; }
        resume() { return Promise.resolve(); }
        createAnalyser() { return { fftSize: 512, connect() {} }; }
        decodeAudioData() { return new Promise((res) => { resolveDecode = res; }); }
        createBufferSource() { return { connect() {}, start() {} }; }
      },
      setTimeout, clearTimeout,
    };
    const player = createCloudSpeechPlayer(async () => new ArrayBuffer(0), fakeHost);
    tracker.arm({
      reservationToken: 'tok-interrupted',
      reminderIds: ['rem-3'],
      speakToken: 12,
      authEpoch: 2,
      onAck: () => { acks++; },
      onRelease: () => { releases++; },
    });
    tracker.bindTurn({ speakToken: 12, authEpoch: 2, turnId: 101 });
    const streamTok = player.beginStream({
      onStart: () => { tracker.confirmPlaybackStarted({ speakToken: 12, authEpoch: 2, turnId: 101 }); },
      onError: () => { tracker.abort({ speakToken: 12, authEpoch: 2, turnId: 101, reason: 'err' }); },
    });
    player.enqueueWavBuffer(new Uint8Array(64).buffer, streamTok);
    // Simulate emergency preemption / WS connection loss BEFORE decodeAudioData resolves!
    player.stop();
    tracker.abort({ force: true, reason: 'ws_closed' });
    resolveDecode?.({ duration: 0.5 });
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual({ acks, releases }, { acks: 0, releases: 1 });
  }

  // 4. Normal valid playback + duplicate & stale callbacks (wrong turn/token/epoch) -> acks ONCE and never touches newer reminder!
  {
    const ackedTokens = [];
    const releasedTokens = [];
    const tracker = createReminderDeliveryTracker();
    const fakeHost = {
      AudioContext: class {
        constructor() { this.state = 'running'; this.currentTime = 0; }
        resume() { return Promise.resolve(); }
        createAnalyser() { return { fftSize: 512, connect() {} }; }
        decodeAudioData() { return Promise.resolve({ duration: 0.25 }); }
        createBufferSource() { return { connect() {}, start() {} }; }
      },
      setTimeout, clearTimeout,
    };
    const player = createCloudSpeechPlayer(async () => new ArrayBuffer(0), fakeHost);
    tracker.arm({
      reservationToken: 'tok-ok-1',
      reminderIds: ['rem-4'],
      speakToken: 20,
      authEpoch: 3,
      onAck: (t) => ackedTokens.push(t),
      onRelease: (t) => releasedTokens.push(t),
    });
    tracker.bindTurn({ speakToken: 20, authEpoch: 3, turnId: 200 });

    // Stale callbacks from wrong epoch, wrong speakToken, or wrong turnId MUST be ignored
    assert.equal(tracker.confirmPlaybackStarted({ speakToken: 20, authEpoch: 2, turnId: 200 }), false);
    assert.equal(tracker.confirmPlaybackStarted({ speakToken: 19, authEpoch: 3, turnId: 200 }), false);
    assert.equal(tracker.confirmPlaybackStarted({ speakToken: 20, authEpoch: 3, turnId: 199 }), false);
    assert.equal(ackedTokens.length, 0);

    const streamTok = player.beginStream({
      onStart: () => { tracker.confirmPlaybackStarted({ speakToken: 20, authEpoch: 3, turnId: 200 }); },
      onError: () => { tracker.abort({ speakToken: 20, authEpoch: 3, turnId: 200 }); },
    });
    player.enqueueWavBuffer(new Uint8Array(64).buffer, streamTok);
    await new Promise((r) => setTimeout(r, 30));
    // Duplicate start callback after ack MUST be ignored
    assert.equal(tracker.confirmPlaybackStarted({ speakToken: 20, authEpoch: 3, turnId: 200 }), false);
    assert.deepEqual(ackedTokens, ['tok-ok-1']);
    assert.deepEqual(releasedTokens, []);

    // Arm a brand-new reminder for next authEpoch; stale abort from old turn MUST NOT release it!
    tracker.arm({
      reservationToken: 'tok-ok-2',
      reminderIds: ['rem-5'],
      speakToken: 21,
      authEpoch: 4,
      onAck: (t) => ackedTokens.push(t),
      onRelease: (t) => releasedTokens.push(t),
    });
    assert.equal(tracker.abort({ speakToken: 20, authEpoch: 3, turnId: 200, reason: 'stale_err' }), false);
    assert.equal(tracker.getActive()?.reservationToken, 'tok-ok-2');
    assert.deepEqual(releasedTokens, []);
  }
});

test('P27-B01: Arabic weight voice intents, guided weight exam mic isolation, kg-only narration, and reports', () => {
  // 1. Voice intent recognition for Yemeni & MSA weight requests, negations, consultation & emergency override
  assert.deepEqual(parseVoiceCommand('اشتي أقيس وزني'), { type: 'start_exam', scope: 'weight', direct: true });
  assert.deepEqual(parseVoiceCommand('أريد أقيس وزني'), { type: 'start_exam', scope: 'weight', direct: true });
  assert.deepEqual(parseVoiceCommand('قياس الوزن'), { type: 'start_exam', scope: 'weight', direct: true });
  assert.deepEqual(parseVoiceCommand('measure my weight'), { type: 'start_exam', scope: 'weight', direct: true });
  assert.equal(parseVoiceCommand('ما أريدش أقيس وزني'), null);
  assert.equal(parseVoiceCommand('أريد أنقص وزني'), null);
  assert.equal(parseVoiceCommand('عندي ألم شديد في الصدر اشتي أقيس وزني'), null);
  assert.equal(hasEmergencySymptoms('عندي ألم شديد في الصدر اشتي أقيس وزني'), true);
  assert.equal(detectOfferedExamScope('هل ترغب في قياس وزنك الآن؟'), 'weight');
  assert.equal(detectOfferedExamScope('هل ترغب في قياس الوزن أم الحرارة؟'), null);

  // 2. Guided weight examination: mic suspension, rejects unstable/zero frames, accepts stable 59.45 kg
  const ctrl = createGuidedExamController({ cooldownMs: 25000, stepTimeoutMs: 45000 });
  const device = { deviceId: 'esp32-scale-01', active: true, connectionStatus: 'online', scaleConnected: true };
  const session = { id: 'sess-w-1', deviceId: 'esp32-scale-01', status: 'active', examScope: 'weight' };
  ctrl.setScope('weight');

  const cueStart = ctrl.evaluate({ device, session, latestReading: null, nowMs: 1000 });
  assert.equal(cueStart?.key, 'weight');
  assert.match(cueStart.text, /تفضل بالوقوف على الميزان وانتظر حتى تستقر القراءة/);
  assert.equal(ctrl.progress().isAcquiringMeasurement, true, 'Mic MUST be suspended during weight measurement');

  // Unstable live frame (0xA0) and zero-weight frame must NOT complete the step
  const liveUnstable = {
    id: 'r-live-1',
    deviceId: 'esp32-scale-01',
    sessionId: 'sess-w-1',
    receivedAtUtc: new Date(2000).toISOString(),
    weightKg: 59.1,
    weightStable: false,
  };
  assert.equal(ctrl.evaluate({ device, session, latestReading: liveUnstable, nowMs: 2500 }), null);
  assert.equal(ctrl.progress().results.weightKg, undefined);

  const zeroFrame = {
    id: 'r-zero-1',
    deviceId: 'esp32-scale-01',
    sessionId: 'sess-w-1',
    receivedAtUtc: new Date(3000).toISOString(),
    weightKg: 0,
    weightStable: true,
  };
  assert.equal(ctrl.evaluate({ device, session, latestReading: zeroFrame, nowMs: 3500 }), null);

  // Physically verified stable frame 59.45 kg completes the weight exam cleanly
  const stableFrame = {
    id: 'r-stable-1',
    deviceId: 'esp32-scale-01',
    sessionId: 'sess-w-1',
    receivedAtUtc: new Date(4000).toISOString(),
    weightKg: 59.45,
    weightStable: true,
    weightSource: 'ble_scale_if_fff0',
  };
  const cueDone = ctrl.evaluate({ device, session, latestReading: stableFrame, nowMs: 4500 });
  assert.equal(cueDone?.key, 'complete');
  assert.equal(ctrl.progress().results.weightKg, 59.45);

  // 3. Authoritative narration: kg ONLY (zero pounds/lb!), BMI only when calculated, non-clinical framing
  const snapWeight = {
    sessionId: 'sess-w-1',
    deviceId: 'esp32-scale-01',
    sessionStatus: 'completed',
    examScope: 'weight',
    endedAtUtc: new Date(5000).toISOString(),
    weightKg: { value: 59.45, provenance: 'confirmed_stable', unit: 'kg', capturedAtUtc: new Date(4000).toISOString() },
    bmi: { value: 20.6, provenance: 'server_calculated', unit: 'kg/m²', capturedAtUtc: new Date(4000).toISOString() },
    heightCmUsedForBmi: 170.0,
    bodyComposition: null,
  };
  const narration = buildAuthoritativeResultNarration(snapWeight, { scope: 'weight' });
  assert.equal(narration.hasConfirmedResults, true);
  assert.match(narration.spokenText, /59 فاصلة 45 كيلوغرام/);
  assert.match(narration.spokenText, /مؤشر كتلة الجسم المحسوب 20 فاصلة 6/);
  assert.doesNotMatch(narration.spokenText, /\blb\b|باوند|رطل/i, 'Pounds must NEVER be pronounced');

  // Speech formatter: kg & BMI spoken cleanly in Arabic
  const formatted = formatTextForSpeech('الوزن 18.15 kg ومؤشر BMI هو 20.6 kg/m²', 'ar-SA');
  assert.match(formatted, /18 فاصلة 15 كيلوغرام/);
  assert.match(formatted, /مؤشر كتلة الجسم/);

  // 4. Health report & comparison card: kg ONLY, hides body composition when unavailable, shows only when verified
  const reportHtmlNoBc = renderHealthReportDocument({
    productNameAr: 'يرعاني',
    productSloganAr: 'نرعاك بين أهلك',
    generatedAtUtc: new Date(6000).toISOString(),
    exam: {
      examScope: 'weight',
      completionStatus: 'complete',
      startedAtUtc: new Date(1000).toISOString(),
      endedAtUtc: new Date(5000).toISOString(),
      weightKg: snapWeight.weightKg,
      bmi: snapWeight.bmi,
      heightCmUsedForBmi: 170.0,
      bodyComposition: null,
    },
    missingMetrics: [],
    unrequestedMetrics: ['temperatureC', 'heartRateBpm', 'spo2Percent'],
  });
  assert.match(reportHtmlNoBc, /59\.45 kg/);
  assert.match(reportHtmlNoBc, /20\.6 kg\/m²/);
  assert.doesNotMatch(reportHtmlNoBc, /تقديرات تركيب الجسم المتوفرة/, 'Must hide body composition table when unavailable');
  assert.doesNotMatch(reportHtmlNoBc, /\blb\b|باوند|رطل/i, 'Must NEVER display pounds in reports');

  // 5. P27-B01-R01: guidedExam rejects stale weight before acquisitionFloorTsMs and unverified/mismatched bodyComposition
  {
    const g = createGuidedExamController({ cooldownMs: 25000, stepTimeoutMs: 45000 });
    const dev = { deviceId: 'esp32-scale-01', active: true, connectionStatus: 'online', scaleConnected: true };
    const ses = { id: 'sess-r01', deviceId: 'esp32-scale-01', status: 'active', examScope: 'weight' };
    g.setScope('weight');
    g.evaluate({ device: dev, session: ses, latestReading: null, nowMs: 1000 });
    g.setInstructionSpeaking(true, 1000);
    g.setInstructionSpeaking(false, 5000); // acquisitionFloorTsMs anchored to 5000

    // Stale stable reading captured BEFORE instruction ended (t=3000 < 5000) MUST be rejected!
    assert.equal(
      g.evaluate({
        device: dev,
        session: ses,
        latestReading: {
          id: 'r-stale-pre-floor',
          deviceId: 'esp32-scale-01',
          sessionId: 'sess-r01',
          receivedAtUtc: new Date(3000).toISOString(),
          weightKg: 59.45,
          weightStable: true,
        },
        nowMs: 5200,
      }),
      null,
    );
    assert.equal(g.progress().results.weightKg, undefined);

    // Fresh stable IF reading with unverified bodyComposition source MUST accept weight ONLY and drop bodyComposition!
    const done = g.evaluate({
      device: dev,
      session: ses,
      latestReading: {
        id: 'r-fresh-unver-bc',
        deviceId: 'esp32-scale-01',
        sessionId: 'sess-r01',
        receivedAtUtc: new Date(5500).toISOString(),
        weightKg: 18.15,
        weightStable: true,
        weightSource: 'ble_scale_if_fff0',
        measurementCycleId: 'gen-1-c2',
        bodyComposition: { bodyFatPercent: 21.4, source: 'ble_scale_if_fff0', measurementCycleId: 'gen-1-c2' },
      },
      nowMs: 5600,
    });
    assert.equal(done?.key, 'complete');
    assert.equal(g.progress().results.weightKg, 18.15);
    assert.equal(g.progress().results.bodyComposition, undefined);
  }
});

test('P27-B02: Dual-ESP32 station controls, separate technical diagnostics, audioOwner fallback, and complementary HC-SR04 positioning cues', async () => {
  const {
    formatPositioningGuidanceAr,
    renderStationControlSection,
    renderDualEsp32DiagnosticsSection,
  } = await import('../../src/MediCareAI.Api/wwwroot/js/productExperience.js');

  // 1. Complementary HC-SR04 positioning cues (never replaces HW-511 or claims human presence)
  assert.equal(formatPositioningGuidanceAr(null), null);
  assert.equal(formatPositioningGuidanceAr({ positioningStatus: 'unavailable', distanceMm: null }), null);
  assert.match(formatPositioningGuidanceAr({ positioningStatus: 'too_close', distanceMm: 100 }).text, /تراجع قليلًا/);
  assert.match(formatPositioningGuidanceAr({ positioningStatus: 'too_far', distanceMm: 650 }).text, /اقترب قليلًا/);
  assert.match(formatPositioningGuidanceAr({ positioningStatus: 'in_range', distanceMm: 280 }).text, /المسافة مناسبة/);

  // 2. Station control card reflects audioOwner and seamless browser fallback when ESP32 #2 is offline
  const fallbackHtml = renderStationControlSection({
    station: {
      stationId: 'station-01',
      sensorDeviceId: 'yaraani-sensor-01',
      audioDeviceId: 'yaraani-audio-01',
      isBound: true,
      isBoundToCurrentUser: true,
      audioOwnerPreference: 'auto',
      activeAudioOwner: 'web_client',
      audioNodeSocketConnected: false,
      audioFallbackToBrowser: true,
      sensorNode: { deviceId: 'yaraani-sensor-01', active: true, connectionStatus: 'online' },
      audioNode: { deviceId: 'yaraani-audio-01', active: true, connectionStatus: 'offline' },
    },
  });
  assert.match(fallbackHtml, /يعمل الصوت تلقائيًا عبر المتصفح/);
  assert.match(fallbackHtml, /station-audio-owner-select/);

  // 3. Separate technical diagnostics shows both ESP32 boards & honest LM386 bench_limited status
  const diagHtml = renderDualEsp32DiagnosticsSection({
    station: {
      stationId: 'station-01',
      audioNodeSocketConnected: true,
      activeAudioOwner: 'physical_device',
      sensorNode: {
        deviceId: 'yaraani-sensor-01',
        active: true,
        connectionStatus: 'online',
        scaleConnected: true,
        scaleProtocol: 'ble_scale_if_fff0',
        firmwareVersion: '0.14.2-p27b02-sensor',
        diagnostics: { mlxReady: true, maxReady: true, distanceReady: true, freeHeapBytes: 118400, maxPulseGapMs: 42 },
      },
      audioNode: {
        deviceId: 'yaraani-audio-01',
        active: true,
        connectionStatus: 'online',
        firmwareVersion: '0.14.2-p27b02-audio',
        diagnostics: { micReady: true, speakerReady: true, audioOutputSafetyMode: 'bench_limited', sampleRateHz: 8000, freeHeapBytes: 142000 },
      },
    },
    latestReading: { distanceMm: 280, positioningStatus: 'in_range' },
  });
  assert.match(diagHtml, /yaraani-sensor-01/);
  assert.match(diagHtml, /yaraani-audio-01/);
  assert.match(diagHtml, /bench_limited/);
  assert.match(diagHtml, /280 mm/);
  assert.match(diagHtml, /42 ms/);
});

test('P27-B02-R02: physical_device audioOwner blocks browser mic/WSS/TTS completely, routes speech to /stations/speak, and falls back seamlessly on disconnect', async () => {
  const { mountApp } = await import('../../src/MediCareAI.Api/wwwroot/js/app.js');

  const counts = {
    wsConnect: 0,
    wsStartMic: 0,
    wsDisconnect: 0,
    wsSpeakLocal: 0,
    localPrepare: 0,
    localSpeak: 0,
    localStop: 0,
    cloudSpeak: 0,
    voiceSpeak: 0,
    voiceListen: 0,
    voiceStopSpeaking: 0,
    stationSpeakCalls: [],
  };

  let hubHandlers = null;
  let clickHandler = null;
  const mockRoot = {
    innerHTML: '',
    contains: () => true,
    addEventListener: (type, fn) => {
      if (type === 'click') clickHandler = fn;
    },
    removeEventListener: () => {},
    querySelector: () => null,
    querySelectorAll: () => [],
  };

  const stationPhysical = {
    stationId: 'station-01',
    sensorDeviceId: 'esp32-medical-demo',
    audioDeviceId: 'yaraani-audio-01',
    isBound: true,
    isBoundToCurrentUser: true,
    boundUsername: 'admin',
    leaseMode: 'timed_session',
    audioOwnerPreference: 'auto',
    activeAudioOwner: 'physical_device',
    audioNodeSocketConnected: true,
    audioFallbackToBrowser: false,
    sensorNode: { deviceId: 'esp32-medical-demo', active: true, connectionStatus: 'online', nodeRole: 'sensor' },
    audioNode: { deviceId: 'yaraani-audio-01', active: true, connectionStatus: 'online', nodeRole: 'audio' },
  };

  const mockApi = {
    getHealth: async () => ({ status: 'ready', serverTimeUtc: new Date().toISOString() }),
    getCapabilities: async () => ({ localSpeechConfigured: true, aiExternalConsentRequired: false, deviceOnlineWindowSeconds: 60, serverTimeUtc: new Date().toISOString() }),
    getCurrentAuth: async () => ({ authenticated: true, username: 'admin', role: 'admin', authMethod: 'cookie' }),
    listDevices: async () => [stationPhysical.sensorNode, stationPhysical.audioNode],
    listStations: async () => [stationPhysical],
    getLatestReading: async () => null,
    getReadingHistory: async () => [],
    listSessions: async () => [],
    getPreferences: async () => ({ autoSaveVoiceSummaries: false, externalAiConsentDefault: true, voicePrivacyPromptCompleted: true }),
    listConversationSummaries: async () => [],
    getHealthProfile: async () => null,
    listPersonalExams: async () => ({ items: [], totalCount: 0, page: 1, pageSize: 15, hasMore: false }),
    getLatestConfirmedExam: async () => ({ status: 'empty', record: null }),
    listReminders: async () => [],
    getPersonalFollowUp: async () => ({ items: [] }),
    getSpeechStatus: async () => ({ localWorkerReady: true, sttEngine: 'faster-whisper', ttsEngine: 'silma-tts', device: 'cuda' }),
    speakOnStation: async (stationId, payload) => {
      counts.stationSpeakCalls.push({ stationId, payload });
      return { delivered: true, activeAudioOwner: 'physical_device', fallbackToBrowser: false, turnId: 1 };
    },
  };

  const mockRealtime = {
    start: async (handlers) => { hubHandlers = handlers; handlers.onStatusChange?.('connected'); },
    stop: async () => {},
  };

  const mockVoiceSocket = {
    connect: async () => { counts.wsConnect += 1; return { localSpeechAvailable: true }; },
    disconnect: () => { counts.wsDisconnect += 1; },
    isConnected: () => false,
    isMicActive: () => false,
    startMicCapture: async () => { counts.wsStartMic += 1; return true; },
    setMuted: () => {},
    setSuspended: () => {},
    setRobotSpeaking: () => {},
    setRobotBusy: () => {},
    updateConfig: () => {},
    cancel: () => {},
    speakLocal: () => { counts.wsSpeakLocal += 1; },
  };

  const mockLocalSpeech = {
    prepare: async () => { counts.localPrepare += 1; return true; },
    speak: async () => { counts.localSpeak += 1; },
    stop: () => { counts.localStop += 1; },
    dispose: () => {},
    level: () => 0,
  };

  const mockCloudSpeech = {
    prepare: async () => true,
    speak: async () => { counts.cloudSpeak += 1; },
    stop: () => {},
    dispose: () => {},
    level: () => 0,
  };

  const mockVoice = {
    getCapabilities: () => ({ sttSupported: true, ttsSupported: true }),
    startListening: () => { counts.voiceListen += 1; },
    stopListening: () => {},
    cancelListening: () => {},
    speak: () => { counts.voiceSpeak += 1; },
    stopSpeaking: () => { counts.voiceStopSpeaking += 1; },
    dispose: () => {},
  };

  const app = mountApp(mockRoot, {
    productExperience: true,
    apiClient: mockApi,
    realtimeClient: mockRealtime,
    voiceSocketClient: mockVoiceSocket,
    localSpeechPlayer: mockLocalSpeech,
    cloudSpeechPlayer: mockCloudSpeech,
    voiceAdapter: mockVoice,
  });

  // Allow initial resyncAll + realtime wiring to settle
  await new Promise((r) => setTimeout(r, 40));

  // 1. Under activeAudioOwner === 'physical_device': ZERO browser mic, ZERO /ws/voice, ZERO browser TTS!
  assert.equal(counts.wsConnect, 0, 'Browser /ws/voice MUST NOT connect when physical_device owns audio');
  assert.equal(counts.wsStartMic, 0, 'Laptop microphone MUST NOT open when physical_device owns audio');
  assert.equal(counts.localSpeak, 0, 'Browser localSpeech MUST NOT play when physical_device owns audio');
  assert.equal(counts.cloudSpeak, 0, 'Browser cloudSpeech MUST NOT play when physical_device owns audio');
  assert.equal(counts.voiceSpeak, 0, 'Browser Web Speech TTS MUST NOT play when physical_device owns audio');
  assert.equal(counts.voiceListen, 0, 'Browser Web Speech STT MUST NOT listen when physical_device owns audio');
  assert.ok(counts.wsDisconnect >= 1, 'Physical audio owner must actively disconnect any browser voice socket');

  // 1b. Triggering emergency speech/guidance while physical_device owns audio routes to /stations/speak (ZERO laptop audio!)
  assert.ok(typeof clickHandler === 'function', 'mountApp must attach click delegation');
  const fakeEmergencyBtn = { dataset: { action: 'trigger-emergency-help' }, closest: () => fakeEmergencyBtn };
  clickHandler({ target: fakeEmergencyBtn, preventDefault: () => {} });
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(counts.stationSpeakCalls.length >= 1, 'Speech under physical_device MUST dispatch to POST /api/v1/stations/{id}/speak');
  assert.equal(counts.stationSpeakCalls[0].stationId, 'station-01');
  assert.equal(counts.localSpeak, 0, 'Laptop localSpeech MUST remain 0 after station speech');
  assert.equal(counts.voiceSpeak, 0, 'Laptop Web Speech MUST remain 0 after station speech');
  assert.equal(counts.wsSpeakLocal, 0, 'Browser WSS speakLocal MUST remain 0 after station speech');

  // 2. When ESP32 #2 disconnects via StationAudioEvent -> seamless browser fallback activates!
  assert.ok(hubHandlers?.onStationAudioEvent, 'SignalR hub must wire onStationAudioEvent');
  hubHandlers.onStationAudioEvent({
    stationId: 'station-01',
    audioDeviceId: 'yaraani-audio-01',
    state: 'disconnected',
    audioNodeSocketConnected: false,
    activeAudioOwner: 'web_client',
    audioFallbackToBrowser: true,
  });
  await new Promise((r) => setTimeout(r, 40));
  assert.ok(counts.localPrepare >= 1, 'Browser fallback must prepare browser audio when ESP32 #2 disconnects');

  // 3. When ESP32 #2 reconnects -> immediately disconnects browser audio again!
  const disconnectBefore = counts.wsDisconnect;
  hubHandlers.onStationAudioEvent({
    stationId: 'station-01',
    audioDeviceId: 'yaraani-audio-01',
    state: 'connected',
    audioNodeSocketConnected: true,
    activeAudioOwner: 'physical_device',
    audioFallbackToBrowser: false,
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(counts.wsDisconnect > disconnectBefore, 'Reconnecting ESP32 #2 must immediately disconnect browser voice socket again');

  app.destroy?.();
});

test('P27-B03: hybrid keeps the browser mic, routes replies only to robot and waits for playback, then resumes', async () => {
  const { mountApp } = await import('../../src/MediCareAI.Api/wwwroot/js/app.js');

  const counts = {
    wsConnect: 0,
    wsStartMic: 0,
    wsDisconnect: 0,
    wsSpeakLocal: 0,
    localPrepare: 0,
    localSpeak: 0,
    localStop: 0,
    cloudSpeak: 0,
    voiceSpeak: 0,
    voiceListen: 0,
    voiceStopSpeaking: 0,
    stationSpeakCalls: [],
  };

  let hubHandlers = null;
  let wsHandlers = null;
  let connected = false;
  let microphone = false;
  let suspended = false;
  let resolvePlayback = null;
  let voiceConversationCalls = 0;
  let wsUtteranceCalls = 0;
  let clickHandler = null;
  const mockRoot = {
    innerHTML: '',
    contains: () => true,
    addEventListener: (type, fn) => {
      if (type === 'click') clickHandler = fn;
    },
    removeEventListener: () => {},
    querySelector: () => null,
    querySelectorAll: () => [],
  };

  const stationHybrid = {
    stationId: 'station-01',
    sensorDeviceId: 'esp32-medical-demo',
    audioDeviceId: 'yaraani-audio-01',
    isBound: true,
    isBoundToCurrentUser: true,
    boundUsername: 'admin',
    leaseMode: 'timed_session',
    audioOwnerPreference: 'hybrid',
    activeAudioOwner: 'hybrid',
    audioNodeSocketConnected: true,
    audioFallbackToBrowser: false,
    sensorNode: { deviceId: 'esp32-medical-demo', active: true, connectionStatus: 'online', nodeRole: 'sensor' },
    audioNode: { deviceId: 'yaraani-audio-01', active: true, connectionStatus: 'online', nodeRole: 'audio' },
  };

  const mockApi = {
    getHealth: async () => ({ status: 'ready', serverTimeUtc: new Date().toISOString() }),
    getCapabilities: async () => ({ localSpeechConfigured: true, aiExternalConsentRequired: false, deviceOnlineWindowSeconds: 60, serverTimeUtc: new Date().toISOString() }),
    getCurrentAuth: async () => ({ authenticated: true, username: 'admin', role: 'admin', authMethod: 'cookie' }),
    listDevices: async () => [stationHybrid.sensorNode, stationHybrid.audioNode],
    listStations: async () => [stationHybrid],
    getLatestReading: async () => null,
    getReadingHistory: async () => [],
    listSessions: async () => [],
    getPreferences: async () => ({ autoSaveVoiceSummaries: false, externalAiConsentDefault: true, voicePrivacyPromptCompleted: true }),
    listConversationSummaries: async () => [],
    getHealthProfile: async () => null,
    listPersonalExams: async () => ({ items: [], totalCount: 0, page: 1, pageSize: 15, hasMore: false }),
    getLatestConfirmedExam: async () => ({ status: 'empty', record: null }),
    listReminders: async () => [],
    getPersonalFollowUp: async () => ({ items: [] }),
    getSpeechStatus: async () => ({ localWorkerReady: true, sttEngine: 'faster-whisper', ttsEngine: 'silma-tts', device: 'cuda' }),
    sendVoiceConversation: async () => { voiceConversationCalls++; return { reply: 'يمكنني مساعدتك في فهم القياسات.', safetyFlags: [] }; },
    speakOnStation: (stationId, payload, signal) => {
      counts.stationSpeakCalls.push({ stationId, payload });
      return new Promise((resolve, reject) => {
        resolvePlayback = () => resolve({ delivered: true, activeAudioOwner: 'hybrid', fallbackToBrowser: false, turnId: 1 });
        signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    },
  };

  const mockRealtime = {
    start: async (handlers) => { hubHandlers = handlers; handlers.onStatusChange?.('connected'); },
    stop: async () => {},
  };

  const mockVoiceSocket = {
    connect: async (handlers) => { counts.wsConnect += 1; wsHandlers = handlers; connected = true; handlers.onReady?.({ localSpeechAvailable: true, ttsEngine: 'silma-tts' }); return { localSpeechAvailable: true }; },
    disconnect: () => { counts.wsDisconnect += 1; connected = false; microphone = false; },
    isConnected: () => connected,
    isMicActive: () => microphone,
    startMicCapture: async () => { counts.wsStartMic += 1; microphone = true; return true; },
    sendUtteranceText: () => { wsUtteranceCalls++; },
    setMuted: () => {},
    setSuspended: (v) => { suspended = Boolean(v); },
    setRobotSpeaking: () => {},
    setRobotBusy: () => {},
    updateConfig: () => {},
    cancel: () => {},
    speakLocal: () => { counts.wsSpeakLocal += 1; },
  };

  const mockLocalSpeech = {
    prepare: async () => { counts.localPrepare += 1; return true; },
    speak: async () => { counts.localSpeak += 1; },
    stop: () => { counts.localStop += 1; },
    dispose: () => {},
    level: () => 0,
  };

  const mockCloudSpeech = {
    prepare: async () => true,
    speak: async () => { counts.cloudSpeak += 1; },
    stop: () => {},
    dispose: () => {},
    level: () => 0,
  };

  const mockVoice = {
    getCapabilities: () => ({ sttSupported: true, ttsSupported: true }),
    startListening: () => { counts.voiceListen += 1; },
    stopListening: () => {},
    cancelListening: () => {},
    speak: () => { counts.voiceSpeak += 1; },
    stopSpeaking: () => { counts.voiceStopSpeaking += 1; },
    dispose: () => {},
  };

  const app = mountApp(mockRoot, {
    productExperience: true,
    apiClient: mockApi,
    realtimeClient: mockRealtime,
    voiceSocketClient: mockVoiceSocket,
    localSpeechPlayer: mockLocalSpeech,
    cloudSpeechPlayer: mockCloudSpeech,
    voiceAdapter: mockVoice,
  });

  const tick = () => new Promise(r => setTimeout(r, 35));
  const click = (action) => {
    const button = { dataset: { action }, closest: () => button };
    clickHandler({ target: button, preventDefault: () => {} });
  };
  try {
    await tick();
    click('voice-toggle-active'); // real user gesture authorizes browser microphone
    await tick();
    assert.ok(counts.wsConnect >= 1 && counts.wsStartMic >= 1, 'Hybrid must use the browser microphone');
    assert.ok(connected && microphone);
    assert.ok(counts.stationSpeakCalls.length >= 1, 'Greeting dispatches to robot');
    assert.equal(suspended, true, 'Microphone is suspended until robot finishes greeting');
    const before = counts.stationSpeakCalls.length;
    wsHandlers.onTranscript?.('أريد معلومات إضافية');
    await tick();
    assert.equal(counts.stationSpeakCalls.length, before, 'Echo while robot speaks is ignored');
    resolvePlayback();
    await tick();
    assert.equal(suspended, false, 'Microphone resumes after robot playback ACK');
    wsHandlers.onTranscript?.('حدثني عن القياسات');
    await tick();
    assert.equal(voiceConversationCalls, 1, 'Hybrid transcript uses existing authenticated voice conversation API');
    assert.equal(wsUtteranceCalls, 0, 'Hybrid never dispatches browser WSS TTS');
    assert.equal(counts.stationSpeakCalls.length, before + 1);
    assert.equal(suspended, true);
    assert.equal(counts.localSpeak + counts.cloudSpeak + counts.voiceSpeak + counts.wsSpeakLocal, 0);
    resolvePlayback();
    await tick();
    assert.equal(suspended, false);
    assert.ok(connected && microphone, 'Browser mic connection stays alive across robot playback');
    // Disconnect changes future turns to browser mode, without replaying a delivered reply.
    hubHandlers.onStationAudioEvent({stationId: 'station-01', state: 'disconnected', audioNodeSocketConnected: false, activeAudioOwner: 'web_client', audioFallbackToBrowser: true});
    await tick();
    wsHandlers.onTranscript?.('ما هي وظيفة الحساسات');
    await tick();
    assert.equal(wsUtteranceCalls, 1, 'Disconnected robot restores browser conversation path');
  } finally { app.destroy(); }
});

test('P27-B04: hybrid mode syncs thinking/echo-guard states, sends continueSummaryId + conversationId, and finalizes summaries on mute/tab switch', async () => {
  const { mountApp } = await import('../../src/MediCareAI.Api/wwwroot/js/app.js');

  let clickHandler = null;
  const mockRoot = {
    innerHTML: '',
    addEventListener: (ev, fn) => { if (ev === 'click') clickHandler = fn; },
    removeEventListener: () => {},
    contains: () => true,
    querySelector: () => null,
    querySelectorAll: () => [],
  };

  let wsHandlers = null;
  let connected = false;
  let microphone = false;
  let resolvePlayback = null;
  const voicePayloads = [];
  const finalizedIds = [];
  const robotSpeakingTransitions = [];
  let summaryListCalls = 0;

  const mockApi = {
    getHealth: async () => ({ status: 'ready', serverTimeUtc: new Date().toISOString() }),
    getCapabilities: async () => ({
      ai: true, aiProvider: 'Groq', aiExternalConsentRequired: false,
      voice: true, voiceWebSocket: true, localSpeechConfigured: true,
      deviceOnlineWindowSeconds: 60, serverTimeUtc: new Date().toISOString(),
      dualEsp32Station: true, deviceAudioWebSocket: true,
    }),
    getCurrentAuth: async () => ({ authenticated: true, username: 'alice', role: 'user', authMethod: 'cookie' }),
    getLatestReading: async () => null,
    getReadingHistory: async () => [],
    getHealthProfile: async () => null,
    getPreferences: async () => ({
      autoSaveVoiceSummaries: true, externalAiConsentDefault: true,
      voicePrivacyPromptCompleted: true, proactiveRemindersEnabled: false,
    }),
    listDevices: async () => ([
      { deviceId: 'esp32-medical-demo', nodeRole: 'sensor', active: true, connectionStatus: 'online' },
      { deviceId: 'yaraani-audio-01', nodeRole: 'audio', active: true, connectionStatus: 'online' },
    ]),
    listStations: async () => ([{
      stationId: 'station-01', sensorDeviceId: 'esp32-medical-demo', audioDeviceId: 'yaraani-audio-01',
      boundUsername: 'alice', isBoundToCurrentUser: true, audioOwnerPreference: 'hybrid',
      activeAudioOwner: 'hybrid', audioNodeSocketConnected: true, audioFallbackToBrowser: false,
    }]),
    listSessions: async () => [],
    listConversationSummaries: async () => {
      summaryListCalls += 1;
      return [{ id: '11111111-1111-4111-8111-111111111111', title: 'متابعة الصداع السابقة', topic: 'توعية', conciseSummary: 'ملخص سابق', status: 'completed', turnCount: 2, reportedSymptoms: ['صداع'], linkedExamIds: [] }];
    },
    listPersonalExams: async () => ({ items: [], totalCount: 0, page: 1, pageSize: 15, hasMore: false }),
    getLatestConfirmedExam: async () => ({ status: 'empty', record: null }),
    listReminders: async () => ({ items: [], dueCount: 0, upcomingCount: 0 }),
    getPersonalFollowUp: async () => ({ items: [] }),
    getSpeechStatus: async () => ({ localWorkerReady: true, sttEngine: 'faster-whisper', ttsEngine: 'silma-tts', device: 'cuda' }),
    sendVoiceConversation: async (payload) => {
      voicePayloads.push(payload);
      return { reply: 'بناءً على متابعتنا السابقة، احرص على الراحة وشرب الماء.', safetyFlags: [] };
    },
    finalizeConversationSummary: async (id) => { finalizedIds.push(id); return null; },
    speakOnStation: (_stationId, _payload, signal) => new Promise((resolve, reject) => {
      resolvePlayback = () => resolve({ delivered: true, activeAudioOwner: 'hybrid', fallbackToBrowser: false, turnId: 7 });
      signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    }),
  };

  const mockVoiceSocket = {
    connect: async (handlers) => { wsHandlers = handlers; connected = true; handlers.onReady?.({ localSpeechAvailable: true, ttsEngine: 'silma-tts' }); return { localSpeechAvailable: true }; },
    disconnect: () => { connected = false; microphone = false; },
    isConnected: () => connected,
    isMicActive: () => microphone,
    startMicCapture: async () => { microphone = true; return true; },
    sendUtteranceText: () => {},
    setMuted: () => {},
    setSuspended: () => {},
    setRobotSpeaking: (v) => { robotSpeakingTransitions.push(Boolean(v)); },
    setRobotBusy: () => {},
    updateConfig: () => {},
    cancel: () => {},
    speakLocal: () => {},
  };

  const app = mountApp(mockRoot, {
    productExperience: true,
    apiClient: mockApi,
    realtimeClient: { start: async (h) => h.onStatusChange?.('connected'), stop: async () => {} },
    voiceSocketClient: mockVoiceSocket,
    localSpeechPlayer: { prepare: async () => true, speak: async () => {}, stop: () => {}, dispose: () => {}, level: () => 0 },
    cloudSpeechPlayer: { prepare: async () => true, speak: async () => {}, stop: () => {}, dispose: () => {}, level: () => 0 },
    voiceAdapter: { getCapabilities: () => ({ sttSupported: true, ttsSupported: true }), startListening: () => {}, stopListening: () => {}, cancelListening: () => {}, speak: () => {}, stopSpeaking: () => {}, dispose: () => {} },
  });

  const tick = () => new Promise(r => setTimeout(r, 35));
  const click = (dataset) => {
    const button = { dataset, closest: () => button };
    clickHandler({ target: button, preventDefault: () => {} });
  };
  try {
    await tick();
    // 1. User clicks "متابعة محادثة سابقة" from summaries — switches to Robot & auto-activates Hybrid voice!
    click({ action: 'continue-summary', summaryId: '11111111-1111-4111-8111-111111111111' });
    await tick();
    if (!connected) { click({ action: 'voice-toggle-active' }); await tick(); }
    if (resolvePlayback) { resolvePlayback(); resolvePlayback = null; await tick(); }

    // 2. First hybrid turn MUST pass continueSummaryId AND a generated conversationId
    wsHandlers.onTranscript?.('ما زال الصداع مستمرًا');
    await tick();
    assert.equal(voicePayloads.length, 1);
    assert.equal(voicePayloads[0].continueSummaryId, '11111111-1111-4111-8111-111111111111', 'Hybrid turn must pass continueSummaryId');
    assert.ok(typeof voicePayloads[0].conversationId === 'string' && voicePayloads[0].conversationId.length >= 32, 'Hybrid turn must pass conversationId');
    const firstConvId = voicePayloads[0].conversationId;
    assert.ok(robotSpeakingTransitions.includes(true), 'Hybrid robot playback must arm voiceSocket echo-tail guard (setRobotSpeaking(true))');
    resolvePlayback();
    resolvePlayback = null;
    await tick();
    assert.equal(robotSpeakingTransitions[robotSpeakingTransitions.length - 1], false, 'Hybrid playback completion must clear setRobotSpeaking(false)');

    // 3. Second turn in same hybrid conversation reuses conversationId and clears continueSummaryId
    wsHandlers.onTranscript?.('هل أشرب ماء أكثر؟');
    await tick();
    assert.equal(voicePayloads.length, 2);
    assert.equal(voicePayloads[1].conversationId, firstConvId, 'Second hybrid turn must reuse active conversationId');
    assert.equal(voicePayloads[1].continueSummaryId, null, 'continueSummaryId must be cleared after first hybrid reply');
    resolvePlayback();
    resolvePlayback = null;
    await tick();

    // 4. Muting finalizes active hybrid conversation cleanly on the backend
    click({ action: 'voice-toggle-mute' });
    await tick();
    assert.deepEqual(finalizedIds, [firstConvId], 'Muting must finalize active hybrid conversation summary');

    // 5. Switching to History -> summaries refreshes summaries list
    const beforeRefresh = summaryListCalls;
    click({ action: 'history-section', section: 'summaries' });
    await tick();
    assert.ok(summaryListCalls > beforeRefresh, 'Opening summaries section must refresh conversation summaries');
  } finally { app.destroy(); }
});

test('P27-B05: simplified Arabic scale status labels cover all lifecycle states without BLE/MAC/GATT leakage and mergeDevice preserves scaleState', async () => {
  const { formatUserScaleStatus, productHome } = await import('../../src/MediCareAI.Api/wwwroot/js/productExperience.js');
  const { mergeDevice } = await import('../../src/MediCareAI.Api/wwwroot/js/state.js');

  assert.equal(formatUserScaleStatus({ deviceOnline: false, scaleConnected: true, scaleState: 'connected' }).label, 'الميزان غير متاح حاليًا');
  assert.equal(formatUserScaleStatus({ deviceOnline: true, scaleConnected: false, scaleState: 'disconnected' }).label, 'الميزان غير متاح حاليًا');
  for (const s of ['searching', 'discovered', 'connecting', 'discovering_services', 'subscribing', 'recovering']) {
    assert.equal(formatUserScaleStatus({ deviceOnline: true, scaleConnected: false, scaleState: s }).label, 'جاري البحث عن الميزان');
  }
  assert.equal(formatUserScaleStatus({ deviceOnline: true, scaleConnected: true, scaleState: 'connected' }).label, 'الميزان متصل');
  assert.equal(formatUserScaleStatus({ deviceOnline: true, scaleConnected: true, scaleState: 'measuring' }).label, 'جاري قياس الوزن');
  assert.equal(formatUserScaleStatus({ deviceOnline: true, scaleConnected: true, scaleState: 'stable' }).label, 'تم قياس الوزن');

  // Home view shows simplified Arabic status and zero technical BLE/MAC/GATT terms
  const homeHtml = productHome({
    username: 'أحمد',
    hasActiveDevice: true,
    deviceOnline: true,
    scaleConnected: false,
    scaleState: 'searching',
  });
  assert.ok(homeHtml.includes('جاري البحث عن الميزان'));
  assert.equal(/GATT|FFF0|MAC|BLE/i.test(homeHtml), false, 'Normal Home view must not expose BLE/MAC/GATT internals');

  // Monotonic mergeDevice preserves scaleState/scaleConnected when partial DeviceStatusChanged arrives
  const existing = {
    deviceId: 'esp32-medical-demo',
    active: true,
    lastSeenUtc: '2026-12-29T10:00:00Z',
    connectionStatus: 'online',
    scaleConnected: true,
    scaleState: 'connected',
    scaleProtocol: 'ble_scale_if_fff0',
  };
  const merged = mergeDevice(existing, {
    deviceId: 'esp32-medical-demo',
    active: true,
    lastSeenUtc: '2026-12-29T10:00:02Z',
    connectionStatus: 'online',
  });
  assert.equal(merged.scaleConnected, true);
  assert.equal(merged.scaleState, 'connected');
  const updated = mergeDevice(merged, {
    deviceId: 'esp32-medical-demo',
    active: true,
    lastSeenUtc: '2026-12-29T10:00:04Z',
    connectionStatus: 'online',
    scaleConnected: true,
    scaleState: 'measuring',
  });
  assert.equal(updated.scaleState, 'measuring');
});

test('P27-B06: unified full examination integrates weight, skip/retry, refresh hydration, voice intents, narration, and printable report', async () => {
  const { createGuidedExamController } = await import('../../src/MediCareAI.Api/wwwroot/js/guidedExam.js');
  const { parseVoiceCommand, hasEmergencySymptoms } = await import('../../src/MediCareAI.Api/wwwroot/js/voiceCommands.js');
  const { buildAuthoritativeResultNarration, extractAuthoritativeScopedMetrics } = await import('../../src/MediCareAI.Api/wwwroot/js/examNarration.js');
  const { renderHealthReportDocument } = await import('../../src/MediCareAI.Api/wwwroot/js/healthReport.js');

  // 1. Natural Arabic full-exam intents + retry/skip voice commands + emergency precedence preserved
  assert.deepEqual(parseVoiceCommand('افحصني'), { type: 'start_exam', scope: 'full', direct: true });
  assert.deepEqual(parseVoiceCommand('اعمل لي فحص شامل'), { type: 'start_exam', scope: 'full', direct: true });
  assert.deepEqual(parseVoiceCommand('أشتي أقيس الحرارة والنبض والأكسجين والوزن'), { type: 'start_exam', scope: 'full', direct: true });
  assert.deepEqual(parseVoiceCommand('شيك على صحتي'), { type: 'start_exam', scope: 'full', direct: true });
  assert.deepEqual(parseVoiceCommand('أعد القياس'), { type: 'retry_step' });
  assert.deepEqual(parseVoiceCommand('تخطى الخطوة'), { type: 'skip_step' });
  assert.equal(hasEmergencySymptoms('شيك على صحتي وعندي ألم شديد في الصدر'), true);
  assert.equal(parseVoiceCommand('شيك على صحتي وعندي ألم شديد في الصدر'), null);

  // 2. Full exam 4-step lifecycle with skipStep() for unavailable BLE scale -> partial (never falsely complete!)
  const g = createGuidedExamController({ cooldownMs: 15000, stepTimeoutMs: 20000 });
  const devScaleOff = { deviceId: 'esp32-1', active: true, connectionStatus: 'online', scaleConnected: false };
  const sess = { id: 'sess-full-1', deviceId: 'esp32-1', status: 'active', examScope: 'full' };
  const mk = (sec, extra = {}) => ({
    id: `r-${sec}`,
    deviceId: 'esp32-1',
    sessionId: 'sess-full-1',
    receivedAtUtc: new Date(sec * 1000).toISOString(),
    objectDetected: true,
    temperatureC: null,
    heartRateBpm: null,
    spo2Percent: null,
    weightKg: null,
    weightStable: null,
    ...extra,
  });

  assert.equal(g.evaluate({ device: devScaleOff, session: sess, latestReading: null, nowMs: 1000 })?.key, 'presence');
  assert.equal(g.progress().totalSteps, 4);
  assert.equal(g.evaluate({ device: devScaleOff, session: sess, latestReading: mk(2), nowMs: 2000 }), null);
  assert.equal(g.evaluate({ device: devScaleOff, session: sess, latestReading: mk(3), nowMs: 3000 })?.key, 'temperature');
  assert.equal(g.evaluate({ device: devScaleOff, session: sess, latestReading: mk(4, { temperatureC: 36.5 }), nowMs: 4000 }), null);
  assert.equal(g.progress().metricStates.temperatureC, 'stabilizing');
  assert.equal(g.evaluate({ device: devScaleOff, session: sess, latestReading: mk(5, { temperatureC: 36.6 }), nowMs: 5000 })?.key, 'pulse');
  assert.equal(g.evaluate({ device: devScaleOff, session: sess, latestReading: mk(6, { objectDetected: false, heartRateBpm: 74, spo2Percent: 98 }), nowMs: 6000 }), null);
  const wCue = g.evaluate({ device: devScaleOff, session: sess, latestReading: mk(7, { objectDetected: false, heartRateBpm: 75, spo2Percent: 98 }), nowMs: 7000 });
  assert.equal(wCue?.key, 'weight');
  assert.match(wCue.text, /الميزان بانتظار الإيقاظ/);
  assert.equal(g.progress().metricStates.weightKg, 'temporarily_unavailable');
  // Unstable weight (weightStable=false) must NOT complete full exam
  assert.equal(g.evaluate({ device: devScaleOff, session: sess, latestReading: mk(8, { weightKg: 60.1, weightStable: false }), nowMs: 8000 }), null);
  assert.equal(g.progress().metricStates.weightKg, 'stabilizing');
  // Explicit skipStep() moves to complete handoff while preserving partial status and marking weight skipped
  const skipDone = g.skipStep(9000);
  assert.equal(skipDone?.key, 'complete');
  assert.equal(g.progress().completionStatus, 'partial');
  assert.equal(g.progress().metricStates.weightKg, 'skipped');
  assert.deepEqual(g.progress().missingFields, ['weightKg']);

  // 3. Page-refresh hydration restores confirmed temperature & pulse and resumes directly on weight step!
  const gReload = createGuidedExamController();
  gReload.hydrateFromSnapshot(
    sess,
    {
      sessionId: 'sess-full-1',
      surfaceTemperatureC: { value: 36.6, provenance: 'confirmed_stable' },
      heartRateBpm: { value: 75, provenance: 'confirmed_stable' },
      spo2Percent: { value: 98, provenance: 'confirmed_stable' },
      weightKg: null,
    },
    10000,
  );
  assert.equal(gReload.progress().currentStepKey, 'weight');
  assert.equal(gReload.progress().results.temperatureC, 36.6);
  assert.equal(gReload.progress().results.heartRateBpm, 75);
  assert.equal(gReload.progress().results.spo2Percent, 98);

  // 4. Authoritative narration & printable report include all 4 full-exam metrics (kg-only, honest BMI)
  const fullSnap = {
    sessionId: 'sess-full-1',
    examScope: 'full',
    surfaceTemperatureC: { value: 36.6, provenance: 'confirmed_stable', capturedAtUtc: '2026-12-29T15:00:00Z' },
    heartRateBpm: { value: 75, provenance: 'confirmed_stable', capturedAtUtc: '2026-12-29T15:00:20Z' },
    spo2Percent: { value: 98, provenance: 'confirmed_stable', capturedAtUtc: '2026-12-29T15:00:20Z' },
    weightKg: { value: 60.2, provenance: 'confirmed_stable', capturedAtUtc: '2026-12-29T15:00:40Z' },
    bmi: null,
  };
  const proj = extractAuthoritativeScopedMetrics(fullSnap, 'full');
  assert.equal(proj.allRequiredConfirmed, true);
  assert.equal(proj.values.weightKg, 60.2);
  assert.equal(proj.values.bmi, null);
  const nar = buildAuthoritativeResultNarration(fullSnap, { scope: 'full' });
  assert.equal(nar.allRequiredConfirmed, true);
  assert.match(nar.spokenText, /حرارة السطح/);
  assert.match(nar.spokenText, /معدل النبض/);
  assert.match(nar.spokenText, /نسبة الأكسجين/);
  assert.match(nar.spokenText, /60 فاصلة 2 كيلوغرام/);
  assert.equal(/باوند|رطل|lb/i.test(nar.spokenText), false);

  const reportHtml = renderHealthReportDocument({
    productNameAr: 'يرعاني',
    productSloganAr: 'نرعاك بين أهلك',
    generatedAtUtc: '2026-12-29T15:01:00Z',
    exam: {
      examScope: 'full',
      completionStatus: 'complete',
      startedAtUtc: '2026-12-29T14:59:00Z',
      endedAtUtc: '2026-12-29T15:00:50Z',
      surfaceTemperatureC: fullSnap.surfaceTemperatureC,
      heartRateBpm: fullSnap.heartRateBpm,
      spo2Percent: fullSnap.spo2Percent,
      weightKg: fullSnap.weightKg,
      bmi: null,
    },
    missingMetrics: [],
    unrequestedMetrics: [],
    educationalDisclaimerAr: 'نموذج تعليمي تجريبي غير تشخيصي.',
  });
  assert.ok(reportHtml.includes('حرارة السطح (MLX90614)'));
  assert.ok(reportHtml.includes('معدل نبض القلب (MAX30100)'));
  assert.ok(reportHtml.includes('تشبع الأكسجين (MAX30100)'));
  assert.ok(reportHtml.includes('الوزن (ميزان بلوتوث — قياس مباشر)'));
  assert.ok(reportHtml.includes('60.20 kg'));
  assert.equal(reportHtml.includes('مؤشر كتلة الجسم'), false, 'BMI must not appear when height is absent');
});

test('P27-B07: Intelligent HC-SR04 positioning labels, short Arabic voice cues, temperature pause/resume, pulse/weight independence, and idle proximity greeting guard', async () => {
  const {
    formatPositioningGuidanceAr,
    createProximityGreetingGuard,
    renderDualEsp32DiagnosticsSection,
  } = await import('../../src/MediCareAI.Api/wwwroot/js/productExperience.js');
  const { createGuidedExamController } = await import('../../src/MediCareAI.Api/wwwroot/js/guidedExam.js');

  // 1. User-facing positioning labels & short Arabic voice cues (zero raw mm/cm clutter in main UI)
  assert.equal(formatPositioningGuidanceAr({ positioningStatus: 'unknown' }), null);
  assert.equal(formatPositioningGuidanceAr({ positioningStatus: 'unavailable' }), null);
  const ok = formatPositioningGuidanceAr({ positioningStatus: 'in_range', distanceMm: 280 });
  assert.equal(ok.label, 'وضع مناسب');
  assert.equal(ok.voiceCue, 'ممتاز، الوضع مناسب للقياس');
  assert.equal(/\d+\s*(mm|سم)/i.test(ok.text), false, 'Main UI label must not show raw distance units');

  const close = formatPositioningGuidanceAr({ positioningStatus: 'too_close', distanceMm: 90 });
  assert.equal(close.label, 'تحتاج إلى الابتعاد');
  assert.equal(close.voiceCue, 'ابتعد قليلًا');

  const far = formatPositioningGuidanceAr({ positioningStatus: 'too_far', distanceMm: 720 });
  assert.equal(far.label, 'تحتاج إلى الاقتراب');
  assert.equal(far.voiceCue, 'اقترب قليلًا');

  const unstable = formatPositioningGuidanceAr({ positioningStatus: 'unstable', distanceMm: null });
  assert.equal(unstable.label, 'يرجى الثبات');
  assert.equal(unstable.voiceCue, 'خلك ثابت لحظة');

  const fault = formatPositioningGuidanceAr({ positioningStatus: 'sensor_fault', distanceMm: null });
  assert.equal(fault.label, 'المسافة غير متاحة');
  assert.equal(fault.voiceCue, 'لم أتمكن من تحديد المسافة، حاول مرة أخرى');

  // Raw mm, proximityState, and noEchoCount stay strictly in Advanced Diagnostics
  const diagHtml = renderDualEsp32DiagnosticsSection({
    station: {
      stationId: 'station-01',
      audioNodeSocketConnected: true,
      activeAudioOwner: 'hybrid',
      sensorNode: {
        deviceId: 'esp32-medical-demo',
        active: true,
        connectionStatus: 'online',
        diagnostics: {
          mlxReady: true,
          maxReady: true,
          distanceReady: true,
          distanceMm: 640,
          positioningStatus: 'too_far',
          proximityState: 'approaching',
          distanceNoEchoCount: 2,
          freeHeapBytes: 74000,
          maxPulseGapMs: 43,
        },
      },
    },
    latestReading: null,
  });
  assert.match(diagHtml, /640 mm/);
  assert.match(diagHtml, /prox:approaching/);
  assert.match(diagHtml, /noEcho:2/);

  // 2. Temperature step pauses stabilization when healthy HC-SR04 reports positioning loss,
  //    emits deduplicated short Arabic voice cues, NEVER cancels exam, and resumes when in_range returns!
  const dev = { deviceId: 'esp32-medical-demo', active: true, connectionStatus: 'online', scaleConnected: true };
  const sess = { id: 'sess-b07-1', deviceId: 'esp32-medical-demo', status: 'active', examScope: 'full' };
  const g = createGuidedExamController({ cooldownMs: 30000, stepTimeoutMs: 60000 });
  let t = 10000;
  const iso = (ms) => new Date(ms).toISOString();

  // Start -> presence
  assert.equal(g.evaluate({ device: dev, session: sess, latestReading: null, nowMs: t }).key, 'presence');
  // Complete presence via HW-511
  t += 1000;
  g.evaluate({ device: dev, session: sess, latestReading: { id: 'b07-1', deviceId: dev.deviceId, sessionId: sess.id, receivedAtUtc: iso(t), objectDetected: true, positioningStatus: 'in_range', distanceMm: 280 }, nowMs: t });
  t += 1000;
  assert.equal(g.evaluate({ device: dev, session: sess, latestReading: { id: 'b07-2', deviceId: dev.deviceId, sessionId: sess.id, receivedAtUtc: iso(t), objectDetected: true, positioningStatus: 'in_range', distanceMm: 280 }, nowMs: t }).key, 'temperature');

  // First steady temp sample
  t += 1000;
  assert.equal(g.evaluate({ device: dev, session: sess, latestReading: { id: 'b07-3', deviceId: dev.deviceId, sessionId: sess.id, receivedAtUtc: iso(t), objectDetected: true, temperatureC: 36.4, positioningStatus: 'in_range', distanceMm: 280 }, nowMs: t }), null);

  // User leans too far -> pauses temp stabilization (does NOT cancel exam!), emits short Arabic cue
  t += 1000;
  const cueFar = g.evaluate({ device: dev, session: sess, latestReading: { id: 'b07-4', deviceId: dev.deviceId, sessionId: sess.id, receivedAtUtc: iso(t), objectDetected: true, temperatureC: 36.4, positioningStatus: 'too_far', distanceMm: 620 }, nowMs: t });
  assert.equal(cueFar?.key, 'positioning');
  assert.equal(cueFar?.text, 'اقترب قليلًا');
  assert.equal(g.progress().currentStepKey, 'temperature', 'Moving away must NEVER cancel or advance the exam');
  assert.equal(g.progress().positioning.pausedForPositioning, true);

  // Repeated too_far 1s later is deduplicated (no voice spam!)
  t += 1000;
  assert.equal(g.evaluate({ device: dev, session: sess, latestReading: { id: 'b07-5', deviceId: dev.deviceId, sessionId: sess.id, receivedAtUtc: iso(t), objectDetected: true, temperatureC: 36.4, positioningStatus: 'too_far', distanceMm: 630 }, nowMs: t }), null);

  // User returns to in_range after cooldown -> emits "ممتاز، الوضع مناسب للقياس" and resumes cleanly
  t += 8000;
  const cueOk = g.evaluate({ device: dev, session: sess, latestReading: { id: 'b07-6', deviceId: dev.deviceId, sessionId: sess.id, receivedAtUtc: iso(t), objectDetected: true, temperatureC: 36.5, positioningStatus: 'in_range', distanceMm: 290 }, nowMs: t });
  assert.equal(cueOk?.key, 'positioning');
  assert.equal(cueOk?.text, 'ممتاز، الوضع مناسب للقياس');
  assert.equal(g.progress().positioning.pausedForPositioning, false);
  // Second consistent temp sample completes temperature -> moves to pulse!
  t += 1000;
  const toPulse = g.evaluate({ device: dev, session: sess, latestReading: { id: 'b07-7', deviceId: dev.deviceId, sessionId: sess.id, receivedAtUtc: iso(t), objectDetected: true, temperatureC: 36.6, positioningStatus: 'in_range', distanceMm: 290 }, nowMs: t });
  assert.equal(toPulse?.key, 'pulse');

  // Off-axis bench rig case: when HW-511 is locked (objectDetected=true) on a valid warm surface
  // while HC-SR04 faces distant room background (>1000 mm, too_far), temperature must NOT be blocked!
  {
    const gOffAxis = createGuidedExamController({ cooldownMs: 30000, stepTimeoutMs: 60000 });
    const sOff = { id: 'sess-b07-offaxis', deviceId: dev.deviceId, status: 'active', examScope: 'temperature' };
    let to = 20000;
    assert.equal(gOffAxis.evaluate({ device: dev, session: sOff, latestReading: null, nowMs: to }).key, 'presence');
    to += 1000;
    gOffAxis.evaluate({ device: dev, session: sOff, latestReading: { id: 'oa-1', deviceId: dev.deviceId, sessionId: sOff.id, receivedAtUtc: iso(to), objectDetected: true, positioningStatus: 'too_far', distanceMm: 2630 }, nowMs: to });
    to += 1000;
    assert.equal(gOffAxis.evaluate({ device: dev, session: sOff, latestReading: { id: 'oa-2', deviceId: dev.deviceId, sessionId: sOff.id, receivedAtUtc: iso(to), objectDetected: true, positioningStatus: 'too_far', distanceMm: 2630 }, nowMs: to }).key, 'temperature');
    to += 1000;
    assert.equal(gOffAxis.evaluate({ device: dev, session: sOff, latestReading: { id: 'oa-3', deviceId: dev.deviceId, sessionId: sOff.id, receivedAtUtc: iso(to), objectDetected: true, temperatureC: 31.2, positioningStatus: 'too_far', distanceMm: 2630 }, nowMs: to }), null);
    to += 1000;
    assert.equal(gOffAxis.evaluate({ device: dev, session: sOff, latestReading: { id: 'oa-4', deviceId: dev.deviceId, sessionId: sOff.id, receivedAtUtc: iso(to), objectDetected: true, temperatureC: 31.4, positioningStatus: 'too_far', distanceMm: 2630 }, nowMs: to })?.key, 'complete');
    assert.equal(gOffAxis.progress().results.temperatureC, 31.4);
  }

  // 3. Pulse (MAX30100) and Weight (IF_B2A) succeed completely even while HC-SR04 reports no_target / sensor_fault!
  t += 1000;
  g.evaluate({ device: dev, session: sess, latestReading: { id: 'b07-8', deviceId: dev.deviceId, sessionId: sess.id, receivedAtUtc: iso(t), objectDetected: false, heartRateBpm: 74, spo2Percent: 98, positioningStatus: 'no_target' }, nowMs: t });
  t += 1000;
  const toWeight = g.evaluate({ device: dev, session: sess, latestReading: { id: 'b07-9', deviceId: dev.deviceId, sessionId: sess.id, receivedAtUtc: iso(t), objectDetected: false, heartRateBpm: 75, spo2Percent: 98, positioningStatus: 'sensor_fault' }, nowMs: t });
  assert.equal(toWeight?.key, 'weight', 'Pulse step must NEVER be blocked by HC-SR04 no_target or sensor_fault');

  t += 1000;
  const toComplete = g.evaluate({ device: dev, session: sess, latestReading: { id: 'b07-10', deviceId: dev.deviceId, sessionId: sess.id, receivedAtUtc: iso(t), objectDetected: false, weightKg: 59.5, weightStable: true, positioningStatus: 'too_far', distanceMm: 1400 }, nowMs: t });
  assert.equal(toComplete?.key, 'complete', 'Weight step must NEVER be blocked by HC-SR04');
  assert.equal(g.progress().completionStatus, 'complete');

  // 4. Idle proximity greeting guard: ignores fast walk-by, greets once on sustained presence,
  //    never repeats on small motion, respects cooldown & active conversation/exam exclusion!
  const guard = createProximityGreetingGuard({ holdMs: 1000, cooldownMs: 120000, absenceResetMs: 2000, interactionMaxMm: 1000 });
  // Fast walk-by (600 ms) -> does NOT greet
  assert.equal(guard.observe({ proximityState: 'approaching', distanceMm: 700, nowMs: 1000, eligible: true }).shouldGreet, false);
  assert.equal(guard.observe({ proximityState: 'approaching', distanceMm: 650, nowMs: 1600, eligible: true }).shouldGreet, false);
  assert.equal(guard.observe({ proximityState: 'no_target', distanceMm: null, nowMs: 1800, eligible: true }).shouldGreet, false);

  // Sustained presence (>= 1000 ms) while ineligible (active conversation/exam) -> does NOT interrupt!
  assert.equal(guard.observe({ proximityState: 'target_detected', distanceMm: 750, nowMs: 5000, eligible: false }).shouldGreet, false);
  assert.equal(guard.observe({ proximityState: 'target_detected', distanceMm: 750, nowMs: 6500, eligible: false }).shouldGreet, false);

  // Sustained presence (>= 1000 ms) while eligible -> greets ONCE politely!
  const g1 = guard.observe({ proximityState: 'target_detected', distanceMm: 750, nowMs: 7000, eligible: true });
  assert.equal(g1.shouldGreet, true);
  assert.match(g1.text, /يرعاني/);

  // Standing still / minor motion does NOT repeat greeting
  assert.equal(guard.observe({ proximityState: 'target_detected', distanceMm: 720, nowMs: 20000, eligible: true }).shouldGreet, false);
  assert.equal(guard.observe({ proximityState: 'approaching', distanceMm: 680, nowMs: 40000, eligible: true }).shouldGreet, false);

  // Leaving and coming back within 120s cooldown does NOT spam greeting
  assert.equal(guard.observe({ proximityState: 'no_target', distanceMm: null, nowMs: 45000, eligible: true }).shouldGreet, false);
  assert.equal(guard.observe({ proximityState: 'no_target', distanceMm: null, nowMs: 48000, eligible: true }).shouldGreet, false);
  assert.equal(guard.observe({ proximityState: 'target_detected', distanceMm: 700, nowMs: 50000, eligible: true }).shouldGreet, false);
  assert.equal(guard.observe({ proximityState: 'target_detected', distanceMm: 700, nowMs: 52000, eligible: true }).shouldGreet, false);

  // Leaving for >= 2s AND after 120s cooldown -> greets again cleanly on next sustained visit
  assert.equal(guard.observe({ proximityState: 'no_target', distanceMm: null, nowMs: 130000, eligible: true }).shouldGreet, false);
  assert.equal(guard.observe({ proximityState: 'no_target', distanceMm: null, nowMs: 133000, eligible: true }).shouldGreet, false);
  assert.equal(guard.observe({ proximityState: 'target_detected', distanceMm: 700, nowMs: 134000, eligible: true }).shouldGreet, false);
  const g2 = guard.observe({ proximityState: 'target_detected', distanceMm: 700, nowMs: 135200, eligible: true });
  assert.equal(g2.shouldGreet, true);

  // 5. Two-stage BLE scale guidance: tap-wake while sleeping -> auto-announces ready on connect -> accepts 1st weigh-in cleanly
  {
    const gScale = createGuidedExamController({ cooldownMs: 30000, stepTimeoutMs: 60000 });
    const sW = { id: 'sess-b07-scale', deviceId: dev.deviceId, status: 'active', examScope: 'weight' };
    const devSleep = { ...dev, scaleConnected: false };
    const devReady = { ...dev, scaleConnected: true };
    const cWake = gScale.evaluate({ device: devSleep, session: sW, latestReading: null, nowMs: 30000 });
    assert.equal(cWake?.key, 'weight');
    assert.match(cWake.text, /لإيقاظه فقط/);
    const cReady = gScale.evaluate({ device: devReady, session: sW, latestReading: null, nowMs: 31500 });
    assert.equal(cReady?.key, 'weight');
    assert.match(cReady.text, /تم اتصال الميزان الآن/);
    const cDone = gScale.evaluate({
      device: devReady,
      session: sW,
      latestReading: { id: 'w-1', deviceId: dev.deviceId, sessionId: sW.id, receivedAtUtc: iso(33000), weightKg: 59.45, weightStable: true },
      nowMs: 33000,
    });
    assert.equal(cDone?.key, 'complete');
    assert.equal(gScale.progress().results.weightKg, 59.45);
  }
});

test('P27-B09: Arabic/Yemeni context-aware intent routing, repeat/clarify/correction/exam-status, weight history queries, partial echo guard, and hybrid turn isolation', async () => {
  const {
    parseVoiceCommand,
    isMeasurementQuery,
    isLikelyRobotEcho,
    hasEmergencySymptoms,
  } = await import('../../src/MediCareAI.Api/wwwroot/js/voiceCommands.js');

  // 1. Yemeni & MSA clear/indirect exam commands
  assert.deepEqual(parseVoiceCommand('أشتي أفحص'), { type: 'start_exam', scope: 'full', direct: true });
  assert.deepEqual(parseVoiceCommand('نشتي نفحص'), { type: 'start_exam', scope: 'full', direct: true });
  assert.deepEqual(parseVoiceCommand('نشتي نقيس الوزن'), { type: 'start_exam', scope: 'weight', direct: true });
  assert.deepEqual(parseVoiceCommand('خلينا نبدأ بالحرارة'), { type: 'start_exam', scope: 'temperature', direct: true });
  assert.deepEqual(parseVoiceCommand('يلا نوزن'), { type: 'start_exam', scope: 'weight', direct: true });
  assert.deepEqual(parseVoiceCommand('بغيت أوزن نفسي'), { type: 'start_exam', scope: 'weight', direct: true });

  // 2. Context-aware corrections (strip negated exclusions cleanly)
  assert.deepEqual(
    parseVoiceCommand('لا، أقصد النبض', { offerActive: true, lastOfferedScope: 'temperature' }),
    { type: 'correct_scope', scope: 'pulse' },
  );
  assert.deepEqual(
    parseVoiceCommand('قصدي الحرارة مو الوزن', { lastRequestedScope: 'weight' }),
    { type: 'correct_scope', scope: 'temperature' },
  );
  assert.deepEqual(
    parseVoiceCommand('لا قصدي الأكسجين', { offerActive: true, lastOfferedScope: 'temperature' }),
    { type: 'correct_scope', scope: 'pulse' },
  );

  // 3. Intentional repeat & clarify intents
  assert.deepEqual(parseVoiceCommand('أعدها'), { type: 'repeat_last' });
  assert.deepEqual(parseVoiceCommand('ما سمعت زين كررها'), { type: 'repeat_last' });
  assert.deepEqual(parseVoiceCommand('ايش تقصد؟'), { type: 'clarify_last' });
  assert.deepEqual(parseVoiceCommand('ما فهمت وضح أكثر'), { type: 'clarify_last' });

  // 4. Active examination conversational commands
  assert.deepEqual(parseVoiceCommand('قدني جاهز', { examActive: true, currentStep: 'presence' }), { type: 'exam_ready_ack', step: 'presence' });
  assert.deepEqual(parseVoiceCommand('قد حطيت إصبعي', { examActive: true, currentStep: 'pulse' }), { type: 'exam_ready_ack', step: 'pulse' });
  assert.deepEqual(parseVoiceCommand('ما بش ميزان', { examActive: true, currentStep: 'weight' }), { type: 'skip_step', reason: 'scale_unavailable' });
  assert.deepEqual(parseVoiceCommand('ايش باقي؟', { examActive: true, currentStep: 'pulse' }), { type: 'exam_status' });
  assert.deepEqual(parseVoiceCommand('خلاص وقف', { examActive: true }), { type: 'cancel_exam' });
  assert.deepEqual(parseVoiceCommand('خلاص وقف', { examActive: false }), { type: 'stop_speaking' });

  // 5. Negations, non-measurement weight questions, & emergency override NEVER misfire
  assert.deepEqual(parseVoiceCommand('مش الآن', { offerActive: true }), { type: 'confirm_no' });
  assert.equal(parseVoiceCommand('بلاش فحص اليوم'), null);
  assert.equal(parseVoiceCommand('كيف أنقص وزني؟'), null);
  assert.equal(parseVoiceCommand('ليش وزني زاد؟'), null);
  assert.equal(parseVoiceCommand('أريد علاج السخونة', { offerActive: true, lastOfferedScope: 'full' }), null);
  assert.equal(parseVoiceCommand('لا، أقصد علاج السخونة', { offerActive: true, lastOfferedScope: 'temperature' }), null);
  assert.equal(parseVoiceCommand('لا أريد قياس الحرارة', { offerActive: true, lastOfferedScope: 'temperature' }), null);
  assert.equal(parseVoiceCommand('لا أريد أن أبدأ الفحص', { offerActive: true, lastOfferedScope: 'full' }), null);
  assert.equal(isMeasurementQuery('كيف أنقص وزني؟'), false);
  assert.equal(isMeasurementQuery('ليش وزني زاد؟'), false);
  assert.equal(hasEmergencySymptoms('ابدأ الفحص وضيق نفس'), true);
  assert.equal(parseVoiceCommand('ابدأ الفحص وضيق نفس'), null);

  // 6. Historical weight & measurement queries trigger authoritative lookup without starting an exam
  assert.equal(isMeasurementQuery('كم وزني؟'), true);
  assert.equal(isMeasurementQuery('كم كان وزني أول؟'), true);
  assert.equal(isMeasurementQuery('هل تغير وزني عن المرة الماضية؟'), true);
  assert.equal(parseVoiceCommand('كم كان وزني أول؟'), null);

  // 7. Partial acoustic echo guard catches partial robot echoes without rejecting genuine short user turns
  const greeting = 'مرحبًا بك، أنا يرعاني، رفيقك الصحي الذكي. هل ترغب في إجراء فحص صحي؟';
  assert.equal(isLikelyRobotEcho('مرحبا انا يرعاني رفيقك الصحي', greeting), true);
  assert.equal(isLikelyRobotEcho('أشتي أفحص', greeting), false);
  assert.equal(isLikelyRobotEcho('كم وزني', greeting), false);
});

test('P27-B10: Arabic time & meter speech formatting preserves P18-R01 numeric parity', async () => {
  const { formatTextForSpeech } = await import('../../src/MediCareAI.Api/wwwroot/js/speechFormat.js');
  const out = formatTextForSpeech('موعدك الساعة 08:30 و14:00 والطول 1.70 m والوزن 59.30 kg و36.05°C', 'ar');
  assert.match(out, /8 و30 دقيقة/);
  assert.match(out, /14 تمامًا/);
  assert.match(out, /1 فاصلة 70 متر/);
  assert.match(out, /59 فاصلة 30 كيلوغرام/);
  assert.match(out, /36 فاصلة صفر 5 درجة مئوية/);
});

test('P29: 10 canonical robot visual states, no fake listening/phantom mouth, zero patient jargon, and design system a11y', async () => {
  const {
    ROBOT_STATES,
    ROBOT_VISUAL_STATES,
    resolveRobotAnimationState,
    toCanonicalVisualState,
  } = await import('../../src/MediCareAI.Api/wwwroot/js/robotStateMachine.js');
  const { renderStationControlSection, renderDualEsp32DiagnosticsSection } = await import(
    '../../src/MediCareAI.Api/wwwroot/js/productExperience.js'
  );

  // 1. All 10 canonical P29 visual states exist and map cleanly
  assert.deepEqual(Object.values(ROBOT_VISUAL_STATES).sort(), [
    'guiding', 'idle', 'listening', 'measuring', 'offline', 'speaking', 'success', 'thinking', 'warning', 'welcoming',
  ]);
  assert.equal(toCanonicalVisualState(ROBOT_STATES.IDLE), 'idle');
  assert.equal(toCanonicalVisualState(ROBOT_STATES.LISTENING), 'listening');
  assert.equal(toCanonicalVisualState(ROBOT_STATES.THINKING), 'thinking');
  assert.equal(toCanonicalVisualState(ROBOT_STATES.SPEAKING), 'speaking');
  assert.equal(toCanonicalVisualState(ROBOT_STATES.GREETING), 'welcoming');
  assert.equal(toCanonicalVisualState(ROBOT_STATES.GUIDING_EXAM), 'guiding');
  assert.equal(toCanonicalVisualState(ROBOT_STATES.WAITING_MEASUREMENTS), 'measuring');
  assert.equal(toCanonicalVisualState(ROBOT_STATES.PRESENTING_RESULTS), 'success');
  assert.equal(toCanonicalVisualState(ROBOT_STATES.EMERGENCY), 'warning');
  assert.equal(toCanonicalVisualState(ROBOT_STATES.CONNECTION_RECOVERY, { isOffline: true }), 'offline');

  // 2. Honest mic/offline guards: NEVER show listening when mic is unavailable, suspended, muted, or offline
  assert.equal(resolveRobotAnimationState({ voiceStatus: 'listening', micAvailable: false }), ROBOT_STATES.IDLE);
  assert.equal(resolveRobotAnimationState({ voiceStatus: 'listening', micSuspended: true }), ROBOT_STATES.IDLE);
  assert.equal(resolveRobotAnimationState({ voiceStatus: 'muted' }), ROBOT_STATES.IDLE);
  assert.equal(resolveRobotAnimationState({ voiceStatus: 'listening', isOffline: true }), ROBOT_STATES.CONNECTION_RECOVERY);

  // 3. Immediate mouth-stop guard in robotScene.js when speech ends
  const sceneSrc = fs.readFileSync(path.join(WWWROOT, 'js/robotScene.js'), 'utf8');
  assert.ok(sceneSrc.includes('smoothLevel = 0;'), 'robotScene must snap mouth closed immediately when speech stops');
  assert.ok(sceneSrc.includes('dataset.robotVisualState'), 'robotScene must expose canonical data-robot-visual-state');

  // 4. Zero technical jargon in patient-facing station controls; technical details stay in separate diagnostics
  const patientStationHtml = renderStationControlSection({
    station: {
      stationId: 'station-01',
      isBound: true,
      isBoundToCurrentUser: true,
      audioOwnerPreference: 'hybrid',
      activeAudioOwner: 'hybrid',
      audioNodeSocketConnected: true,
      audioFallbackToBrowser: false,
      sensorNode: { active: true, connectionStatus: 'online' },
    },
  });
  assert.equal(/\b(ESP32|MQTT|WSS|GATT|GPIO|MAC|BLE|SignalR)\b/i.test(patientStationHtml), false,
    'Patient-facing station control must not leak technical hardware/protocol jargon');
  const diagHtml = renderDualEsp32DiagnosticsSection({ station: null, devices: [] });
  assert.ok(diagHtml.includes('ESP32 #1') && diagHtml.includes('WSS'), 'Separate diagnostics section must preserve technical telemetry');

  // 5. Design system tokens include keyboard :focus-visible and prefers-reduced-motion
  const tokensCss = fs.readFileSync(path.join(WWWROOT, 'css/tokens.css'), 'utf8');
  assert.ok(tokensCss.includes(':focus-visible') && tokensCss.includes('prefers-reduced-motion'));
});

test('P31: strict 5-way exam intent separation, weight offer fidelity, choice replies, independent sensors, and mid-speech stable weight buffering', async () => {
  const {
    parseVoiceCommand,
    parseDirectHistoryQuery,
    detectOfferedExamScope,
    isChoiceOfferText,
  } = await import('../../src/MediCareAI.Api/wwwroot/js/voiceCommands.js');
  const { createGuidedExamController } = await import('../../src/MediCareAI.Api/wwwroot/js/guidedExam.js');

  // 1. Strict 5-way separation: single-metric requests NEVER upgrade to full; history queries NEVER start exams
  assert.deepEqual(parseVoiceCommand('الوزن بس'), { type: 'start_exam', scope: 'weight', direct: true });
  assert.deepEqual(parseVoiceCommand('أشتي أوزن'), { type: 'start_exam', scope: 'weight', direct: true });
  assert.deepEqual(parseVoiceCommand('الحرارة فقط'), { type: 'start_exam', scope: 'temperature', direct: true });
  assert.deepEqual(parseVoiceCommand('النبض فقط'), { type: 'start_exam', scope: 'pulse', direct: true });
  assert.deepEqual(parseVoiceCommand('فحص شامل'), { type: 'start_exam', scope: 'full', direct: true });
  assert.equal(parseVoiceCommand('كم كان وزني؟'), null, 'Historical weight query must NEVER start a new exam');
  assert.deepEqual(parseDirectHistoryQuery('كم كان وزني؟'), { type: 'query_last_result', metric: 'weight' });
  assert.deepEqual(parseDirectHistoryQuery('آخر فحص'), { type: 'query_last_result', metric: 'all' });
  assert.equal(parseDirectHistoryQuery('هل تغير وزني عن المرة الماضية؟'), null, 'Trend comparison queries go to AI');

  // 2. Weight offer fidelity & short choice disambiguation
  assert.equal(detectOfferedExamScope('هل ترغب في قياس وزنك الآن؟'), 'weight');
  assert.equal(isChoiceOfferText('هل ترغب في قياس الحرارة أم النبض؟'), true);
  assert.deepEqual(
    parseVoiceCommand('الوزن', { choiceOfferActive: true }),
    { type: 'start_exam', scope: 'weight', direct: true },
  );
  assert.deepEqual(
    parseVoiceCommand('الحرارة', { choiceOfferActive: true }),
    { type: 'start_exam', scope: 'temperature', direct: true },
  );
  // Verify app.js markExamOfferActive preserves 'weight' instead of downgrading to 'full'
  const appSrc = fs.readFileSync(path.join(WWWROOT, 'js/app.js'), 'utf8');
  assert.ok(
    appSrc.includes("scope === 'temperature' || scope === 'pulse' || scope === 'weight' ? scope : 'full'"),
    'app.js markExamOfferActive must preserve weight offer scope',
  );
  assert.ok(appSrc.includes('sendStationVoiceTurn'), 'app.js must use streamed /stations/{id}/voice-turn in hybrid mode');
  assert.ok(appSrc.includes('startupWelcomeSpoken'), 'app.js must suppress duplicate browser greeting when robot welcomed on startup');

  // 3. Independent sensor examination:
  //    a) Close palm (2-4 cm -> HC-SR04 too_close + HW-511 objectDetected=true + valid MLX90614) MUST NOT block temp!
  //    b) Moving away from HW-511/HC-SR04 after temp locks preserves temperature and completes pulse & weight.
  //    c) Hardware-confirmed stable weight arriving DURING instructionSpeaking is buffered (zero double step-on!).
  const g = createGuidedExamController({ cooldownMs: 30000, stepTimeoutMs: 60000 });
  const dev = { deviceId: 'esp32-medical-demo', active: true, connectionStatus: 'online', scaleConnected: true };
  const sess = { id: 'sess-p31', deviceId: dev.deviceId, status: 'active', examScope: 'full' };
  const iso = (ms) => new Date(ms).toISOString();
  let t = 50000;

  assert.equal(g.evaluate({ device: dev, session: sess, latestReading: null, nowMs: t })?.key, 'presence');
  t += 1000;
  g.evaluate({ device: dev, session: sess, latestReading: { id: 'p31-1', deviceId: dev.deviceId, sessionId: sess.id, receivedAtUtc: iso(t), objectDetected: true, positioningStatus: 'too_close', distanceMm: 40 }, nowMs: t });
  t += 1000;
  assert.equal(g.evaluate({ device: dev, session: sess, latestReading: { id: 'p31-2', deviceId: dev.deviceId, sessionId: sess.id, receivedAtUtc: iso(t), objectDetected: true, positioningStatus: 'too_close', distanceMm: 40 }, nowMs: t })?.key, 'temperature');
  t += 1000;
  assert.equal(g.evaluate({ device: dev, session: sess, latestReading: { id: 'p31-3', deviceId: dev.deviceId, sessionId: sess.id, receivedAtUtc: iso(t), objectDetected: true, temperatureC: 33.4, positioningStatus: 'too_close', distanceMm: 40 }, nowMs: t }), null);
  t += 1000;
  assert.equal(g.evaluate({ device: dev, session: sess, latestReading: { id: 'p31-4', deviceId: dev.deviceId, sessionId: sess.id, receivedAtUtc: iso(t), objectDetected: true, temperatureC: 33.5, positioningStatus: 'too_close', distanceMm: 40 }, nowMs: t })?.key, 'pulse');

  // Move completely away from HW-511 & HC-SR04 -> pulse completes & preserves temperature
  t += 1000;
  g.evaluate({ device: dev, session: sess, latestReading: { id: 'p31-5', deviceId: dev.deviceId, sessionId: sess.id, receivedAtUtc: iso(t), objectDetected: false, heartRateBpm: 72, spo2Percent: 98, positioningStatus: 'moving_away', distanceMm: 1600 }, nowMs: t });
  t += 1000;
  assert.equal(g.evaluate({ device: dev, session: sess, latestReading: { id: 'p31-6', deviceId: dev.deviceId, sessionId: sess.id, receivedAtUtc: iso(t), objectDetected: false, heartRateBpm: 73, spo2Percent: 98, positioningStatus: 'no_target' }, nowMs: t })?.key, 'weight');

  // Simulate user stepping onto scale WHILE weight instruction TTS is still playing!
  g.setInstructionSpeaking(true, t);
  t += 1000;
  assert.equal(
    g.evaluate({
      device: dev,
      session: sess,
      latestReading: { id: 'p31-7', deviceId: dev.deviceId, sessionId: sess.id, receivedAtUtc: iso(t), objectDetected: false, weightKg: 59.55, weightStable: true },
      nowMs: t,
    }),
    null,
  );
  // When TTS ends, buffered stable weight completes immediately without forcing a second step-on!
  t += 500;
  g.setInstructionSpeaking(false, t);
  const doneCue = g.evaluate({ device: dev, session: sess, latestReading: null, nowMs: t });
  assert.equal(doneCue?.key, 'complete');
  assert.deepEqual(g.progress().results, { temperatureC: 33.5, heartRateBpm: 73, spo2Percent: 98, weightKg: 59.55 });

  // 4. P31 HW-511 auxiliary-only & warm non-human object confirmation guard:
  //    a) Hand in front of MLX90614 ONLY (objectDetected=false, distant background 2660 mm) advances
  //       past presence, stabilizes, and requests explicit user confirmation (never silently trusts
  //       an uncorroborated warm target without user confirmation!).
  //    b) Rejecting confirmation discards a warm non-human object cleanly.
  //    c) Confirming hand placement locks temperature and advances immediately to pulse.
  const gIndep = createGuidedExamController({ cooldownMs: 30000, stepTimeoutMs: 60000 });
  const sessIndep = { id: 'p31-indep-1', deviceId: dev.deviceId, status: 'active', examScope: 'full' };
  t = 90000;
  assert.equal(gIndep.evaluate({ device: dev, session: sessIndep, latestReading: null, nowMs: t })?.key, 'presence');
  t += 1000;
  // Hot non-human object (52 C) is rejected as unreliable and never advances presence
  const hotRes = gIndep.evaluate({ device: dev, session: sessIndep, latestReading: { id: 'ind-hot', deviceId: dev.deviceId, sessionId: sessIndep.id, receivedAtUtc: iso(t), objectDetected: false, temperatureC: 52.0, positioningStatus: 'too_far', distanceMm: 2660 }, nowMs: t });
  assert.notEqual(hotRes?.key, 'temperature');
  assert.equal(gIndep.progress().currentStepKey, 'presence');
  t += 1000;
  // Warm target (34.2 C) without HW-511 advances presence -> temperature and seeds 1st sample
  assert.equal(
    gIndep.evaluate({ device: dev, session: sessIndep, latestReading: { id: 'ind-1', deviceId: dev.deviceId, sessionId: sessIndep.id, receivedAtUtc: iso(t), objectDetected: false, temperatureC: 34.2, positioningStatus: 'too_far', distanceMm: 2660 }, nowMs: t })?.key,
    'temperature',
  );
  t += 1000;
  // 2nd consistent sample without HW-511/HC-SR04/user confirmation -> asks user to confirm (does NOT silently commit!)
  const confirmCue = gIndep.evaluate({ device: dev, session: sessIndep, latestReading: { id: 'ind-2', deviceId: dev.deviceId, sessionId: sessIndep.id, receivedAtUtc: iso(t), objectDetected: false, temperatureC: 34.3, positioningStatus: 'too_far', distanceMm: 2660 }, nowMs: t });
  assert.equal(confirmCue?.key, 'temp_confirm');
  assert.equal(gIndep.progress().awaitingTempConfirmation, true);
  assert.equal(gIndep.progress().results.temperatureC, undefined);
  // If it was a warm non-human object, rejecting clears it cleanly
  const rejCue = gIndep.rejectTempConfirmation(t + 500);
  assert.equal(rejCue?.key, 'temperature');
  assert.equal(gIndep.progress().awaitingTempConfirmation, false);
  // Now user places hand & confirms -> locks cleanly and moves to pulse
  t += 1500;
  gIndep.evaluate({ device: dev, session: sessIndep, latestReading: { id: 'ind-3', deviceId: dev.deviceId, sessionId: sessIndep.id, receivedAtUtc: iso(t), objectDetected: false, temperatureC: 33.8, positioningStatus: 'too_far', distanceMm: 2660 }, nowMs: t });
  t += 1000;
  const confirmCue2 = gIndep.evaluate({ device: dev, session: sessIndep, latestReading: { id: 'ind-4', deviceId: dev.deviceId, sessionId: sessIndep.id, receivedAtUtc: iso(t), objectDetected: false, temperatureC: 33.9, positioningStatus: 'too_far', distanceMm: 2660 }, nowMs: t });
  assert.equal(confirmCue2?.key, 'temp_confirm');
  const nextPulse = gIndep.confirmUserReady(t + 500);
  assert.equal(nextPulse?.key, 'pulse');
  assert.equal(gIndep.progress().results.temperatureC, 33.9);
});


test('Project credits: exact full team UI, deterministic Arabic and Yemeni voice questions', async () => {
  const { PRODUCT_IDENTITY, projectCreditsReply } = await import('../../src/MediCareAI.Api/wwwroot/js/identity.js');
  const { productTeamCredits, productAbout } = await import('../../src/MediCareAI.Api/wwwroot/js/productExperience.js');
  assert.deepEqual(PRODUCT_IDENTITY.developerNamesAr, ["زياد علي عايض الادريسي","محمد رشاد عباس","ايمن رضوان المطري","عزان سامي الاسودي","اكرم علي النويرة","محمد عبدالفتاح المخلافي","محمد حمود زبارة"]);
  const html = productTeamCredits();
  for (const name of PRODUCT_IDENTITY.developerNamesAr) assert.ok(html.includes(name));
  assert.ok(html.includes('م/ سعاد العرامي'));
  assert.ok(productAbout().includes(html));
  for (const q of ['من مطوريك؟', 'مَن طوّرك؟', 'مين صممك', 'من هم مطوريك', 'ايش اسماء المطورين'])
    assert.equal(projectCreditsReply(q), PRODUCT_IDENTITY.developersReplyAr, q);
  for (const q of ['من مشرف التطوير عليك؟', 'من المشرفة عليك', 'مين مشرفك', 'من أشرف على تطويرك'])
    assert.equal(projectCreditsReply(q), PRODUCT_IDENTITY.supervisorReplyAr, q);
  for (const q of ['من مطوريك وعندي ألم شديد في الصدر', 'هل يمكن قياس وزني', 'لا أريد معرفة مطوريك']) assert.equal(projectCreditsReply(q), null);
  const app = fs.readFileSync(path.join(WWWROOT, 'js/app.js'), 'utf8');
  assert.ok(app.includes('href="#settings-sec-team">المطورون</a>'));
  assert.ok(app.includes('id="settings-sec-team"'));
  assert.ok(app.includes('speakVoiceAssistant(creditsReply'));
});
