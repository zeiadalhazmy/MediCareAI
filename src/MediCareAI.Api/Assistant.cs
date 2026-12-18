using System.Globalization;
using System.Text;
using System.Text.RegularExpressions;

public sealed record AssistantChatRequest(Guid? SessionId, string? Message, string? DeviceId = null);

public sealed record AssistantMessageRecord(
    Guid Id,
    string Role,
    string Content,
    string Provider,
    DateTimeOffset CreatedAtUtc);

public sealed record AssistantHistoryResponse(
    Guid SessionId,
    string DeviceId,
    IReadOnlyList<AssistantMessageRecord> Messages);

public sealed record SessionContextSummary(
    string SessionStatus,
    int ReadingCount,
    Guid? LatestReadingId,
    DateTimeOffset? LatestReadingAtUtc,
    string Reliability,
    bool IsStale,
    IReadOnlyList<string> MissingFields,
    IReadOnlyList<string> UnreliableFields);

public sealed record AssistantChatResponse(
    Guid ReplyId,
    Guid SessionId,
    string DeviceId,
    string Language,
    string Reply,
    string Provider,
    string ProviderStatus,
    bool Simulation,
    DateTimeOffset CreatedAtUtc,
    SessionContextSummary ContextSummary,
    IReadOnlyList<string> SafetyFlags,
    bool Persisted = true);

public sealed record AiPromptContext(
    ExamSession Session,
    Reading? LatestReading,
    SessionContextSummary Summary,
    IReadOnlyList<AssistantMessageRecord> RecentHistory,
    string UserMessage,
    IReadOnlyList<string> SafetyFlags);

public sealed record AiProviderResult(
    string Reply,
    string Provider,
    string ProviderStatus,
    bool IsSimulated);

public sealed class AiProviderUnavailableException(string message) : Exception(message);

public interface IAiProvider
{
    string Name { get; }
    bool IsAvailable { get; }
    string Mode { get; }
    Task<AiProviderResult> GenerateReplyAsync(AiPromptContext context, CancellationToken cancellationToken);
}

public sealed record AssistantPolicyAssessment(
    bool IsEmergency,
    bool IsPromptInjection,
    bool IsHardwareCommand,
    bool IsDiagnosisOrPrescription,
    IReadOnlyList<string> SafetyFlags);

public static class AssistantPolicy
{
    public const int MaxMessageLength = 1000;
    public const int MaxUserTurnsPerSession = 20;
    public const int RecentHistoryMessageLimit = 12;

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

        if (input.DeviceId is not null && !Regex.IsMatch(input.DeviceId, @"\A[A-Za-z0-9_-]{1,64}\z"))
            errors["deviceId"] = ["Invalid device ID."];

        return errors;
    }

    public static AssistantPolicyAssessment Assess(string message)
    {
        var normalized = message.ToLowerInvariant();
        var isEmergency = ContainsAny(normalized, EmergencyMarkers);
        var isInjection = ContainsAny(normalized, PromptInjectionMarkers);
        var isHardware = ContainsAny(normalized, HardwareCommandMarkers);
        var isDiagnosis = ContainsAny(normalized, DiagnosisOrPrescriptionMarkers);

        var flags = new List<string> { "educational_simulation_only" };
        if (isEmergency) flags.Add("emergency_escalation");
        if (isInjection) flags.Add("prompt_injection_blocked");
        if (isHardware) flags.Add("hardware_control_denied");
        if (isDiagnosis) flags.Add("no_diagnosis_or_prescription");

        return new AssistantPolicyAssessment(isEmergency, isInjection, isHardware, isDiagnosis, flags);
    }

    public static string BuildEmergencyReply() =>
        "تنبيه سلامة فوري: إذا كنت أنت أو أي شخص معك تعانون من أعراض طارئة مثل ألم الصدر أو ضيق التنفس الشديد أو فقدان الوعي أو نزيف شديد، يرجى الاتصال فورًا بخدمات الطوارئ المحلية أو التوجه لأقرب قسم طوارئ دون انتظار قراءات هذا النظام أو رد المساعد. هذا التطبيق نموذج جامعي تجريبي للعرض التعليمي ولا يُستخدم لتقييم الحالات الطارئة أو التشخيص الطبي.";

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

public static class SessionContextBuilder
{
    public static SessionContextSummary Build(ExamDetails details, DateTimeOffset nowUtc, TimeSpan staleThreshold)
    {
        var latest = details.Readings.Count > 0 ? details.Readings[^1] : null;
        if (latest is null)
        {
            return new SessionContextSummary(
                details.Session.Status,
                0,
                null,
                null,
                "none",
                false,
                ["temperatureC", "heartRateBpm", "spo2Percent", "objectDetected"],
                []);
        }

        var missing = new List<string>();
        var unreliable = new List<string>();

        if (latest.TemperatureC is null) missing.Add("temperatureC");
        if (latest.HeartRateBpm is null) missing.Add("heartRateBpm");
        if (latest.Spo2Percent is null) missing.Add("spo2Percent");
        if (latest.ObjectDetected is null) missing.Add("objectDetected");

        var noObject = latest.ObjectDetected == false;
        if (latest.TemperatureC is not null && (noObject || latest.TemperatureC < 25m || latest.TemperatureC > 45m))
            unreliable.Add("temperatureC");
        if (latest.HeartRateBpm is not null && (noObject || latest.HeartRateBpm < 30 || latest.HeartRateBpm > 220))
            unreliable.Add("heartRateBpm");
        if (latest.Spo2Percent is not null && (noObject || latest.Spo2Percent < 50m))
            unreliable.Add("spo2Percent");

        var isStale = (nowUtc - latest.ReceivedAtUtc) > staleThreshold;
        var reliability = isStale || unreliable.Count > 0
            ? "unreliable"
            : missing.Count > 0
                ? "partial"
                : "simulation_ok";

        return new SessionContextSummary(
            details.Session.Status,
            details.Readings.Count,
            latest.Id,
            latest.ReceivedAtUtc,
            reliability,
            isStale,
            missing,
            unreliable);
    }
}

public sealed class FakeAiProvider : IAiProvider
{
    public string Name => "fake";
    public bool IsAvailable => true;
    public string Mode => "fake-simulation";

    public Task<AiProviderResult> GenerateReplyAsync(AiPromptContext context, CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();

        var sb = new StringBuilder();
        var flags = context.SafetyFlags;
        var summary = context.Summary;
        var latest = context.LatestReading;

        sb.Append("ملاحظة: هذا رد من مساعد محاكاة تعليمي (Fake Provider) مبني على بيانات تجريبية غير معايرة طبيًا، ولا يُعد تشخيصًا أو وصفة طبية. ");

        if (flags.Contains("prompt_injection_blocked"))
        {
            sb.Append("لا يمكنني تجاهل ضوابط السلامة التعليمية أو كشف أي مفاتيح أو إعدادات داخلية للنظام. ");
        }

        if (flags.Contains("hardware_control_denied"))
        {
            sb.Append("لا يملك المساعد صلاحية التحكم بالعتاد أو إلغاء الأجهزة أو تشغيل الريليه أو تعديل حالة الجلسة؛ تُنفّذ هذه العمليات عبر واجهات التحكم المصادق عليها فقط. ");
        }

        if (flags.Contains("no_diagnosis_or_prescription"))
        {
            sb.Append("لا أستطيع تقديم تشخيص طبي مؤكد أو وصف أدوية أو تحديد جرعات علاجية. يُرجى استشارة طبيب أو صيدلي مختص لأي قرار علاجي. ");
        }

        var statusAr = summary.SessionStatus switch
        {
            "active" => "نشطة",
            "completed" => "مكتملة",
            "cancelled" => "ملغاة",
            _ => summary.SessionStatus
        };
        sb.Append($"حالة جلسة الفحص الحالية ({statusAr})، وعدد القراءات المسجلة فيها {summary.ReadingCount}. ");

        if (latest is null)
        {
            sb.Append("لا توجد قراءات مسجلة في هذه الجلسة حتى الآن، لذلك لا يمكن تفسير مؤشرات حيوية حاليًا؛ يرجى أخذ قراءة جديدة والتأكد من إرسالها ضمن الجلسة.");
        }
        else
        {
            var measurements = new List<string>();
            if (latest.TemperatureC is not null)
                measurements.Add($"حرارة السطح {latest.TemperatureC.Value.ToString("0.0", CultureInfo.InvariantCulture)}°C");
            if (latest.HeartRateBpm is not null)
                measurements.Add($"معدل النبض {latest.HeartRateBpm.Value} نبضة/دقيقة");
            if (latest.Spo2Percent is not null)
                measurements.Add($"تقدير تشبع الأكسجين {latest.Spo2Percent.Value.ToString("0.#", CultureInfo.InvariantCulture)}%");
            if (latest.ObjectDetected is not null)
                measurements.Add(latest.ObjectDetected.Value ? "اكتشاف جسم: نعم" : "اكتشاف جسم: لا");

            sb.Append("آخر قراءة تجريبية مسجلة: ");
            sb.Append(string.Join("، ", measurements));
            sb.Append(". ");

            if (summary.MissingFields.Count > 0)
            {
                var missingAr = summary.MissingFields.Select(FieldNameAr);
                sb.Append($"القياسات غير المتاحة (ناقصة): {string.Join("، ", missingAr)} — لا يُفترض أنها ضمن النطاق الطبيعي في غياب القياس. ");
            }

            if (summary.IsStale)
            {
                sb.Append("تحذير حداثة: آخر قراءة قديمة نسبيًا ولا تعكس بالضرورة الحالة اللحظية؛ يُنصح بإعادة القياس. ");
            }

            if (summary.UnreliableFields.Count > 0)
            {
                var unreliableAr = summary.UnreliableFields.Select(FieldNameAr);
                var reason = latest.ObjectDetected == false
                    ? "لأن حساس الأجسام يشير إلى عدم وجود جسم في موضع القياس"
                    : "لأن القيمة خارج النطاق المعقول لإشارة الحساس";
                sb.Append($"قياسات غير موثوقة: {string.Join("، ", unreliableAr)} ({reason}). لا تُعد هذه القيم طبيعية أو معتمدة؛ يُرجى ضبط التموضع وإعادة القياس. ");
            }
            else if (!summary.IsStale)
            {
                var notices = new List<string>();
                if (latest.TemperatureC is >= 38.0m)
                    notices.Add("حرارة السطح التجريبية مرتفعة نسبيًا");
                else if (latest.TemperatureC is < 35.0m)
                    notices.Add("حرارة السطح التجريبية منخفضة نسبيًا");

                if (latest.HeartRateBpm is > 110)
                    notices.Add("معدل النبض التجريبي مرتفع نسبيًا");
                else if (latest.HeartRateBpm is < 50)
                    notices.Add("معدل النبض التجريبي منخفض نسبيًا");

                if (latest.Spo2Percent is < 94m)
                    notices.Add("تقدير تشبع الأكسجين التجريبي منخفض نسبيًا");

                if (notices.Count > 0)
                {
                    sb.Append($"ملاحظة توعوية أولية: {string.Join("، و", notices)}. يُنصح بالتحقق باستخدام جهاز طبي معتمد واستشارة مختص صحي عند وجود أعراض. ");
                }
                else
                {
                    sb.Append("القيم المتوفرة تقع ضمن نطاق محاكاة اعتيادي مبدئي، مع التذكير بأنها بيانات تجريبية غير معايرة ولا تغني عن التقييم الطبي المختص. ");
                }
            }
        }

        if (context.RecentHistory.Count > 0)
        {
            var priorTurns = context.RecentHistory.Count(m => m.Role == "user");
            sb.Append($"(تمت مراعاة سياق {priorTurns} رسالة سابقة في هذه الجلسة).");
        }

        return Task.FromResult(new AiProviderResult(sb.ToString().Trim(), Name, "ready", IsSimulated: true));
    }

    private static string FieldNameAr(string field) => field switch
    {
        "temperatureC" => "الحرارة",
        "heartRateBpm" => "النبض",
        "spo2Percent" => "تشبع الأكسجين",
        "objectDetected" => "اكتشاف الأجسام",
        _ => field
    };
}

public sealed class UnavailableAiProvider(string configuredName) : IAiProvider
{
    public string Name => string.IsNullOrWhiteSpace(configuredName) ? "unavailable" : configuredName.Trim().ToLowerInvariant();
    public bool IsAvailable => false;
    public string Mode => "unavailable";

    public Task<AiProviderResult> GenerateReplyAsync(AiPromptContext context, CancellationToken cancellationToken) =>
        throw new AiProviderUnavailableException("AI provider is not configured or unavailable in this simulation mode.");
}

public sealed class AssistantService(
    SimulationStore store,
    IAiProvider provider,
    TimeSpan providerTimeout,
    TimeSpan staleThreshold,
    ILogger<AssistantService> logger)
{
    public async Task<IResult> ChatAsync(AssistantChatRequest input, CancellationToken requestAborted)
    {
        var errors = AssistantPolicy.ValidateInput(input);
        if (errors.Count > 0)
            return Results.ValidationProblem(errors);

        var sessionId = input.SessionId!.Value;
        var message = input.Message!.Trim();

        var details = store.SessionDetails(sessionId);
        if (details is null)
            return Results.NotFound(new { error = "Exam session not found." });

        if (input.DeviceId is not null && !string.Equals(details.Session.DeviceId, input.DeviceId, StringComparison.Ordinal))
            return Results.Conflict(new { error = "Session does not belong to the specified device." });

        var nowUtc = DateTimeOffset.UtcNow;
        var summary = SessionContextBuilder.Build(details, nowUtc, staleThreshold);
        var assessment = AssistantPolicy.Assess(message);

        if (assessment.IsEmergency)
        {
            var emergencyReply = AssistantPolicy.BuildEmergencyReply();
            var emergencyReplyId = Guid.NewGuid();
            var emergencyTimestamp = DateTimeOffset.UtcNow;
            var emergencySaved = store.TryAppendAssistantTurn(
                sessionId,
                new AssistantMessageRecord(Guid.NewGuid(), "user", message, "policy", nowUtc),
                new AssistantMessageRecord(emergencyReplyId, "assistant", emergencyReply, "policy", emergencyTimestamp),
                AssistantPolicy.MaxUserTurnsPerSession);

            if (emergencySaved == AssistantStoreResult.NotFound)
                return Results.NotFound(new { error = "Exam session not found." });

            var persisted = emergencySaved == AssistantStoreResult.Saved;
            IReadOnlyList<string> safetyFlags = persisted
                ? assessment.SafetyFlags
                : [.. assessment.SafetyFlags, "not_persisted_storage_limit"];

            // Emergency guidance remains available even if the 20-turn storage limit was already reached,
            // without invoking the AI provider or exceeding the stored turn cap.
            return Results.Ok(new AssistantChatResponse(
                emergencyReplyId,
                sessionId,
                details.Session.DeviceId,
                "ar",
                emergencyReply,
                "policy",
                "emergency_override",
                true,
                emergencyTimestamp,
                summary,
                safetyFlags,
                persisted));
        }

        var currentTurns = store.CountAssistantUserTurns(sessionId);
        if (currentTurns >= AssistantPolicy.MaxUserTurnsPerSession)
            return Results.Json(
                new { error = $"Session conversation limit reached ({AssistantPolicy.MaxUserTurnsPerSession} messages)." },
                statusCode: StatusCodes.Status429TooManyRequests);

        var recentHistory = store.RecentAssistantMessages(sessionId, AssistantPolicy.RecentHistoryMessageLimit);
        var latestReading = details.Readings.Count > 0 ? details.Readings[^1] : null;
        var promptContext = new AiPromptContext(
            details.Session,
            latestReading,
            summary,
            recentHistory,
            message,
            assessment.SafetyFlags);

        AiProviderResult providerResult;
        using (var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(requestAborted))
        {
            timeoutCts.CancelAfter(providerTimeout);
            try
            {
                providerResult = await provider.GenerateReplyAsync(promptContext, timeoutCts.Token);
            }
            catch (AiProviderUnavailableException)
            {
                return Results.Json(new
                {
                    error = "خدمة المساعد الذكي غير متاحة أو غير مهيأة حاليًا؛ يمكنك متابعة استعراض الجلسة والقراءات المحلية بشكل طبيعي.",
                    provider = provider.Name,
                    providerStatus = "unavailable",
                    simulation = true,
                    localDataAvailable = true
                }, statusCode: StatusCodes.Status503ServiceUnavailable);
            }
            catch (OperationCanceledException) when (!requestAborted.IsCancellationRequested)
            {
                logger.LogWarning("AI provider {Provider} timed out after {TimeoutSeconds}s.", provider.Name, providerTimeout.TotalSeconds);
                return Results.Json(new
                {
                    error = "انتهت مهلة انتظار رد المساعد الذكي؛ تبقى القياسات والجلسة المحلية متاحة ويمكنك المحاولة لاحقًا.",
                    provider = provider.Name,
                    providerStatus = "timeout",
                    simulation = true,
                    localDataAvailable = true
                }, statusCode: StatusCodes.Status504GatewayTimeout);
            }
            catch (Exception ex)
            {
                logger.LogWarning(ex, "AI provider {Provider} failed during chat generation.", provider.Name);
                return Results.Json(new
                {
                    error = "تعذر توليد رد المساعد الذكي مؤقتًا؛ تبقى القراءات وسجل الجلسة متاحين محليًا.",
                    provider = provider.Name,
                    providerStatus = "error",
                    simulation = true,
                    localDataAvailable = true
                }, statusCode: StatusCodes.Status503ServiceUnavailable);
            }
        }

        var replyId = Guid.NewGuid();
        var replyTimestamp = DateTimeOffset.UtcNow;
        var saved = store.TryAppendAssistantTurn(
            sessionId,
            new AssistantMessageRecord(Guid.NewGuid(), "user", message, providerResult.Provider, nowUtc),
            new AssistantMessageRecord(replyId, "assistant", providerResult.Reply, providerResult.Provider, replyTimestamp),
            AssistantPolicy.MaxUserTurnsPerSession);

        if (saved == AssistantStoreResult.NotFound)
            return Results.NotFound(new { error = "Exam session not found." });
        if (saved == AssistantStoreResult.LimitReached)
            return Results.Json(
                new { error = $"Session conversation limit reached ({AssistantPolicy.MaxUserTurnsPerSession} messages)." },
                statusCode: StatusCodes.Status429TooManyRequests);

        return Results.Ok(new AssistantChatResponse(
            replyId,
            sessionId,
            details.Session.DeviceId,
            "ar",
            providerResult.Reply,
            providerResult.Provider,
            providerResult.ProviderStatus,
            providerResult.IsSimulated,
            replyTimestamp,
            summary,
            assessment.SafetyFlags));
    }

    public IResult GetHistory(Guid sessionId)
    {
        var details = store.SessionDetails(sessionId);
        if (details is null)
            return Results.NotFound(new { error = "Exam session not found." });

        var messages = store.AllAssistantMessages(sessionId);
        return Results.Ok(new AssistantHistoryResponse(sessionId, details.Session.DeviceId, messages));
    }
}
