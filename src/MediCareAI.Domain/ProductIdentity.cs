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
    public const string WelcomeGreetingAr = "مرحبًا، أنا يرعاني، رفيقك الصحي الذكي. نرعاك بين أهلك، كيف يمكنني مساعدتك اليوم؟";
}
