import { formatTextForSpeech, splitSpeechChunks } from './speechFormat.js';

// Audio is decoded in memory; no object URLs, media storage, or recording.
export function createCloudSpeechPlayer(fetchAudio, host = globalThis) {
  let context = null, source = null, analyser = null, samples = null, controller = null;
  let generation = 0;
  function prepare() {
    const Ctor = host.AudioContext ?? host.webkitAudioContext;
    if (!Ctor) return;
    try {
      if (!context || context.state === 'closed') context = new Ctor();
      void context.resume().catch(() => {});
    } catch {}
  }
  function stop() {
    generation++;
    controller?.abort(); controller = null;
    if (source) { try { source.stop(); } catch {} source.disconnect(); source = null; }
    analyser?.disconnect(); analyser = null; samples = null;
  }
  function dispose() {
    stop();
    if (context) { void context.close().catch(() => {}); context = null; }
  }
  function level() {
    if (!analyser || !samples) return null;
    analyser.getFloatTimeDomainData(samples);
    return Math.min(1, Math.sqrt(samples.reduce((sum, v) => sum + v * v, 0) / samples.length) * 5);
  }
  async function speak(text, callbacks) {
    stop();
    const token = generation, ctx = context;
    const chunks = splitSpeechChunks(formatTextForSpeech(text, 'ar-SA'), 190);
    if (!ctx || ctx.state !== 'running' || !chunks.length) {
      callbacks.onFallback(text); return;
    }
    const abort = new AbortController(); controller = abort;
    let index = 0, started = false, current = null;
    const fetchChunk = async i => {
      try { return { buffer: await ctx.decodeAudioData(await fetchAudio(chunks[i], abort.signal)) }; }
      catch { return { buffer: null }; }
    };
    let pending = fetchChunk(0);
    try {
      for (; index < chunks.length; index++) {
        const { buffer } = await pending;
        if (token !== generation) return;
        if (!buffer || ctx.state !== 'running') throw Error('audio unavailable');
        current = ctx.createBufferSource();
        const meter = ctx.createAnalyser(); meter.fftSize = 512;
        current.buffer = buffer; current.connect(meter); meter.connect(ctx.destination);
        source = current; analyser = meter; samples = new Float32Array(meter.fftSize);
        const ended = new Promise(resolve => { current.onended = resolve; });
        current.start();
        if (!started) { started = true; callbacks.onStart?.(); }
        // Fetch only one next chunk, while this chunk is playing.
        if (token === generation && index + 1 < chunks.length) pending = fetchChunk(index + 1);
        await ended;
        if (token !== generation) return;
        current.disconnect(); meter.disconnect(); source = null; analyser = null; samples = null;
      }
      controller = null;
      callbacks.onEnd?.();
    } catch {
      if (token !== generation) return;
      stop();
      // Never replay already completed chunks; continue the remaining words locally.
      callbacks.onFallback(chunks.slice(index).join(' '));
    }
  }
  return { prepare, speak, stop, dispose, level };
}
