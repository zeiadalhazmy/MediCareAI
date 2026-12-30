/**
 * Centralized public-facing product identity for Yaraani (يرعاني).
 * Retains MediCareAI strictly for internal technical identifiers and APIs.
 */
export const PRODUCT_IDENTITY = Object.freeze({
  publicNameAr: 'يرعاني',
  publicNameEn: 'Yaraani',
  sloganAr: 'نرعاك بين أهلك',
  internalName: 'MediCareAI',
  pageTitle: 'يرعاني — نرعاك بين أهلك',
  selfIntroductionAr: 'أنا يرعاني، رفيقك الصحي الذكي. نرعاك بين أهلك.',
  welcomeGreetingAr:
    'مرحبًا بك، أنا يرعاني، رفيقك الصحي الذكي. هل ترغب في إجراء فحص صحي، أم لديك مشكلة صحية تود الحديث عنها؟',
  examStartPhraseAr: 'بالتأكيد، لنبدأ الفحص. سأرشدك خطوة بخطوة.',
  managementGreetingAr:
    'مرحبًا بك في المساعد الصوتي لتطبيق يرعاني. جهاز الفحص متصل وجاهز الآن. يمكنك قول ابدأ الفحص أو طرح أي سؤال صحي توعوي.',
  defaultCaptionReadyAr: 'مرحبًا، أنا يرعاني. تحدث معي مباشرة في أي وقت.',
  defaultCaptionGestureAr: 'مرحبًا، أنا يرعاني. اضغط «ابدأ المحادثة» لمرة واحدة للسماح بالميكروفون والبدء التلقائي.',
  defaultCaptionStoppedAr: 'المحادثة الصوتية متوقفة. اضغط «ابدأ المحادثة» متى شئت.',
  educationalBadgeAr: 'نموذج جامعي للتوعية والقياسات التجريبية',
  identityQuestionPattern:
    /^(?:من أنت|من انت|مين أنت|مين انت|ما اسمك|ما إسمك|ايش اسمك|إيش اسمك|وش اسمك|شو اسمك|اسمك|ما هو اسمك|عرفني بنفسك|عرّفني بنفسك|ما هو يرعاني|من هو يرعاني|who are you|what is your name)[؟?!.\s]*$/iu,
});
