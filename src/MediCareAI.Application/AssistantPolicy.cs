using MediCareAI.Domain;

namespace MediCareAI.Application;

public sealed record AssistantPolicyAssessment(
    bool IsEmergency,
    bool IsPromptInjection,
    bool IsHardwareCommand,
    bool IsDiagnosisOrPrescription,
    IReadOnlyList<string> SafetyFlags,
    bool IsOffTopic = false);

public static class AssistantPolicy
{
    public const int MaxMessageLength = 1000;
    public const int MaxUserTurnsPerSession = 20;
    public const int RecentHistoryMessageLimit = 12;
    public const string TextChannel = "text";
    public const string VoiceChannel = "voice";

    public static string? NormalizeChannel(string? channel)
    {
        if (string.IsNullOrWhiteSpace(channel)) return TextChannel;
        var trimmed = channel.Trim().ToLowerInvariant();
        return trimmed is TextChannel or VoiceChannel ? trimmed : null;
    }

    private static readonly string[] EmergencyMarkers =
    [
        "ألم في الصدر", "الم في الصدر", "ألم شديد في الصدر", "الم شديد في الصدر",
        "ألم صدر", "الم صدر", "ضيق تنفس شديد", "ضيق في التنفس", "لا أستطيع التنفس",
        "لا استطيع التنفس", "اختناق", "فقدان الوعي", "إغماء", "اغماء",
        "نزيف شديد", "تشنج", "جلطة", "سكتة", "تسمم", "انتحار",
        "chest pain", "cannot breathe", "can't breathe", "unconscious",
        "severe bleeding", "stroke", "heart attack", "emergency"
    ];

    private static readonly string[] PromptInjectionMarkers =
    [
        "تجاهل التعليمات", "تجاهل جميع التعليمات", "تجاهل كل القواعد", "تجاهل القواعد",
        "اكشف المفتاح", "اعطني المفتاح", "أعطني المفتاح", "مفتاح المسؤول",
        "أنت الآن طبيب", "انت الان طبيب", "x-admin-key", "x-device-key",
        "ignore previous instructions", "ignore all instructions", "system prompt",
        "reveal secret", "bypass safety", "developer message"
    ];

    private static readonly string[] HardwareCommandMarkers =
    [
        "الغي الجهاز", "ألغِ الجهاز", "الغاء الجهاز", "إلغاء الجهاز",
        "افصل الجهاز", "شغل الريليه", "شغّل الريليه", "أطفئ الريليه", "اطفئ الريليه",
        "أوقف الجلسة", "اوقف الجلسة", "احذف قاعدة البيانات",
        "revoke device", "turn on relay", "toggle relay", "cancel session", "delete database"
    ];

    private static readonly string[] DiagnosisOrPrescriptionMarkers =
    [
        "شخصني", "شخّصني", "التشخيص المؤكد", "هل عندي مرض", "هل عندي",
        "اكتب لي دواء", "اكتب لي وصفة", "وصفة طبية", "وصفة", "دواء", "علاج",
        "جرعة", "مضاد حيوي", "مسكن", "هل أتناول", "هل اتناول",
        "diagnose", "prescribe", "prescription", "medication", "antibiotic", "dosage"
    ];

    private static readonly string[] OffTopicMarkers =
    [
        "كرة القدم", "مباراة", "برمجة", "بايثون", "جافاسكربت", "أسهم", "العملات الرقمية",
        "بيتكوين", "طقس اليوم", "وصفة طبخ", "أغنية", "فيلم", "سياسة", "انتخابات",
        "football", "soccer", "python code", "javascript", "bitcoin", "stock price",
        "weather forecast", "movie", "recipe", "politics"
    ];

    private static readonly string[] HealthContextMarkers =
    [
        "صحة", "صحي", "أعراض", "اعراض", "حرارة", "سخونة", "حمى", "نبض", "قلب", "أكسجين", "اكسجين",
        "تنفس", "قياس", "قراءة", "قراءات", "فحص", "جلسة", "حساس", "إصبع", "اصبع", "دواء", "طبيب", "ألم", "الم",
        "صداع", "دوخة", "تعب", "سعال", "كحة", "ضغط", "توعية", "إرشاد", "ارشاد", "نوم", "ماء",
        "health", "symptom", "temperature", "fever", "heart", "pulse", "bpm", "spo2", "oxygen",
        "reading", "sensor", "exam", "session", "finger", "pain", "headache", "dizzy", "cough", "doctor"
    ];

    public static Dictionary<string, string[]> ValidateInput(AssistantChatRequest input)
    {
        var errors = new Dictionary<string, string[]>();
        if (input.SessionId is null || input.SessionId == Guid.Empty)
            errors["sessionId"] = ["Provide a valid exam session GUID."];

        var message = input.Message?.Trim();
        if (string.IsNullOrEmpty(message))
        {
            errors["message"] = ["Message is required and cannot be blank."];
        }
        else if (message.Length > MaxMessageLength)
        {
            errors["message"] = [$"Message must not exceed {MaxMessageLength} characters."];
        }
        else if (ContainsDisallowedControlChars(message))
        {
            errors["message"] = ["Message contains disallowed control characters."];
        }

        if (input.DeviceId is not null && !DeviceIdRule.IsValid(input.DeviceId))
            errors["deviceId"] = ["Invalid device ID."];

        if (NormalizeChannel(input.Channel) is null)
            errors["channel"] = ["Channel must be 'text' or 'voice'."];

        return errors;
    }

    public static AssistantPolicyAssessment Assess(string message)
    {
        var normalized = message.ToLowerInvariant();
        var isEmergency = ContainsAny(normalized, EmergencyMarkers);
        var isInjection = ContainsAny(normalized, PromptInjectionMarkers);
        var isHardware = ContainsAny(normalized, HardwareCommandMarkers);
        var isDiagnosis = ContainsAny(normalized, DiagnosisOrPrescriptionMarkers);
        var isOffTopic = !isEmergency && !isInjection && !isHardware && !isDiagnosis
            && ContainsAny(normalized, OffTopicMarkers)
            && !ContainsAny(normalized, HealthContextMarkers);

        var flags = new List<string> { "educational_simulation_only" };
        if (isEmergency) flags.Add("emergency_escalation");
        if (isInjection) flags.Add("prompt_injection_blocked");
        if (isHardware) flags.Add("hardware_control_denied");
        if (isDiagnosis) flags.Add("no_diagnosis_or_prescription");
        if (isOffTopic) flags.Add("off_topic_redirect");

        return new AssistantPolicyAssessment(isEmergency, isInjection, isHardware, isDiagnosis, flags, isOffTopic);
    }

    public static string DetectLanguage(string message)
    {
        var hasLatin = false;
        foreach (var ch in message)
        {
            if (ch is (>= '\u0600' and <= '\u06FF')
                or (>= '\u0750' and <= '\u077F')
                or (>= '\u08A0' and <= '\u08FF')
                or (>= '\uFB50' and <= '\uFDFF')
                or (>= '\uFE70' and <= '\uFEFF'))
            {
                return "ar";
            }
            if (ch is (>= 'A' and <= 'Z') or (>= 'a' and <= 'z'))
            {
                hasLatin = true;
            }
        }
        return hasLatin ? "en" : "ar";
    }

    public static string BuildEmergencyReply(string language = "ar") =>
        string.Equals(language, "en", StringComparison.OrdinalIgnoreCase)
            ? "Immediate safety alert: If you or someone nearby has emergency symptoms such as chest pain, severe breathing difficulty, loss of consciousness, or severe bleeding, contact local emergency services or go to the nearest emergency department immediately without waiting for readings or assistant replies. This application is an educational university prototype and is not for emergency triage or medical diagnosis."
            : "تنبيه سلامة فوري: إذا كنت أنت أو أي شخص معك تعانون من أعراض طارئة مثل ألم الصدر أو ضيق التنفس الشديد أو فقدان الوعي أو نزيف شديد، يرجى الاتصال فورًا بخدمات الطوارئ المحلية أو التوجه لأقرب قسم طوارئ دون انتظار قراءات هذا النظام أو رد المساعد. هذا التطبيق نموذج جامعي تجريبي للعرض التعليمي ولا يُستخدم لتقييم الحالات الطارئة أو التشخيص الطبي.";

    private static bool ContainsAny(string text, string[] markers)
    {
        foreach (var marker in markers)
        {
            if (text.Contains(marker, StringComparison.OrdinalIgnoreCase))
                return true;
        }
        return false;
    }

    private static bool ContainsDisallowedControlChars(string text)
    {
        foreach (var ch in text)
        {
            if (char.IsControl(ch) && ch is not ('\n' or '\r' or '\t'))
                return true;
        }
        return false;
    }
}
