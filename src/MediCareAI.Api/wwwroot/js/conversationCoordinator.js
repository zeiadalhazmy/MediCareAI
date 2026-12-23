/**
 * Unified Conversation Coordinator for MediCareAI interactive robot experience.
 * Single authoritative gate for speech priorities, turn cancellation, exam-reminder
 * suppression during active user interaction, and transient STT error recovery.
 */

export const SPEECH_PRIORITY = Object.freeze({
  REMINDER: 20,
  GREETING: 50,
  EXAM_STAGE: 60,
  COMMAND: 75,
  USER_REPLY: 80,
  BARGE_IN: 90,
  EMERGENCY: 100,
});

export function createConversationCoordinator({
  reminderSilenceMs = 5000,
  maxConsecutiveSttRetries = 3,
} = {}) {
  let state = 'inactive'; // inactive | ready | listening | user_speaking | transcribing | thinking | speaking | confirming | muted
  let activePriority = 0;
  let turnId = 0;
  let lastUserActivityMs = -Infinity;
  let consecutiveSttErrors = 0;
  let queuedCue = null;

  function reset() {
    state = 'inactive';
    activePriority = 0;
    turnId += 1;
    lastUserActivityMs = -Infinity;
    consecutiveSttErrors = 0;
    queuedCue = null;
  }

  function noteUserActivity(nowMs = Date.now()) {
    lastUserActivityMs = nowMs;
    consecutiveSttErrors = 0;
  }

  function setState(nextState, priority = 0) {
    state = nextState;
    if (nextState !== 'speaking') activePriority = 0;
    else activePriority = priority;
  }

  /**
   * Decides whether a new speech source may speak now, should be queued, or dropped.
   * Examination reminders NEVER interrupt active listening, speaking, thinking, or recent user speech.
   */
  function requestSpeech({ priority, text, key = null, nowMs = Date.now(), isListeningActive = false, hasInterimSpeech = false }) {
    if (state === 'inactive' || state === 'muted') return { action: 'drop', reason: state };

    // P1 Emergency always preempts everything.
    if (priority >= SPEECH_PRIORITY.EMERGENCY) {
      queuedCue = null;
      activePriority = priority;
      turnId += 1;
      return { action: 'speak', turnId, priority };
    }

    // Idle reminders never interrupt speaking, thinking, transcribing, confirming, or active user speech.
    if (priority <= SPEECH_PRIORITY.REMINDER) {
      const busy = ['user_speaking', 'transcribing', 'thinking', 'speaking', 'confirming'].includes(state);
      const recentlySpoke = nowMs - lastUserActivityMs < reminderSilenceMs;
      if (busy || hasInterimSpeech || recentlySpoke) {
        return { action: 'drop', reason: 'user_or_robot_busy' };
      }
      if (isListeningActive && nowMs - lastUserActivityMs < reminderSilenceMs) {
        return { action: 'drop', reason: 'listening_grace' };
      }
    }

    // New exam stage transitions wait politely if user is actively speaking/thinking or robot is speaking higher-priority reply.
    if (priority === SPEECH_PRIORITY.EXAM_STAGE) {
      if (['user_speaking', 'transcribing', 'thinking'].includes(state) || hasInterimSpeech) {
        queuedCue = { priority, text, key };
        return { action: 'queue', reason: 'defer_for_user' };
      }
      if (state === 'speaking' && activePriority >= SPEECH_PRIORITY.EXAM_STAGE) {
        queuedCue = { priority, text, key };
        return { action: 'queue', reason: 'defer_for_speech' };
      }
    }

    if (state === 'speaking' && priority < activePriority) {
      return { action: 'drop', reason: 'lower_priority' };
    }

    activePriority = priority;
    turnId += 1;
    return { action: 'speak', turnId, priority };
  }

  function consumeQueuedCue() {
    const next = queuedCue;
    queuedCue = null;
    return next;
  }

  function handleSttError(errorCode) {
    if (errorCode === 'permission-denied' || errorCode === 'stt-unsupported') {
      consecutiveSttErrors = 0;
      return { action: 'deactivate', delayMs: 0 };
    }
    if (errorCode === 'no-speech' || errorCode === 'aborted' || errorCode === 'track-unavailable') {
      return { action: 'retry', delayMs: 350 };
    }
    consecutiveSttErrors += 1;
    if (consecutiveSttErrors <= maxConsecutiveSttRetries) {
      return { action: 'retry', delayMs: 450 * consecutiveSttErrors };
    }
    consecutiveSttErrors = 0;
    return { action: 'pause_ready', delayMs: 0 };
  }

  return {
    reset,
    noteUserActivity,
    setState,
    requestSpeech,
    consumeQueuedCue,
    handleSttError,
    getState: () => state,
    getTurnId: () => turnId,
  };
}
