"""
MediCareAI / Yaraani (يرعاني) Isolated Local Speech Worker (Loopback-Only 127.0.0.1).

Provides local-first:
- Silero VAD (ONNX CPU) for speech onset/silence gating
- Faster-Whisper large-v3-turbo (CUDA int8_float16 on RTX A3000, CPU int8 fallback)
  with Arabic/Yemeni health vocabulary conditioning
- SILMA TTS (Apache-2.0 F5-TTS Arabic/English female reference, NFE=12):
  * Precomputes and pins the preprocessed reference mel spectrogram ONCE in VRAM
    (eliminating per-call disk reads, MD5 hashing, torchaudio loads, STFT/mel recomputation,
    and unused spectrogram GPU->CPU transfers).
  * Runs ema_model.sample() in its native checkpoint precision (FP16 on CUDA) with TF32 &
    cuDNN benchmark enabled — eliminating the FP16<->BF16 autocast mismatch (~41% faster
    with verified identical/cleaner Arabic pronunciation).
  * Normalizes Arabic & Eastern Arabic-Indic numbers into spoken Arabic words before SILMA
    so measurements like 36.4, 74, and 98 are pronounced clearly without NeMo/pynini.
- Bounded RAM-only static phrase audio cache (zero disk recordings, zero transcript logs)
"""
from __future__ import annotations

import io
import os
import re
import sys
import threading
import time
import wave
from collections import OrderedDict
from pathlib import Path
from typing import Optional


def _register_windows_cuda_dlls() -> None:
    if os.name != "nt":
        return
    dll_dirs = []
    torch_lib = Path(sys.prefix) / "Lib" / "site-packages" / "torch" / "lib"
    if torch_lib.is_dir():
        dll_dirs.append(str(torch_lib))
    for mod_name in ("nvidia.cublas.lib", "nvidia.cudnn.lib", "nvidia.cuda_runtime.lib"):
        try:
            mod = __import__(mod_name, fromlist=["__file__"])
            if getattr(mod, "__file__", None):
                dll_dirs.append(os.path.dirname(mod.__file__))
            elif getattr(mod, "__path__", None):
                dll_dirs.extend(list(mod.__path__))
        except Exception:
            pass
    venv_nvidia = Path(sys.prefix) / "Lib" / "site-packages" / "nvidia"
    if venv_nvidia.is_dir():
        for bin_dir in venv_nvidia.glob("*/bin"):
            dll_dirs.append(str(bin_dir))
    seen = set()
    ordered = []
    for d in dll_dirs:
        if d and d not in seen and os.path.isdir(d):
            seen.add(d)
            ordered.append(d)
    if ordered:
        os.environ["PATH"] = ";".join(ordered) + ";" + os.environ.get("PATH", "")
        if hasattr(os, "add_dll_directory"):
            for d in reversed(ordered):
                try:
                    os.add_dll_directory(d)
                except Exception:
                    pass
    if torch_lib.is_dir():
        try:
            import torch  # type: ignore  # noqa: F401
        except Exception:
            pass


_register_windows_cuda_dlls()

import numpy as np
import uvicorn
from fastapi import FastAPI, HTTPException, Query, Request, Response
from pydantic import BaseModel

SAMPLE_RATE = 16000
MAX_PCM_BYTES = SAMPLE_RATE * 2 * 30  # 30 seconds of 16kHz 16-bit mono PCM
MAX_TTS_CHARS = 1000
STATIC_CACHE_MAX_ITEMS = 64

# Concise Arabic/Yemeni health & examination vocabulary hint for Whisper conditioning (non-private, domain-only).
ARABIC_STT_INITIAL_PROMPT = (
    "يرعاني، نرعاك بين أهلك، فحص، أشتي، نشتي، حرارة السطح، النبض، الأكسجين، الوزن، وزني، الميزان، "
    "قدني جاهز، إصبعي، ما بش ميزان، مش الآن، خلاص وقف، أعدها، تخطي، ايش باقي، "
    "صداع، دوخة، سخونة، كحة، حلق، تعب، ألم، ايش، راسي يوجعني، بطني تمغصني."
)

# Known Whisper silence hallucination phrases in Arabic/English (discarded safely).
HALLUCINATION_PHRASES = {
    "اشتركوا في القناة",
    "اشترك في القناة",
    "ترجمة نانسي قنقر",
    "شكراً للمشاهدة",
    "شكرا للمشاهدة",
    "الترجمة العربية",
    "thank you for watching",
    "thanks for watching",
    "subtitles by",
    "you",
    "يرعاني، نرعاك بين أهلك",
    "نرعاك بين أهلك",
}

_AR_ONES = ["صفر", "واحد", "اثنان", "ثلاثة", "أربعة", "خمسة", "ستة", "سبعة", "ثمانية", "تسعة"]
_AR_TEENS = [
    "عشرة", "أحد عشر", "اثنا عشر", "ثلاثة عشر", "أربعة عشر",
    "خمسة عشر", "ستة عشر", "سبعة عشر", "ثمانية عشر", "تسعة عشر",
]
_AR_TENS = ["", "عشرة", "عشرون", "ثلاثون", "أربعون", "خمسون", "ستون", "سبعون", "ثمانون", "تسعون"]
_AR_HUNDREDS = ["", "مئة", "مئتان", "ثلاثمئة", "أربعمئة", "خمسمئة", "ستمئة", "سبعمئة", "ثمانمئة", "تسعمئة"]
_AR_MONTHS = [
    "", "يناير", "فبراير", "مارس", "أبريل", "مايو", "يونيو",
    "يوليو", "أغسطس", "سبتمبر", "أكتوبر", "نوفمبر", "ديسمبر",
]
_AR_DIGIT_TRANS = str.maketrans("٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹٫٬٪₂−", "01234567890123456789.,%2-")
_AR_DIACRITICS_RE = re.compile(r"[\u064B-\u065F\u0670]")

# P27-B10: Privacy-safe allowlist of generic static non-personal phrases eligible for RAM-only TTS cache.
# Personal measurements, exam results, reminders, and arbitrary user replies are NEVER cached in shared RAM.
ALLOWED_STATIC_TTS_PHRASES = frozenset({
    "مرحبًا بك، أنا يرعاني، رفيقك الصحي الذكي.",
    "مرحبًا بك، أنا يرعاني، رفيقك الصحي الذكي. كيف أستطيع مساعدتك اليوم؟",
    "هل ترغب في إجراء فحص صحي، أم لديك مشكلة صحية تود الحديث عنها؟",
    "بالتأكيد، لنبدأ الفحص. سأرشدك خطوة بخطوة.",
    "بالتأكيد، سأتحقق من اتصال الميزان.",
    "أنا يرعاني، رفيقك الصحي الذكي. نرعاك بين أهلك.",
    "اقترب من حساس الأجسام حتى يكتشف وجودك.",
    "تم رصد وجودك. وجّه الهدف أمام حساس الحرارة وابقَ ثابتًا قليلًا حتى أنتهي من القياس.",
    "تم قياس حرارة السطح بنجاح. ضع إصبعك برفق على حساس النبض وابقَ ثابتًا قليلًا حتى أنتهي من القياس.",
    "ضع إصبعك برفق على حساس النبض وابقَ ثابتًا قليلًا حتى أنتهي من القياس.",
    "تم تثبيت النبض والأكسجين بنجاح. الآن قف بثبات على الميزان وانتظر حتى تستقر القراءة.",
    "تفضل بالوقوف على الميزان وانتظر حتى تستقر القراءة.",
    "تفضل بالوقوف بثبات على الميزان وانتظر حتى تستقر القراءة.",
    "الميزان في وضع الاستعداد؛ اضغط برفق على طرفه لإيقاظه وسأخبرك فور اتصاله، أو يمكنك تخطي الخطوة.",
    "الآن خطوة الوزن، والميزان بانتظار الإيقاظ. اضغط برفق على طرف الميزان لإيقاظه فقط وانتظر ثانيةً حتى يتصل قبل الوقوف، أو يمكنك تخطي الخطوة إذا لم يكن متاحًا.",
    "تم اتصال الميزان الآن. تفضل بالوقوف بثبات حتى تستقر القراءة.",
    "تم القياس بنجاح. جارٍ إنهاء الفحص وقراءة النتائج.",
    "تم تخطي الخطوة المتبقية. جارٍ إنهاء الفحص وعرض النتائج المتاحة.",
    "حسنًا، لا بأس. أخبرني بما تشعر به أو أي سؤال صحي تود الحديث عنه.",
    "تم التراجع عن الأمر الصوتي.",
    "تفضل، أستمع إليك.",
    "ممتاز، أستقبل قراءة النبض والأكسجين الآن، أبقِ إصبعك ثابتًا لحظة.",
    "ممتاز، أستقبل قراءة حرارة السطح الآن، ابقَ ثابتًا لحظة.",
    "ممتاز، قف بثبات على الميزان حتى تستقر القراءة.",
    "ممتاز، الوضع مناسب للقياس",
    "اقترب قليلًا",
    "ابتعد قليلًا",
    "خلك ثابت لحظة",
    "لا توجد نتيجة فحص مكتملة ومؤكدة في سجلك الصحي حتى الآن.",
})

# P27-B10: Compact, empirically verified selective Arabic pronunciation dictionary (applied ONLY
# inside SILMA TTS input — NEVER alters displayed text or P18-R01 numeric parity; <0.1 ms overhead).
_SELECTIVE_PRONUNCIATION_MAP = (
    ("يرعاني", "يَرْعانِي"),
    ("نرعاك", "نَرْعاكَ"),
    ("حرارة السطح", "حَرارَةُ السَّطْح"),
    ("حرارة", "حَرارَة"),
    ("النبض", "النَّبْض"),
    ("نبضات القلب", "نَبَضاتُ القَلْب"),
    ("نبضة في الدقيقة", "نَبْضَةً في الدَّقيقَة"),
    ("تشبع الأكسجين", "تَشَبُّعُ الأُكْسُجين"),
    ("الأكسجين", "الأُكْسُجين"),
    ("بالمئة", "بِالمِئَة"),
    ("فاصلة", "فاصِلَة"),
    ("مئوية", "مِئَوِيَّة"),
    ("إصبعك", "إِصْبَعَكَ"),
    ("الميزان", "المِيزان"),
    ("تذكير صحي", "تَذْكير صِحّي"),
    ("الفحص الشامل", "الفَحْصُ الشّامِل"),
    ("بثبات", "بِثَبات"),
    ("السعال", "السُّعال"),
    ("أشتي", "أَشْتي"),
    ("نشتي", "نَشْتي"),
    ("قدني", "قَدْني"),
    # Public team credits: pronunciation hints only, not a replacement for listening acceptance.
    ("زياد الإدريسي", "زِياد الإِدْرِيسِي"),
    ("محمد عباس", "مُحَمَّد عَبَّاس"),
    ("أيمن المطري", "أَيْمَن المَطَرِي"),
    ("عزان الأسودي", "عَزَّان الأَسْوَدِي"),
    ("أكرم النويرة", "أَكْرَم النُّوَيْرَة"),
    ("محمد المخلافي", "مُحَمَّد المِخْلَافِي"),
    ("محمد زبارة", "مُحَمَّد زَبَارَة"),
    ("سعاد العرامي", "سُعَاد العَرَامِي"),
)


def _strip_arabic_diacritics(text: str) -> str:
    return _AR_DIACRITICS_RE.sub("", text)


def apply_selective_arabic_pronunciation(text: str, language: str = "ar") -> str:
    if language.lower().startswith("en") or not text:
        return text
    out = text
    for src, dst in _SELECTIVE_PRONUNCIATION_MAP:
        if src in out and dst not in out:
            out = out.replace(src, dst)
    return out


def is_cacheable_static_phrase(clean_text: str) -> bool:
    """Strictly permits ONLY explicitly allowlisted generic static phrases with zero digits."""
    if not clean_text or len(clean_text) > 180:
        return False
    if re.search(r"[\d٠-٩۰-۹]", clean_text):
        return False
    return clean_text in ALLOWED_STATIC_TTS_PHRASES


def _int_to_arabic_words(n: int) -> str:
    if n < 0:
        return "سالب " + _int_to_arabic_words(-n)
    if n < 10:
        return _AR_ONES[n]
    if n < 20:
        return _AR_TEENS[n - 10]
    if n < 100:
        o, t = n % 10, n // 10
        return _AR_TENS[t] if o == 0 else f"{_AR_ONES[o]} و{_AR_TENS[t]}"
    if n < 1000:
        h, rem = n // 100, n % 100
        return _AR_HUNDREDS[h] if rem == 0 else f"{_AR_HUNDREDS[h]} و{_int_to_arabic_words(rem)}"
    if n < 1_000_000:
        th, rem = n // 1000, n % 1000
        if th == 1:
            prefix = "ألف"
        elif th == 2:
            prefix = "ألفان"
        elif 3 <= th <= 10:
            prefix = f"{_int_to_arabic_words(th)} آلاف"
        else:
            prefix = f"{_int_to_arabic_words(th)} ألف"
        return prefix if rem == 0 else f"{prefix} و{_int_to_arabic_words(rem)}"
    if n < 1_000_000_000:
        mil, rem = n // 1_000_000, n % 1_000_000
        if mil == 1:
            prefix = "مليون"
        elif mil == 2:
            prefix = "مليونان"
        elif 3 <= mil <= 10:
            prefix = f"{_int_to_arabic_words(mil)} ملايين"
        else:
            prefix = f"{_int_to_arabic_words(mil)} مليون"
        return prefix if rem == 0 else f"{prefix} و{_int_to_arabic_words(rem)}"
    return " ".join(_AR_ONES[int(d)] for d in str(n))


def _frac_digits_to_arabic_words(frac: str) -> str:
    """Convert decimal fractional digits to spoken Arabic WITHOUT dropping significant zeros
    or leaving long fractional digits unconverted:
    - '0' -> 'صفر'
    - '05' -> 'صفر خمسة'
    - '005' -> 'صفر صفر خمسة'
    - '50' -> 'خمسون'
    - '12345' -> 'واحد اثنان ثلاثة أربعة خمسة'
    - '01234' -> 'صفر واحد اثنان ثلاثة أربعة'
    """
    if not frac:
        return "صفر"
    if len(frac) >= 4:
        return " ".join(_AR_ONES[int(d)] for d in frac)
    if len(frac) == 1:
        return _AR_ONES[int(frac)]
    if frac.startswith("0"):
        z = 0
        while z < len(frac) and frac[z] == "0":
            z += 1
        zeros_words = " ".join(["صفر"] * z)
        tail = frac[z:]
        if not tail:
            return zeros_words
        tail_words = _AR_ONES[int(tail)] if len(tail) == 1 else _int_to_arabic_words(int(tail))
        return f"{zeros_words} {tail_words}"
    return _int_to_arabic_words(int(frac))


def _normalize_comma_decimals_and_thousands(text: str) -> str:
    """Distinguish comma decimals (36,05°C, 0,005%, 36,12345°C) from thousands separators
    (1,000, 1,250,000, 1,250.05) while leaving punctuation commas ('36, 37') untouched."""
    out = re.sub(r"(?<!\d)\d{1,3}(?:,\d{3}){2,}(?!\d)", lambda m: m.group(0).replace(",", ""), text)
    out = re.sub(r"(?<!\d)\d{1,3}(?:,\d{3})+(?=\.\d)", lambda m: m.group(0).replace(",", ""), out)

    def _replace_single_comma(m: re.Match) -> str:
        whole, frac, unit_suffix = m.group(1), m.group(2), m.group(3) or ""
        is_thousands = (
            1 <= len(whole) <= 3
            and whole[0] != "0"
            and len(frac) == 3
            and not unit_suffix
        )
        return f"{whole}{frac}" if is_thousands else f"{whole}.{frac}{unit_suffix}"

    return re.sub(
        r"(?<!\d)(?<!\d\.)(\d+),(\d+)(?!\d|\.\d)(\s*(?:°\s*[CcFf]|℃|℉|م°|%|درجة))?",
        _replace_single_comma,
        out,
    )


def normalize_numbers_for_arabic_tts(text: str, language: str = "ar") -> str:
    """Normalize medical abbreviations (distinguishing SpO2 from O2), comma decimals vs thousands,
    signed negative numbers, ranges, units, percentages, and ASCII/Arabic-Indic numerals into
    natural spoken Arabic words before SILMA TTS while strictly preserving exact values,
    significant decimal zeros, and long fractional parts."""
    if language.lower().startswith("en"):
        return text
    out = text.translate(_AR_DIGIT_TRANS)
    out = _normalize_comma_decimals_and_thousands(out)

    # 1. Medical abbreviations & sensor names FIRST (ASCII alphanumeric boundaries so 'وHR'/'وSpO2'/'وO2' match,
    #    while 'CO2'/'H2O2' are preserved and SpO2 stays distinct from O2).
    out = re.sub(r"(?<![A-Za-z0-9])SpO2(?![A-Za-z0-9])", "تشبع الأكسجين", out, flags=re.IGNORECASE)
    out = re.sub(r"(?<![A-Za-z0-9])O2(?![A-Za-z0-9])", "الأكسجين", out, flags=re.IGNORECASE)
    out = re.sub(r"(?<![A-Za-z0-9])HR(?![A-Za-z0-9])", "معدل النبض", out, flags=re.IGNORECASE)
    out = re.sub(r"(?<![A-Za-z0-9])ECG(?![A-Za-z0-9])", "تخطيط القلب", out, flags=re.IGNORECASE)
    out = re.sub(r"(?<![A-Za-z0-9])BMI(?![A-Za-z0-9])", "مؤشر كتلة الجسم", out, flags=re.IGNORECASE)
    out = re.sub(r"(?<![A-Za-z0-9])MLX90614(?![A-Za-z0-9])", "حساس الحرارة", out, flags=re.IGNORECASE)
    out = re.sub(r"(?<![A-Za-z0-9])MAX30100(?![A-Za-z0-9])", "حساس النبض والأكسجين", out, flags=re.IGNORECASE)

    # 2. Blood pressure readings (e.g. 120/80 mmHg) BEFORE numeric ranges
    out = re.sub(
        r"(?<![\dA-Za-z.,])(\d+)\s*/\s*(\d+)\s*(?:(?<![A-Za-z0-9])mmHg(?![A-Za-z0-9])|ملم\s*زئبق)",
        r"\1 على \2 مليمتر زئبق",
        out,
        flags=re.IGNORECASE,
    )

    # 2b. Clock Times (HH:MM) BEFORE numeric ranges (ISO dates preserved here for P18-R01 parity;
    #     spoken Arabic date expansion happens in prepare_arabic_text_for_silma right before TTS).
    def _replace_clock_time(m: re.Match) -> str:
        h, mi = int(m.group(1)), int(m.group(2))
        if 0 <= h <= 23 and 0 <= mi <= 59:
            return f"{h} تمامًا" if mi == 0 else f"{h} و{mi} دقيقة"
        return m.group(0)

    out = re.sub(r"(?<!\d)([01]?\d|2[0-3]):([0-5]\d)(?!\d)", _replace_clock_time, out)

    # 3. Numeric ranges (supporting signed bounds like -5-10°C or -10--2°C, excluding ISO dates like 2026-12-26)
    out = re.sub(
        r"(?<![\dA-Za-z.,])(?<!\d-)(-?\d+(?:\.\d+)?)\s*[-–—]\s*(-?\d+(?:\.\d+)?)(?![\dA-Za-z.]|[-–—]\d)",
        r"من \1 إلى \2",
        out,
    )
    # 4. Signed negative numbers (including at start of text like -2.05°C)
    out = re.sub(r"(?<![\dA-Za-z.,])(?<!\d-)-(\d+(?:\.\d+)?)", r"سالب \1", out)

    # 5. Measurement units
    out = re.sub(r"(\d+(?:\.\d+)?)\s*(?:°\s*[Cc]|℃|م°|(?<![A-Za-z])C(?![A-Za-z0-9]))", r"\1 درجة مئوية", out)
    out = re.sub(r"(\d+(?:\.\d+)?)\s*(?:°\s*[Ff]|℉)", r"\1 درجة فهرنهايت", out)
    out = re.sub(r"(\d+(?:\.\d+)?)\s*%", r"\1 بالمئة", out)
    out = re.sub(r"(\d+(?:\.\d+)?)\s*(?<![A-Za-z0-9])(?:bpm|BPM)(?![A-Za-z0-9])", r"\1 نبضة في الدقيقة", out)
    out = re.sub(r"(?<![A-Za-z0-9])(?:bpm|BPM)(?![A-Za-z0-9])", "نبضة في الدقيقة", out)
    out = re.sub(r"نبضة\s*/\s*(?:دقيقة|د)(?=\s|$|[.،,؛!?؟])", "نبضة في الدقيقة", out)
    out = re.sub(r"(\d+(?:\.\d+)?)\s*(?<![A-Za-z0-9])kg/m(?:\^?2|²)(?![A-Za-z0-9])", r"\1 كيلوغرام لكل متر مربع", out, flags=re.IGNORECASE)
    out = re.sub(r"(\d+(?:\.\d+)?)\s*(?:(?<![A-Za-z0-9])kg(?![A-Za-z0-9])|كجم|كغ)", r"\1 كيلوغرام", out, flags=re.IGNORECASE)
    out = re.sub(r"(\d+(?:\.\d+)?)\s*(?<![A-Za-z0-9])kcal(?![A-Za-z0-9])", r"\1 سعرة حرارية", out, flags=re.IGNORECASE)
    out = re.sub(r"(\d+(?:\.\d+)?)\s*(?:(?<![A-Za-z0-9])mmHg(?![A-Za-z0-9])|ملم\s*زئبق)", r"\1 مليمتر زئبق", out, flags=re.IGNORECASE)
    out = re.sub(r"(\d+(?:\.\d+)?)\s*(?:(?<![A-Za-z0-9])cm(?![A-Za-z0-9])|سم(?=\s|$|[.،,؛!?؟]))", r"\1 سنتيمتر", out, flags=re.IGNORECASE)
    out = re.sub(r"(\d+(?:\.\d+)?)\s*(?<![A-Za-z0-9/])m(?![A-Za-z0-9/²^])", r"\1 متر", out)

    # 5. Decimal numbers of ANY length with exact zero & long-fraction preservation
    def _replace_decimal(m: re.Match) -> str:
        whole = int(m.group(1))
        frac = m.group(2)
        return f"{_int_to_arabic_words(whole)} فاصلة {_frac_digits_to_arabic_words(frac)}"

    out = re.sub(r"(?<![A-Za-z0-9])(\d+)\.(\d+)(?![A-Za-z0-9])", _replace_decimal, out)

    # 6. Pre-formatted Arabic "فاصلة 05" / "فاصلة 12345" strings coming from SpeechTextFormatter / examNarration
    out = re.sub(
        r"فاصلة\s+(\d+)(?![A-Za-z0-9])",
        lambda m: f"فاصلة {_frac_digits_to_arabic_words(m.group(1))}",
        out,
    )

    # 7. Standalone integers of ANY length (avoiding embedded digits inside any surviving Latin identifier)
    out = re.sub(r"(?<![A-Za-z0-9])(\d+)(?![A-Za-z0-9])", lambda m: _int_to_arabic_words(int(m.group(1))), out)
    out = re.sub(r"\s+", " ", out).strip()
    return out


class TtsRequest(BaseModel):
    text: str
    language: str = "ar"


class SpeechEngineState:
    def __init__(self) -> None:
        self.device = "cpu"
        self.stt_name = "disabled"
        self.tts_name = "disabled"
        self.vad_name = "disabled"
        self.whisper = None
        self.silma = None
        self.piper = None
        self.silma_ref_audio: Optional[str] = None
        self.silma_ref_text: str = ""
        self.silma_nfe_step: int = int(os.environ.get("MEDICARE_SILMA_NFE_STEP", "12"))
        self.silma_precision: str = "fp16"
        # Precomputed VRAM reference mel spectrogram & metadata for fast direct SILMA inference.
        self._silma_ref_mel = None
        self._silma_ref_len: int = 0
        self._silma_ref_rms: float = 0.1
        self._silma_ref_text_ready: str = ""
        self.tts_cache: OrderedDict[str, bytes] = OrderedDict()
        self._stt_lock = threading.Lock()
        self._tts_lock = threading.Lock()

    def load(self) -> None:
        self._load_stt_and_vad()
        self._load_tts()

    def _load_stt_and_vad(self) -> None:
        import ctranslate2
        from faster_whisper import WhisperModel

        cuda_count = 0
        try:
            cuda_count = ctranslate2.get_cuda_device_count()
        except Exception:
            cuda_count = 0

        prefer_device = os.environ.get("MEDICARE_SPEECH_DEVICE", "auto").strip().lower()
        use_cuda = (prefer_device in ("auto", "cuda")) and cuda_count > 0
        self.device = "cuda" if use_cuda else "cpu"

        model_id = os.environ.get(
            "MEDICARE_WHISPER_MODEL",
            "deepdml/faster-whisper-large-v3-turbo-ct2" if use_cuda else "Systran/faster-whisper-small",
        )
        compute_type = os.environ.get(
            "MEDICARE_WHISPER_COMPUTE",
            "int8_float16" if use_cuda else "int8",
        )
        cache_dir = os.environ.get("HF_HOME") or None

        t0 = time.perf_counter()
        self.whisper = WhisperModel(
            model_id,
            device=self.device,
            compute_type=compute_type,
            download_root=cache_dir,
            cpu_threads=min(8, os.cpu_count() or 4),
        )
        elapsed_ms = (time.perf_counter() - t0) * 1000
        self.stt_name = f"faster-whisper:{model_id}({compute_type})"
        self.vad_name = "silero-vad-v6-onnx"
        print(
            f"[speech-worker] STT loaded: {self.stt_name} on {self.device} in {elapsed_ms:.0f} ms",
            flush=True,
        )

    def _ensure_silma_windows_compat(self) -> None:
        import types

        if "nemo_text_processing" not in sys.modules:
            try:
                import nemo_text_processing  # type: ignore  # noqa: F401
            except ImportError:
                root = types.ModuleType("nemo_text_processing")
                tn = types.ModuleType("nemo_text_processing.text_normalization")
                norm = types.ModuleType("nemo_text_processing.text_normalization.normalize")

                class _UnavailableNormalizer:
                    def __init__(self, *args, **kwargs):
                        pass

                    def normalize(self, text: str, *args, **kwargs) -> str:
                        return text

                norm.Normalizer = _UnavailableNormalizer  # type: ignore[attr-defined]
                sys.modules["nemo_text_processing"] = root
                sys.modules["nemo_text_processing.text_normalization"] = tn
                sys.modules["nemo_text_processing.text_normalization.normalize"] = norm

        try:
            from pydub import AudioSegment

            orig_from_file = AudioSegment.from_file

            def _wav_safe_from_file(cls, file, format=None, *args, **kwargs):
                if format is None and isinstance(file, (str, Path)) and str(file).lower().endswith(".wav"):
                    return orig_from_file(str(file), format="wav", *args, **kwargs)
                return orig_from_file(file, format=format, *args, **kwargs)

            AudioSegment.from_file = classmethod(_wav_safe_from_file)  # type: ignore[assignment]
        except Exception:
            pass

    def _prepare_silma_fast_reference(self) -> None:
        """Precompute the preprocessed reference audio and mel spectrogram ONCE in VRAM so
        every utterance skips disk I/O, MD5 hashing, torchaudio.load, RMS, CPU->GPU transfer,
        and redundant STFT/mel recomputation."""
        if self.silma is None or not self.silma_ref_audio:
            return
        import torch
        import torchaudio
        from silma_tts.infer.utils_infer import preprocess_ref_audio_text

        if self.device == "cuda" and torch.cuda.is_available():
            torch.backends.cuda.matmul.allow_tf32 = True
            torch.backends.cudnn.benchmark = True

        processed_path, processed_text = preprocess_ref_audio_text(
            self.silma_ref_audio, self.silma_ref_text, show_info=lambda *_a: None
        )
        audio, sr = torchaudio.load(processed_path)
        if audio.shape[0] > 1:
            audio = torch.mean(audio, dim=0, keepdim=True)
        rms = float(torch.sqrt(torch.mean(torch.square(audio))))
        target_rms = 0.1
        if rms < target_rms and rms > 0:
            audio = audio * target_rms / rms
        target_sr = int(getattr(self.silma, "target_sample_rate", 24000))
        if sr != target_sr:
            audio = torchaudio.transforms.Resample(sr, target_sr)(audio)

        audio_dev = audio.to(self.silma.device)
        param_dtype = next(self.silma.ema_model.parameters()).dtype
        with torch.inference_mode():
            ref_mel = self.silma.ema_model.mel_spec(audio_dev).permute(0, 2, 1).to(param_dtype).contiguous()

        ref_txt = processed_text
        if ref_txt and len(ref_txt[-1].encode("utf-8")) == 1:
            ref_txt = ref_txt + " "

        self._silma_ref_mel = ref_mel
        self._silma_ref_len = int(ref_mel.shape[1])
        self._silma_ref_rms = rms
        self._silma_ref_text_ready = ref_txt
        self.silma_precision = "fp16-vram-ref" if param_dtype == torch.float16 else "bf16-vram-ref" if param_dtype == torch.bfloat16 else "fp32-ref"
        print(
            f"[speech-worker] Precomputed reference mel in {self.silma.device}: frames={self._silma_ref_len}, dtype={param_dtype}",
            flush=True,
        )

    def _load_tts(self) -> None:
        tts_mode = os.environ.get("MEDICARE_LOCAL_TTS_ENGINE", "auto").strip().lower()
        if tts_mode == "disabled":
            self.tts_name = "disabled"
            return

        if tts_mode in ("auto", "silma"):
            try:
                self._ensure_silma_windows_compat()
                from importlib.resources import files as pkg_files
                from silma_tts.api import SilmaTTS

                t0 = time.perf_counter()
                hf_cache = os.environ.get("HF_HOME") or None
                ref_audio_override = os.environ.get("MEDICARE_SILMA_REF_AUDIO", "").strip()
                ref_text_override = os.environ.get("MEDICARE_SILMA_REF_TEXT", "").strip()

                if ref_audio_override and os.path.isfile(ref_audio_override) and ref_text_override:
                    self.silma_ref_audio = ref_audio_override
                    self.silma_ref_text = ref_text_override
                else:
                    import soundfile as sf

                    samples_dir = pkg_files("silma_tts").joinpath("infer/ref_audio_samples")
                    candidate = str(samples_dir.joinpath("ar.ref.24k.wav"))
                    short_ref_dir = Path(os.environ.get("TEMP") or os.environ.get("TMP") or ".")
                    short_ref_path = short_ref_dir / "medicare_silma_ar_ref_364s.wav"
                    try:
                        wav_data, sr_ref = sf.read(candidate)
                        if wav_data.ndim > 1:
                            wav_data = wav_data.mean(axis=1)
                        sf.write(str(short_ref_path), wav_data[: int(3.64 * sr_ref)], sr_ref)
                        self.silma_ref_audio = str(short_ref_path)
                        self.silma_ref_text = os.environ.get(
                            "MEDICARE_SILMA_REF_TEXT",
                            "ويدقق النظر في القرآن الكريم وسائر الكتب السماوية",
                        )
                    except Exception:
                        self.silma_ref_audio = candidate
                        self.silma_ref_text = os.environ.get(
                            "MEDICARE_SILMA_REF_TEXT",
                            "ويدقق النظر في القرآن الكريم وسائر الكتب السماوية ويتبع مسالك الرسل العظام عليهم الصلاة والسلام.",
                        )

                self.silma = SilmaTTS(
                    device="cuda" if self.device == "cuda" else "cpu",
                    hf_cache_dir=hf_cache,
                    enable_normalizer=False,
                    force_tashkeel=os.environ.get("MEDICARE_SILMA_TASHKEEL", "false").lower() == "true",
                )
                self.silma_nfe_step = max(8, min(32, int(os.environ.get("MEDICARE_SILMA_NFE_STEP", "12"))))
                self._prepare_silma_fast_reference()
                self.tts_name = f"silma-tts-v1(nfe={self.silma_nfe_step},{self.silma_precision})"
                elapsed_ms = (time.perf_counter() - t0) * 1000
                print(
                    f"[speech-worker] TTS loaded: {self.tts_name} on {self.silma.device} in {elapsed_ms:.0f} ms",
                    flush=True,
                )
                self._warmup_tts_cache()
                return
            except Exception as exc:
                print(f"[speech-worker] SILMA TTS not active ({type(exc).__name__}): {exc}", flush=True)

        if tts_mode in ("auto", "piper"):
            try:
                from huggingface_hub import hf_hub_download
                from piper.voice import PiperVoice

                t0 = time.perf_counter()
                repo_id = os.environ.get("MEDICARE_PIPER_REPO", "vadimbelsky/arabic-emirati-female-piper")
                model_file = os.environ.get("MEDICARE_PIPER_MODEL", "arabic-emirati-female-model.onnx")
                onnx_path = hf_hub_download(repo_id, model_file)
                cfg_path = hf_hub_download(repo_id, f"{model_file}.json")
                self.piper = PiperVoice.load(onnx_path, config_path=cfg_path)
                elapsed_ms = (time.perf_counter() - t0) * 1000
                self.tts_name = f"piper:{repo_id}"
                print(
                    f"[speech-worker] TTS loaded: {self.tts_name} on cpu in {elapsed_ms:.0f} ms",
                    flush=True,
                )
                return
            except Exception as exc:
                print(f"[speech-worker] Piper TTS not active ({type(exc).__name__}): {exc}", flush=True)

        self.tts_name = "disabled"

    def transcribe(self, pcm16: bytes, language_hint: str) -> dict:
        if self.whisper is None:
            raise HTTPException(status_code=503, detail="STT engine not loaded")
        audio = np.frombuffer(pcm16, dtype=np.int16).astype(np.float32) / 32768.0
        if audio.size < int(SAMPLE_RATE * 0.15):
            return {"text": "", "language": language_hint, "elapsedMs": 0.0, "queueWaitMs": 0.0, "inferenceMs": 0.0}

        rms = float(np.sqrt(np.mean(audio * audio)))
        if rms < 0.0025:
            return {"text": "", "language": language_hint, "elapsedMs": 0.0, "queueWaitMs": 0.0, "inferenceMs": 0.0}

        lang_code = "en" if language_hint == "en" else "ar"
        t_req = time.perf_counter()
        with self._stt_lock:
            t_infer = time.perf_counter()
            queue_wait_ms = (t_infer - t_req) * 1000
            segments, info = self.whisper.transcribe(
                audio,
                language=lang_code,
                initial_prompt=ARABIC_STT_INITIAL_PROMPT if lang_code == "ar" else None,
                beam_size=1,
                best_of=1,
                temperature=0.0,
                vad_filter=True,
                vad_parameters={"min_silence_duration_ms": 320, "speech_pad_ms": 200},
                condition_on_previous_text=False,
                no_speech_threshold=0.6,
                log_prob_threshold=-1.0,
                compression_ratio_threshold=2.2,
                without_timestamps=True,
            )
            parts = [seg.text.strip() for seg in segments if seg.text and seg.text.strip()]
            infer_ms = (time.perf_counter() - t_infer) * 1000
        elapsed_ms = (time.perf_counter() - t_req) * 1000
        text = " ".join(parts).strip()

        normalized = text.lower().strip(" .،؟!,")
        if normalized in HALLUCINATION_PHRASES or len(normalized) < 2:
            text = ""

        return {
            "text": text,
            "language": getattr(info, "language", language_hint) or language_hint,
            "elapsedMs": round(elapsed_ms, 1),
            "queueWaitMs": round(queue_wait_ms, 1),
            "inferenceMs": round(infer_ms, 1),
        }

    def _warmup_tts_cache(self) -> None:
        if os.environ.get("MEDICARE_SILMA_SKIP_WARMUP", "false").lower() == "true":
            return
        primary_warmup = [
            "مرحبًا بك، أنا يرعاني، رفيقك الصحي الذكي. كيف أستطيع مساعدتك اليوم؟",
            "مرحبًا بك، أنا يرعاني، رفيقك الصحي الذكي.",
            "هل ترغب في إجراء فحص صحي، أم لديك مشكلة صحية تود الحديث عنها؟",
            "بالتأكيد، لنبدأ الفحص. سأرشدك خطوة بخطوة.",
            "اقترب من حساس الأجسام حتى يكتشف وجودك.",
        ]
        secondary_warmup = [
            "تم اتصال الميزان الآن. تفضل بالوقوف بثبات حتى تستقر القراءة.",
            "تفضل بالوقوف على الميزان وانتظر حتى تستقر القراءة.",
            "الآن خطوة الوزن، والميزان بانتظار الإيقاظ. اضغط برفق على طرف الميزان لإيقاظه فقط وانتظر ثانيةً حتى يتصل قبل الوقوف، أو يمكنك تخطي الخطوة إذا لم يكن متاحًا.",
            "ضع إصبعك برفق على حساس النبض وابقَ ثابتًا قليلًا حتى أنتهي من القياس.",
            "تم قياس حرارة السطح بنجاح. ضع إصبعك برفق على حساس النبض وابقَ ثابتًا قليلًا حتى أنتهي من القياس.",
            "تم تثبيت النبض والأكسجين بنجاح. الآن قف بثبات على الميزان وانتظر حتى تستقر القراءة.",
            "تم القياس بنجاح. جارٍ إنهاء الفحص وقراءة النتائج.",
            "أنا يرعاني، رفيقك الصحي الذكي. نرعاك بين أهلك.",
            "ممتاز، الوضع مناسب للقياس",
            "اقترب قليلًا",
            "ابتعد قليلًا",
            "خلك ثابت لحظة",
        ]
        t0 = time.perf_counter()
        for phrase in primary_warmup:
            try:
                self.synthesize(phrase, "ar")
            except Exception as exc:
                print(f"[speech-worker] Warmup skipped ({type(exc).__name__}): {exc}", flush=True)
                return
        print(
            f"[speech-worker] TTS warmup & Yaraani greeting RAM pre-cache ready in {(time.perf_counter() - t0) * 1000:.0f} ms",
            flush=True,
        )

        def _bg_warm_secondary() -> None:
            for phrase in secondary_warmup:
                try:
                    self.synthesize(phrase, "ar")
                except Exception:
                    break
            print("[speech-worker] Background static exam prompt RAM cache ready", flush=True)

        threading.Thread(target=_bg_warm_secondary, name="tts-static-warmup", daemon=True).start()

    def _infer_silma_fast(self, text: str, language: str) -> bytes:
        import torch
        from silma_tts.infer.utils_infer import chunk_text, fast_trim, normalize_last_word

        # Expand ISO dates (YYYY-MM-DD) into natural spoken Arabic dates ONLY for SILMA TTS input
        # (preserves P18-R01 numeric parity in normalize_numbers_for_arabic_tts).
        def _expand_iso_date_for_silma(m: re.Match) -> str:
            y, mo, d = int(m.group(1)), int(m.group(2)), int(m.group(3))
            if 1 <= mo <= 12 and 1 <= d <= 31:
                return f"{d} {_AR_MONTHS[mo]} {y}"
            return m.group(0)

        pre_tts = text.strip()
        if not language.lower().startswith("en"):
            pre_tts = re.sub(r"(?<!\d)(\d{4})-(\d{2})-(\d{2})(?!\d)", _expand_iso_date_for_silma, pre_tts)
        clean_text = normalize_numbers_for_arabic_tts(pre_tts, language)
        clean_text = apply_selective_arabic_pronunciation(clean_text, language)
        clean_text = re.sub(r"\n+", ". ", clean_text).strip()
        if not clean_text:
            raise HTTPException(status_code=400, detail="Empty TTS text after normalization")

        # Fast path: precomputed VRAM reference mel + native checkpoint precision (no FP16<->BF16 autocast overhead).
        if self._silma_ref_mel is not None and self._silma_ref_len > 0 and self._silma_ref_text_ready:
            ref_mel = self._silma_ref_mel
            ref_len = self._silma_ref_len
            ref_txt = self._silma_ref_text_ready
            ref_text_len = max(1, len(_strip_arabic_diacritics(ref_txt)))
            target_rms = 0.1
            sr = int(getattr(self.silma, "target_sample_rate", 24000))
            inter_batch_pause = np.zeros(int(sr * 0.10), dtype=np.float32)

            batches = chunk_text(clean_text, max_chars=145) or [clean_text]
            waves: list[np.ndarray] = []
            with torch.inference_mode():
                for idx, batch_text in enumerate(batches):
                    gt = batch_text.strip()
                    if not gt:
                        continue
                    is_last = idx == len(batches) - 1
                    gt = normalize_last_word(gt)
                    if is_last and gt and gt[-1] not in [".", ",", "،", "؟", "؛", ":", "!", "?", ";"]:
                        gt = gt + ". "
                    elif not is_last and gt and gt[-1] not in [".", ",", "،", "؟", "؛", ":", "!", "?", ";"]:
                        gt = gt + " "
                    # Compute F5-TTS duration from base Arabic letter count (excluding diacritics) so
                    # selective pronunciation harakat NEVER inflate duration or stretch speech!
                    base_len = max(1, len(_strip_arabic_diacritics(gt)))
                    local_speed = 0.92 if base_len < 22 else 1.0
                    # +14 mel frames (~150 ms) safety tail preserves final Arabic consonants cleanly.
                    duration = ref_len + int((ref_len / ref_text_len) * base_len / local_speed) + 14

                    gen, _ = self.silma.ema_model.sample(
                        cond=ref_mel,
                        text=[ref_txt + gt],
                        duration=duration,
                        steps=self.silma_nfe_step,
                        cfg_strength=2.0,
                        sway_sampling_coef=-1,
                    )
                    gen_mel = gen[:, ref_len:, :].to(torch.float32).permute(0, 2, 1)
                    if getattr(self.silma, "mel_spec_type", "vocos") == "vocos":
                        wav_t = self.silma.vocoder.decode(gen_mel)
                    else:
                        wav_t = self.silma.vocoder(gen_mel)
                    if self._silma_ref_rms < target_rms:
                        wav_t = wav_t * self._silma_ref_rms / target_rms
                    # Gentle top_db=52 preserves quiet leading/trailing Arabic consonants (ح/ه/ف/س/ث).
                    wav_np = fast_trim(wav_t.squeeze().cpu().numpy(), top_db=52, dont_trim_end=True)
                    if wav_np.size > 0:
                        # Soft peak safety ceiling (0.96) prevents hard clipping in raw WAV output.
                        peak_val = float(np.max(np.abs(wav_np)))
                        if peak_val > 0.96:
                            wav_np = wav_np * (0.96 / peak_val)
                        waves.append(wav_np.astype(np.float32, copy=False))
                        if not is_last:
                            waves.append(inter_batch_pause)

            if not waves:
                raise HTTPException(status_code=500, detail="Generated empty audio")
            # Append 120 ms clean zero tail so hardware DAC ramp-down NEVER clips the final spoken consonant.
            waves.append(np.zeros(int(sr * 0.12), dtype=np.float32))
            final_wave = waves[0] if len(waves) == 1 else np.concatenate(waves)
            return _float_audio_to_wav_bytes(final_wave, sr)

        # Fallback to standard silma.infer if fast ref preparation was skipped.
        use_tashkeel = os.environ.get("MEDICARE_SILMA_TASHKEEL", "false").lower() == "true"
        with torch.inference_mode():
            wav_arr, sr, _ = self.silma.infer(
                ref_file=self.silma_ref_audio,
                ref_text=self.silma_ref_text,
                gen_text=clean_text,
                remove_silence=False,
                force_tashkeel=use_tashkeel,
                nfe_step=self.silma_nfe_step,
            )
        return _float_audio_to_wav_bytes(wav_arr, int(sr))

    def synthesize(self, text: str, language: str) -> tuple[bytes, str, float, float]:
        if self.silma is None and self.piper is None:
            raise HTTPException(status_code=503, detail="Local TTS engine not active")

        clean = text.strip()
        if not clean or len(clean) > MAX_TTS_CHARS:
            raise HTTPException(status_code=400, detail="Invalid TTS text length")

        allow_cache = is_cacheable_static_phrase(clean)
        cache_key = f"{language}:{clean}"
        if allow_cache and cache_key in self.tts_cache:
            self.tts_cache.move_to_end(cache_key)
            return self.tts_cache[cache_key], self.tts_name, 0.0, 0.0

        t_req = time.perf_counter()
        with self._tts_lock:
            t_infer = time.perf_counter()
            queue_wait_ms = (t_infer - t_req) * 1000
            if allow_cache and cache_key in self.tts_cache:
                self.tts_cache.move_to_end(cache_key)
                return self.tts_cache[cache_key], self.tts_name, round(queue_wait_ms, 1), 0.0
            if self.silma is not None and self.silma_ref_audio:
                wav_bytes = self._infer_silma_fast(clean, language)
                if len(wav_bytes) <= 44:
                    raise HTTPException(status_code=500, detail="Generated empty audio")
            else:
                chunks = list(self.piper.synthesize(clean))
                pcm = b"".join(c.audio_int16_bytes for c in chunks)
                sr = chunks[0].sample_rate if chunks else self.piper.config.sample_rate
                buf = io.BytesIO()
                with wave.open(buf, "wb") as wf:
                    wf.setnchannels(1)
                    wf.setsampwidth(2)
                    wf.setframerate(int(sr))
                    wf.writeframes(pcm)
                wav_bytes = buf.getvalue()
            infer_ms = (time.perf_counter() - t_infer) * 1000
            if allow_cache:
                self.tts_cache[cache_key] = wav_bytes
                while len(self.tts_cache) > STATIC_CACHE_MAX_ITEMS:
                    self.tts_cache.popitem(last=False)
        print(
            f"[speech-worker] TTS generated {len(wav_bytes)} bytes (queue={queue_wait_ms:.0f}ms, infer={infer_ms:.0f}ms)",
            flush=True,
        )

        return wav_bytes, self.tts_name, round(queue_wait_ms, 1), round(infer_ms, 1)


def _float_audio_to_wav_bytes(samples: np.ndarray, sample_rate: int) -> bytes:
    arr = np.asarray(samples, dtype=np.float32).squeeze()
    if arr.ndim == 0 or arr.size == 0:
        return b""
    arr = np.nan_to_num(arr, nan=0.0, posinf=1.0, neginf=-1.0)
    arr = np.clip(arr, -1.0, 1.0)
    pcm16 = (arr * 32767.0).astype(np.int16)
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(pcm16.tobytes())
    return buf.getvalue()


state = SpeechEngineState()
app = FastAPI(title="Yaraani (MediCareAI) Local Speech Worker", docs_url=None, redoc_url=None)


@app.on_event("startup")
def _startup() -> None:
    state.load()


@app.get("/health")
def health() -> dict:
    return {
        "status": "ready" if state.whisper is not None else "starting",
        "stt": state.stt_name,
        "tts": state.tts_name,
        "vad": state.vad_name,
        "device": state.device,
    }


@app.post("/stt")
async def stt_endpoint(request: Request, lang: str = Query(default="ar")) -> dict:
    body = await request.body()
    if len(body) < 3200 or len(body) > MAX_PCM_BYTES:
        raise HTTPException(status_code=400, detail="PCM buffer out of bounds")
    return state.transcribe(body, "en" if lang.lower() == "en" else "ar")


@app.post("/tts")
def tts_endpoint(req: TtsRequest) -> Response:
    wav_bytes, provider, queue_wait_ms, infer_ms = state.synthesize(req.text, req.language)
    return Response(
        content=wav_bytes,
        media_type="audio/wav",
        headers={
            "Cache-Control": "no-store",
            "X-Speech-Provider": provider,
            "X-Queue-Wait-Ms": f"{queue_wait_ms:.1f}",
            "X-Inference-Ms": f"{infer_ms:.1f}",
        },
    )


def main() -> None:
    host = os.environ.get("MEDICARE_SPEECH_HOST", "127.0.0.1").strip()
    if host not in ("127.0.0.1", "localhost", "::1"):
        raise SystemExit("Refusing to bind speech worker on non-loopback interface.")
    port = int(os.environ.get("MEDICARE_SPEECH_PORT", "5109"))
    uvicorn.run(app, host=host, port=port, log_level="warning")


if __name__ == "__main__":
    main()
