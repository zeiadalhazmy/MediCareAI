/**
 * Authenticated Same-Origin WSS (/ws/voice) client for MediCareAI continuous hands-free
 * conversation with local Silero VAD + Faster-Whisper + Local/Cloud TTS.
 *
 * - Captures continuous 16kHz mono PCM with browser AEC/NS and keeps a 700ms circular
 *   pre-roll ring buffer in RAM so speech onset is preserved on desktop AND mobile.
 * - Uses playback-aware adaptive VAD with sustained barge-in onset (180ms), startup
 *   grace (240ms), and post-playback echo tail guard (380ms) to prevent false self-echo
 *   interruptions while interrupting genuine user speech promptly.
 * - Streams every incoming server WAV segment immediately via onAudioChunk for gapless
 *   early playback without waiting for full-utterance completion.
 * - Never writes audio to disk or localStorage; releases mic immediately on stop/mute/logout.
 */

const TARGET_SAMPLE_RATE = 16000;
const PRE_ROLL_MS = 700;
const ENDPOINT_SILENCE_FAST_MS = 360;
const ENDPOINT_SILENCE_PAUSE_MS = 520;
const BRIEF_SPEECH_THRESHOLD_MS = 380;
const IDLE_ONSET_FRAMES = 2; // ~42ms @ 1024 samples / 48kHz — fast onset without click triggers
const MAX_UTTERANCE_MS = 22000;
const PLAYBACK_GRACE_MS = 220;
const POST_PLAYBACK_TAIL_MS = 260;
const BARGE_IN_SUSTAIN_MS = 160;
const MAX_RECONNECT_ATTEMPTS = 5;

function downsampleTo16kInt16(floatSamples, inputRate) {
  if (!floatSamples || floatSamples.length === 0) return new Int16Array(0);
  if (inputRate === TARGET_SAMPLE_RATE) {
    const out = new Int16Array(floatSamples.length);
    for (let i = 0; i < floatSamples.length; i++) {
      const s = Math.max(-1, Math.min(1, floatSamples[i]));
      out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return out;
  }
  const ratio = inputRate / TARGET_SAMPLE_RATE;
  const outLen = Math.max(1, Math.floor(floatSamples.length / ratio));
  const out = new Int16Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(floatSamples.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    let count = 0;
    for (let j = start; j < end; j++) { sum += floatSamples[j]; count++; }
    const avg = count > 0 ? sum / count : 0;
    const clamped = Math.max(-1, Math.min(1, avg));
    out[i] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
  }
  return out;
}

export function createVoiceSocketClient(host = globalThis) {
  let ws = null;
  let micStream = null;
  let micContext = null;
  let processor = null;
  let connected = false;
  let intentionallyDisconnected = false;
  let reconnectTimer = null;
  let reconnectAttempts = 0;
  let lastConfig = null;
  let serverReadyInfo = null;
  let activeCallbacks = null;
  let robotSpeaking = false;
  let robotBusy = false;
  let robotSpeakingSince = 0;
  let robotEndedAt = 0;
  let muted = false;
  let suspended = false;
  let generation = 0;

  // Adaptive VAD & pre-roll ring buffer (RAM-only, bounded to 700ms).
  let preRollChunks = [];
  let preRollSamples = 0;
  const maxPreRollSamples = Math.floor((TARGET_SAMPLE_RATE * PRE_ROLL_MS) / 1000);
  let userSpeaking = false;
  let speechStartedAt = 0;
  let lastVoiceAt = 0;
  let idleOnsetFrames = 0;
  let bargeInCandidateSince = 0;
  let noiseFloor = 0.012;
  let activeAudioTurnId = null;

  function nowMs() {
    return host.performance?.now?.() ?? Date.now();
  }

  function buildWsUrl() {
    const loc = host.location;
    if (!loc) return 'ws://127.0.0.1/ws/voice';
    const proto = loc.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${loc.host}/ws/voice`;
  }

  function sendJson(obj) {
    if (ws && ws.readyState === 1) {
      try { ws.send(JSON.stringify(obj)); } catch {}
    }
  }

  function sendBinary(int16Array) {
    if (ws && ws.readyState === 1 && int16Array.byteLength > 0) {
      try { ws.send(int16Array.buffer.slice(int16Array.byteOffset, int16Array.byteOffset + int16Array.byteLength)); } catch {}
    }
  }

  function pushPreRoll(pcm16) {
    preRollChunks.push(pcm16);
    preRollSamples += pcm16.length;
    while (preRollSamples > maxPreRollSamples && preRollChunks.length > 1) {
      const dropped = preRollChunks.shift();
      preRollSamples -= dropped.length;
    }
  }

  function clearReconnectTimer() {
    if (reconnectTimer !== null) {
      host.clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function stopMicCapture() {
    userSpeaking = false;
    idleOnsetFrames = 0;
    bargeInCandidateSince = 0;
    preRollChunks = [];
    preRollSamples = 0;
    try { processor?.disconnect(); } catch {}
    processor = null;
    if (micStream) {
      micStream.getTracks().forEach((t) => t.stop());
      micStream = null;
    }
    if (micContext) {
      void Promise.resolve(micContext.close()).catch(() => {});
      micContext = null;
    }
  }

  async function startMicCapture() {
    if (micStream && processor && micContext && micContext.state === 'running') {
      return true;
    }
    stopMicCapture();
    const AudioCtx = host.AudioContext ?? host.webkitAudioContext;
    if (!AudioCtx || !host.navigator?.mediaDevices?.getUserMedia) return false;
    try {
      micStream = await host.navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
        },
        video: false,
      });
      // Handle external permission revocation / mic disconnect immediately.
      for (const track of micStream.getTracks()) {
        track.onended = () => {
          if (!intentionallyDisconnected) {
            stopMicCapture();
            activeCallbacks?.onMicEnded?.();
          }
        };
      }
      micContext = new AudioCtx();
      await micContext.resume();
      const src = micContext.createMediaStreamSource(micStream);
      const inputRate = micContext.sampleRate || 48000;
      // 1024 samples (~21.3ms @ 48kHz) cuts capture & VAD onset/endpoint granularity in half.
      const proc = micContext.createScriptProcessor(1024, 1, 1);
      const zeroGain = micContext.createGain();
      zeroGain.gain.value = 0;
      src.connect(proc);
      proc.connect(zeroGain);
      zeroGain.connect(micContext.destination);
      processor = proc;

      proc.onaudioprocess = (ev) => {
        if (!connected || muted || suspended) return;
        const input = ev.inputBuffer.getChannelData(0);
        let sumSq = 0;
        for (let i = 0; i < input.length; i++) sumSq += input[i] * input[i];
        const rms = Math.sqrt(sumSq / input.length);
        const now = nowMs();
        const pcm16 = downsampleTo16kInt16(input, inputRate);

        if (!userSpeaking) {
          pushPreRoll(pcm16);

          if (robotSpeaking || robotBusy) {
            // Suppress initial playback acoustic spike while AEC converges.
            if (robotSpeaking && now - robotSpeakingSince < PLAYBACK_GRACE_MS) {
              bargeInCandidateSince = 0;
              return;
            }
            const bargeThreshold = Math.max(0.052, noiseFloor * 3.8);
            if (rms >= bargeThreshold) {
              if (bargeInCandidateSince === 0) bargeInCandidateSince = now;
              if (now - bargeInCandidateSince >= BARGE_IN_SUSTAIN_MS) {
                // Genuine sustained user interruption during robot speech or synthesis!
                bargeInCandidateSince = 0;
                userSpeaking = true;
                speechStartedAt = now;
                lastVoiceAt = now;
                robotSpeaking = false;
                robotBusy = false;
                robotEndedAt = 0;
                sendJson({ type: 'barge_in' });
                activeCallbacks?.onBargeIn?.();
                activeCallbacks?.onUserSpeechStart?.();
                for (const c of preRollChunks) sendBinary(c);
                preRollChunks = [];
                preRollSamples = 0;
              }
            } else {
              bargeInCandidateSince = 0;
            }
            return;
          }

          // Ignore residual speaker room tail immediately after robot stops speaking.
          if (robotEndedAt > 0 && now - robotEndedAt < POST_PLAYBACK_TAIL_MS) {
            idleOnsetFrames = 0;
            return;
          }

          // Slowly adapt ambient noise floor while quiet.
          if (rms < 0.06) {
            noiseFloor = noiseFloor * 0.96 + rms * 0.04;
          }
          const onsetThreshold = Math.max(0.019, noiseFloor * 2.35);
          if (rms >= onsetThreshold) {
            idleOnsetFrames += 1;
            if (idleOnsetFrames >= IDLE_ONSET_FRAMES) {
              idleOnsetFrames = 0;
              userSpeaking = true;
              speechStartedAt = now;
              lastVoiceAt = now;
              activeCallbacks?.onUserSpeechStart?.();
              for (const c of preRollChunks) sendBinary(c);
              preRollChunks = [];
              preRollSamples = 0;
            }
          } else {
            idleOnsetFrames = 0;
          }
        } else {
          sendBinary(pcm16);
          const sustainThreshold = Math.max(0.014, noiseFloor * 1.8);
          if (rms >= sustainThreshold) {
            lastVoiceAt = now;
          }
          // Adaptive endpointing: 430ms after substantive speech (>= 420ms) for snappy replies,
          // 560ms after very brief opening words so natural Arabic pauses are never cut off.
          const speechDur = lastVoiceAt - speechStartedAt;
          const endpointMs = speechDur >= BRIEF_SPEECH_THRESHOLD_MS ? ENDPOINT_SILENCE_FAST_MS : ENDPOINT_SILENCE_PAUSE_MS;
          const silentLongEnough = now - lastVoiceAt >= endpointMs;
          const hitMaxCap = now - speechStartedAt >= MAX_UTTERANCE_MS;
          if (silentLongEnough || hitMaxCap) {
            userSpeaking = false;
            sendJson({ type: 'speech_end' });
          }
        }
      };
      return true;
    } catch {
      stopMicCapture();
      return false;
    }
  }

  function scheduleReconnect(myGen) {
    if (intentionallyDisconnected || myGen !== generation || !activeCallbacks) return;
    if (reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
      activeCallbacks?.onError?.({
        code: 'ws_reconnect_exhausted',
        message: 'انقطع الاتصال بخدمة الصوت مؤقتًا. يمكنك إعادة المحاولة أو تحديث الصفحة.',
        recoverable: true,
      });
      return;
    }
    reconnectAttempts += 1;
    const delay = Math.min(8000, 1000 * Math.pow(2, reconnectAttempts - 1));
    clearReconnectTimer();
    reconnectTimer = host.setTimeout(() => {
      reconnectTimer = null;
      if (intentionallyDisconnected || myGen !== generation) return;
      void openSocket(myGen, true);
    }, delay);
  }

  function openSocket(myGen, isReconnect = false) {
    const WsCtor = host.WebSocket;
    if (!WsCtor) return Promise.resolve(null);

    return new Promise((resolve) => {
      let settled = false;
      const done = (val) => {
        if (!settled) { settled = true; resolve(val); }
      };
      try {
        ws = new WsCtor(buildWsUrl());
        ws.binaryType = 'arraybuffer';
      } catch {
        done(null);
        return;
      }

      const timeout = host.setTimeout(() => {
        if (myGen === generation && !settled) {
          try { ws?.close(); } catch {}
          done(null);
        }
      }, 4500);

      ws.onmessage = (event) => {
        if (myGen !== generation) return;
        if (event.data instanceof ArrayBuffer) {
          if (activeAudioTurnId !== null) {
            activeCallbacks?.onAudioChunk?.(event.data, activeAudioTurnId);
          }
          return;
        }
        let msg;
        try { msg = JSON.parse(String(event.data)); } catch { return; }
        switch (msg.type) {
          case 'ready':
            host.clearTimeout(timeout);
            connected = true;
            reconnectAttempts = 0;
            serverReadyInfo = msg;
            if (lastConfig) sendJson({ type: 'config', ...lastConfig });
            if (suspended) sendJson({ type: 'suspend_mic', reason: 'exam_measurement' });
            done(msg);
            if (isReconnect) activeCallbacks?.onReconnected?.(msg);
            else activeCallbacks?.onReady?.(msg);
            break;
          case 'state':
            activeCallbacks?.onState?.(msg.state, msg.turnId);
            break;
          case 'transcript':
            activeCallbacks?.onTranscript?.(msg.text, msg.turnId, msg.elapsedMs);
            break;
          case 'reply':
            activeCallbacks?.onReply?.(msg);
            break;
          case 'audio_start':
            activeAudioTurnId = msg.turnId;
            activeCallbacks?.onAudioStart?.(msg);
            break;
          case 'audio_segment':
            if (msg.turnId === activeAudioTurnId) {
              activeCallbacks?.onAudioSegment?.(msg);
            }
            break;
          case 'audio_end':
            if (msg.turnId === activeAudioTurnId) {
              activeAudioTurnId = null;
              activeCallbacks?.onAudioEnd?.(msg);
            }
            break;
          case 'audio_stop':
            activeAudioTurnId = null;
            activeCallbacks?.onAudioStop?.(msg.turnId);
            break;
          case 'metrics':
            activeCallbacks?.onMetrics?.(msg);
            break;
          case 'tts_fallback':
            activeAudioTurnId = null;
            activeCallbacks?.onTtsFallback?.(msg.text, msg.language, msg.turnId, msg.reason);
            break;
          case 'error':
            activeCallbacks?.onError?.(msg);
            break;
        }
      };

      ws.onerror = () => {
        host.clearTimeout(timeout);
        if (myGen === generation) {
          connected = false;
          done(null);
        }
      };

      ws.onclose = () => {
        host.clearTimeout(timeout);
        if (myGen === generation) {
          const wasConnected = connected;
          connected = false;
          activeAudioTurnId = null;
          done(null);
          if (wasConnected) activeCallbacks?.onClose?.();
          if (!intentionallyDisconnected) scheduleReconnect(myGen);
        }
      };
    });
  }

  async function connect(callbacks) {
    disconnect();
    intentionallyDisconnected = false;
    reconnectAttempts = 0;
    const myGen = ++generation;
    activeCallbacks = callbacks;
    return openSocket(myGen, false);
  }

  function disconnect() {
    intentionallyDisconnected = true;
    generation += 1;
    clearReconnectTimer();
    connected = false;
    suspended = false;
    robotSpeaking = false;
    robotBusy = false;
    robotSpeakingSince = 0;
    robotEndedAt = 0;
    serverReadyInfo = null;
    activeAudioTurnId = null;
    stopMicCapture();
    if (ws) {
      try { ws.onclose = null; ws.onerror = null; ws.onmessage = null; ws.close(); } catch {}
      ws = null;
    }
  }

  return {
    connect,
    disconnect,
    startMicCapture,
    stopMicCapture,
    isConnected: () => connected,
    isMicActive: () => Boolean(micStream && processor),
    getServerInfo: () => serverReadyInfo,
    getDiagnostics: () => ({
      connected,
      micActive: Boolean(micStream && processor),
      suspended,
      sttEngine: serverReadyInfo?.sttEngine ?? 'none',
      ttsEngine: serverReadyInfo?.ttsEngine ?? 'none',
      vadEngine: serverReadyInfo?.vadEngine ?? 'none',
      device: serverReadyInfo?.device ?? 'none',
    }),
    isSuspended: () => suspended,
    setSuspended: (v, reason = 'exam_measurement') => {
      const next = Boolean(v);
      if (next === suspended) return;
      suspended = next;
      // Clear all in-flight VAD state and pre-roll buffers on BOTH suspend and resume
      // so zero stale audio leaks before, during, or after a measurement window.
      userSpeaking = false;
      idleOnsetFrames = 0;
      bargeInCandidateSince = 0;
      preRollChunks = [];
      preRollSamples = 0;
      if (suspended) {
        sendJson({ type: 'suspend_mic', reason });
      } else {
        sendJson({ type: 'resume_mic' });
      }
    },
    updateConfig: (cfg) => {
      lastConfig = { ...(lastConfig ?? {}), ...cfg };
      sendJson({ type: 'config', ...lastConfig });
    },
    sendUtteranceText: (text, sessionId) => sendJson({ type: 'utterance_text', text, sessionId }),
    speakLocal: (text, allowGroq = true) => sendJson({ type: 'speak_local', text, allowGroq }),
    endConversation: () => sendJson({ type: 'end_conversation' }),
    bargeIn: () => sendJson({ type: 'barge_in' }),
    cancel: () => sendJson({ type: 'cancel' }),
    setRobotBusy: (v) => {
      robotBusy = Boolean(v);
      if (!robotBusy) bargeInCandidateSince = 0;
    },
    setRobotSpeaking: (v) => {
      const next = Boolean(v);
      if (next && !robotSpeaking) {
        robotSpeakingSince = nowMs();
        bargeInCandidateSince = 0;
      } else if (!next && robotSpeaking) {
        robotEndedAt = nowMs();
        bargeInCandidateSince = 0;
      }
      robotSpeaking = next;
      if (next) robotBusy = true;
    },
    setMuted: (v) => {
      muted = Boolean(v);
      if (muted) {
        userSpeaking = false;
        sendJson({ type: 'mute' });
      }
    },
  };
}
