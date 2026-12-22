/**
 * Speech-friendly text normalization for Arabic/English browser TTS.
 * Strips Markdown syntax, tables, raw URLs, code blocks, and stray symbols,
 * normalizes measurement units and decimals, and splits long replies into
 * short sentence chunks to avoid browser speechSynthesis stalls.
 */

const ARABIC_CHAR_RE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;
const LATIN_CHAR_RE = /[A-Za-z]/;

export function detectSpokenLang(text) {
  const s = String(text ?? '');
  if (ARABIC_CHAR_RE.test(s)) return 'ar-SA';
  if (LATIN_CHAR_RE.test(s)) return 'en-US';
  return 'ar-SA';
}

export function formatTextForSpeech(rawText, lang = null) {
  const input = String(rawText ?? '');
  if (!input.trim()) return '';

  const resolvedLang = lang ?? detectSpokenLang(input);
  const isEnglish = resolvedLang.toLowerCase().startsWith('en');

  let text = input
    // Remove reasoning blocks, fenced code blocks, and markdown images
    .replace(/<think>[\s\S]*?<\/think>/gi, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    // Keep Markdown link label, strip URL
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '$1')
    .replace(/https?:\/\/\S+/gi, ' ')
    // Remove Markdown table divider rows and horizontal rules
    .replace(/^\s*\|?[\s:-]+\|[\s:|-]*$/gm, '\n')
    .replace(/^\s*([-*_]){3,}\s*$/gm, '\n')
    // Strip outer table pipes, replace inner pipes, remove headings, blockquotes, list markers, emphasis
    .replace(/^\s*\|\s*|\s*\|\s*$/gm, '')
    .replace(/\|/g, '، ')
    .replace(/^\s{0,3}(?:#{1,6}|>+)\s*/gm, '')
    .replace(/^\s{0,3}(?:[-*+]|\d+[.)])\s+/gm, '')
    .replace(/(\*\*|__|[*_`~])/g, '');

  if (isEnglish) {
    text = text
      .replace(/(\d+(?:[.,]\d+)?)\s*(?:°\s*[Cc]|℃|\bC\b)/g, '$1 degrees Celsius')
      .replace(/(\d+(?:[.,]\d+)?)\s*%/g, '$1 percent')
      .replace(/(\d+(?:[.,]\d+)?)\s*\b(?:bpm|BPM)\b/g, '$1 beats per minute')
      .replace(/نبضة\s*\/\s*دقيقة/g, 'beats per minute');
  } else {
    text = text
      .replace(/(\d+(?:[.,]\d+)?)\s*(?:°\s*[Cc]|℃|\bC\b)/g, '$1 درجة مئوية')
      .replace(/(\d+(?:[.,]\d+)?)\s*%/g, '$1 بالمئة')
      .replace(/(\d+(?:[.,]\d+)?)\s*\b(?:bpm|BPM)\b/g, '$1 نبضة في الدقيقة')
      .replace(/نبضة\s*\/\s*دقيقة/g, 'نبضة في الدقيقة')
      .replace(/(\d+)\.(\d+)/g, '$1 فاصلة $2');
  }

  text = text
    .replace(/[•—–]/g, '، ')
    .replace(/[\r\n]+/g, '. ')
    .replace(/([.!?؟،؛]){2,}/g, '$1 ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s،؛:.-]+|[\s،؛:-]+$/g, '')
    .trim();

  return text;
}

export function splitSpeechChunks(cleanText, maxChunkChars = 220) {
  const text = String(cleanText ?? '').trim();
  if (!text) return [];
  if (text.length <= maxChunkChars) return [text];

  const sentences = text
    .split(/(?<=[.!?؟؛])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const chunks = [];
  let current = '';

  const pushOversized = (part) => {
    let remaining = part;
    while (remaining.length > maxChunkChars) {
      const slice = remaining.slice(0, maxChunkChars);
      let cut = Math.max(slice.lastIndexOf('، '), slice.lastIndexOf(', '), slice.lastIndexOf(' '));
      if (cut < Math.floor(maxChunkChars * 0.4)) cut = maxChunkChars;
      chunks.push(remaining.slice(0, cut).trim());
      remaining = remaining.slice(cut).replace(/^[\s،,]+/, '').trim();
    }
    if (remaining) chunks.push(remaining);
  };

  for (const sentence of sentences) {
    if (sentence.length > maxChunkChars) {
      if (current) {
        chunks.push(current);
        current = '';
      }
      pushOversized(sentence);
      continue;
    }
    if (!current) {
      current = sentence;
    } else if (current.length + 1 + sentence.length <= maxChunkChars) {
      current = `${current} ${sentence}`;
    } else {
      chunks.push(current);
      current = sentence;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}
