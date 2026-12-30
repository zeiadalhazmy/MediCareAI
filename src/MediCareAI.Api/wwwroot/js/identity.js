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
  // Public project credits. Full names are for the UI; spoken replies use first and last names only.
  developerNamesAr: Object.freeze(["زياد علي عايض الادريسي","محمد رشاد عباس","ايمن رضوان المطري","عزان سامي الاسودي","اكرم علي النويرة","محمد عبدالفتاح المخلافي","محمد حمود زبارة"]),
  supervisorNameAr: 'سعاد العرامي',
  developersReplyAr: 'طوّرني فريق من المهندسين: زياد الإدريسي، ومحمد عباس، وأيمن المطري. وعزان الأسودي، وأكرم النويرة، ومحمد المخلافي، ومحمد زبارة.',
  supervisorReplyAr: 'مشرفة تطويري هي المهندسة سعاد العرامي.',
  identityQuestionPattern:
    /^(?:من أنت|من انت|مين أنت|مين انت|ما اسمك|ما إسمك|ايش اسمك|إيش اسمك|وش اسمك|شو اسمك|اسمك|ما هو اسمك|عرفني بنفسك|عرّفني بنفسك|ما هو يرعاني|من هو يرعاني|who are you|what is your name)[؟?!.\s]*$/iu,
});

// Exact, normalized identity questions; never match mixed medical or emergency requests.
export function projectCreditsReply(text) {
  const normalized = String(text ?? '').normalize('NFKC')
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
    .replace(/[أإآٱ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه')
    .trim().replace(/[؟?!.,،؛:]+$/g, '').trim().replace(/\s+/g, ' ');
  if (/^(?:(?:من|مين) (?:هو |هي )?(?:المشرف|المشرفه|مشرف|مشرفه)(?: (?:التطوير|تطويرك|تطوير المشروع|عليك|علي تطويرك|علي المشروع|التطوير عليك|التطوير علي المشروع))?|(?:من|مين) (?:مشرفك|مشرفتك|يشرف علي تطويرك|اشرف علي تطويرك|اشرف عليك|يشرف عليك)|(?:ما|ايش|وش|شو) (?:اسم )?(?:مشرفك|مشرفتك|مشرف التطوير|اسم المشرف))$/u.test(normalized)) return PRODUCT_IDENTITY.supervisorReplyAr;
  if (/^(?:(?:من|مين) (?:هم )?(?:مطوريك|مطورينك|مطورك|المطورون|المطورين|المطورين حقك|فريق تطويرك|فريق التطوير|فريق تطوير المشروع|طورك|صممك|برمجك|عملك|سواك|قام بتطويرك|قام ببرمجتك)|(?:ما|ايش|وش|شو) (?:اسماء|اسامي|اسم) (?:مطوريك|مطورينك|المطورين|فريق تطويرك|فريق التطوير))$/u.test(normalized)) return PRODUCT_IDENTITY.developersReplyAr;
  return null;
}
