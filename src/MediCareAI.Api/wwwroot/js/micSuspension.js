/**
 * Deterministic, multi-reason, epoch-guarded microphone suspension controller.
 *
 * Isolates automatic examination-measurement suspension (`exam_measurement`) from
 * explicit user/system controls (`user_mute`, `user_stop`, `logout`, `permission_revoked`,
 * `privacy_restricted`) so automatic recovery after measurement NEVER overrides an
 * explicit user mute, voice stop, logout, or revoked permission.
 */

export const MIC_SUSPEND_REASONS = Object.freeze({
  EXAM_MEASUREMENT: 'exam_measurement',
  PHYSICAL_AUDIO_OWNER: 'physical_audio_owner',
  HYBRID_TURN: 'hybrid_turn',
  USER_MUTE: 'user_mute',
  USER_STOP: 'user_stop',
  LOGOUT: 'logout',
  PERMISSION_REVOKED: 'permission_revoked',
  PRIVACY_RESTRICTED: 'privacy_restricted',
});

export function createMicSuspensionController() {
  const reasons = new Set();
  let epoch = 0;

  function snapshot(changed) {
    const list = [...reasons];
    return {
      changed,
      isSuspended: reasons.size > 0,
      canListen: reasons.size === 0,
      isExamSuspended: reasons.has(MIC_SUSPEND_REASONS.EXAM_MEASUREMENT),
      isExamOnly: reasons.size === 1 && reasons.has(MIC_SUSPEND_REASONS.EXAM_MEASUREMENT),
      reasons: list,
      epoch,
    };
  }

  function suspend(reason, { expectedEpoch = null } = {}) {
    if (!reason || typeof reason !== 'string') return snapshot(false);
    if (expectedEpoch !== null && expectedEpoch !== epoch) return snapshot(false);
    const had = reasons.has(reason);
    reasons.add(reason);
    return snapshot(!had);
  }

  function resume(reason, { expectedEpoch = null } = {}) {
    if (!reason || typeof reason !== 'string') return snapshot(false);
    if (expectedEpoch !== null && expectedEpoch !== epoch) return snapshot(false);
    const had = reasons.has(reason);
    if (had) reasons.delete(reason);
    return snapshot(had);
  }

  function bumpEpoch() {
    epoch += 1;
    return epoch;
  }

  function reset({ preserveEpoch = false } = {}) {
    reasons.clear();
    if (!preserveEpoch) epoch += 1;
    return snapshot(true);
  }

  return {
    suspend,
    resume,
    bumpEpoch,
    reset,
    has: (reason) => reasons.has(reason),
    isSuspended: () => reasons.size > 0,
    canListen: () => reasons.size === 0,
    isExamSuspended: () => reasons.has(MIC_SUSPEND_REASONS.EXAM_MEASUREMENT),
    isExamOnly: () => reasons.size === 1 && reasons.has(MIC_SUSPEND_REASONS.EXAM_MEASUREMENT),
    getReasons: () => [...reasons],
    getEpoch: () => epoch,
  };
}
