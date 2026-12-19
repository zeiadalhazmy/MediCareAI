export function mapSttError(rawCode) {
  switch (rawCode) {
    case 'not-allowed':
    case 'service-not-allowed':
      return {
        code: 'permission-denied',
        message:
          'تم رفض إذن الميكروفون. يمكنك تفعيل الإذن من إعدادات المتصفح أو متابعة الكتابة النصية.',
      };
    case 'audio-capture':
      return {
        code: 'audio-capture',
        message: 'تعذر الوصول إلى ميكروفون الجهاز. تحقق من توصيله أو استخدم الكتابة النصية.',
      };
    case 'no-speech':
      return {
        code: 'no-speech',
        message: 'لم يُلتقط كلام واضح. حاول التحدث مجددًا أو اكتب سؤالك نصيًا.',
      };
    case 'network':
      return {
        code: 'network',
        message: 'تعذر تشغيل التعرف على الكلام بسبب الشبكة. يبقى الإدخال النصي متاحًا.',
      };
    case 'aborted':
      return {
        code: 'aborted',
        message: 'تم إيقاف الاستماع.',
      };
    default:
      return {
        code: 'unknown',
        message: 'تعذر إتمام التعرف الصوتي في المتصفح. يمكنك المتابعة بالكتابة النصية.',
      };
  }
}

function selectArabicVoice(voices, preferredLang) {
  const exact = voices.find((v) => v.lang?.toLowerCase() === preferredLang.toLowerCase());
  if (exact) return exact;
  return voices.find((v) => v.lang?.toLowerCase().startsWith('ar')) ?? null;
}

/**
 * Browser Web Speech API VoiceAdapter (Push-to-talk Arabic STT + TTS).
 * - Uses device microphone/speaker via browser APIs only; never stores audio.
 * - Enforces half-duplex isolation (STT stops TTS; TTS cancels STT).
 * - Uses monotonic generation counters to drop late callbacks from cancelled ops.
 */
export function createBrowserVoiceAdapter(
  host = typeof window !== 'undefined' ? window : {},
) {
  let activeRecognition = null;
  let sttGeneration = 0;
  let ttsGeneration = 0;
  let speaking = false;

  function getRecognitionCtor() {
    return host.SpeechRecognition ?? host.webkitSpeechRecognition ?? null;
  }

  function getCapabilities() {
    const sttSupported = getRecognitionCtor() !== null;
    const ttsSupported = Boolean(host.speechSynthesis && host.SpeechSynthesisUtterance);
    let hasArabicVoice = false;
    if (ttsSupported && host.speechSynthesis) {
      try {
        hasArabicVoice = selectArabicVoice(host.speechSynthesis.getVoices(), 'ar-SA') !== null;
      } catch {
        hasArabicVoice = false;
      }
    }
    return { sttSupported, ttsSupported, hasArabicVoice };
  }

  function stopSpeaking() {
    ttsGeneration += 1;
    speaking = false;
    if (host.speechSynthesis) {
      try {
        host.speechSynthesis.cancel();
      } catch {
        // Ignore browser cancel errors on idle synthesis engines.
      }
    }
  }

  function cancelListening() {
    sttGeneration += 1;
    if (!activeRecognition) return;
    const current = activeRecognition;
    activeRecognition = null;
    try {
      current.abort();
    } catch {
      // Ignore abort errors if recognition already ended.
    }
  }

  function stopListening() {
    if (!activeRecognition) return;
    const current = activeRecognition;
    try {
      current.stop();
    } catch {
      activeRecognition = null;
    }
  }

  function startListening(callbacks, lang = 'ar-SA') {
    if (speaking || host.speechSynthesis) {
      stopSpeaking();
    }

    const Ctor = getRecognitionCtor();
    if (!Ctor) {
      callbacks.onError({
        code: 'stt-unsupported',
        message: 'المتصفح الحالي لا يدعم تحويل الكلام إلى نص (STT). الإدخال النصي متاح دائمًا.',
      });
      return;
    }

    if (activeRecognition) {
      cancelListening();
    }

    const gen = ++sttGeneration;
    const recognition = new Ctor();
    recognition.lang = lang;
    recognition.continuous = false;
    recognition.interimResults = true;
    recognition.maxAlternatives = 1;

    recognition.onstart = () => {
      if (gen !== sttGeneration) return;
      callbacks.onStart?.();
    };

    recognition.onresult = (event) => {
      if (gen !== sttGeneration) return;
      const parts = [];
      let allFinal = event.results.length > 0;
      for (let i = 0; i < event.results.length; i += 1) {
        const res = event.results[i];
        const text = res?.[0]?.transcript?.trim();
        if (text) parts.push(text);
        if (!res?.isFinal) allFinal = false;
      }
      if (parts.length > 0) {
        callbacks.onResult(parts.join(' '), allFinal);
      }
    };

    recognition.onerror = (event) => {
      if (activeRecognition === recognition) {
        activeRecognition = null;
      }
      if (gen !== sttGeneration) return;
      callbacks.onError(mapSttError(event.error));
    };

    recognition.onend = () => {
      if (activeRecognition === recognition) {
        activeRecognition = null;
      }
      if (gen !== sttGeneration) return;
      callbacks.onEnd?.();
    };

    activeRecognition = recognition;
    try {
      recognition.start();
    } catch {
      if (activeRecognition === recognition) {
        activeRecognition = null;
      }
      if (gen === sttGeneration) {
        callbacks.onError(mapSttError('unknown'));
      }
    }
  }

  function speak(text, callbacks, lang = 'ar-SA') {
    if (activeRecognition) {
      cancelListening();
    }

    const synth = host.speechSynthesis;
    const UtteranceCtor = host.SpeechSynthesisUtterance;
    if (!synth || !UtteranceCtor) {
      callbacks.onError({
        code: 'tts-unsupported',
        message: 'المتصفح الحالي لا يدعم نطق الردود صوتيًا (TTS). يمكنك قراءة الرد نصيًا.',
      });
      return;
    }

    const trimmed = String(text ?? '').trim();
    if (!trimmed) {
      callbacks.onEnd?.();
      return;
    }

    stopSpeaking();
    const gen = ++ttsGeneration;

    const utterance = new UtteranceCtor(trimmed);
    utterance.lang = lang;
    utterance.rate = 1;
    try {
      const voice = selectArabicVoice(synth.getVoices(), lang);
      if (voice) utterance.voice = voice;
    } catch {
      // Fall back to default browser voice selection by lang tag.
    }

    utterance.onstart = () => {
      if (gen !== ttsGeneration) return;
      speaking = true;
      callbacks.onStart?.();
    };

    utterance.onend = () => {
      if (gen !== ttsGeneration) return;
      speaking = false;
      callbacks.onEnd?.();
    };

    utterance.onerror = (event) => {
      if (gen !== ttsGeneration) return;
      speaking = false;
      if (event.error === 'canceled' || event.error === 'interrupted') {
        callbacks.onEnd?.();
        return;
      }
      callbacks.onError({
        code: 'tts-failed',
        message: 'تعذر تشغيل النطق الصوتي في المتصفح. يبقى الرد النصي متاحًا بالكامل.',
      });
    };

    speaking = true;
    try {
      synth.speak(utterance);
    } catch {
      if (gen === ttsGeneration) {
        speaking = false;
        callbacks.onError({
          code: 'tts-failed',
          message: 'تعذر تشغيل النطق الصوتي في المتصفح. يبقى الرد النصي متاحًا بالكامل.',
        });
      }
    }
  }

  function dispose() {
    cancelListening();
    stopSpeaking();
  }

  return {
    getCapabilities,
    startListening,
    stopListening,
    cancelListening,
    speak,
    stopSpeaking,
    dispose,
  };
}
