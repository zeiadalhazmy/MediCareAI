// Local acoustic interruption detector. No recording, transcription or network transmission.
// AEC is required; microphone/speaker behavior still depends on the browser and room.
export function createSpeechActivityGate({ threshold = 0.055, sustainMs = 220, warmupMs = 350 } = {}) {
  let first = null, aboveSince = null;
  return {
    update(rms, now) {
      first ??= now;
      if (now - first < warmupMs || !Number.isFinite(rms) || rms < threshold) {
        aboveSince = null;
        return false;
      }
      aboveSince ??= now;
      return now - aboveSince >= sustainMs;
    },
  };
}

export function createBargeInMonitor(host = globalThis) {
  let generation = 0, stream = null, context = null, timer = null;
  function stop() {
    generation++;
    if (timer !== null) host.clearInterval(timer);
    timer = null;
    stream?.getTracks().forEach(track => track.stop());
    stream = null;
    if (context) void context.close().catch(() => {});
    context = null;
  }
  async function start(onInterrupt) {
    stop();
    const token = generation;
    const AudioContext = host.AudioContext ?? host.webkitAudioContext;
    if (!AudioContext || !host.navigator?.mediaDevices?.getUserMedia) return false;
    try {
      const captured = await host.navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: { exact: true }, noiseSuppression: true, autoGainControl: false },
        video: false,
      });
      if (token !== generation) {
        captured.getTracks().forEach(track => track.stop());
        return false;
      }
      stream = captured;
      if (stream.getAudioTracks()[0]?.getSettings().echoCancellation !== true) {
        stop();
        return false;
      }
      context = new AudioContext();
      await context.resume();
      if (token !== generation) return false;
      const source = context.createMediaStreamSource(stream);
      const analyser = context.createAnalyser();
      analyser.fftSize = 1024;
      source.connect(analyser); // Never connect microphone to the output.
      const values = new Float32Array(analyser.fftSize);
      const gate = createSpeechActivityGate();
      timer = host.setInterval(() => {
        if (token !== generation) return;
        analyser.getFloatTimeDomainData(values);
        const rms = Math.sqrt(values.reduce((sum, v) => sum + v * v, 0) / values.length);
        if (gate.update(rms, host.performance.now())) {
          stop();
          onInterrupt();
        }
      }, 40);
      return true;
    } catch {
      if (token === generation) stop();
      return false;
    }
  }
  return { start, stop };
}
