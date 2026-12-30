// Local acoustic interruption. Never plays microphone audio or stores recordings.
// Desktop Chromium supports SpeechRecognition.start(audioTrack); mobile may not.
export function supportsBufferedInterruption(host = globalThis) {
  const ua = host.navigator?.userAgent ?? '';
  const version = /(?:Chrome|Edg)\/(\d+)/.exec(ua);
  return Boolean(version && Number(version[1]) >= 135 &&
    !/Android|iPhone|iPad|iPod|Mobile/i.test(ua) &&
    (host.SpeechRecognition || host.webkitSpeechRecognition));
}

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
  let generation = 0, stream = null, context = null, timer = null, output = null;
  function clearTimer() {
    if (timer !== null) host.clearInterval(timer);
    timer = null;
  }
  function release(streamToEnd, outputToEnd, contextToClose) {
    streamToEnd?.getTracks().forEach(track => track.stop());
    outputToEnd?.getTracks().forEach(track => track.stop());
    if (contextToClose) void contextToClose.close().catch(() => {});
  }
  function stop() {
    generation++;
    clearTimer();
    release(stream, output, context);
    stream = null; output = null; context = null;
  }
  function handoff() {
    const track = output?.getAudioTracks()[0];
    if (!track || track.readyState !== 'live') { stop(); return null; }
    // Transfer exclusive cleanup ownership to the recognition turn. No recording is made.
    const heldStream = stream, heldOutput = output, heldContext = context;
    generation++; clearTimer(); stream = null; output = null; context = null;
    let released = false;
    const lease = { track, release() {
      if (released) return;
      released = true;
      host.clearTimeout(expiry);
      release(heldStream, heldOutput, heldContext);
    }};
    // Hard cap on microphone lifetime even if browser events never arrive.
    const expiry = host.setTimeout(() => lease.release(), 30000);
    return lease;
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
      source.connect(analyser);
      if (supportsBufferedInterruption(host) && context.createDelay && context.createMediaStreamDestination) {
        try {
          // A short delay-line preserves the onset while recognition starts.
          // Output is a private MediaStream, not the speakers, disk, or a server.
          const delay = context.createDelay(1.5);
          delay.delayTime.value = 1.2;
          const destination = context.createMediaStreamDestination();
          output = destination.stream;
          source.connect(delay);
          delay.connect(destination);
        } catch {
          output?.getTracks().forEach(track => track.stop());
          output = null; // Browser capability mismatch: ordinary acoustic interruption.
        }
      }
      const values = new Float32Array(analyser.fftSize);
      const gate = createSpeechActivityGate();
      timer = host.setInterval(() => {
        if (token !== generation) return;
        analyser.getFloatTimeDomainData(values);
        const rms = Math.sqrt(values.reduce((sum, v) => sum + v * v, 0) / values.length);
        if (gate.update(rms, host.performance.now())) {
          const lease = handoff();
          try { onInterrupt(lease); } catch { lease?.release(); }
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
