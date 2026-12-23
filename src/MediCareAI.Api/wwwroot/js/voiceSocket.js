/**
 * Authenticated Same-Origin WSS (/ws/voice) client for MediCareAI continuous hands-free
 * conversation with local Silero VAD + Faster-Whisper + Local/Cloud TTS.
 *
 * - Captures continuous 16kHz mono PCM with browser AEC/NS and keeps a 700ms circular
 *   pre-roll ring buffer in RAM so speech onset is preserved on desktop AND mobile.
 * - Uses adaptive ambient-noise VAD to detect speech onset (barge-in during robot playback)
 *   and endpointing (550ms silence) without uploading raw audio when idle.
 * - Never writes audio to disk or localStorage; releases mic immediately on stop/mute/logout.
 */

const TARGET_SAMPLE_RATE = 16000;
const PRE_ROLL_MS = 700;
const ENDPOINT_SILENCE_MS = 600;
const MAX_UTTERANCE_MS = 22000;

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
  let serverReadyInfo = null;
  let activeCallbacks = null;
  let robotSpeaking = false;
  let muted = false;
  let generation = 0;

  // Adaptive VAD & pre-roll ring buffer (RAM-only, bounded to 700ms).
  let preRollChunks = [];
  let preRollSamples = 0;
  const maxPreRollSamples = Math.floor((TARGET_SAMPLE_RATE * PRE_ROLL_MS) / 1000);
  let userSpeaking = false;
  let speechStartedAt = 0;
  let lastVoiceAt = 0;
  let noiseFloor = 0.012;
  let activeAudioTurnId = null;
  let pendingAudioBuffers = [];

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

  function stopMicCapture() {
    userSpeaking = false;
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
      micContext = new AudioCtx();
      await micContext.resume();
      const src = micContext.createMediaStreamSource(micStream);
      const inputRate = micContext.sampleRate || 48000;
      // ScriptProcessorNode (4096 samples) is universally supported across desktop & mobile WebKit/Chromium without extra worker CSP URLs.
      const proc = micContext.createScriptProcessor(2048, 1, 1);
      const zeroGain = micContext.createGain();
      zeroGain.gain.value = 0;
      src.connect(proc);
      proc.connect(zeroGain);
      zeroGain.connect(micContext.destination);
      processor = proc;

      proc.onaudioprocess = (ev) => {
        if (!connected || muted) return;
        const input = ev.inputBuffer.getChannelData(0);
        let sumSq = 0;
        for (let i = 0; i < input.length; i++) sumSq += input[i] * input[i];
        const rms = Math.sqrt(sumSq / input.length);
        const now = host.performance?.now?.() ?? Date.now();
        const pcm16 = downsampleTo16kInt16(input, inputRate);

        if (!userSpeaking) {
          pushPreRoll(pcm16);
          // Slowly adapt ambient floor only while silent and robot is not speaking.
          if (!robotSpeaking && rms < 0.08) {
            noiseFloor = noiseFloor * 0.96 + rms * 0.04;
          }
          // Higher barge-in threshold during robot playback to prevent self-echo triggers.
          const onsetThreshold = robotSpeaking
            ? Math.max(0.055, noiseFloor * 3.8)
            : Math.max(0.022, noiseFloor * 2.5);
          if (rms >= onsetThreshold) {
            userSpeaking = true;
            speechStartedAt = now;
            lastVoiceAt = now;
            if (robotSpeaking) {
              sendJson({ type: 'barge_in' });
              activeCallbacks?.onBargeIn?.();
            }
            activeCallbacks?.onUserSpeechStart?.();
            // Flush 700ms pre-roll ring buffer so the beginning of the utterance is preserved!
            for (const c of preRollChunks) sendBinary(c);
            preRollChunks = [];
            preRollSamples = 0;
          }
        } else {
          sendBinary(pcm16);
          const sustainThreshold = Math.max(0.016, noiseFloor * 1.9);
          if (rms >= sustainThreshold) {
            lastVoiceAt = now;
          }
          const silentLongEnough = now - lastVoiceAt >= ENDPOINT_SILENCE_MS;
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

  async function connect(callbacks) {
    disconnect();
    const myGen = ++generation;
    activeCallbacks = callbacks;
    const WsCtor = host.WebSocket;
    if (!WsCtor) return null;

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
          disconnect();
          done(null);
        }
      }, 4000);

      ws.onmessage = (event) => {
        if (myGen !== generation) return;
        if (event.data instanceof ArrayBuffer) {
          pendingAudioBuffers.push(event.data);
          return;
        }
        let msg;
        try { msg = JSON.parse(String(event.data)); } catch { return; }
        switch (msg.type) {
          case 'ready':
            host.clearTimeout(timeout);
            connected = true;
            serverReadyInfo = msg;
            done(msg);
            activeCallbacks?.onReady?.(msg);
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
            pendingAudioBuffers = [];
            break;
          case 'audio_end':
            if (msg.turnId === activeAudioTurnId && pendingAudioBuffers.length > 0) {
              const bufs = pendingAudioBuffers;
              pendingAudioBuffers = [];
              activeCallbacks?.onAudioReady?.(bufs, msg.turnId);
            }
            break;
          case 'audio_stop':
            pendingAudioBuffers = [];
            activeAudioTurnId = null;
            activeCallbacks?.onAudioStop?.(msg.turnId);
            break;
          case 'tts_fallback':
            activeCallbacks?.onTtsFallback?.(msg.text, msg.language, msg.turnId);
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
          stopMicCapture();
          done(null);
          if (wasConnected) activeCallbacks?.onClose?.();
        }
      };
    });
  }

  function disconnect() {
    generation += 1;
    connected = false;
    robotSpeaking = false;
    serverReadyInfo = null;
    pendingAudioBuffers = [];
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
    getServerInfo: () => serverReadyInfo,
    updateConfig: (cfg) => sendJson({ type: 'config', ...cfg }),
    sendUtteranceText: (text, sessionId) => sendJson({ type: 'utterance_text', text, sessionId }),
    speakLocal: (text, allowGroq = true) => sendJson({ type: 'speak_local', text, allowGroq }),
    bargeIn: () => sendJson({ type: 'barge_in' }),
    cancel: () => sendJson({ type: 'cancel' }),
    setRobotSpeaking: (v) => { robotSpeaking = Boolean(v); },
    setMuted: (v) => {
      muted = Boolean(v);
      if (muted) sendJson({ type: 'mute' });
    },
  };
}
