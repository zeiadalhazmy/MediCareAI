/**
 * Deterministic 11-state animation state machine + 10 canonical P29 visual states
 * for Yaraani (يرعاني) 3D companion.
 * Driven exclusively by actual application events (never simulates mic, AI, or sensor progress).
 */
export const ROBOT_STATES = Object.freeze({
  IDLE: 'idle',
  GREETING: 'greeting',
  LISTENING: 'listening',
  THINKING: 'thinking',
  SPEAKING: 'speaking',
  INTERRUPTED: 'interrupted',
  GUIDING_EXAM: 'guiding_exam',
  WAITING_MEASUREMENTS: 'waiting_measurements',
  PRESENTING_RESULTS: 'presenting_results',
  CONNECTION_RECOVERY: 'connection_recovery',
  EMERGENCY: 'emergency',
});

/**
 * Canonical 10-state visual vocabulary exposed on the robot stage (data-robot-visual-state).
 */
export const ROBOT_VISUAL_STATES = Object.freeze({
  IDLE: 'idle',
  LISTENING: 'listening',
  THINKING: 'thinking',
  SPEAKING: 'speaking',
  WELCOMING: 'welcoming',
  GUIDING: 'guiding',
  MEASURING: 'measuring',
  SUCCESS: 'success',
  WARNING: 'warning',
  OFFLINE: 'offline',
});

export function toCanonicalVisualState(animState, { isOffline = false, isWarning = false } = {}) {
  if (isOffline) return ROBOT_VISUAL_STATES.OFFLINE;
  switch (animState) {
    case ROBOT_STATES.GREETING:
      return ROBOT_VISUAL_STATES.WELCOMING;
    case ROBOT_STATES.LISTENING:
    case ROBOT_STATES.INTERRUPTED:
      return ROBOT_VISUAL_STATES.LISTENING;
    case ROBOT_STATES.THINKING:
      return ROBOT_VISUAL_STATES.THINKING;
    case ROBOT_STATES.SPEAKING:
      return ROBOT_VISUAL_STATES.SPEAKING;
    case ROBOT_STATES.GUIDING_EXAM:
      return ROBOT_VISUAL_STATES.GUIDING;
    case ROBOT_STATES.WAITING_MEASUREMENTS:
      return ROBOT_VISUAL_STATES.MEASURING;
    case ROBOT_STATES.PRESENTING_RESULTS:
      return ROBOT_VISUAL_STATES.SUCCESS;
    case ROBOT_STATES.EMERGENCY:
      return ROBOT_VISUAL_STATES.WARNING;
    case ROBOT_STATES.CONNECTION_RECOVERY:
      return isWarning ? ROBOT_VISUAL_STATES.WARNING : ROBOT_VISUAL_STATES.OFFLINE;
    default:
      return isWarning ? ROBOT_VISUAL_STATES.WARNING : ROBOT_VISUAL_STATES.IDLE;
  }
}

export function resolveRobotAnimationState({
  voiceStatus = 'inactive',
  examStep = null,
  hasActiveExam = false,
  hasResults = false,
  isEmergency = false,
  isInterrupted = false,
  isConnectionRecovering = false,
  isOffline = false,
  micAvailable = true,
  micSuspended = false,
} = {}) {
  if (isEmergency) return ROBOT_STATES.EMERGENCY;
  if (isInterrupted) return ROBOT_STATES.INTERRUPTED;
  if (isOffline || isConnectionRecovering) return ROBOT_STATES.CONNECTION_RECOVERY;
  if (examStep === 'greeting') return ROBOT_STATES.GREETING;
  if (voiceStatus === 'speaking') return ROBOT_STATES.SPEAKING;
  if (voiceStatus === 'processing' || voiceStatus === 'thinking' || voiceStatus === 'transcribing') {
    return ROBOT_STATES.THINKING;
  }
  if (examStep === 'complete' || (hasResults && !hasActiveExam)) {
    return ROBOT_STATES.PRESENTING_RESULTS;
  }
  if (hasActiveExam && (examStep === 'temperature' || examStep === 'pulse' || examStep === 'weight')) {
    return ROBOT_STATES.WAITING_MEASUREMENTS;
  }
  if (hasActiveExam) {
    return ROBOT_STATES.GUIDING_EXAM;
  }
  // Honest mic guard: NEVER display listening when mic is unavailable, suspended, muted, or errored.
  const canListenHonestly =
    micAvailable !== false &&
    micSuspended !== true &&
    voiceStatus !== 'muted' &&
    voiceStatus !== 'error' &&
    voiceStatus !== 'unsupported';
  if (canListenHonestly && (voiceStatus === 'listening' || voiceStatus === 'user_speaking' || voiceStatus === 'confirming')) {
    return ROBOT_STATES.LISTENING;
  }
  return ROBOT_STATES.IDLE;
}

export function detectRenderTier(host = typeof window !== 'undefined' ? window : {}) {
  const nav = host.navigator ?? {};
  const mem = Number(nav.deviceMemory ?? 8);
  const cores = Number(nav.hardwareConcurrency ?? 8);
  const ua = String(nav.userAgent ?? '');
  const isMobile = /Android|iPhone|iPad|Mobile/i.test(ua) || (host.innerWidth ?? 1280) <= 768;
  const dpr = Number(host.devicePixelRatio ?? 1);

  if (mem <= 2 || cores <= 2) {
    return { tier: 'low', maxDpr: 1.0, antialias: false, activeFps: 24, idleFps: 15 };
  }
  if (isMobile || mem <= 4 || cores <= 4) {
    return { tier: 'balanced', maxDpr: Math.min(dpr, 1.25), antialias: true, activeFps: 30, idleFps: 18 };
  }
  // Cap DPR at 1.5 and active FPS at 45 to preserve GPU headroom for local SILMA & Faster-Whisper
  return { tier: 'high', maxDpr: Math.min(dpr, 1.5), antialias: true, activeFps: 45, idleFps: 24 };
}
