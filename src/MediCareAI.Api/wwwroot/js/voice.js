import { detectSpokenLang, formatTextForSpeech, splitSpeechChunks } from './speechFormat.js';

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

const FEMALE_ARABIC_VOICE_RE = /(?:zariyah|zariy?ah|laila|layla|salma|fatima|noura|lulwa|aisha|reem|amira|mariam|hoda|female|زهرة|ليلى|سلمى|نورة|لولوة|عائشة|هدى)/i;
const MALE_ARABIC_VOICE_RE = /(?:hamed|naayf|maged|majed|tarik|tariq|bassel|shakir|fahad|sultan|abdullah|male|نايف|حامد|ماجد|طارق)/i;

export function selectPreferredVoice(voices, preferredLang = 'ar-SA') {
  if (!Array.isArray(voices) || voices.length === 0) return null;
  const target = String(preferredLang ?? 'ar-SA').toLowerCase();
  const baseLang = target.split('-')[0];

  const matching = voices.filter((v) => v?.lang?.toLowerCase().startsWith(baseLang));
  if (matching.length === 0) return null;

  const score = (voice) => {
    const lang = (voice.lang ?? '').toLowerCase();
    const name = (voice.name ?? '').toLowerCase();
    let s = 0;
    if (lang === target) s += 40;
    if (name.includes('neural') || name.includes('natural') || name.includes('online')) s += 30;
    if (baseLang === 'ar' && FEMALE_ARABIC_VOICE_RE.test(name)) s += 120;
    if (baseLang === 'ar' && MALE_ARABIC_VOICE_RE.test(name)) s -= 40;
    if (voice.localService) s += 5;
    return s;
  };

  return [...matching].sort((a, b) => score(b) - score(a))[0] ?? null;
}

export function isKnownFemaleArabicVoice(voice) {
  if (!voice) return false;
  return FEMALE_ARABIC_VOICE_RE.test(String(voice.name ?? ''));
}

/**
 * Browser Web Speech API VoiceAdapter (Arabic/English STT + speech-normalized chunked TTS).
 * - Uses device microphone/speaker via browser APIs only; never stores or uploads raw audio.
 * - Enforces strict half-duplex isolation (STT stops TTS; TTS cancels STT).
 * - Formats and chunks spoken output so Markdown/URLs/symbols are never read aloud and
 *   desktop Chrome long-utterance stalls are avoided.
 * - Uses monotonic generation counters to drop late callbacks from cancelled operations.
 */
export function createBrowserVoiceAdapter(
  host = typeof window !== 'undefined' ? window : {},
) {
  let activeRecognition = null;
  let activeLease = null;
  let recognitionTimer = null;
  const scheduleTimeout = (fn, ms) => (host.setTimeout ?? setTimeout)(fn, ms);
  const cancelScheduledTimeout = (id) => (host.clearTimeout ?? clearTimeout)(id);
  function releaseRecognitionLease() {
    if (recognitionTimer !== null) cancelScheduledTimeout(recognitionTimer);
    recognitionTimer = null;
    activeLease?.release();
    activeLease = null;
  }
  let sttGeneration = 0;
  let ttsGeneration = 0;
  let speaking = false;
  let wordPulseAt = 0;
  let watchdog = null;
  function clearWatchdog() { if (watchdog !== null) cancelScheduledTimeout(watchdog); watchdog = null; }
  const now = () => host.performance?.now?.() ?? Date.now();
  let cachedVoices = [];

  function refreshVoices() {
    if (!host.speechSynthesis?.getVoices) return [];
    try {
      const list = host.speechSynthesis.getVoices();
      if (Array.isArray(list) && list.length > 0) {
        cachedVoices = list;
      }
      return cachedVoices;
    } catch {
      return cachedVoices;
    }
  }

  if (host.speechSynthesis && typeof host.speechSynthesis.addEventListener === 'function') {
    try {
      host.speechSynthesis.addEventListener('voiceschanged', refreshVoices);
    } catch {
      // Ignore environments with non-standard speechSynthesis event targets.
    }
  }

  function getRecognitionCtor() {
    return host.SpeechRecognition ?? host.webkitSpeechRecognition ?? null;
  }

  function getCapabilities() {
    const sttSupported = getRecognitionCtor() !== null;
    const ttsSupported = Boolean(host.speechSynthesis && host.SpeechSynthesisUtterance);
    let hasArabicVoice = false;
    let hasFemaleArabicVoice = false;
    if (ttsSupported) {
      const voices = refreshVoices();
      const preferred = selectPreferredVoice(voices, 'ar-SA');
      hasArabicVoice = preferred !== null;
      hasFemaleArabicVoice = isKnownFemaleArabicVoice(preferred);
    }
    return { sttSupported, ttsSupported, hasArabicVoice, hasFemaleArabicVoice };
  }

  function stopSpeaking() {
    clearWatchdog();
    ttsGeneration += 1;
    speaking = false;
    wordPulseAt = 0;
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
    releaseRecognitionLease();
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
      releaseRecognitionLease();
    }
  }

  function startListening(callbacks, lang = 'ar-SA', lease = null) {
    if (speaking || host.speechSynthesis) {
      stopSpeaking();
    }

    const Ctor = getRecognitionCtor();
    if (!Ctor) {
      lease?.release();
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
    let recognition;
    try { recognition = new Ctor(); }
    catch { lease?.release(); callbacks.onError(mapSttError('unknown')); return; }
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
        releaseRecognitionLease();
      }
      if (gen !== sttGeneration) return;
      callbacks.onError(lease && !['not-allowed', 'service-not-allowed', 'no-speech', 'aborted'].includes(event.error)
        ? {code: 'track-unavailable', message: 'تعذر الالتقاط المتصل؛ سأستمع مجددًا.'}
        : mapSttError(event.error));
    };

    recognition.onend = () => {
      if (activeRecognition === recognition) {
        activeRecognition = null;
        releaseRecognitionLease();
      }
      if (gen !== sttGeneration) return;
      callbacks.onEnd?.();
    };

    activeRecognition = recognition;
    activeLease = lease;
    try {
      if (lease) {
        // If track input is unavailable the application falls back to ordinary STT.
        if (lease.track.readyState !== 'live') throw Error('expired track');
        recognitionTimer = scheduleTimeout(() => {
          if (gen !== sttGeneration) return;
          cancelListening();
          callbacks.onError({code: 'no-speech', message: 'انتهت مهلة الالتقاط.'});
        }, 28000);
        recognition.start(lease.track);
      } else recognition.start();
    } catch {
      if (activeRecognition === recognition) {
        activeRecognition = null;
        releaseRecognitionLease();
      }
      if (gen === sttGeneration) {
        callbacks.onError(lease ? {code: 'track-unavailable', message: 'تعذر الالتقاط المتصل؛ سأستمع مجددًا.'} : mapSttError('unknown'));
      }
    }
  }

  function speak(text, callbacks, lang = null) {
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

    const resolvedLang = lang ?? detectSpokenLang(text);
    const cleaned = formatTextForSpeech(text, resolvedLang);
    const chunks = splitSpeechChunks(cleaned, 220);
    if (chunks.length === 0) {
      callbacks.onEnd?.();
      return;
    }

    stopSpeaking();
    const gen = ++ttsGeneration;
    const preferredVoice = selectPreferredVoice(refreshVoices(), resolvedLang);

    let chunkIndex = 0;
    let startedNotified = false;
    function armWatchdog(ms) {
      clearWatchdog();
      watchdog = scheduleTimeout(() => {
        if (gen !== ttsGeneration) return;
        stopSpeaking();
        callbacks.onError({code: 'tts-timeout', message: 'توقف النطق؛ يمكنك متابعة المحادثة.'});
      }, ms);
    }

    function speakNextChunk() {
      if (gen !== ttsGeneration) return;
      if (chunkIndex >= chunks.length) {
        speaking = false;
        callbacks.onEnd?.();
        return;
      }

      const utterance = new UtteranceCtor(chunks[chunkIndex]);
      utterance.lang = resolvedLang;
      utterance.rate = 1;
      if (preferredVoice) utterance.voice = preferredVoice;

      utterance.onstart = () => {
        if (gen !== ttsGeneration) return;
        speaking = true;
        wordPulseAt = now();
        armWatchdog(30000);
        callbacks.onSegmentStart?.(chunkIndex, chunks[chunkIndex]);
        if (!startedNotified) {
          startedNotified = true;
          callbacks.onStart?.();
        }
      };

      utterance.onboundary = () => { if (gen === ttsGeneration) wordPulseAt = now(); };

      utterance.onend = () => {
        if (gen !== ttsGeneration) return;
        clearWatchdog();
        chunkIndex += 1;
        speakNextChunk();
      };

      utterance.onerror = (event) => {
        if (gen !== ttsGeneration) return;
        clearWatchdog();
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
        armWatchdog(7000);
        synth.speak(utterance);
      } catch {
        if (gen === ttsGeneration) {
          clearWatchdog();
          speaking = false;
          callbacks.onError({
            code: 'tts-failed',
            message: 'تعذر تشغيل النطق الصوتي في المتصفح. يبقى الرد النصي متاحًا بالكامل.',
          });
        }
      }
    }

    speakNextChunk();
  }

  function dispose() {
    cancelListening();
    stopSpeaking();
    if (host.speechSynthesis && typeof host.speechSynthesis.removeEventListener === 'function') {
      try {
        host.speechSynthesis.removeEventListener('voiceschanged', refreshVoices);
      } catch {
        // Ignore cleanup errors.
      }
    }
  }

  return {
    getCapabilities,
    getSpeechLevel: () => {
      if (!speaking) return 0;
      const t = now();
      if (wordPulseAt && t - wordPulseAt < 260) {
        return Math.max(0, 0.72 * (1 - (t - wordPulseAt) / 260));
      }
      // Natural syllable-cadence envelope fallback when browser Arabic voices omit onboundary.
      const s = t / 1000;
      return Math.max(0.08, 0.28 + 0.24 * Math.sin(s * 14.5) * Math.sin(s * 5.3 + 0.7));
    },
    startListening,
    stopListening,
    cancelListening,
    speak,
    stopSpeaking,
    dispose,
  };
}
