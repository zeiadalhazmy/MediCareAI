using System.Text;
using System.Text.RegularExpressions;

namespace MediCareAI.Application;

/// <summary>
/// Converts formatted assistant replies into clean, speech-friendly text suitable for
/// Arabic/English TTS engines: removes Markdown syntax, tables, raw URLs and stray symbols,
/// converts medical abbreviations (SpO2 vs O2, HR, BPM, ECG, °C, %) into natural spoken phrasing,
/// normalizes Arabic-Indic and ASCII digits, comma decimals vs thousands separators, signed
/// negative numbers and ranges, and preserves exact significant decimal zeros and long fractions
/// (e.g. -2.05 -> "سالب 2 فاصلة صفر 5", 36,05 -> "36 فاصلة صفر 5", 36.12345 -> "36 فاصلة 1 2 3 4 5").
/// </summary>
public static partial class SpeechTextFormatter
{
    public const int MaxSpokenCharacters = 1000;

    public static string FormatForSpeech(string? rawText, string language = "ar")
    {
        if (string.IsNullOrWhiteSpace(rawText)) return string.Empty;

        var isEnglish = string.Equals(language, "en", StringComparison.OrdinalIgnoreCase);
        var text = rawText;

        // Remove reasoning blocks, fenced code blocks, and markdown images.
        text = ThinkRegex().Replace(text, " ");
        text = FencedCodeRegex().Replace(text, " ");
        text = MarkdownImageRegex().Replace(text, " ");

        // Preserve visible label of Markdown links, drop raw URLs.
        text = MarkdownLinkRegex().Replace(text, "$1");
        text = RawUrlRegex().Replace(text, " ");

        // Remove Markdown table divider rows and horizontal rules.
        text = TableSeparatorRowRegex().Replace(text, "\n");
        text = HorizontalRuleRegex().Replace(text, "\n");

        // Strip outer table borders, replace inner pipes cleanly, remove headings/bullets/emphasis.
        text = TableBorderPipeRegex().Replace(text, "");
        text = text.Replace('|', '،');
        text = HeadingPrefixRegex().Replace(text, "");
        text = ListBulletPrefixRegex().Replace(text, "");
        text = InlineEmphasisRegex().Replace(text, "");
        text = text.Replace("`", "").Replace("~", "");

        // 1. Normalize Arabic-Indic digits, Unicode minus, subscript 2, and decimal/percent punctuation.
        text = NormalizeNumeralsAndSeparators(text);

        // 2. Distinguish comma decimals (36,05°C, 0,005%, 36,12345°C) from thousands separators
        //    (1,000, 1,250,000, 1,250.05) while leaving punctuation commas ("36, 37") untouched.
        text = NormalizeCommaDecimalsAndThousands(text);

        // 3. Normalize medical abbreviations (keeping SpO2 distinct from O2), ranges, signed numbers, units, and decimals.
        if (isEnglish)
        {
            text = Spo2Regex().Replace(text, "oxygen saturation");
            text = O2Regex().Replace(text, "oxygen");
            text = HrAbbrevRegex().Replace(text, "heart rate");
            text = EcgAbbrevRegex().Replace(text, "electrocardiogram");
            text = SensorNamesRegex().Replace(text, m =>
                m.Value.StartsWith("MLX", StringComparison.OrdinalIgnoreCase) ? "temperature sensor" : "pulse oximeter sensor");
            text = BpSlashRegex().Replace(text, "$1 over $2 millimeters of mercury");
            text = NumericRangeRegex().Replace(text, "$1 to $2");
            text = NegativeNumberRegex().Replace(text, "minus $1");
            text = CelsiusRegex().Replace(text, "$1 degrees Celsius");
            text = FahrenheitRegex().Replace(text, "$1 degrees Fahrenheit");
            text = PercentRegex().Replace(text, "$1 percent");
            text = BpmUnitRegex().Replace(text, "$1 beats per minute");
            text = StandaloneBpmRegex().Replace(text, "beats per minute");
            text = ArabicBpmSlashRegex().Replace(text, "beats per minute");
            text = BmiAbbrevRegex().Replace(text, "body mass index");
            text = KgPerSqmRegex().Replace(text, "$1 kilograms per square meter");
            text = KilogramUnitRegex().Replace(text, "$1 kilograms");
            text = KcalUnitRegex().Replace(text, "$1 kilocalories");
            text = MmhgUnitRegex().Replace(text, "$1 millimeters of mercury");
            text = CmUnitRegex().Replace(text, "$1 centimeters");
        }
        else
        {
            text = Spo2Regex().Replace(text, "تشبع الأكسجين");
            text = O2Regex().Replace(text, "الأكسجين");
            text = HrAbbrevRegex().Replace(text, "معدل النبض");
            text = EcgAbbrevRegex().Replace(text, "تخطيط القلب");
            text = BmiAbbrevRegex().Replace(text, "مؤشر كتلة الجسم");
            text = SensorNamesRegex().Replace(text, m =>
                m.Value.StartsWith("MLX", StringComparison.OrdinalIgnoreCase) ? "حساس الحرارة" : "حساس النبض والأكسجين");

            // Blood pressure readings (e.g. 120/80 mmHg) BEFORE numeric ranges
            text = BpSlashRegex().Replace(text, "$1 على $2 مليمتر زئبق");
            // Clock Times (HH:MM, e.g. 08:30) BEFORE numeric ranges (ISO dates kept intact for P18-R01 parity)
            text = ClockTimeRegex().Replace(text, m => FormatArabicTimeForSpeech(m.Groups[1].Value, m.Groups[2].Value));
            // Numeric ranges (including signed bounds like -5-10°C or -10--2°C, excluding ISO dates like 2026-12-26)
            text = NumericRangeRegex().Replace(text, "من $1 إلى $2");
            // Explicit unary negative sign (including at start of text like -2.05°C) BEFORE unit/punctuation cleanup
            text = NegativeNumberRegex().Replace(text, "سالب $1");
            text = CelsiusRegex().Replace(text, "$1 درجة مئوية");
            text = FahrenheitRegex().Replace(text, "$1 درجة فهرنهايت");
            text = PercentRegex().Replace(text, "$1 بالمئة");
            text = BpmUnitRegex().Replace(text, "$1 نبضة في الدقيقة");
            text = StandaloneBpmRegex().Replace(text, "نبضة في الدقيقة");
            text = ArabicBpmSlashRegex().Replace(text, "نبضة في الدقيقة");
            text = KgPerSqmRegex().Replace(text, "$1 كيلوغرام لكل متر مربع");
            text = KilogramUnitRegex().Replace(text, "$1 كيلوغرام");
            text = KcalUnitRegex().Replace(text, "$1 سعرة حرارية");
            text = MmhgUnitRegex().Replace(text, "$1 مليمتر زئبق");
            text = CmUnitRegex().Replace(text, "$1 سنتيمتر");
            text = MeterUnitRegex().Replace(text, "$1 متر");

            // Preserve significant leading zeros and long fractional parts without dropping/corrupting digits.
            text = DecimalRegex().Replace(text, m => FormatArabicDecimalForSpeech(m.Groups[1].Value, m.Groups[2].Value));
        }

        // Replace non-speech punctuation/bullets with smooth spoken pauses and strip invisible control characters.
        text = ControlCharsRegex().Replace(text, "");
        text = text.Replace("•", "، ").Replace("—", "، ").Replace("–", "، ");
        text = LineBreakRegex().Replace(text, ". ");
        text = MultiPunctRegex().Replace(text, "$1 ");
        text = WhitespaceRegex().Replace(text, " ").Trim();
        text = LeadingTrailingPunctRegex().Replace(text, "").Trim();

        if (text.Length <= MaxSpokenCharacters) return text;

        // Trim cleanly at a sentence boundary when exceeding max spoken length.
        var slice = text[..MaxSpokenCharacters];
        var lastBoundary = slice.LastIndexOfAny(['.', '!', '?', '؟', '؛']);
        if (lastBoundary >= MaxSpokenCharacters / 2)
            return slice[..(lastBoundary + 1)].Trim();

        var lastSpace = slice.LastIndexOf(' ');
        return (lastSpace > 0 ? slice[..lastSpace] : slice).Trim() + ".";
    }

    private static string NormalizeNumeralsAndSeparators(string input)
    {
        var sb = new StringBuilder(input.Length);
        foreach (var ch in input)
        {
            sb.Append(ch switch
            {
                >= '٠' and <= '٩' => (char)('0' + (ch - '٠')),
                >= '۰' and <= '۹' => (char)('0' + (ch - '۰')),
                '٫' => '.',
                '٬' => ',',
                '٪' => '%',
                '₂' => '2',
                '−' => '-',
                _ => ch
            });
        }
        return sb.ToString();
    }

    private static string NormalizeCommaDecimalsAndThousands(string input)
    {
        // Multi-group thousands (1,250,000) and thousands preceding a dot-decimal (1,250.05).
        var text = MultiGroupThousandsRegex().Replace(input, m => m.Value.Replace(",", ""));
        text = ThousandsBeforeDotRegex().Replace(text, m => m.Value.Replace(",", ""));

        // Single adjacent digit,digit pair (no spaces around comma; punctuation like "36, 37" is untouched).
        return SingleCommaNumberRegex().Replace(text, m =>
        {
            var whole = m.Groups[1].Value;
            var frac = m.Groups[2].Value;
            var unitSuffix = m.Groups[3].Value;
            var isThousands =
                whole.Length is >= 1 and <= 3 &&
                whole[0] != '0' &&
                frac.Length == 3 &&
                string.IsNullOrEmpty(unitSuffix);
            return isThousands ? $"{whole}{frac}" : $"{whole}.{frac}{unitSuffix}";
        });
    }

    private static string FormatArabicDecimalForSpeech(string whole, string frac)
    {
        // Long fractional parts (4+ digits, e.g. 36.12345, 36.01234) are read digit-by-digit for full precision.
        if (frac.Length >= 4)
        {
            var digits = frac.Select(ch => ch == '0' ? "صفر" : ch.ToString());
            return $"{whole} فاصلة {string.Join(" ", digits)}";
        }
        if (frac.Length > 1 && frac[0] == '0')
        {
            // Count significant leading zeros after decimal point so 36.05 NEVER becomes 36.5.
            int z = 0;
            while (z < frac.Length && frac[z] == '0') z++;
            var zerosPart = string.Join(" ", Enumerable.Repeat("صفر", z));
            var tail = frac[z..];
            return tail.Length > 0 ? $"{whole} فاصلة {zerosPart} {tail}" : $"{whole} فاصلة {zerosPart}";
        }
        return $"{whole} فاصلة {frac}";
    }

    private static string FormatArabicTimeForSpeech(string hourStr, string minStr)
    {
        if (!int.TryParse(hourStr, out var h) || h is < 0 or > 23 || !int.TryParse(minStr, out var m) || m is < 0 or > 59)
            return $"{hourStr}:{minStr}";
        return m == 0 ? $"{h} تمامًا" : $"{h} و{m} دقيقة";
    }

    /// <summary>
    /// Splits speech-formatted text into natural, complete linguistic segments suitable for
    /// progressive TTS synthesis and playback without cutting words, decimals, or number-unit pairs.
    /// </summary>
    public static IReadOnlyList<string> SplitProgressiveSegments(
        string formattedText,
        int firstMaxChars = 90,
        int maxSegmentChars = 145)
    {
        if (string.IsNullOrWhiteSpace(formattedText)) return [];
        var trimmed = formattedText.Trim();
        if (trimmed.Length <= firstMaxChars) return [trimmed];

        var rawSentences = new List<string>();
        var sb = new StringBuilder();
        for (var i = 0; i < trimmed.Length; i++)
        {
            var c = trimmed[i];
            sb.Append(c);
            var isEnd = c is '.' or '!' or '?' or '؟' or '؛' or '\n';
            if (c == '.' && i > 0 && i + 1 < trimmed.Length && char.IsDigit(trimmed[i - 1]) && char.IsDigit(trimmed[i + 1]))
                isEnd = false;
            if (isEnd)
            {
                var s = sb.ToString().Trim();
                if (s.Length > 0) rawSentences.Add(s);
                sb.Clear();
            }
        }
        var tail = sb.ToString().Trim();
        if (tail.Length > 0) rawSentences.Add(tail);

        var result = new List<string>();
        foreach (var sentence in rawSentences)
        {
            var limit = result.Count == 0 ? firstMaxChars : maxSegmentChars;
            if (sentence.Length <= limit)
            {
                // Merge ultra-short leading clause (< 28 chars, e.g. "مرحبًا بك، أنا يرعاني.") with the
                // next clause when combined length stays compact (<= firstMaxChars + 40) so GPU lookahead
                // synthesis of Segment 1 finishes before Segment 0 drains (zero inter-segment pause!).
                if (result.Count == 1 && result[0].Length < 28 && result[0].Length + 1 + sentence.Length <= Math.Min(maxSegmentChars, firstMaxChars + 40))
                    result[0] = result[0] + " " + sentence;
                else if (result.Count > 1 && sentence.Length < 24 && result[^1].Length + 1 + sentence.Length <= maxSegmentChars)
                    result[^1] = result[^1] + " " + sentence;
                else
                    result.Add(sentence);
                continue;
            }

            var remaining = sentence;
            while (remaining.Length > limit)
            {
                var slice = remaining[..limit];
                var cut = -1;
                // Prefer natural Arabic clause boundaries (، / , / :) while protecting numbers & "فاصلة"
                for (var i = slice.Length - 1; i >= Math.Max(22, limit / 3); i--)
                {
                    var ch = slice[i];
                    if (ch is not ('،' or ',' or ':')) continue;
                    if (ch == ',' && i > 0 && char.IsDigit(slice[i - 1]) && i + 1 < remaining.Length && char.IsDigit(remaining[i + 1]))
                        continue;
                    if (EndsWithIncompleteNumericPhrase(slice.AsSpan(0, i)))
                        continue;
                    cut = i + 1;
                    break;
                }
                if (cut < 0)
                {
                    for (var i = slice.Length - 1; i >= Math.Max(22, limit / 3); i--)
                    {
                        if (!char.IsWhiteSpace(slice[i])) continue;
                        if (EndsWithIncompleteNumericPhrase(slice.AsSpan(0, i)))
                            continue;
                        cut = i;
                        break;
                    }
                }
                if (cut < 12) cut = limit;
                var piece = remaining[..cut].Trim();
                if (piece.Length > 0) result.Add(piece);
                remaining = remaining[cut..].TrimStart(' ', '،', ',', ':');
                limit = maxSegmentChars;
            }
            if (remaining.Length > 0)
            {
                if (result.Count > 0 && remaining.Length < 24 && result[^1].Length + 1 + remaining.Length <= maxSegmentChars + 24)
                    result[^1] = result[^1] + " " + remaining;
                else
                    result.Add(remaining);
            }
        }

        result.RemoveAll(s => !s.Any(char.IsLetterOrDigit));
        return result;
    }

    private static bool EndsWithIncompleteNumericPhrase(ReadOnlySpan<char> span)
    {
        var t = span.TrimEnd();
        if (t.Length == 0) return true;
        var last = t[^1];
        if (char.IsDigit(last) || last is '°' or '%' or '/' or '-' or '.')
            return true;
        return t.EndsWith("فاصلة", StringComparison.Ordinal)
            || t.EndsWith("سالب", StringComparison.Ordinal)
            || t.EndsWith("صفر", StringComparison.Ordinal)
            || t.EndsWith("من", StringComparison.Ordinal)
            || t.EndsWith("إلى", StringComparison.Ordinal);
    }

    [GeneratedRegex(@"<think>[\s\S]*?</think>", RegexOptions.IgnoreCase)]
    private static partial Regex ThinkRegex();

    [GeneratedRegex(@"```[\s\S]*?```")]
    private static partial Regex FencedCodeRegex();

    [GeneratedRegex(@"!\[[^\]]*\]\([^\)]*\)")]
    private static partial Regex MarkdownImageRegex();

    [GeneratedRegex(@"\[([^\]]+)\]\((https?://[^\s\)]+)\)")]
    private static partial Regex MarkdownLinkRegex();

    [GeneratedRegex(@"https?://\S+", RegexOptions.IgnoreCase)]
    private static partial Regex RawUrlRegex();

    [GeneratedRegex(@"^\s*\|?[\s:\-]+\|[\s:\|\-]*$", RegexOptions.Multiline)]
    private static partial Regex TableSeparatorRowRegex();

    [GeneratedRegex(@"^\s*\|\s*|\s*\|\s*$", RegexOptions.Multiline)]
    private static partial Regex TableBorderPipeRegex();

    [GeneratedRegex(@"^\s*([-*_]){3,}\s*$", RegexOptions.Multiline)]
    private static partial Regex HorizontalRuleRegex();

    [GeneratedRegex(@"^\s{0,3}(?:#{1,6}|>+)\s*", RegexOptions.Multiline)]
    private static partial Regex HeadingPrefixRegex();

    [GeneratedRegex(@"^\s{0,3}(?:[-*+]|\d+[.)])\s+", RegexOptions.Multiline)]
    private static partial Regex ListBulletPrefixRegex();

    [GeneratedRegex(@"(\*\*|__|[*_])")]
    private static partial Regex InlineEmphasisRegex();

    [GeneratedRegex(@"(?<!\d)\d{1,3}(?:,\d{3}){2,}(?!\d)")]
    private static partial Regex MultiGroupThousandsRegex();

    [GeneratedRegex(@"(?<!\d)\d{1,3}(?:,\d{3})+(?=\.\d)")]
    private static partial Regex ThousandsBeforeDotRegex();

    [GeneratedRegex(@"(?<!\d)(?<!\d\.)(\d+),(\d+)(?!\d|\.\d)(\s*(?:°\s*[CcFf]|℃|℉|م°|%|درجة))?")]
    private static partial Regex SingleCommaNumberRegex();

    [GeneratedRegex(@"(?<![A-Za-z0-9])SpO2(?![A-Za-z0-9])", RegexOptions.IgnoreCase)]
    private static partial Regex Spo2Regex();

    [GeneratedRegex(@"(?<![A-Za-z0-9])O2(?![A-Za-z0-9])", RegexOptions.IgnoreCase)]
    private static partial Regex O2Regex();

    [GeneratedRegex(@"(?<![A-Za-z0-9])HR(?![A-Za-z0-9])", RegexOptions.IgnoreCase)]
    private static partial Regex HrAbbrevRegex();

    [GeneratedRegex(@"(?<![A-Za-z0-9])ECG(?![A-Za-z0-9])", RegexOptions.IgnoreCase)]
    private static partial Regex EcgAbbrevRegex();

    [GeneratedRegex(@"(?<![A-Za-z0-9])(?:MLX90614|MAX30100)(?![A-Za-z0-9])", RegexOptions.IgnoreCase)]
    private static partial Regex SensorNamesRegex();

    [GeneratedRegex(@"(?<![\dA-Za-z.,])(?<!\d-)(-?\d+(?:\.\d+)?)\s*[-–—]\s*(-?\d+(?:\.\d+)?)(?![\dA-Za-z.]|[-–—]\d)")]
    private static partial Regex NumericRangeRegex();

    [GeneratedRegex(@"(?<![\dA-Za-z.,])(?<!\d-)-(\d+(?:\.\d+)?)")]
    private static partial Regex NegativeNumberRegex();

    [GeneratedRegex(@"(\d+(?:\.\d+)?)\s*(?:°\s*[Cc]|℃|م°|(?<![A-Za-z])C(?![A-Za-z0-9]))")]
    private static partial Regex CelsiusRegex();

    [GeneratedRegex(@"(\d+(?:\.\d+)?)\s*(?:°\s*[Ff]|℉)")]
    private static partial Regex FahrenheitRegex();

    [GeneratedRegex(@"(\d+(?:\.\d+)?)\s*%")]
    private static partial Regex PercentRegex();

    [GeneratedRegex(@"(\d+(?:\.\d+)?)\s*(?<![A-Za-z0-9])(?:bpm|BPM)(?![A-Za-z0-9])")]
    private static partial Regex BpmUnitRegex();

    [GeneratedRegex(@"(?<![A-Za-z0-9])(?:bpm|BPM)(?![A-Za-z0-9])")]
    private static partial Regex StandaloneBpmRegex();

    [GeneratedRegex(@"(?<![\dA-Za-z.,])(\d+)\s*/\s*(\d+)\s*(?:(?<![A-Za-z0-9])mmHg(?![A-Za-z0-9])|ملم\s*زئبق)", RegexOptions.IgnoreCase)]
    private static partial Regex BpSlashRegex();

    [GeneratedRegex(@"(\d+(?:\.\d+)?)\s*(?:(?<![A-Za-z0-9])mmHg(?![A-Za-z0-9])|ملم\s*زئبق)", RegexOptions.IgnoreCase)]
    private static partial Regex MmhgUnitRegex();

    [GeneratedRegex(@"(?<!\d)([01]?\d|2[0-3]):([0-5]\d)(?!\d)")]
    private static partial Regex ClockTimeRegex();

    [GeneratedRegex(@"(\d+(?:\.\d+)?)\s*(?:(?<![A-Za-z0-9])cm(?![A-Za-z0-9])|سم(?=\s|$|[.،,؛!?؟]))", RegexOptions.IgnoreCase)]
    private static partial Regex CmUnitRegex();

    [GeneratedRegex(@"(\d+(?:\.\d+)?)\s*(?<![A-Za-z0-9/])m(?![A-Za-z0-9/²^])")]
    private static partial Regex MeterUnitRegex();

    [GeneratedRegex(@"نبضة\s*/\s*(?:دقيقة|د)(?=\s|$|[.،,؛!?؟])")]
    private static partial Regex ArabicBpmSlashRegex();

    [GeneratedRegex(@"(?<![A-Za-z0-9])BMI(?![A-Za-z0-9])", RegexOptions.IgnoreCase)]
    private static partial Regex BmiAbbrevRegex();

    [GeneratedRegex(@"(\d+(?:\.\d+)?)\s*(?<![A-Za-z0-9])kg/m(?:\^?2|²)(?![A-Za-z0-9])", RegexOptions.IgnoreCase)]
    private static partial Regex KgPerSqmRegex();

    [GeneratedRegex(@"(\d+(?:\.\d+)?)\s*(?<![A-Za-z0-9])(?:kg|كجم|كغ)(?![A-Za-z0-9])", RegexOptions.IgnoreCase)]
    private static partial Regex KilogramUnitRegex();

    [GeneratedRegex(@"(\d+(?:\.\d+)?)\s*(?<![A-Za-z0-9])kcal(?![A-Za-z0-9])", RegexOptions.IgnoreCase)]
    private static partial Regex KcalUnitRegex();

    [GeneratedRegex(@"[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B-\u200F\u202A-\u202E\uFEFF]")]
    private static partial Regex ControlCharsRegex();

    [GeneratedRegex(@"(?<![A-Za-z0-9])(\d+)\.(\d+)(?![A-Za-z0-9])")]
    private static partial Regex DecimalRegex();

    [GeneratedRegex(@"[\r\n]+")]
    private static partial Regex LineBreakRegex();

    [GeneratedRegex(@"([.!?؟،؛]){2,}")]
    private static partial Regex MultiPunctRegex();

    [GeneratedRegex(@"\s+")]
    private static partial Regex WhitespaceRegex();

    [GeneratedRegex(@"^[\s،؛:.\-]+|[\s،؛:\-]+$")]
    private static partial Regex LeadingTrailingPunctRegex();
}
