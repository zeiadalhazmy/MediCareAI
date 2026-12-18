export type VoiceErrorCode =
  | 'stt-unsupported'
  | 'tts-unsupported'
  | 'permission-denied'
  | 'no-speech'
  | 'audio-capture'
  | 'network'
  | 'aborted'
  | 'tts-failed'
  | 'unknown';

export interface VoiceError {
  code: VoiceErrorCode;
  message: string;
}

export interface SttCallbacks {
  onStart?: () => void;
  onResult: (transcript: string, isFinal: boolean) => void;
  onEnd?: () => void;
  onError: (error: VoiceError) => void;
}

export interface TtsCallbacks {
  onStart?: () => void;
  onEnd?: () => void;
  onError: (error: VoiceError) => void;
}

export interface VoiceCapabilities {
  sttSupported: boolean;
  ttsSupported: boolean;
  hasArabicVoice: boolean;
}

export interface VoiceAdapter {
  getCapabilities(): VoiceCapabilities;
  startListening(callbacks: SttCallbacks, lang?: string): void;
  stopListening(): void;
  cancelListening(): void;
  speak(text: string, callbacks: TtsCallbacks, lang?: string): void;
  stopSpeaking(): void;
  dispose(): void;
}

export interface BrowserSpeechRecognitionResultItem {
  transcript: string;
}

export interface BrowserSpeechRecognitionResult {
  readonly isFinal: boolean;
  readonly length: number;
  readonly [index: number]: BrowserSpeechRecognitionResultItem | undefined;
}

export interface BrowserSpeechRecognitionEvent {
  readonly results: {
    readonly length: number;
    readonly [index: number]: BrowserSpeechRecognitionResult | undefined;
  };
}

export interface BrowserSpeechRecognitionErrorEvent {
  readonly error?: string;
}

export interface BrowserSpeechRecognition {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  onstart: (() => void) | null;
  onresult: ((event: BrowserSpeechRecognitionEvent) => void) | null;
  onerror: ((event: BrowserSpeechRecognitionErrorEvent) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

export type BrowserSpeechRecognitionConstructor = new () => BrowserSpeechRecognition;

export interface BrowserSpeechVoice {
  lang: string;
  name: string;
}

export interface BrowserSpeechUtterance {
  text: string;
  lang: string;
  voice: BrowserSpeechVoice | null;
  rate: number;
  onstart: (() => void) | null;
  onend: (() => void) | null;
  onerror: ((event: { error?: string }) => void) | null;
}

export type BrowserSpeechUtteranceConstructor = new (text: string) => BrowserSpeechUtterance;

export interface BrowserSpeechSynthesis {
  speak(utterance: BrowserSpeechUtterance): void;
  cancel(): void;
  getVoices(): BrowserSpeechVoice[];
}

export interface BrowserVoiceHost {
  SpeechRecognition?: BrowserSpeechRecognitionConstructor;
  webkitSpeechRecognition?: BrowserSpeechRecognitionConstructor;
  speechSynthesis?: BrowserSpeechSynthesis;
  SpeechSynthesisUtterance?: BrowserSpeechUtteranceConstructor;
}

export function mapSttError(rawCode?: string): VoiceError {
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

function selectArabicVoice(voices: BrowserSpeechVoice[], preferredLang: string): BrowserSpeechVoice | null {
  const exact = voices.find((v) => v.lang.toLowerCase() === preferredLang.toLowerCase());
  if (exact) return exact;
  return voices.find((v) => v.lang.toLowerCase().startsWith('ar')) ?? null;
}

/**
 * Browser Web Speech API VoiceAdapter (Push-to-talk Arabic STT + TTS).
 * - Uses only the device microphone and speaker via browser APIs.
 * - Never records automatically or stores audio files.
 * - Enforces half-duplex isolation: starting STT cancels TTS and starting TTS cancels STT.
 */
export function createBrowserVoiceAdapter(
  host: BrowserVoiceHost = typeof window !== 'undefined' ? (window as unknown as BrowserVoiceHost) : {},
): VoiceAdapter {
  let activeRecognition: BrowserSpeechRecognition | null = null;
  let sttGeneration = 0;
  let ttsGeneration = 0;
  let speaking = false;

  function getRecognitionCtor(): BrowserSpeechRecognitionConstructor | null {
    return host.SpeechRecognition ?? host.webkitSpeechRecognition ?? null;
  }

  function getCapabilities(): VoiceCapabilities {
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

  function stopSpeaking(): void {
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

  function cancelListening(): void {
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

  function stopListening(): void {
    if (!activeRecognition) return;
    const current = activeRecognition;
    try {
      current.stop();
    } catch {
      activeRecognition = null;
    }
  }

  function startListening(callbacks: SttCallbacks, lang = 'ar-SA'): void {
    // Half-duplex guard: never allow TTS playback while microphone listening starts.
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
      const parts: string[] = [];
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

  function speak(text: string, callbacks: TtsCallbacks, lang = 'ar-SA'): void {
    // Half-duplex guard: cancel active microphone listening before speaking aloud.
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

    const trimmed = text.trim();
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

  function dispose(): void {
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
