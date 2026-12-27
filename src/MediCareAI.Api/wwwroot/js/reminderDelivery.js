/**
 * P26-R01 (FIX-02): Playback-bound, turn/token/epoch-isolated reminder delivery tracker.
 *
 * Guarantees:
 * - A reminder reservation is NEVER acknowledged merely upon receiving an audio chunk.
 * - Acknowledgement runs AT MOST ONCE, strictly when actual audio playback starts for
 *   the matching (authEpoch, speakToken, turnId) tuple.
 * - Decoding failure, suspended AudioContext, cancellation, disconnect, logout, or
 *   preemption before playback starts immediately releases the reservation AT MOST ONCE
 *   so the reminder remains safely retryable.
 * - Stale or duplicate callbacks from earlier turns, tokens, or auth epochs are ignored
 *   and can NEVER acknowledge or release an unrelated reminder.
 */
export function createReminderDeliveryTracker() {
  let active = null;

  function arm({ reservationToken, reminderIds, speakToken, authEpoch, onAck, onRelease }) {
    if (!reservationToken || !Array.isArray(reminderIds) || reminderIds.length === 0) {
      return null;
    }
    // Preempting an earlier unsettled delivery releases it cleanly before arming the new one.
    if (active && !active.settled) {
      abort({ force: true, reason: 'superseded' });
    }
    active = {
      reservationToken,
      reminderIds: [...reminderIds],
      speakToken,
      authEpoch,
      turnId: null,
      settled: false,
      onAck,
      onRelease,
    };
    return active;
  }

  function bindTurn({ speakToken, authEpoch, turnId }) {
    if (!active || active.settled) return false;
    if (active.authEpoch !== authEpoch || active.speakToken !== speakToken) return false;
    active.turnId = turnId;
    return true;
  }

  function matches({ speakToken, authEpoch, turnId = null }) {
    if (!active || active.settled) return false;
    if (active.authEpoch !== authEpoch || active.speakToken !== speakToken) return false;
    if (turnId !== null && active.turnId !== null && active.turnId !== turnId) return false;
    return true;
  }

  function confirmPlaybackStarted({ speakToken, authEpoch, turnId = null }) {
    if (!matches({ speakToken, authEpoch, turnId })) return false;
    const entry = active;
    entry.settled = true;
    active = null;
    entry.onAck?.(entry.reservationToken, entry.reminderIds);
    return true;
  }

  function abort({ speakToken = null, authEpoch = null, turnId = null, reason = 'aborted', force = false } = {}) {
    if (!active || active.settled) return false;
    if (!force) {
      if (authEpoch !== null && active.authEpoch !== authEpoch) return false;
      if (speakToken !== null && active.speakToken !== speakToken) return false;
      if (turnId !== null && active.turnId !== null && active.turnId !== turnId) return false;
    }
    const entry = active;
    entry.settled = true;
    active = null;
    entry.onRelease?.(entry.reservationToken, entry.reminderIds, reason);
    return true;
  }

  function getActive() {
    if (!active || active.settled) return null;
    return {
      reservationToken: active.reservationToken,
      reminderIds: [...active.reminderIds],
      speakToken: active.speakToken,
      authEpoch: active.authEpoch,
      turnId: active.turnId,
    };
  }

  return {
    arm,
    bindTurn,
    confirmPlaybackStarted,
    abort,
    getActive,
  };
}
