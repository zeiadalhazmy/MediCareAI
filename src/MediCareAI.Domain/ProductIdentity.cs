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
}
