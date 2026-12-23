using System.Text.RegularExpressions;

namespace MediCareAI.Application;

/// <summary>
/// Converts formatted assistant replies into clean, speech-friendly text suitable for
/// Arabic/English TTS engines: removes Markdown syntax, tables, raw URLs and stray symbols,
/// and normalizes numbers, decimals, and measurement units.
/// </summary>
public static partial class SpeechTextFormatter
{
    public const int MaxSpokenCharacters = 700;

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

        // Normalize measurement units before decimal normalization.
        if (isEnglish)
        {
            text = CelsiusRegex().Replace(text, "$1 degrees Celsius");
            text = PercentRegex().Replace(text, "$1 percent");
            text = BpmUnitRegex().Replace(text, "$1 beats per minute");
            text = ArabicBpmSlashRegex().Replace(text, "beats per minute");
        }
        else
        {
            text = CelsiusRegex().Replace(text, "$1 درجة مئوية");
            text = PercentRegex().Replace(text, "$1 بالمئة");
            text = BpmUnitRegex().Replace(text, "$1 نبضة في الدقيقة");
            text = ArabicBpmSlashRegex().Replace(text, "نبضة في الدقيقة");
            text = DecimalRegex().Replace(text, "$1 فاصلة $2");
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

    [GeneratedRegex(@"(\d+(?:[.,]\d+)?)\s*(?:°\s*[Cc]|℃|\bC\b)")]
    private static partial Regex CelsiusRegex();

    [GeneratedRegex(@"(\d+(?:[.,]\d+)?)\s*%")]
    private static partial Regex PercentRegex();

    [GeneratedRegex(@"(\d+(?:[.,]\d+)?)\s*\b(?:bpm|BPM)\b")]
    private static partial Regex BpmUnitRegex();

    [GeneratedRegex(@"نبضة\s*/\s*دقيقة")]
    private static partial Regex ArabicBpmSlashRegex();

    [GeneratedRegex(@"[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B-\u200F\u202A-\u202E\uFEFF]")]
    private static partial Regex ControlCharsRegex();

    [GeneratedRegex(@"(\d+)\.(\d+)")]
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
