/**
 * Speech-friendly text normalization for Arabic/English TTS.
 * Mirrors backend SpeechTextFormatter.cs:
 * - Strips Markdown syntax, tables, raw URLs, code blocks, and stray symbols.
 * - Normalizes medical abbreviations (SpO2, HR, BPM, ECG, °C, %) and Arabic-Indic numerals.
 * - Preserves significant decimal zeros (e.g. 36.05 -> "36 فاصلة صفر 5", 36.0 -> "36 فاصلة 0").
 * - Splits long replies cleanly at sentence/clause boundaries without losing words.
 */

const ARABIC_CHAR_RE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;
const LATIN_CHAR_RE = /[A-Za-z]/;

const ARABIC_INDIC_MAP = {
  '٠': '0', '١': '1', '٢': '2', '٣': '3', '٤': '4',
  '٥': '5', '٦': '6', '٧': '7', '٨': '8', '٩': '9',
  '۰': '0', '۱': '1', '۲': '2', '۳': '3', '۴': '4',
  '۵': '5', '۶': '6', '۷': '7', '۸': '8', '۹': '9',
  '٫': '.', '٪': '%', '₂': '2',
};

function normalizeNumeralsAndSeparators(str) {
  return str.replace(/[٠-٩۰-۹٫٪₂]/g, (ch) => ARABIC_INDIC_MAP[ch] ?? ch);
}

function formatArabicDecimalForSpeech(whole, frac) {
  if (frac.length > 1 && frac[0] === '0') {
    let z = 0;
    while (z < frac.length && frac[z] === '0') z += 1;
    const zerosPart = Array(z).fill('صفر').join(' ');
    const tail = frac.slice(z);
    return tail.length > 0 ? `${whole} فاصلة ${zerosPart} ${tail}` : `${whole} فاصلة ${zerosPart}`;
  }
  return `${whole} فاصلة ${frac}`;
}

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

  text = normalizeNumeralsAndSeparators(text);

  if (isEnglish) {
    text = text
      .replace(/\b(?:SpO2|O2)\b/gi, 'oxygen saturation')
      .replace(/\bHR\b/gi, 'heart rate')
      .replace(/\bECG\b/gi, 'electrocardiogram')
      .replace(/\bMLX90614\b/gi, 'temperature sensor')
      .replace(/\bMAX30100\b/gi, 'pulse oximeter sensor')
      .replace(/(\d+(?:[.,]\d+)?)\s*(?:°\s*[Cc]|℃|م°|\bC\b)/g, '$1 degrees Celsius')
      .replace(/(\d+(?:[.,]\d+)?)\s*(?:°\s*[Ff]|℉)/g, '$1 degrees Fahrenheit')
      .replace(/(\d+(?:[.,]\d+)?)\s*%/g, '$1 percent')
      .replace(/(\d+(?:[.,]\d+)?)\s*\b(?:bpm|BPM)\b/g, '$1 beats per minute')
      .replace(/\b(?:bpm|BPM)\b/g, 'beats per minute')
      .replace(/نبضة\s*\/\s*(?:دقيقة|د)(?=\s|$|[.،,؛!?؟])/g, 'beats per minute')
      .replace(/(?<!\d)(\d+(?:\.\d+)?)\s*[-–—]\s*(\d+(?:\.\d+)?)(?!\d)/g, '$1 to $2');
  } else {
    text = text
      .replace(/\b(?:SpO2|O2)\b/gi, 'نسبة الأكسجين')
      .replace(/\bHR\b/gi, 'معدل النبض')
      .replace(/\bECG\b/gi, 'تخطيط القلب')
      .replace(/\bMLX90614\b/gi, 'حساس الحرارة')
      .replace(/\bMAX30100\b/gi, 'حساس النبض والأكسجين')
      .replace(/(?<!\d)(\d+(?:\.\d+)?)\s*[-–—]\s*(\d+(?:\.\d+)?)(?!\d)/g, 'من $1 إلى $2')
      .replace(/(\d+(?:[.,]\d+)?)\s*(?:°\s*[Cc]|℃|م°|\bC\b)/g, '$1 درجة مئوية')
      .replace(/(\d+(?:[.,]\d+)?)\s*(?:°\s*[Ff]|℉)/g, '$1 درجة فهرنهايت')
      .replace(/(\d+(?:[.,]\d+)?)\s*%/g, '$1 بالمئة')
      .replace(/(\d+(?:[.,]\d+)?)\s*\b(?:bpm|BPM)\b/g, '$1 نبضة في الدقيقة')
      .replace(/\b(?:bpm|BPM)\b/g, 'نبضة في الدقيقة')
      .replace(/نبضة\s*\/\s*(?:دقيقة|د)(?=\s|$|[.،,؛!?؟])/g, 'نبضة في الدقيقة')
      .replace(/(?<!\d)(\d+)\.(\d+)(?!\d)/g, (_m, whole, frac) => formatArabicDecimalForSpeech(whole, frac));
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
