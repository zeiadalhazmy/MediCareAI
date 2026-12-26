using System.Text;
using System.Text.RegularExpressions;

namespace MediCareAI.Application;

/// <summary>
/// Converts formatted assistant replies into clean, speech-friendly text suitable for
/// Arabic/English TTS engines: removes Markdown syntax, tables, raw URLs and stray symbols,
/// converts medical abbreviations (SpO2, HR, BPM, ECG, °C, %) into natural spoken phrasing,
/// normalizes Arabic-Indic and ASCII digits, and preserves significant decimal zeros
/// (e.g. 36.05 -> "36 فاصلة صفر 5", 36.0 -> "36 فاصلة 0", 36.50 -> "36 فاصلة 50").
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

        // Normalize Arabic-Indic digits & Arabic decimal/percent punctuation before unit rules
        // so both ASCII (36.7°C, 98%) and Arabic (٣٦٫٧°C, ٩٨٪) are handled uniformly.
        text = NormalizeNumeralsAndSeparators(text);

        // Normalize medical abbreviations, measurement units, ranges, and decimals.
        if (isEnglish)
        {
            text = Spo2Regex().Replace(text, "oxygen saturation");
            text = HrAbbrevRegex().Replace(text, "heart rate");
            text = EcgAbbrevRegex().Replace(text, "electrocardiogram");
            text = SensorNamesRegex().Replace(text, m =>
                m.Value.StartsWith("MLX", StringComparison.OrdinalIgnoreCase) ? "temperature sensor" : "pulse oximeter sensor");
            text = CelsiusRegex().Replace(text, "$1 degrees Celsius");
            text = FahrenheitRegex().Replace(text, "$1 degrees Fahrenheit");
            text = PercentRegex().Replace(text, "$1 percent");
            text = BpmUnitRegex().Replace(text, "$1 beats per minute");
            text = StandaloneBpmRegex().Replace(text, "beats per minute");
            text = ArabicBpmSlashRegex().Replace(text, "beats per minute");
            text = NumericRangeRegex().Replace(text, "$1 to $2");
        }
        else
        {
            text = Spo2Regex().Replace(text, "نسبة الأكسجين");
            text = HrAbbrevRegex().Replace(text, "معدل النبض");
            text = EcgAbbrevRegex().Replace(text, "تخطيط القلب");
            text = SensorNamesRegex().Replace(text, m =>
                m.Value.StartsWith("MLX", StringComparison.OrdinalIgnoreCase) ? "حساس الحرارة" : "حساس النبض والأكسجين");

            // Numeric ranges with units (e.g. "60-100 bpm", "36.5-37.5 °C", "95-100%")
            text = NumericRangeRegex().Replace(text, "من $1 إلى $2");
            text = CelsiusRegex().Replace(text, "$1 درجة مئوية");
            text = FahrenheitRegex().Replace(text, "$1 درجة فهرنهايت");
            text = PercentRegex().Replace(text, "$1 بالمئة");
            text = BpmUnitRegex().Replace(text, "$1 نبضة في الدقيقة");
            text = StandaloneBpmRegex().Replace(text, "نبضة في الدقيقة");
            text = ArabicBpmSlashRegex().Replace(text, "نبضة في الدقيقة");

            // Preserve significant leading zeros in decimal fractions (e.g., 36.05 -> "36 فاصلة صفر 5",
            // 36.005 -> "36 فاصلة صفر صفر 5", 36.0 -> "36 فاصلة 0", 36.50 -> "36 فاصلة 50").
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
                '٪' => '%',
                '₂' => '2',
                _ => ch
            });
        }
        return sb.ToString();
    }

    private static string FormatArabicDecimalForSpeech(string whole, string frac)
    {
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

    [GeneratedRegex(@"(?<![A-Za-z])(?:SpO2|SPO2|spo2|O2)(?![A-Za-z0-9])", RegexOptions.IgnoreCase)]
    private static partial Regex Spo2Regex();

    [GeneratedRegex(@"(?<![A-Za-z])HR(?![A-Za-z0-9])", RegexOptions.IgnoreCase)]
    private static partial Regex HrAbbrevRegex();

    [GeneratedRegex(@"(?<![A-Za-z])ECG(?![A-Za-z0-9])", RegexOptions.IgnoreCase)]
    private static partial Regex EcgAbbrevRegex();

    [GeneratedRegex(@"(?<![A-Za-z])(?:MLX90614|MAX30100)(?![A-Za-z0-9])", RegexOptions.IgnoreCase)]
    private static partial Regex SensorNamesRegex();

    [GeneratedRegex(@"(?<!\d)(\d+(?:\.\d+)?)\s*[-–—]\s*(\d+(?:\.\d+)?)(?!\d)")]
    private static partial Regex NumericRangeRegex();

    [GeneratedRegex(@"(\d+(?:[.,]\d+)?)\s*(?:°\s*[Cc]|℃|م°|(?<![A-Za-z])C(?![A-Za-z0-9]))")]
    private static partial Regex CelsiusRegex();

    [GeneratedRegex(@"(\d+(?:[.,]\d+)?)\s*(?:°\s*[Ff]|℉)")]
    private static partial Regex FahrenheitRegex();

    [GeneratedRegex(@"(\d+(?:[.,]\d+)?)\s*%")]
    private static partial Regex PercentRegex();

    [GeneratedRegex(@"(\d+(?:[.,]\d+)?)\s*(?<![A-Za-z])(?:bpm|BPM)(?![A-Za-z0-9])")]
    private static partial Regex BpmUnitRegex();

    [GeneratedRegex(@"(?<![A-Za-z])(?:bpm|BPM)(?![A-Za-z0-9])")]
    private static partial Regex StandaloneBpmRegex();

    [GeneratedRegex(@"نبضة\s*/\s*(?:دقيقة|د)(?=\s|$|[.،,؛!?؟])")]
    private static partial Regex ArabicBpmSlashRegex();

    [GeneratedRegex(@"[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B-\u200F\u202A-\u202E\uFEFF]")]
    private static partial Regex ControlCharsRegex();

    [GeneratedRegex(@"(?<!\d)(\d+)\.(\d+)(?!\d)")]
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
