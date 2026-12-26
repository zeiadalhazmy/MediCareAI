import { formatTextForSpeech, splitSpeechChunks } from './speechFormat.js';

const STATIC_CACHE_LIMIT = 24;

// Audio is decoded in memory; no object URLs, media storage, or recording.
// Supports gapless Web Audio scheduling, async AudioContext resume, and a RAM-only
// cache for short reusable system prompts (cleared on dispose/logout/consent revoke).
export function createCloudSpeechPlayer(fetchAudio, host = globalThis, options = {}) {
  const maxChunkChars = options.maxChunkChars ?? 190;
  let context = null, activeSources = [], analyser = null, samples = null, controller = null;
  let generation = 0;
  let streamState = null;
  let segmentTimers = [];
  const phraseCache = new Map();

  function prepare(timeoutMs = 250) {
    const Ctor = host.AudioContext ?? host.webkitAudioContext;
    if (!Ctor) return Promise.resolve(false);
    try {
      if (!context || context.state === 'closed') context = new Ctor();
      if (context.state === 'running') return Promise.resolve(true);
      const resumePromise = Promise.resolve(context.resume())
        .then(() => Boolean(context && context.state === 'running'))
        .catch(() => false);
      if (!(timeoutMs > 0) || typeof host.setTimeout !== 'function') {
        return resumePromise;
      }
      return new Promise((resolve) => {
        let settled = false;
        const finish = (val) => {
          if (settled) return;
          settled = true;
          host.clearTimeout?.(timerId);
          resolve(val);
        };
        const timerId = host.setTimeout(
          () => finish(Boolean(context && context.state === 'running')),
          timeoutMs,
        );
        resumePromise.then(finish, () => finish(false));
      });
    } catch {
      return Promise.resolve(false);
    }
  }

  function isAudioReady() {
    return Boolean(context && context.state === 'running');
  }

  function clearSegmentTimers() {
    for (const id of segmentTimers) {
      try { host.clearTimeout?.(id); } catch {}
    }
    segmentTimers = [];
  }

  function stop() {
    generation++;
    streamState = null;
    clearSegmentTimers();
    controller?.abort();
    controller = null;
    for (const s of activeSources) {
      try { s.onended = null; s.stop(); } catch {}
      try { s.disconnect(); } catch {}
    }
    activeSources = [];
    try { analyser?.disconnect(); } catch {}
    analyser = null;
    samples = null;
  }

  function maybeFinishStream(st) {
    if (!st || st !== streamState || st.token !== generation) return;
    if (st.ended && st.pendingDecodes === 0 && st.activeCount === 0) {
      const cb = st.callbacks;
      const hadAudio = st.started;
      stop();
      if (hadAudio) cb.onEnd?.();
      else cb.onError?.(new Error('no_audio_played'));
    }
  }

  /**
   * Begins an ordered, gapless Web Audio stream for incrementally arriving WAV segments
   * over WSS /ws/voice. Segment 0 plays immediately upon decode; subsequent segments are
   * scheduled sample-accurately at `nextTime = startAt + prev.duration` with zero gap.
   */
  function beginStream(callbacks = {}) {
    stop();
    const token = generation;
    streamState = {
      token,
      callbacks,
      nextTime: 0,
      pendingDecodes: 0,
      activeCount: 0,
      ended: false,
      started: false,
      decodeChain: Promise.resolve(),
    };
    return token;
  }

  function enqueueWavBuffer(rawBuffer, streamToken = null, meta = null) {
    const st = streamState;
    if (!st || st.token !== generation) return false;
    if (streamToken !== null && streamToken !== st.token) return false;
    if (!(rawBuffer instanceof ArrayBuffer) || rawBuffer.byteLength < 44) return false;

    st.pendingDecodes += 1;
    st.decodeChain = st.decodeChain.then(async () => {
      try {
        if (st !== streamState || st.token !== generation) return;
        let ctx = context;
        if (!ctx || ctx.state !== 'running') {
          const ok = await prepare();
          ctx = context;
          if (st !== streamState || st.token !== generation) return;
          if (!ok || !ctx || ctx.state !== 'running') {
            const cb = st.callbacks;
            stop();
            cb.onError?.(new Error('audio_context_suspended'));
            return;
          }
        }
        const decoded = await ctx.decodeAudioData(rawBuffer.slice(0));
        if (st !== streamState || st.token !== generation) return;

        if (!analyser) {
          const meter = ctx.createAnalyser();
          meter.fftSize = 512;
          meter.connect(ctx.destination);
          analyser = meter;
          samples = new Float32Array(meter.fftSize);
        }

        const src = ctx.createBufferSource();
        src.buffer = decoded;
        src.connect(analyser);
        activeSources.push(src);
        st.activeCount += 1;

        const now = ctx.currentTime;
        const startAt = st.nextTime > now + 0.004 ? st.nextTime : now + 0.008;
        st.nextTime = startAt + (decoded.duration || 0);

        src.onended = () => {
          try { src.disconnect(); } catch {}
          activeSources = activeSources.filter((item) => item !== src);
          if (st === streamState && st.token === generation) {
            st.activeCount = Math.max(0, st.activeCount - 1);
            maybeFinishStream(st);
          }
        };

        src.start(startAt);
        if (!st.started) {
          st.started = true;
          st.callbacks.onStart?.();
        }
        // Synchronize optional segment captions & gestures to the actual scheduled audio start time.
        if (meta && typeof meta.text === 'string' && meta.text.trim() && st.callbacks.onSegmentStart) {
          const delayMs = Math.max(0, Math.round((startAt - ctx.currentTime) * 1000));
          const segIndex = meta.index ?? 0;
          const segText = meta.text;
          if (delayMs <= 12 || typeof host.setTimeout !== 'function') {
            st.callbacks.onSegmentStart(segIndex, segText);
          } else {
            const tid = host.setTimeout(() => {
              segmentTimers = segmentTimers.filter((id) => id !== tid);
              if (st === streamState && st.token === generation) {
                st.callbacks.onSegmentStart?.(segIndex, segText);
              }
            }, delayMs);
            segmentTimers.push(tid);
          }
        }
      } catch (err) {
        if (st === streamState && st.token === generation) {
          const cb = st.callbacks;
          stop();
          cb.onError?.(err instanceof Error ? err : new Error('audio_decode_failed'));
        }
      } finally {
        if (st === streamState && st.token === generation) {
          st.pendingDecodes = Math.max(0, st.pendingDecodes - 1);
          maybeFinishStream(st);
        }
      }
    });
    return true;
  }

  function endStream(streamToken = null) {
    const st = streamState;
    if (!st || st.token !== generation) return;
    if (streamToken !== null && streamToken !== st.token) return;
    st.ended = true;
    maybeFinishStream(st);
  }

  function clearCache() {
    phraseCache.clear();
  }

  function dispose() {
    stop();
    clearCache();
    if (context) {
      void Promise.resolve(context.close()).catch(() => {});
      context = null;
    }
  }

  function level() {
    if (!analyser || !samples) return null;
    analyser.getFloatTimeDomainData(samples);
    let sum = 0;
    for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
    return Math.min(1, Math.sqrt(sum / samples.length) * 5.2);
  }

  function rememberRaw(key, arrayBuffer) {
    if (key.length > 180 || !(arrayBuffer instanceof ArrayBuffer) || arrayBuffer.byteLength > 1024 * 1024) return;
    phraseCache.set(key, arrayBuffer.slice(0));
    while (phraseCache.size > STATIC_CACHE_LIMIT) {
      const oldest = phraseCache.keys().next().value;
      phraseCache.delete(oldest);
    }
  }

  async function playWavBuffers(wavBuffers, callbacks = {}) {
    stop();
    const token = generation;
    const ready = await prepare();
    const ctx = context;
    if (token !== generation) return false;
    if (!ready || !ctx || ctx.state !== 'running' || !wavBuffers.length) return false;
    try {
      const meter = ctx.createAnalyser();
      meter.fftSize = 512;
      meter.connect(ctx.destination);
      analyser = meter;
      samples = new Float32Array(meter.fftSize);
      let nextTime = ctx.currentTime + 0.01;
      let lastEndPromise = Promise.resolve();
      let started = false;
      for (const raw of wavBuffers) {
        if (token !== generation) return false;
        const decoded = await ctx.decodeAudioData(raw.slice(0));
        if (token !== generation) return false;
        const src = ctx.createBufferSource();
        src.buffer = decoded;
        src.connect(meter);
        activeSources.push(src);
        const startAt = Math.max(ctx.currentTime, nextTime);
        nextTime = startAt + (decoded.duration || 0);
        lastEndPromise = new Promise((resolve) => { src.onended = resolve; });
        src.start(startAt);
        if (!started) { started = true; callbacks.onStart?.(); }
      }
      await lastEndPromise;
      if (token !== generation) return false;
      stop();
      callbacks.onEnd?.();
      return true;
    } catch {
      if (token === generation) stop();
      return false;
    }
  }

  async function speak(text, callbacks, speakOptions = {}) {
    stop();
    const token = generation;
    const limit = speakOptions.maxChunkChars ?? maxChunkChars;
    const chunks = splitSpeechChunks(formatTextForSpeech(text, 'ar-SA'), limit);
    if (!chunks.length) {
      callbacks.onEnd?.();
      return;
    }

    // Wait for async AudioContext.resume() only when not already running (avoids unnecessary microtask delay).
    let ctx = context;
    if (!ctx || ctx.state !== 'running') {
      const ready = await prepare();
      ctx = context;
      if (token !== generation) return;
      if (!ready || !ctx || ctx.state !== 'running') {
        callbacks.onFallback(text, 'audio_context_suspended');
        return;
      }
    }

    const abort = new AbortController();
    controller = abort;
    let index = 0, started = false;
    const cacheable = Boolean(speakOptions.cacheable);

    const fetchChunk = async (i) => {
      const chunkText = chunks[i];
      try {
        let raw;
        if (cacheable && phraseCache.has(chunkText)) {
          raw = phraseCache.get(chunkText).slice(0);
        } else {
          raw = await fetchAudio(chunkText, abort.signal);
          if (cacheable && raw) rememberRaw(chunkText, raw);
        }
        return { buffer: await ctx.decodeAudioData(raw.slice(0)) };
      } catch (err) {
        return { buffer: null, error: err };
      }
    };

    let pending = fetchChunk(0);
    let meter = null;

    try {
      for (; index < chunks.length; index++) {
        const { buffer } = await pending;
        if (token !== generation) return;
        if (!buffer || ctx.state !== 'running') throw Error('audio unavailable');

        if (!meter) {
          meter = ctx.createAnalyser();
          meter.fftSize = 512;
          meter.connect(ctx.destination);
          analyser = meter;
          samples = new Float32Array(meter.fftSize);
        }

        const current = ctx.createBufferSource();
        current.buffer = buffer;
        current.connect(meter);
        activeSources = [current];

        const ended = new Promise((resolve) => { current.onended = resolve; });
        current.start();
        if (!started) {
          started = true;
          callbacks.onStart?.();
        }
        callbacks.onSegmentStart?.(index, chunks[index]);
        // Prefetch the next chunk while the current chunk is playing.
        if (token === generation && index + 1 < chunks.length) {
          pending = fetchChunk(index + 1);
        }
        await ended;
        if (token !== generation) return;
        try { current.disconnect(); } catch {}
        activeSources = [];
      }
      controller = null;
      try { meter?.disconnect(); } catch {}
      analyser = null;
      samples = null;
      callbacks.onEnd?.();
    } catch {
      if (token !== generation) return;
      stop();
      // Never replay already completed chunks; surface remaining unplayed text explicitly.
      callbacks.onFallback(chunks.slice(index).join(' '), 'speech_fetch_failed');
    }
  }

  return { prepare, isAudioReady, speak, playWavBuffers, beginStream, enqueueWavBuffer, endStream, stop, clearCache, dispose, level };
}
