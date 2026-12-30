using System.Text.RegularExpressions;

namespace MediCareAI.Domain;

/// <summary>
/// Single source of truth for the public-facing Arabic product identity (Yaraani / يرعاني)
/// while retaining MediCareAI as the internal technical repository and component identifier.
/// </summary>
public static class ProductIdentity
{
    public const string PublicNameAr = "يرعاني";
    public const string PublicNameEn = "Yaraani";
    public const string SloganAr = "نرعاك بين أهلك";
    public const string SloganEn = "Caring for you among your family";
    public const string InternalName = "MediCareAI";
    public const string SelfIntroductionAr = "أنا يرعاني، رفيقك الصحي الذكي. نرعاك بين أهلك.";
    public const string SelfIntroductionEn = "I am Yaraani, your smart health companion.";
    public const string WelcomeGreetingAr = "مرحبًا بك، أنا يرعاني، رفيقك الصحي الذكي. هل ترغب في إجراء فحص صحي، أم لديك مشكلة صحية تود الحديث عنها؟";
    public const string ExamStartPhraseAr = "بالتأكيد، لنبدأ الفحص. سأرشدك خطوة بخطوة.";
    public const string DevelopersReplyAr = "طوّرني فريق من المهندسين: زياد الإدريسي، ومحمد عباس، وأيمن المطري. وعزان الأسودي، وأكرم النويرة، ومحمد المخلافي، ومحمد زبارة.";
    public const string SupervisorReplyAr = "مشرفة تطويري هي المهندسة سعاد العرامي.";

    // Match only complete public-identity questions, not unrelated or medical requests.
    public static string? ProjectCreditsReply(string? message)
    {
        var text = Regex.Replace((message ?? "").Normalize(System.Text.NormalizationForm.FormKC), @"[\u064B-\u065F\u0670\u0640]", "");
        text = Regex.Replace(text, "[أإآٱ]", "ا").Replace('ى', 'ي').Replace('ة', 'ه');
        text = Regex.Replace(Regex.Replace(text.Trim(), @"[؟?!.,،؛:]+$", "").Trim(), @"\s+", " ");
        if (Regex.IsMatch(text, @"^(?:(?:من|مين) (?:هو |هي )?(?:المشرف|المشرفه|مشرف|مشرفه)(?: (?:التطوير|تطويرك|تطوير المشروع|عليك|علي تطويرك|علي المشروع|التطوير عليك|التطوير علي المشروع))?|(?:من|مين) (?:مشرفك|مشرفتك|يشرف علي تطويرك|اشرف علي تطويرك|اشرف عليك|يشرف عليك)|(?:ما|ايش|وش|شو) (?:اسم )?(?:مشرفك|مشرفتك|مشرف التطوير|اسم المشرف))$")) return SupervisorReplyAr;
        if (Regex.IsMatch(text, @"^(?:(?:من|مين) (?:هم )?(?:مطوريك|مطورينك|مطورك|المطورون|المطورين|المطورين حقك|فريق تطويرك|فريق التطوير|فريق تطوير المشروع|طورك|صممك|برمجك|عملك|سواك|قام بتطويرك|قام ببرمجتك)|(?:ما|ايش|وش|شو) (?:اسماء|اسامي|اسم) (?:مطوريك|مطورينك|المطورين|فريق تطويرك|فريق التطوير))$")) return DevelopersReplyAr;
        return null;
    }
}
