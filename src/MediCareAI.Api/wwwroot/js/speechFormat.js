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
  '٫': '.', '٬': ',', '٪': '%', '₂': '2', '−': '-',
};

function normalizeNumeralsAndSeparators(str) {
  return str.replace(/[٠-٩۰-۹٫٬٪₂−]/g, (ch) => ARABIC_INDIC_MAP[ch] ?? ch);
}

function normalizeCommaDecimalsAndThousands(str) {
  let out = str
    .replace(/(?<!\d)\d{1,3}(?:,\d{3}){2,}(?!\d)/g, (m) => m.replace(/,/g, ''))
    .replace(/(?<!\d)\d{1,3}(?:,\d{3})+(?=\.\d)/g, (m) => m.replace(/,/g, ''));

  out = out.replace(
    /(?<!\d)(?<!\d\.)(\d+),(\d+)(?!\d|\.\d)(\s*(?:°\s*[CcFf]|℃|℉|م°|%|درجة))?/g,
    (_m, whole, frac, unitSuffix = '') => {
      const isThousands =
        whole.length >= 1 &&
        whole.length <= 3 &&
        whole[0] !== '0' &&
        frac.length === 3 &&
        !unitSuffix;
      return isThousands ? `${whole}${frac}` : `${whole}.${frac}${unitSuffix}`;
    },
  );
  return out;
}

function formatArabicDecimalForSpeech(whole, frac) {
  if (frac.length >= 4) {
    const digits = Array.from(frac, (ch) => (ch === '0' ? 'صفر' : ch));
    return `${whole} فاصلة ${digits.join(' ')}`;
  }
  if (frac.length > 1 && frac[0] === '0') {
    let z = 0;
    while (z < frac.length && frac[z] === '0') z += 1;
    const zerosPart = Array(z).fill('صفر').join(' ');
    const tail = frac.slice(z);
    return tail.length > 0 ? `${whole} فاصلة ${zerosPart} ${tail}` : `${whole} فاصلة ${zerosPart}`;
  }
  return `${whole} فاصلة ${frac}`;
}

function formatArabicTimeForSpeech(hourStr, minStr) {
  const h = Number.parseInt(hourStr, 10);
  const m = Number.parseInt(minStr, 10);
  if (h < 0 || h > 23 || m < 0 || m > 59) return `${hourStr}:${minStr}`;
  return m === 0 ? `${h} تمامًا` : `${h} و${m} دقيقة`;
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
  text = normalizeCommaDecimalsAndThousands(text);

  if (isEnglish) {
    text = text
      .replace(/(?<![A-Za-z0-9])SpO2(?![A-Za-z0-9])/gi, 'oxygen saturation')
      .replace(/(?<![A-Za-z0-9])O2(?![A-Za-z0-9])/gi, 'oxygen')
      .replace(/(?<![A-Za-z0-9])HR(?![A-Za-z0-9])/gi, 'heart rate')
      .replace(/(?<![A-Za-z0-9])ECG(?![A-Za-z0-9])/gi, 'electrocardiogram')
      .replace(/(?<![A-Za-z0-9])MLX90614(?![A-Za-z0-9])/gi, 'temperature sensor')
      .replace(/(?<![A-Za-z0-9])MAX30100(?![A-Za-z0-9])/gi, 'pulse oximeter sensor')
      .replace(/(?<![\dA-Za-z.,])(\d+)\s*\/\s*(\d+)\s*(?:(?<![A-Za-z0-9])mmHg(?![A-Za-z0-9])|ملم\s*زئبق)/gi, '$1 over $2 millimeters of mercury')
      .replace(/(?<![\dA-Za-z.,])(?<!\d-)(-?\d+(?:\.\d+)?)\s*[-–—]\s*(-?\d+(?:\.\d+)?)(?![\dA-Za-z.]|[-–—]\d)/g, '$1 to $2')
      .replace(/(?<![\dA-Za-z.,])(?<!\d-)-(\d+(?:\.\d+)?)/g, 'minus $1')
      .replace(/(\d+(?:\.\d+)?)\s*(?:°\s*[Cc]|℃|م°|(?<![A-Za-z])C(?![A-Za-z0-9]))/g, '$1 degrees Celsius')
      .replace(/(\d+(?:\.\d+)?)\s*(?:°\s*[Ff]|℉)/g, '$1 degrees Fahrenheit')
      .replace(/(\d+(?:\.\d+)?)\s*%/g, '$1 percent')
      .replace(/(\d+(?:\.\d+)?)\s*(?<![A-Za-z0-9])(?:bpm|BPM)(?![A-Za-z0-9])/g, '$1 beats per minute')
      .replace(/(?<![A-Za-z0-9])(?:bpm|BPM)(?![A-Za-z0-9])/g, 'beats per minute')
      .replace(/نبضة\s*\/\s*(?:دقيقة|د)(?=\s|$|[.،,؛!?؟])/g, 'beats per minute')
      .replace(/(?<![A-Za-z0-9])BMI(?![A-Za-z0-9])/gi, 'body mass index')
      .replace(/(\d+(?:\.\d+)?)\s*(?<![A-Za-z0-9])kg\/m(?:\^?2|²)(?![A-Za-z0-9])/gi, '$1 kilograms per square meter')
      .replace(/(\d+(?:\.\d+)?)\s*(?<![A-Za-z0-9])kg(?![A-Za-z0-9])/gi, '$1 kilograms')
      .replace(/(\d+(?:\.\d+)?)\s*(?<![A-Za-z0-9])kcal(?![A-Za-z0-9])/gi, '$1 kilocalories')
      .replace(/(\d+(?:\.\d+)?)\s*(?:(?<![A-Za-z0-9])mmHg(?![A-Za-z0-9])|ملم\s*زئبق)/gi, '$1 millimeters of mercury')
      .replace(/(\d+(?:\.\d+)?)\s*(?:(?<![A-Za-z0-9])cm(?![A-Za-z0-9])|سم(?=\s|$|[.،,؛!?؟]))/gi, '$1 centimeters');
  } else {
    text = text
      .replace(/(?<![A-Za-z0-9])SpO2(?![A-Za-z0-9])/gi, 'تشبع الأكسجين')
      .replace(/(?<![A-Za-z0-9])O2(?![A-Za-z0-9])/gi, 'الأكسجين')
      .replace(/(?<![A-Za-z0-9])HR(?![A-Za-z0-9])/gi, 'معدل النبض')
      .replace(/(?<![A-Za-z0-9])ECG(?![A-Za-z0-9])/gi, 'تخطيط القلب')
      .replace(/(?<![A-Za-z0-9])BMI(?![A-Za-z0-9])/gi, 'مؤشر كتلة الجسم')
      .replace(/(?<![A-Za-z0-9])MLX90614(?![A-Za-z0-9])/gi, 'حساس الحرارة')
      .replace(/(?<![A-Za-z0-9])MAX30100(?![A-Za-z0-9])/gi, 'حساس النبض والأكسجين')
      .replace(/(?<![\dA-Za-z.,])(\d+)\s*\/\s*(\d+)\s*(?:(?<![A-Za-z0-9])mmHg(?![A-Za-z0-9])|ملم\s*زئبق)/gi, '$1 على $2 مليمتر زئبق')
      .replace(/(?<!\d)([01]?\d|2[0-3]):([0-5]\d)(?!\d)/g, (_m, h, mi) => formatArabicTimeForSpeech(h, mi))
      .replace(/(?<![\dA-Za-z.,])(?<!\d-)(-?\d+(?:\.\d+)?)\s*[-–—]\s*(-?\d+(?:\.\d+)?)(?![\dA-Za-z.]|[-–—]\d)/g, 'من $1 إلى $2')
      .replace(/(?<![\dA-Za-z.,])(?<!\d-)-(\d+(?:\.\d+)?)/g, 'سالب $1')
      .replace(/(\d+(?:\.\d+)?)\s*(?:°\s*[Cc]|℃|م°|(?<![A-Za-z])C(?![A-Za-z0-9]))/g, '$1 درجة مئوية')
      .replace(/(\d+(?:\.\d+)?)\s*(?:°\s*[Ff]|℉)/g, '$1 درجة فهرنهايت')
      .replace(/(\d+(?:\.\d+)?)\s*%/g, '$1 بالمئة')
      .replace(/(\d+(?:\.\d+)?)\s*(?<![A-Za-z0-9])(?:bpm|BPM)(?![A-Za-z0-9])/g, '$1 نبضة في الدقيقة')
      .replace(/(?<![A-Za-z0-9])(?:bpm|BPM)(?![A-Za-z0-9])/g, 'نبضة في الدقيقة')
      .replace(/نبضة\s*\/\s*(?:دقيقة|د)(?=\s|$|[.،,؛!?؟])/g, 'نبضة في الدقيقة')
      .replace(/(\d+(?:\.\d+)?)\s*(?<![A-Za-z0-9])kg\/m(?:\^?2|²)(?![A-Za-z0-9])/gi, '$1 كيلوغرام لكل متر مربع')
      .replace(/(\d+(?:\.\d+)?)\s*(?:(?<![A-Za-z0-9])kg(?![A-Za-z0-9])|كجم|كغ)/gi, '$1 كيلوغرام')
      .replace(/(\d+(?:\.\d+)?)\s*(?<![A-Za-z0-9])kcal(?![A-Za-z0-9])/gi, '$1 سعرة حرارية')
      .replace(/(\d+(?:\.\d+)?)\s*(?:(?<![A-Za-z0-9])mmHg(?![A-Za-z0-9])|ملم\s*زئبق)/gi, '$1 مليمتر زئبق')
      .replace(/(\d+(?:\.\d+)?)\s*(?:(?<![A-Za-z0-9])cm(?![A-Za-z0-9])|سم(?=\s|$|[.،,؛!?؟]))/gi, '$1 سنتيمتر')
      .replace(/(\d+(?:\.\d+)?)\s*(?<![A-Za-z0-9/])m(?![A-Za-z0-9/²^])/g, '$1 متر')
      .replace(/(?<![A-Za-z0-9])(\d+)\.(\d+)(?![A-Za-z0-9])/g, (_m, whole, frac) => formatArabicDecimalForSpeech(whole, frac));
  }

  text = text
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B-\u200F\u202A-\u202E\uFEFF]/g, '')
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
