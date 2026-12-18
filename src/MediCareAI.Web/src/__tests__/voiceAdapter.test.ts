import { describe, expect, it, vi } from 'vitest';
import {
  createBrowserVoiceAdapter,
  mapSttError,
  type BrowserSpeechRecognition,
  type BrowserSpeechSynthesis,
  type BrowserSpeechUtterance,
  type BrowserSpeechVoice,
  type BrowserVoiceHost,
} from '../voice/voiceAdapter';

function createMockBrowserHost() {
  let latestRecognition: MockRecognition | null = null;
  let latestUtterance: MockUtterance | null = null;

  class MockRecognition implements BrowserSpeechRecognition {
    lang = '';
    continuous = true;
    interimResults = false;
    maxAlternatives = 0;
    onstart: (() => void) | null = null;
    onresult: BrowserSpeechRecognition['onresult'] = null;
    onerror: BrowserSpeechRecognition['onerror'] = null;
    onend: (() => void) | null = null;
    start = vi.fn(() => {
      this.onstart?.();
    });
    stop = vi.fn(() => {
      this.onend?.();
    });
    abort = vi.fn(() => {
      this.onerror?.({ error: 'aborted' });
      this.onend?.();
    });
    constructor() {
      latestRecognition = this;
    }
  }

  class MockUtterance implements BrowserSpeechUtterance {
    text: string;
    lang = '';
    voice: BrowserSpeechVoice | null = null;
    rate = 1;
    onstart: (() => void) | null = null;
    onend: (() => void) | null = null;
    onerror: ((event: { error?: string }) => void) | null = null;
    constructor(text: string) {
      this.text = text;
      latestUtterance = this;
    }
  }

  const synth: BrowserSpeechSynthesis = {
    speak: vi.fn((u: BrowserSpeechUtterance) => {
      u.onstart?.();
    }),
    cancel: vi.fn(),
    getVoices: vi.fn(() => [
      { lang: 'en-US', name: 'English' },
      { lang: 'ar-SA', name: 'Arabic Saudi' },
    ]),
  };

  const host: BrowserVoiceHost = {
    SpeechRecognition: MockRecognition,
    speechSynthesis: synth,
    SpeechSynthesisUtterance: MockUtterance,
  };

  return {
    host,
    synth,
    getRecognition: () => latestRecognition!,
    getUtterance: () => latestUtterance!,
  };
}

describe('createBrowserVoiceAdapter', () => {
  it('reports unsupported capabilities cleanly when browser APIs are absent', () => {
    const adapter = createBrowserVoiceAdapter({});
    expect(adapter.getCapabilities()).toEqual({
      sttSupported: false,
      ttsSupported: false,
      hasArabicVoice: false,
    });

    const onSttError = vi.fn();
    adapter.startListening({ onResult: vi.fn(), onError: onSttError });
    expect(onSttError).toHaveBeenCalledWith(expect.objectContaining({ code: 'stt-unsupported' }));

    const onTtsError = vi.fn();
    adapter.speak('مرحبا', { onError: onTtsError });
    expect(onTtsError).toHaveBeenCalledWith(expect.objectContaining({ code: 'tts-unsupported' }));
  });

  it('captures Arabic Push-to-talk transcripts without continuous auto-recording', () => {
    const { host, getRecognition } = createMockBrowserHost();
    const adapter = createBrowserVoiceAdapter(host);
    expect(adapter.getCapabilities()).toEqual({
      sttSupported: true,
      ttsSupported: true,
      hasArabicVoice: true,
    });

    const onResult = vi.fn();
    const onError = vi.fn();
    adapter.startListening({ onResult, onError }, 'ar-SA');

    const rec = getRecognition();
    expect(rec.lang).toBe('ar-SA');
    expect(rec.continuous).toBe(false);
    expect(rec.interimResults).toBe(true);

    rec.onresult?.({
      results: {
        length: 1,
        0: { isFinal: true, length: 1, 0: { transcript: 'اشرح القراءات' } },
      },
    });
    expect(onResult).toHaveBeenCalledWith('اشرح القراءات', true);
    expect(onError).not.toHaveBeenCalled();
  });

  it('maps microphone permission denial and browser STT errors to Arabic guidance', () => {
    expect(mapSttError('not-allowed').code).toBe('permission-denied');
    expect(mapSttError('service-not-allowed').code).toBe('permission-denied');
    expect(mapSttError('audio-capture').code).toBe('audio-capture');
    expect(mapSttError('no-speech').code).toBe('no-speech');
    expect(mapSttError('network').code).toBe('network');

    const { host, getRecognition } = createMockBrowserHost();
    const adapter = createBrowserVoiceAdapter(host);
    const onError = vi.fn();
    adapter.startListening({ onResult: vi.fn(), onError });
    getRecognition().onerror?.({ error: 'not-allowed' });
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 'permission-denied',
        message: expect.stringContaining('رفض إذن الميكروفون'),
      }),
    );
  });

  it('prevents overlap between TTS speaking and STT listening (half-duplex)', () => {
    const { host, synth, getRecognition, getUtterance } = createMockBrowserHost();
    const adapter = createBrowserVoiceAdapter(host);

    // 1. Start speaking TTS, then start listening -> must cancel TTS first.
    adapter.speak('القراءة التجريبية جاهزة', { onError: vi.fn() }, 'ar-SA');
    expect(getUtterance().voice?.lang).toBe('ar-SA');
    const cancelCountBeforeStt = vi.mocked(synth.cancel).mock.calls.length;

    adapter.startListening({ onResult: vi.fn(), onError: vi.fn() }, 'ar-SA');
    expect(vi.mocked(synth.cancel).mock.calls.length).toBeGreaterThan(cancelCountBeforeStt);

    // 2. While listening, start TTS -> must abort active SpeechRecognition first.
    const rec = getRecognition();
    adapter.speak('رد المساعد التوعوي', { onError: vi.fn() }, 'ar-SA');
    expect(rec.abort).toHaveBeenCalledTimes(1);
    expect(synth.speak).toHaveBeenCalledTimes(2);
  });

  it('stops active listening and speech cleanly on dispose', () => {
    const { host, synth, getRecognition } = createMockBrowserHost();
    const adapter = createBrowserVoiceAdapter(host);
    adapter.startListening({ onResult: vi.fn(), onError: vi.fn() });
    const rec = getRecognition();
    adapter.dispose();
    expect(rec.abort).toHaveBeenCalledTimes(1);
    expect(synth.cancel).toHaveBeenCalled();
  });

  it('ignores late STT and TTS callbacks from cancelled or superseded operations', () => {
    const { host, getRecognition, getUtterance } = createMockBrowserHost();
    const adapter = createBrowserVoiceAdapter(host);

    const onResult1 = vi.fn();
    const onError1 = vi.fn();
    const onEnd1 = vi.fn();
    adapter.startListening({ onResult: onResult1, onError: onError1, onEnd: onEnd1 }, 'ar-SA');
    const rec1 = getRecognition();

    adapter.cancelListening();

    // Late callbacks arriving after cancelListening must be ignored.
    rec1.onresult?.({
      results: {
        length: 1,
        0: { isFinal: true, length: 1, 0: { transcript: 'نص متأخر ملغى' } },
      },
    });
    rec1.onerror?.({ error: 'network' });
    rec1.onend?.();
    expect(onResult1).not.toHaveBeenCalled();
    expect(onError1).not.toHaveBeenCalled();
    expect(onEnd1).not.toHaveBeenCalled();

    // Late callbacks from a stopped/superseded utterance must be ignored.
    const onTtsEnd1 = vi.fn();
    const onTtsError1 = vi.fn();
    adapter.speak('الرد الأول', { onEnd: onTtsEnd1, onError: onTtsError1 }, 'ar-SA');
    const utt1 = getUtterance();
    adapter.stopSpeaking();

    utt1.onend?.();
    utt1.onerror?.({ error: 'synthesis-failed' });
    expect(onTtsEnd1).not.toHaveBeenCalled();
    expect(onTtsError1).not.toHaveBeenCalled();
  });
});
