import { assessReading } from './reliability.js';
import { formatPositioningGuidanceAr } from './productExperience.js';

const STEP_DEFS = {
  presence: {
    key: 'presence',
    text: 'اقترب من حساس الأجسام حتى يكتشف وجودك.',
    reminder: 'لم يتم تأكيد وجودك بعد. اقترب من حساس الأجسام وحاول ضبط وضعك.',
    timeout: 'استغرق كشف الوجود وقتًا أطول من المعتاد. يمكنك إعادة المحاولة بعد ضبط التموضع أمام الحساس.',
    fields: ['objectDetected'],
  },
  temperature: {
    key: 'temperature',
    text: 'تم رصد وجودك. وجّه الهدف أمام حساس الحرارة وابقَ ثابتًا قليلًا حتى أنتهي من القياس.',
    reminder: 'لم تثبت قراءة الحرارة بعد. وجّه الهدف أمام حساس الحرارة وابقَ ثابتًا.',
    timeout: 'لم تثبت قراءة حرارة السطح خلال المهلة المحددة. يمكنك إعادة المحاولة أو إلغاء الفحص.',
    fields: ['temperatureC'],
  },
  pulse: {
    key: 'pulse',
    text: 'تم قياس حرارة السطح بنجاح. ضع إصبعك برفق على حساس النبض وابقَ ثابتًا قليلًا حتى أنتهي من القياس.',
    standaloneText: 'ضع إصبعك برفق على حساس النبض وابقَ ثابتًا قليلًا حتى أنتهي من القياس.',
    reminder: 'لم تكتمل قراءة النبض والأكسجين بعد. ضع إصبعك برفق وابقَ ثابتًا دون ضغط زائد.',
    timeout: 'لم تكتمل قراءة النبض أو الأكسجين خلال المهلة. يمكنك إعادة المحاولة أو إنهاء الفحص بالنتائج المتاحة.',
    fields: ['heartRateBpm', 'spo2Percent'],
  },
  weight: {
    key: 'weight',
    text: 'تم تثبيت النبض والأكسجين بنجاح. الآن قف بثبات على الميزان وانتظر حتى تستقر القراءة.',
    standaloneText: 'تفضل بالوقوف على الميزان وانتظر حتى تستقر القراءة.',
    waitingScaleText:
      'الآن خطوة الوزن، والميزان بانتظار الإيقاظ. اضغط برفق على طرف الميزان لإيقاظه فقط وانتظر ثانيةً حتى يتصل قبل الوقوف، أو يمكنك تخطي الخطوة إذا لم يكن متاحًا.',
    scaleReadyText:
      'تم اتصال الميزان الآن. تفضل بالوقوف بثبات حتى تستقر القراءة.',
    reminder: 'لم تثبت قراءة الوزن بعد. قف ثابتًا على الميزان وانتظر حتى تستقر القراءة، أو يمكنك تخطي هذه الخطوة.',
    timeout:
      'لم تثبت قراءة الوزن خلال المهلة المحددة. تأكد من إيقاظ الميزان ثم أعد المحاولة أو تخطّ الخطوة لإكمال الفحص بالنتائج المتاحة.',
    fields: ['weightKg'],
  },
};

function buildStepList(scope) {
  if (scope === 'temperature') {
    return [STEP_DEFS.presence, STEP_DEFS.temperature];
  }
  if (scope === 'pulse') {
    return [{ ...STEP_DEFS.pulse, text: STEP_DEFS.pulse.standaloneText }];
  }
  if (scope === 'weight') {
    return [{ ...STEP_DEFS.weight, text: STEP_DEFS.weight.standaloneText }];
  }
  return [STEP_DEFS.presence, STEP_DEFS.temperature, STEP_DEFS.pulse, STEP_DEFS.weight];
}

function requiredFieldsForScope(scope) {
  if (scope === 'temperature') return ['temperatureC'];
  if (scope === 'pulse') return ['heartRateBpm', 'spo2Percent'];
  if (scope === 'weight') return ['weightKg'];
  return ['temperatureC', 'heartRateBpm', 'spo2Percent', 'weightKg'];
}

export function createGuidedExamController({ cooldownMs = 25000, stepTimeoutMs = 45000 } = {}) {
  let scope = 'full';
  let activeSteps = buildStepList('full');
  let sessionId = null;
  let step = 0;
  let instructed = false;
  let instructionSpeaking = false;
  let stepStartedAt = -Infinity;
  // Chronological acquisition window boundary: readings captured BEFORE this timestamp
  // (e.g. captured while Yaraani was still speaking the step instruction or before a retry)
  // are strictly rejected even if they arrive late over the network after TTS ends.
  let acquisitionFloorTsMs = -Infinity;
  let lastCueAt = -Infinity;
  let lastReadingId = null;
  let lastReadingTsMs = -Infinity;
  const seenIds = new Set();

  // Independent stability windows so valid heart rate is preserved even while SpO2 is still locking.
  let presenceConsecutive = 0;
  let tempSamples = [];
  let hrSamples = [];
  let spo2Samples = [];

  let results = {};
  let disconnected = false;
  let lastScaleConnected = null;
  let waitingForScaleConnect = false;
  // P31: Buffer a fresh hardware-confirmed stable weight reading if the user steps onto the scale
  // while Yaraani is still speaking the weight instruction, so they NEVER have to step on twice!
  let pendingStableWeightReading = null;
  // P31: Decouple mandatory HW-511 gating from MLX90614 surface temperature while preserving
  // honesty for uncorroborated warm targets via explicit user confirmation when needed.
  let userConfirmedTempPlacement = false;
  let pendingUnconfirmedTempC = null;
  let awaitingTempConfirmation = false;
  let tempConfirmPrompted = false;
  let timedOut = false;
  let timeoutAnnounced = false;
  let lastObservedUnstable = new Set();
  let skippedSteps = new Set();
  let skippedFields = new Set();

  // Complementary HC-SR04 positioning tracking (used ONLY for presence/temperature;
  // NEVER gates pulse/MAX30100 or weight/IF_B2A, NEVER cancels an active exam).
  const POSITIONING_CUE_COOLDOWN_MS = 7000;
  let lastPositioningStatus = null;
  let positioningPausedTemp = false;
  let lastPosVoiceCueAt = -Infinity;
  let lastPosVoiceCueText = null;
  let posFaultNotified = false;

  function clearStepWindows() {
    presenceConsecutive = 0;
    tempSamples = [];
    hrSamples = [];
    spo2Samples = [];
    lastObservedUnstable = new Set();
    positioningPausedTemp = false;
    lastPosVoiceCueText = null;
    posFaultNotified = false;
    pendingStableWeightReading = null;
    pendingUnconfirmedTempC = null;
    awaitingTempConfirmation = false;
    tempConfirmPrompted = false;
  }

  function tryEmitPositioningCue(text, nowMs) {
    if (!text) return null;
    if (text === lastPosVoiceCueText && nowMs - lastPosVoiceCueAt < POSITIONING_CUE_COOLDOWN_MS * 2) {
      return null;
    }
    if (nowMs - lastPosVoiceCueAt < POSITIONING_CUE_COOLDOWN_MS) {
      return null;
    }
    lastPosVoiceCueAt = nowMs;
    lastPosVoiceCueText = text;
    return { key: 'positioning', text, sessionId, scope };
  }

  function recordSeenId(idKey) {
    if (!idKey) return;
    seenIds.add(idKey);
    if (seenIds.size > 400) {
      const oldest = seenIds.values().next().value;
      seenIds.delete(oldest);
    }
  }

  function reset({ keepScope = false } = {}) {
    if (!keepScope) {
      scope = 'full';
      activeSteps = buildStepList('full');
    }
    sessionId = null;
    step = 0;
    instructed = false;
    instructionSpeaking = false;
    stepStartedAt = -Infinity;
    acquisitionFloorTsMs = -Infinity;
    lastCueAt = -Infinity;
    lastReadingId = null;
    lastReadingTsMs = -Infinity;
    seenIds.clear();
    clearStepWindows();
    results = {};
    disconnected = false;
    lastScaleConnected = null;
    waitingForScaleConnect = false;
    userConfirmedTempPlacement = false;
    timedOut = false;
    timeoutAnnounced = false;
    skippedSteps = new Set();
    skippedFields = new Set();
    lastPositioningStatus = null;
    lastPosVoiceCueAt = -Infinity;
  }

  function setScope(nextScope = 'full') {
    const normalized =
      nextScope === 'temperature' || nextScope === 'pulse' || nextScope === 'weight'
        ? nextScope
        : 'full';
    scope = normalized;
    activeSteps = buildStepList(normalized);
    // Reset step progress cleanly when switching scope before/at start of a session
    step = 0;
    instructed = false;
    instructionSpeaking = false;
    acquisitionFloorTsMs = -Infinity;
    clearStepWindows();
    results = {};
    skippedSteps = new Set();
    skippedFields = new Set();
    timedOut = false;
    timeoutAnnounced = false;
  }

  function hydrateFromSnapshot(session, snapshot, nowMs = Date.now()) {
    if (!session || session.status !== 'active' || !session.id) return false;
    const normalizedScope =
      session.examScope === 'temperature' || session.examScope === 'pulse' || session.examScope === 'weight'
        ? session.examScope
        : 'full';
    if (sessionId !== session.id) {
      reset();
      scope = normalizedScope;
      activeSteps = buildStepList(normalizedScope);
      sessionId = session.id;
    } else if (scope !== normalizedScope) {
      scope = normalizedScope;
      activeSteps = buildStepList(normalizedScope);
    }

    if (snapshot && snapshot.sessionId === session.id) {
      if (snapshot.surfaceTemperatureC?.provenance === 'confirmed_stable' && Number.isFinite(Number(snapshot.surfaceTemperatureC.value))) {
        results.temperatureC = Number(snapshot.surfaceTemperatureC.value);
      }
      if (snapshot.heartRateBpm?.provenance === 'confirmed_stable' && Number.isFinite(Number(snapshot.heartRateBpm.value))) {
        results.heartRateBpm = Number(snapshot.heartRateBpm.value);
      }
      if (snapshot.spo2Percent?.provenance === 'confirmed_stable' && Number.isFinite(Number(snapshot.spo2Percent.value))) {
        results.spo2Percent = Number(snapshot.spo2Percent.value);
      }
      if (snapshot.weightKg?.provenance === 'confirmed_stable' && Number.isFinite(Number(snapshot.weightKg.value))) {
        results.weightKg = Number(snapshot.weightKg.value);
      }
    }

    // Advance cleanly past steps whose required fields are already confirmed on the server.
    let nextStep = step;
    while (nextStep < activeSteps.length) {
      const def = activeSteps[nextStep];
      if (def.key === 'presence') {
        if (results.temperatureC != null || snapshot?.latestObjectDetected === true) {
          nextStep += 1;
          continue;
        }
        break;
      }
      const allConfirmed = def.fields.every((f) => results[f] != null);
      if (allConfirmed) {
        nextStep += 1;
        continue;
      }
      break;
    }
    if (nextStep !== step) {
      step = nextStep;
      instructed = false;
      instructionSpeaking = false;
      timedOut = false;
      timeoutAnnounced = false;
      clearStepWindows();
      stepStartedAt = nowMs;
      acquisitionFloorTsMs = Math.max(acquisitionFloorTsMs, nowMs);
    }
    return true;
  }

  function setInstructionSpeaking(speaking, nowMs = Date.now()) {
    const next = Boolean(speaking);
    if (instructionSpeaking && !next) {
      // Instruction finished playing: anchor the acquisition floor to nowMs so any delayed
      // sensor reading captured while Yaraani was speaking can NEVER complete this step,
      // EXCEPT preserve any fresh hardware-confirmed stable weight captured while speaking!
      const preservedWeight = pendingStableWeightReading;
      stepStartedAt = nowMs;
      lastCueAt = nowMs;
      acquisitionFloorTsMs = Math.max(acquisitionFloorTsMs, nowMs);
      clearStepWindows();
      pendingStableWeightReading = preservedWeight;
    }
    instructionSpeaking = next;
  }

  function cue(key, text, nowMs) {
    lastCueAt = nowMs;
    return { key, text, sessionId, scope };
  }

  function pushStableSample(samples, value, tolerance) {
    const prev = samples.at(-1);
    if (prev !== undefined && Math.abs(value - prev) > tolerance) {
      samples.length = 0;
    }
    samples.push(value);
    return samples.length >= 2;
  }

  function retryStep(nowMs = Date.now()) {
    if (!sessionId || step >= activeSteps.length) return null;
    clearStepWindows();
    timedOut = false;
    timeoutAnnounced = false;
    instructionSpeaking = false;
    stepStartedAt = nowMs;
    acquisitionFloorTsMs = nowMs;
    instructed = true;
    const current = activeSteps[step];
    skippedSteps.delete(current.key);
    for (const f of current.fields) skippedFields.delete(f);
    const promptText =
      current.key === 'weight' && lastScaleConnected === false && current.waitingScaleText
        ? current.waitingScaleText
        : current.text;
    return cue(current.key, `حسنًا، لنُعد المحاولة: ${promptText}`, nowMs);
  }

  function skipStep(nowMs = Date.now()) {
    if (!sessionId || step >= activeSteps.length) return null;
    const skipped = activeSteps[step];
    skippedSteps.add(skipped.key);
    for (const f of skipped.fields) {
      if (results[f] == null) skippedFields.add(f);
    }
    // If skipping presence in a full/temp exam, also skip dependent surface temperature cleanly
    // (or let temperature run if user wants; skipping presence only skips presence -> temperature).
    step += 1;
    clearStepWindows();
    timedOut = false;
    timeoutAnnounced = false;
    instructionSpeaking = false;
    stepStartedAt = nowMs;
    acquisitionFloorTsMs = nowMs;
    if (step >= activeSteps.length) {
      instructed = true;
      return cue(
        'complete',
        'تم تخطي الخطوة المتبقية. جارٍ إنهاء الفحص وعرض النتائج المتاحة.',
        nowMs,
      );
    }
    instructed = true;
    const nextDef = activeSteps[step];
    const nextPrompt =
      nextDef.key === 'weight' && lastScaleConnected === false && nextDef.waitingScaleText
        ? nextDef.waitingScaleText
        : nextDef.text;
    return cue(nextDef.key, `تم تخطي الخطوة السابقة. ${nextPrompt}`, nowMs);
  }

  function evaluate({ device, session, latestReading, nowMs = Date.now() }) {
    if (!session || session.status !== 'active') {
      reset();
      return null;
    }
    if (session.id !== sessionId) {
      const normalizedScope =
        session.examScope === 'temperature' || session.examScope === 'pulse' || session.examScope === 'weight'
          ? session.examScope
          : scope;
      reset({ keepScope: true });
      if (normalizedScope !== scope) {
        scope = normalizedScope;
        activeSteps = buildStepList(normalizedScope);
      }
      sessionId = session.id;
    }
    lastScaleConnected = device?.scaleConnected ?? null;
    if (!device || !device.active || device.connectionStatus !== 'online' || session.deviceId !== device.deviceId) {
      // Preserve previously accepted measurements across temporary disconnections; only clear in-flight windows.
      clearStepWindows();
      instructionSpeaking = false;
      if (!disconnected) {
        disconnected = true;
        return cue(
          'offline',
          'توقف اتصال جهاز الفحص مؤقتًا. يمكنك متابعة الحديث معي، وسنكمل الفحص عند عودة الاتصال.',
          nowMs,
        );
      }
      return null;
    }
    if (disconnected) {
      disconnected = false;
      instructed = false;
      instructionSpeaking = false;
      timedOut = false;
      timeoutAnnounced = false;
    }
    if (step >= activeSteps.length) return null;

    const current = activeSteps[step];
    if (!instructed) {
      instructed = true;
      stepStartedAt = nowMs;
      acquisitionFloorTsMs = nowMs;
      timedOut = false;
      timeoutAnnounced = false;
      // Require subsequent distinct fresh observations after requesting the physical action.
      const rId = latestReading?.id ?? latestReading?.receivedAtUtc ?? null;
      lastReadingId = rId;
      if (rId) recordSeenId(String(rId));
      const rTs = Date.parse(latestReading?.receivedAtUtc ?? '');
      if (Number.isFinite(rTs)) lastReadingTsMs = rTs;
      clearStepWindows();
      const scaleSleeping = current.key === 'weight' && device?.scaleConnected === false && Boolean(current.waitingScaleText);
      waitingForScaleConnect = scaleSleeping;
      const promptText = scaleSleeping ? current.waitingScaleText : current.text;
      return cue(current.key, promptText, nowMs);
    }

    // Timeout state is strictly sticky until explicit retryStep(), partial finish, or cancellation.
    // Incoming readings MUST NEVER silently clear timed_out or advance the step automatically.
    if (timedOut) {
      return null;
    }

    // Two-stage scale guidance: if we asked the user to tap-wake the scale first, announce
    // readiness immediately once BLE GATT+CCCD connects so the user steps on ONCE cleanly!
    if (current.key === 'weight' && waitingForScaleConnect && device?.scaleConnected === true) {
      waitingForScaleConnect = false;
      stepStartedAt = nowMs;
      lastCueAt = nowMs;
      return cue(current.key, current.scaleReadyText || current.standaloneText || current.text, nowMs);
    }

    const r = latestReading;
    const id = r?.id ?? r?.receivedAtUtc;
    const idKey = id != null ? String(id) : null;
    const readingTsMs = Date.parse(r?.receivedAtUtc ?? '');
    const a = assessReading(r ?? null, nowMs, 12000);
    const belongs = r?.deviceId === device.deviceId && r?.sessionId === sessionId;
    const isUnseen = idKey !== null && idKey !== String(lastReadingId) && !seenIds.has(idKey);

    // Reject delayed readings captured before the current acquisition window started (e.g. during TTS).
    if (belongs && isUnseen && Number.isFinite(readingTsMs) && readingTsMs < acquisitionFloorTsMs) {
      recordSeenId(idKey);
      return null;
    }

    const isFreshChronological =
      Number.isFinite(readingTsMs) &&
      !a.isStale &&
      isUnseen &&
      readingTsMs >= acquisitionFloorTsMs &&
      readingTsMs >= lastReadingTsMs;

    // Never skip or advance presence/temperature/pulse while Yaraani is still speaking the step instruction.
    // Mark incoming reading IDs as observed so stale mid-speech frames don't retroactively skip steps.
    // P31: For hardware-confirmed stable BLE scale weights (weightStable === true) arriving during the
    // weight step instruction, buffer the reading instead of discarding it so the user NEVER has to
    // step off and step back on a second time!
    if (instructionSpeaking) {
      if (belongs && isFreshChronological) {
        if (current.key === 'weight') {
          const w = Number(r.weightKg);
          if (Number.isFinite(w) && w >= 2 && w <= 300 && r.weightStable === true) {
            pendingStableWeightReading = r;
          }
        }
        lastReadingId = idKey;
        lastReadingTsMs = readingTsMs;
        recordSeenId(idKey);
      }
      return null;
    }

    // Drain any hardware-confirmed stable weight captured while the weight instruction was playing!
    if (current.key === 'weight' && pendingStableWeightReading) {
      const buffered = pendingStableWeightReading;
      pendingStableWeightReading = null;
      const w = Number(buffered.weightKg);
      if (Number.isFinite(w) && w >= 2 && w <= 300 && buffered.weightStable === true) {
        results.weightKg = Math.round(w * 100) / 100;
        const bc = buffered.bodyComposition && typeof buffered.bodyComposition === 'object' ? buffered.bodyComposition : null;
        const cycleMatch =
          !buffered.measurementCycleId ||
          !bc?.measurementCycleId ||
          buffered.measurementCycleId === bc.measurementCycleId;
        if (bc && bc.source === 'ble_scale_sig_181b' && cycleMatch) {
          results.bodyComposition = bc;
        } else {
          delete results.bodyComposition;
        }
        step += 1;
        clearStepWindows();
        timedOut = false;
        timeoutAnnounced = false;
        stepStartedAt = nowMs;
        acquisitionFloorTsMs = nowMs;
        if (step === activeSteps.length) {
          return cue('complete', 'تم القياس بنجاح. جارٍ إنهاء الفحص وقراءة النتائج.', nowMs);
        }
      }
    }

    if (belongs && isFreshChronological) {
      lastReadingId = idKey;
      lastReadingTsMs = readingTsMs;
      recordSeenId(idKey);
      lastObservedUnstable = new Set(a.unreliableFields);

      let stepCompleted = false;
      let pendingPositioningCue = null;
      let pendingSeedTempC = null;

      const rawPosStatus =
        typeof r.positioningStatus === 'string' ? r.positioningStatus.trim().toLowerCase() : null;
      if (rawPosStatus) lastPositioningStatus = rawPosStatus;
      const isActionableOutOfPosition =
        rawPosStatus === 'too_close' ||
        rawPosStatus === 'too_far' ||
        rawPosStatus === 'unstable' ||
        rawPosStatus === 'no_target';

      if (current.key === 'presence') {
        if (r.objectDetected === true) {
          presenceConsecutive += 1;
          if (presenceConsecutive >= 2) {
            stepCompleted = true;
          }
        } else if (
          Number.isFinite(r.temperatureC) &&
          !a.unreliableFields.includes('temperatureC')
        ) {
          // P31: HW-511 is an auxiliary cue, not a mandatory blocker. If MLX90614 itself detects a
          // valid target departure from room baseline during an active temperature exam, advance
          // smoothly into the temperature step and preserve this sample.
          stepCompleted = true;
          pendingSeedTempC = r.temperatureC;
        } else {
          presenceConsecutive = 0;
          if (rawPosStatus === 'too_close' || rawPosStatus === 'too_far' || rawPosStatus === 'unstable') {
            const g = formatPositioningGuidanceAr(r);
            pendingPositioningCue = tryEmitPositioningCue(g?.voiceCue, nowMs);
          } else if (rawPosStatus === 'sensor_fault' && !posFaultNotified) {
            posFaultNotified = true;
            const g = formatPositioningGuidanceAr(r);
            pendingPositioningCue = tryEmitPositioningCue(g?.voiceCue, nowMs);
          }
        }
      } else if (current.key === 'temperature') {
        // Complementary HC-SR04 positioning pause/resume during temperature acquisition ONLY:
        // - MLX90614 requires the hand/target to be close (2-4 cm), which is inside HC-SR04's
        //   <150 mm body-range band ("too_close") or off-axis ("no_target" / >1000 mm background).
        //   HW-511 is auxiliary (not mandatory); NEVER block a valid MLX90614 reading when the hand
        //   is close at the IR sensor or HC-SR04 sees a distant room wall!
        // - Only pause for mid-range too_far (<= 1000 mm) or unstable when user leans away mid-measure,
        //   and never block pulse or weight steps on HC-SR04 or HW-511!
        const distNum = Number(r.distanceMm);
        const hasValidTempReading =
          Number.isFinite(r.temperatureC) &&
          !a.unreliableFields.includes('temperatureC');
        const isDistantBackground =
          (r.objectDetected === true || hasValidTempReading) &&
          (rawPosStatus === 'too_far' || rawPosStatus === 'no_target') &&
          (r.distanceMm == null || (Number.isFinite(distNum) && distNum > 1000));
        const isCloseHandAtIrSensor =
          (r.objectDetected === true || hasValidTempReading) &&
          hasValidTempReading &&
          rawPosStatus === 'too_close';
        const shouldPauseForPositioning =
          isActionableOutOfPosition && !isDistantBackground && !isCloseHandAtIrSensor;

        if (shouldPauseForPositioning) {
          tempSamples = [];
          pendingUnconfirmedTempC = null;
          awaitingTempConfirmation = false;
          positioningPausedTemp = true;
          const g = formatPositioningGuidanceAr(r);
          pendingPositioningCue = tryEmitPositioningCue(g?.voiceCue, nowMs);
        } else {
          if (rawPosStatus === 'sensor_fault' && !posFaultNotified) {
            posFaultNotified = true;
            positioningPausedTemp = false;
            const g = formatPositioningGuidanceAr(r);
            pendingPositioningCue = tryEmitPositioningCue(g?.voiceCue, nowMs);
          } else if (positioningPausedTemp && rawPosStatus === 'in_range') {
            positioningPausedTemp = false;
            const g = formatPositioningGuidanceAr(r);
            pendingPositioningCue = tryEmitPositioningCue(g?.voiceCue, nowMs);
          } else if (!rawPosStatus || rawPosStatus === 'unavailable' || rawPosStatus === 'unknown') {
            positioningPausedTemp = false;
          }

          if (hasValidTempReading) {
            if (pushStableSample(tempSamples, r.temperatureC, 1.5)) {
              const candidateTemp = tempSamples.at(-1);
              // HW-511 (objectDetected), HC-SR04 (in_range), or explicit user confirmation
              // corroborates that the target is the user's hand rather than an accidental warm object.
              const corroborated =
                r.objectDetected === true ||
                rawPosStatus === 'in_range' ||
                userConfirmedTempPlacement === true;
              if (corroborated) {
                results.temperatureC = candidateTemp;
                pendingUnconfirmedTempC = null;
                awaitingTempConfirmation = false;
                stepCompleted = true;
              } else {
                pendingUnconfirmedTempC = candidateTemp;
                awaitingTempConfirmation = true;
                if (!tempConfirmPrompted) {
                  tempConfirmPrompted = true;
                  pendingPositioningCue = {
                    key: 'temp_confirm',
                    text: 'رصدت قراءة حرارة سطح مستقرة، لكن حساس الأجسام المساعد لم يؤكد التموضع. إذا كانت يدك أمام حساس الحرارة الآن قل نعم أو جاهز للتأكيد.',
                    sessionId,
                    scope,
                  };
                }
              }
            }
          } else {
            tempSamples = [];
            pendingUnconfirmedTempC = null;
            awaitingTempConfirmation = false;
            tempConfirmPrompted = false;
          }
        }
      } else if (current.key === 'pulse') {
        // Independent MAX30100 heart rate & SpO2 acceptance (never coupled to binary IR sensor).
        if (results.heartRateBpm == null) {
          const hrValid = Number.isFinite(r.heartRateBpm) && !a.unreliableFields.includes('heartRateBpm');
          if (hrValid) {
            if (pushStableSample(hrSamples, r.heartRateBpm, 15)) {
              results.heartRateBpm = hrSamples.at(-1);
              // Reset timeout grace when HR locks so SpO2 gets a fair window to stabilize.
              stepStartedAt = nowMs;
              timedOut = false;
              timeoutAnnounced = false;
            }
          } else {
            hrSamples = [];
          }
        }

        if (results.spo2Percent == null) {
          const spo2Valid = Number.isFinite(r.spo2Percent) && !a.unreliableFields.includes('spo2Percent');
          if (spo2Valid) {
            if (pushStableSample(spo2Samples, r.spo2Percent, 4)) {
              results.spo2Percent = spo2Samples.at(-1);
            }
          } else {
            spo2Samples = [];
          }
        }

        if (results.heartRateBpm != null && results.spo2Percent != null) {
          stepCompleted = true;
        }
      } else if (current.key === 'weight') {
        // Kilograms ONLY (2..300 kg). Require hardware-locked stable weight (weightStable === true);
        // zero-weight frames and unstable live (0xA0) frames never complete the examination.
        const w = Number(r.weightKg);
        const weightPlausible = Number.isFinite(w) && w >= 2 && w <= 300;
        if (weightPlausible && r.weightStable === true) {
          results.weightKg = Math.round(w * 100) / 100;
          const bc = r.bodyComposition && typeof r.bodyComposition === 'object' ? r.bodyComposition : null;
          const cycleMatch =
            !r.measurementCycleId ||
            !bc?.measurementCycleId ||
            r.measurementCycleId === bc.measurementCycleId;
          if (bc && bc.source === 'ble_scale_sig_181b' && cycleMatch) {
            results.bodyComposition = bc;
          } else {
            delete results.bodyComposition;
          }
          stepCompleted = true;
        } else if (weightPlausible && r.weightStable === false) {
          lastObservedUnstable.add('weightKg');
        }
      }

      if (stepCompleted) {
        step += 1;
        clearStepWindows();
        if (pendingSeedTempC != null && activeSteps[step]?.key === 'temperature') {
          tempSamples.push(pendingSeedTempC);
        }
        timedOut = false;
        timeoutAnnounced = false;
        stepStartedAt = nowMs;
        acquisitionFloorTsMs = nowMs;
        if (step === activeSteps.length) {
          return cue(
            'complete',
            'تم القياس بنجاح. جارٍ إنهاء الفحص وقراءة النتائج.',
            nowMs,
          );
        }
        const nextStepDef = activeSteps[step];
        const nextScaleSleeping = nextStepDef.key === 'weight' && device?.scaleConnected === false && Boolean(nextStepDef.waitingScaleText);
        waitingForScaleConnect = nextScaleSleeping;
        const nextText = nextScaleSleeping ? nextStepDef.waitingScaleText : nextStepDef.text;
        return cue(nextStepDef.key, nextText, nowMs);
      }

      if (pendingPositioningCue) {
        return pendingPositioningCue;
      }
    }

    // Never advance a step merely because time elapsed; enter sticky timeout state with retry/partial options.
    if (nowMs - stepStartedAt >= stepTimeoutMs) {
      timedOut = true;
      clearStepWindows();
      if (!timeoutAnnounced) {
        timeoutAnnounced = true;
        return cue('timeout', current.timeout, nowMs);
      }
      return null;
    }

    if (nowMs - lastCueAt >= cooldownMs) {
      if (current.key === 'pulse' && results.heartRateBpm != null && results.spo2Percent == null) {
        return cue(
          current.key,
          'تم تثبيت معدل النبض وبانتظار استقرار قراءة الأكسجين؛ أبقِ إصبعك ثابتًا قليلًا أو أنهِ الفحص بالنتائج الجزئية.',
          nowMs,
        );
      }
      return cue(current.key, current.reminder, nowMs);
    }
    return null;
  }

  function progress() {
    const reqFields = requiredFieldsForScope(scope);
    const acceptedCount = reqFields.filter((f) => results[f] != null).length;
    const missingFields = reqFields.filter((f) => results[f] == null);

    const currentStepDef = step < activeSteps.length ? activeSteps[step] : null;
    const status = !sessionId
      ? 'idle'
      : disconnected
        ? 'offline'
        : step >= activeSteps.length
          ? 'complete'
          : timedOut
            ? 'timed_out'
            : currentStepDef.key;

    const metricState = (field, stepKey) => {
      if (results[field] != null) return 'accepted';
      if (skippedFields.has(field)) return 'skipped';
      if (disconnected) return 'temporarily_unavailable';
      if (timedOut && currentStepDef?.key === stepKey) return 'timed_out';
      if (
        (field === 'temperatureC' && tempSamples.length > 0) ||
        (field === 'heartRateBpm' && hrSamples.length > 0) ||
        (field === 'spo2Percent' && spo2Samples.length > 0) ||
        (field === 'weightKg' && lastObservedUnstable.has('weightKg'))
      ) {
        return 'stabilizing';
      }
      if (lastObservedUnstable.has(field)) return 'unstable';
      if (currentStepDef?.key === stepKey) {
        if (stepKey === 'weight' && lastScaleConnected === false) return 'temporarily_unavailable';
        return 'acquiring';
      }
      return 'unavailable';
    };

    const isAcquiringMeasurement = Boolean(
      sessionId &&
      !disconnected &&
      !timedOut &&
      currentStepDef &&
      (currentStepDef.key === 'temperature' || currentStepDef.key === 'pulse' || currentStepDef.key === 'weight'),
    );

    // Full exam cycle active across presence -> temperature -> pulse -> weight -> completion handoff
    const isExamCycleActive = Boolean(
      sessionId &&
      !disconnected &&
      !timedOut,
    );

    return {
      sessionId,
      scope,
      step,
      totalSteps: activeSteps.length,
      steps: activeSteps.map((s, idx) => ({
        key: s.key,
        status:
          skippedSteps.has(s.key)
            ? 'skipped'
            : idx < step
              ? 'accepted'
              : idx === step
                ? disconnected
                  ? 'temporarily_unavailable'
                  : timedOut
                    ? 'timed_out'
                    : s.key === 'presence'
                      ? 'waiting_positioning'
                      : s.key === 'weight' && lastScaleConnected === false
                        ? 'temporarily_unavailable'
                        : 'measuring'
                : 'pending',
      })),
      currentStepKey: currentStepDef?.key ?? (step >= activeSteps.length ? 'complete' : null),
      status,
      instructionSpeaking,
      acquisitionFloorTsMs,
      isAcquiringMeasurement,
      isExamCycleActive,
      acquiringBanner: isAcquiringMeasurement
        ? currentStepDef?.key === 'weight' && lastScaleConnected === false
          ? 'بانتظار إيقاظ الميزان (أو يمكنك التخطي).'
          : 'جارٍ القياس، يرجى الثبات.'
        : null,
      results: { ...results },
      skippedSteps: Array.from(skippedSteps),
      skippedFields: Array.from(skippedFields),
      offline: disconnected,
      scaleConnected: lastScaleConnected,
      positioning: {
        status: lastPositioningStatus,
        pausedForPositioning: positioningPausedTemp,
      },
      awaitingTempConfirmation,
      pendingUnconfirmedTempC,
      userConfirmedTempPlacement,
      timedOut,
      partialResultsAvailable: acceptedCount > 0 && acceptedCount < reqFields.length,
      completionStatus:
        acceptedCount === reqFields.length
          ? 'complete'
          : acceptedCount > 0
            ? 'partial'
            : 'empty',
      missingFields,
      metricStates: {
        temperatureC: metricState('temperatureC', 'temperature'),
        heartRateBpm: metricState('heartRateBpm', 'pulse'),
        spo2Percent: metricState('spo2Percent', 'pulse'),
        weightKg: metricState('weightKg', 'weight'),
      },
      instruction: disconnected
        ? 'انتظر عودة اتصال جهاز الفحص.'
        : step >= activeSteps.length
          ? 'تم القياس بنجاح. جارٍ إنهاء الفحص وعرض النتائج.'
          : timedOut
            ? currentStepDef.timeout
            : currentStepDef.key === 'pulse' && results.heartRateBpm != null && results.spo2Percent == null
              ? 'تم تثبيت النبض وبانتظار استقرار الأكسجين؛ ابقَ ثابتًا قليلًا أو أعد المحاولة أو تخطّ الخطوة لإكمال الفحص.'
              : currentStepDef.key === 'weight' && lastScaleConnected === false && currentStepDef.waitingScaleText
                ? currentStepDef.waitingScaleText
                : currentStepDef.text,
    };
  }

  function confirmUserReady(nowMs = Date.now()) {
    if (!sessionId || disconnected || step >= activeSteps.length) return null;
    const current = activeSteps[step];
    userConfirmedTempPlacement = true;
    if (current.key === 'presence') {
      step += 1;
      clearStepWindows();
      stepStartedAt = nowMs;
      timedOut = false;
      timeoutAnnounced = false;
      const nextDef = activeSteps[step];
      return nextDef ? cue(nextDef.key, nextDef.text, nowMs) : null;
    }
    if (current.key === 'temperature' && pendingUnconfirmedTempC != null) {
      results.temperatureC = pendingUnconfirmedTempC;
      step += 1;
      clearStepWindows();
      stepStartedAt = nowMs;
      timedOut = false;
      timeoutAnnounced = false;
      if (step >= activeSteps.length) {
        return cue('complete', 'تم القياس بنجاح. جارٍ إنهاء الفحص وقراءة النتائج.', nowMs);
      }
      const nextStepDef = activeSteps[step];
      const nextScaleSleeping = nextStepDef.key === 'weight' && lastScaleConnected === false && Boolean(nextStepDef.waitingScaleText);
      waitingForScaleConnect = nextScaleSleeping;
      return cue(nextStepDef.key, nextScaleSleeping ? nextStepDef.waitingScaleText : nextStepDef.text, nowMs);
    }
    return null;
  }

  function rejectTempConfirmation(nowMs = Date.now()) {
    if (!sessionId || disconnected || step >= activeSteps.length) return null;
    userConfirmedTempPlacement = false;
    pendingUnconfirmedTempC = null;
    awaitingTempConfirmation = false;
    tempConfirmPrompted = false;
    tempSamples = [];
    stepStartedAt = nowMs;
    return cue('temperature', 'حسنًا، لم تُعتمد القراءة. ضع يدك أمام حساس الحرارة ثم قل جاهز عند الاستعداد.', nowMs);
  }

  return {
    reset,
    setScope,
    hydrateFromSnapshot,
    getScope: () => scope,
    setInstructionSpeaking,
    confirmUserReady,
    rejectTempConfirmation,
    retryStep,
    skipStep,
    evaluate,
    progress,
  };
}
