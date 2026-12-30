using MediCareAI.Domain;

namespace MediCareAI.Application;

public enum AssistantChatStatus
{
    Ok,
    ValidationFailed,
    NotFound,
    OwnershipConflict,
    LimitReached,
    ConsentRequired,
    ProviderUnavailable,
    ProviderRateLimited,
    ProviderTimeout,
    ProviderError
}

public sealed record AssistantChatOutcome(
    AssistantChatStatus Status,
    AssistantChatResponse? Response = null,
    Dictionary<string, string[]>? ValidationErrors = null,
    string? ErrorMessage = null,
    string? ProviderName = null,
    string? ProviderStatus = null,
    Exception? FailureException = null);

public sealed record PreparedVoiceStream(
    AssistantChatOutcome? ImmediateOutcome,
    AiPromptContext? PromptContext = null,
    string Language = "ar",
    SessionContextSummary? Summary = null,
    ExamResultSnapshot? Snapshot = null,
    Guid? SessionId = null,
    string? DeviceId = null,
    IReadOnlyList<string>? SafetyFlags = null,
    IDisposable? ConcurrencyLease = null);

public sealed class AssistantUseCases(
    ISimulationStore store,
    IAiProvider provider,
    TimeSpan providerTimeout,
    TimeSpan staleThreshold)
{
    // Bounded global local-demo budget; no conversation text or user identifier retained.
    private readonly object voiceBudgetLock = new();
    private DateTimeOffset voiceBudgetStart = DateTimeOffset.MinValue;
    private int voiceRequests;
    private readonly SemaphoreSlim voiceConcurrency = new(2, 2);

    public IAiProvider Provider => provider;
    public TimeSpan ProviderTimeout => providerTimeout;

    public Task<AssistantChatOutcome> ChatAsync(
        AssistantChatRequest input,
        CancellationToken requestAborted,
        string? ownerUsername = null,
        bool allowLegacyUnowned = true,
        OptionalHealthProfileAiContext? optionalProfile = null,
        IReadOnlyList<HistoricalSummarySnippet>? historicalContext = null,
        ExamComparison? previousComparison = null) =>
        ChatCoreAsync(input, null, false, historicalContext, ownerUsername, allowLegacyUnowned, optionalProfile, previousComparison, requestAborted);

    public Task<AssistantChatOutcome> VoiceAsync(
        VoiceConversationRequest input,
        CancellationToken requestAborted,
        IReadOnlyList<HistoricalSummarySnippet>? historicalContext = null,
        string? ownerUsername = null,
        bool allowLegacyUnowned = false,
        OptionalHealthProfileAiContext? optionalProfile = null,
        ExamComparison? previousComparison = null) =>
        ChatCoreAsync(new AssistantChatRequest(input.SessionId, input.Message, ExternalAiConsent: input.ExternalAiConsent,
            Channel: AssistantPolicy.VoiceChannel), input.History, true, historicalContext, ownerUsername, allowLegacyUnowned, optionalProfile, previousComparison, requestAborted);

    /// <summary>
    /// Validates, checks deterministic emergency override, checks consent and concurrency,
    /// and prepares an authorized AiPromptContext for real-time SSE streaming over /ws/voice.
    /// </summary>
    public PreparedVoiceStream PrepareVoiceStream(
        VoiceConversationRequest input,
        IReadOnlyList<HistoricalSummarySnippet>? historicalContext = null,
        string? ownerUsername = null,
        bool allowLegacyUnowned = false,
        OptionalHealthProfileAiContext? optionalProfile = null,
        ExamComparison? previousComparison = null)
    {
        var req = new AssistantChatRequest(
            input.SessionId,
            input.Message,
            ExternalAiConsent: input.ExternalAiConsent,
            Channel: AssistantPolicy.VoiceChannel);
        var errors = ValidateCoreInput(req, input.History, transient: true);
        if (errors.Count > 0)
            return new PreparedVoiceStream(new AssistantChatOutcome(AssistantChatStatus.ValidationFailed, ValidationErrors: errors));

        var sessionId = req.SessionId;
        var message = req.Message!.Trim();
        var details = sessionId.HasValue ? store.SessionDetails(sessionId.Value) : null;
        if (sessionId.HasValue && (details is null ||
            (ownerUsername is not null && !OwnershipRule.CanAccessOwnedRecord(details.Session.OwnerUsername, ownerUsername, allowLegacyUnowned))))
        {
            return new PreparedVoiceStream(new AssistantChatOutcome(AssistantChatStatus.NotFound, ErrorMessage: "Exam session not found."));
        }

        var nowUtc = DateTimeOffset.UtcNow;
        var summary = details is null
            ? new SessionContextSummary("none", 0, null, null, "unavailable", false,
                ["temperatureC", "heartRateBpm", "spo2Percent", "objectDetected"], [])
            : SessionContextEvaluator.Evaluate(details, nowUtc, staleThreshold);
        var profileOwner = details?.Session.OwnerUsername ?? ownerUsername;
        var profileHeightCm = string.IsNullOrWhiteSpace(profileOwner)
            ? null
            : store.GetHealthProfile(profileOwner)?.HeightCm;
        var snapshot = details is null
            ? null
            : ExamResultSnapshotEvaluator.Build(details, nowUtc, staleThreshold, profileHeightCm);
        var assessment = AssistantPolicy.Assess(message);
        var language = AssistantPolicy.DetectLanguage(message);

        // Deterministic emergency override ALWAYS fires BEFORE any external LLM call or streaming.
        if (assessment.IsEmergency)
        {
            var emergencyReply = AssistantPolicy.BuildEmergencyReply(language);
            var emergencySpoken = SpeechTextFormatter.FormatForSpeech(emergencyReply, language);
            var emergencyReplyId = Guid.NewGuid();
            var emergencyTimestamp = DateTimeOffset.UtcNow;
            IReadOnlyList<string> emergencyFlags = [.. assessment.SafetyFlags, "transient_voice"];
            return new PreparedVoiceStream(new AssistantChatOutcome(
                AssistantChatStatus.Ok,
                Response: new AssistantChatResponse(
                    emergencyReplyId,
                    sessionId,
                    details?.Session.DeviceId,
                    language,
                    emergencyReply,
                    "policy",
                    "emergency_override",
                    true,
                    emergencyTimestamp,
                    summary,
                    emergencyFlags,
                    Persisted: false,
                    SpokenReply: emergencySpoken,
                    Channel: AssistantPolicy.VoiceChannel,
                    ExamSnapshot: snapshot)));
        }

        // Public credits are a local reply; preserve validation, ownership and emergency priority.
        var creditsReply = ProductIdentity.ProjectCreditsReply(message);
        if (creditsReply is not null)
            return new PreparedVoiceStream(new AssistantChatOutcome(AssistantChatStatus.Ok,
                Response: new AssistantChatResponse(Guid.NewGuid(), sessionId, details?.Session.DeviceId,
                    language, creditsReply, "policy", "project_identity", true, nowUtc, summary,
                    [.. assessment.SafetyFlags, "transient_voice"], Persisted: false,
                    SpokenReply: creditsReply, Channel: AssistantPolicy.VoiceChannel, ExamSnapshot: snapshot)));

        if (provider.RequiresExternalConsent && !req.ExternalAiConsent)
        {
            var consentMsg = string.Equals(language, "en", StringComparison.Ordinal)
                ? "Explicit consent is required before sending anonymized session measurement context to the external AI provider. Local session data and emergency guidance remain available."
                : "يلزم تأكيد الموافقة الصريحة قبل إرسال سياق القراءات التجريبية (دون بيانات شخصية) إلى مزود الذكاء الاصطناعي الخارجي. تبقى القراءات المحلية وإرشادات الطوارئ متاحة.";
            return new PreparedVoiceStream(new AssistantChatOutcome(
                AssistantChatStatus.ConsentRequired,
                ErrorMessage: consentMsg,
                ProviderName: provider.Name,
                ProviderStatus: "consent_required"));
        }

        if (!TryReserveVoiceRequest() || !voiceConcurrency.Wait(0))
            return new PreparedVoiceStream(new AssistantChatOutcome(AssistantChatStatus.LimitReached, ErrorMessage: "المساعد مشغول مؤقتًا. حاول بعد قليل."));

        IReadOnlyList<AssistantMessageRecord> recentHistory = (input.History ?? [])
            .Select(turn => new AssistantMessageRecord(Guid.Empty, turn!.Role!, turn.Content!, "transient", nowUtc))
            .ToArray();
        var latestReading = details is not null && details.Readings.Count > 0 ? details.Readings[^1] : null;
        var promptContext = new AiPromptContext(
            details?.Session,
            latestReading,
            summary,
            recentHistory,
            message,
            assessment.SafetyFlags,
            AssistantPolicy.VoiceChannel,
            snapshot,
            historicalContext,
            optionalProfile,
            previousComparison);

        return new PreparedVoiceStream(
            ImmediateOutcome: null,
            PromptContext: promptContext,
            Language: language,
            Summary: summary,
            Snapshot: snapshot,
            SessionId: sessionId,
            DeviceId: details?.Session.DeviceId,
            SafetyFlags: [.. assessment.SafetyFlags, "transient_voice"],
            ConcurrencyLease: new SemaphoreReleaseGuard(voiceConcurrency));
    }

    public AssistantChatOutcome MapStreamingFailure(Exception ex) => ex switch
    {
        AiProviderUnavailableException => new AssistantChatOutcome(
            AssistantChatStatus.ProviderUnavailable,
            ErrorMessage: "خدمة المساعد الذكي غير متاحة أو غير مهيأة حاليًا؛ يمكنك متابعة استعراض الجلسة والقراءات المحلية بشكل طبيعي.",
            ProviderName: provider.Name,
            ProviderStatus: "unavailable"),
        AiProviderException apiEx => MapProviderException(apiEx, provider.Name),
        OperationCanceledException cancelEx => new AssistantChatOutcome(
            AssistantChatStatus.ProviderTimeout,
            ErrorMessage: "انتهت مهلة انتظار رد المساعد الذكي؛ تبقى القياسات والجلسة المحلية متاحة ويمكنك المحاولة لاحقًا.",
            ProviderName: provider.Name,
            ProviderStatus: "timeout",
            FailureException: cancelEx),
        _ => new AssistantChatOutcome(
            AssistantChatStatus.ProviderError,
            ErrorMessage: "تعذر توليد رد المساعد الذكي مؤقتًا؛ تبقى القراءات وسجل الجلسة متاحين محليًا.",
            ProviderName: provider.Name,
            ProviderStatus: "error",
            FailureException: ex)
    };

    private sealed class SemaphoreReleaseGuard(SemaphoreSlim sem) : IDisposable
    {
        private int _released;
        public void Dispose()
        {
            if (Interlocked.Exchange(ref _released, 1) == 0)
                sem.Release();
        }
    }

    private static Dictionary<string, string[]> ValidateCoreInput(
        AssistantChatRequest input,
        IReadOnlyList<VoiceConversationTurn?>? history,
        bool transient)
    {
        var errors = AssistantPolicy.ValidateInput(input);
        if (transient && input.SessionId is null) errors.Remove("sessionId");
        if (transient && history is not null &&
            (history.Count > 10 || history.Count % 2 != 0 ||
             history.Select((turn, i) => turn is null || turn.Role != (i % 2 == 0 ? "user" : "assistant")
                || string.IsNullOrWhiteSpace(turn.Content) || turn.Content.Length > AssistantPolicy.MaxMessageLength
                || turn.Content.Any(ch => char.IsControl(ch) && ch is not ('\n' or '\r' or '\t'))).Any(invalid => invalid)))
            errors["history"] = ["Provide up to five complete user/assistant turns, each at most 1000 characters."];
        return errors;
    }

    private bool TryReserveVoiceRequest()
    {
        lock (voiceBudgetLock)
        {
            var now = DateTimeOffset.UtcNow;
            if (now - voiceBudgetStart >= TimeSpan.FromMinutes(1))
            {
                voiceBudgetStart = now;
                voiceRequests = 0;
            }
            if (voiceRequests >= 30) return false;
            voiceRequests++;
            return true;
        }
    }

    private async Task<AssistantChatOutcome> ChatCoreAsync(
        AssistantChatRequest input, IReadOnlyList<VoiceConversationTurn?>? history,
        bool transient, IReadOnlyList<HistoricalSummarySnippet>? historicalContext,
        string? ownerUsername, bool allowLegacyUnowned, OptionalHealthProfileAiContext? optionalProfile,
        ExamComparison? previousComparison,
        CancellationToken requestAborted)
    {
        var errors = ValidateCoreInput(input, history, transient);
        if (errors.Count > 0)
            return new AssistantChatOutcome(AssistantChatStatus.ValidationFailed, ValidationErrors: errors);

        var sessionId = input.SessionId;
        var message = input.Message!.Trim();
        var channel = AssistantPolicy.NormalizeChannel(input.Channel) ?? AssistantPolicy.TextChannel;
        var details = sessionId.HasValue ? store.SessionDetails(sessionId.Value) : null;
        if (sessionId.HasValue && (details is null ||
            (ownerUsername is not null && !OwnershipRule.CanAccessOwnedRecord(details.Session.OwnerUsername, ownerUsername, allowLegacyUnowned))))
        {
            return new AssistantChatOutcome(AssistantChatStatus.NotFound, ErrorMessage: "Exam session not found.");
        }
        if (input.DeviceId is not null && !string.Equals(details?.Session.DeviceId, input.DeviceId, StringComparison.Ordinal))
            return new AssistantChatOutcome(AssistantChatStatus.OwnershipConflict, ErrorMessage: "Session does not belong to the specified device.");

        var nowUtc = DateTimeOffset.UtcNow;
        var summary = details is null
            ? new SessionContextSummary("none", 0, null, null, "unavailable", false,
                ["temperatureC", "heartRateBpm", "spo2Percent", "objectDetected"], [])
            : SessionContextEvaluator.Evaluate(details, nowUtc, staleThreshold);
        var profileOwner = details?.Session.OwnerUsername ?? ownerUsername;
        var profileHeightCm = string.IsNullOrWhiteSpace(profileOwner)
            ? null
            : store.GetHealthProfile(profileOwner)?.HeightCm;
        var snapshot = details is null
            ? null
            : ExamResultSnapshotEvaluator.Build(details, nowUtc, staleThreshold, profileHeightCm);
        var assessment = AssistantPolicy.Assess(message);
        var language = AssistantPolicy.DetectLanguage(message);

        if (assessment.IsEmergency)
        {
            var emergencyReply = AssistantPolicy.BuildEmergencyReply(language);
            var emergencySpoken = SpeechTextFormatter.FormatForSpeech(emergencyReply, language);
            var emergencyReplyId = Guid.NewGuid();
            var emergencyTimestamp = DateTimeOffset.UtcNow;
            var emergencySaved = transient ? AssistantStoreResult.LimitReached : store.TryAppendAssistantTurn(
                sessionId!.Value,
                new AssistantMessageRecord(Guid.NewGuid(), "user", message, "policy", nowUtc),
                new AssistantMessageRecord(emergencyReplyId, "assistant", emergencyReply, "policy", emergencyTimestamp),
                AssistantPolicy.MaxUserTurnsPerSession,
                channel);

            if (emergencySaved == AssistantStoreResult.NotFound)
                return new AssistantChatOutcome(AssistantChatStatus.NotFound, ErrorMessage: "Exam session not found.");

            var persisted = emergencySaved == AssistantStoreResult.Saved;
            IReadOnlyList<string> safetyFlags = persisted
                ? assessment.SafetyFlags
                : [.. assessment.SafetyFlags, transient ? "transient_voice" : "not_persisted_storage_limit"];

            return new AssistantChatOutcome(
                AssistantChatStatus.Ok,
                Response: new AssistantChatResponse(
                    emergencyReplyId,
                    sessionId,
                    details?.Session.DeviceId,
                    language,
                    emergencyReply,
                    "policy",
                    "emergency_override",
                    true,
                    emergencyTimestamp,
                    summary,
                    safetyFlags,
                    persisted,
                    SpokenReply: emergencySpoken,
                    Channel: channel,
                    ExamSnapshot: snapshot));
        }

        var currentTurns = transient ? 0 : store.CountAssistantUserTurns(sessionId!.Value, channel);
        if (currentTurns >= AssistantPolicy.MaxUserTurnsPerSession)
        {
            return new AssistantChatOutcome(
                AssistantChatStatus.LimitReached,
                ErrorMessage: $"Session conversation limit reached ({AssistantPolicy.MaxUserTurnsPerSession} messages).");
        }

        var creditsReply = ProductIdentity.ProjectCreditsReply(message);
        if (creditsReply is not null)
        {
            requestAborted.ThrowIfCancellationRequested();
            var creditsReplyId = Guid.NewGuid();
            var creditsSaved = transient ? AssistantStoreResult.Saved : store.TryAppendAssistantTurn(
                sessionId!.Value,
                new AssistantMessageRecord(Guid.NewGuid(), "user", message, "policy", nowUtc),
                new AssistantMessageRecord(creditsReplyId, "assistant", creditsReply, "policy", nowUtc),
                AssistantPolicy.MaxUserTurnsPerSession, channel);
            if (creditsSaved == AssistantStoreResult.NotFound)
                return new AssistantChatOutcome(AssistantChatStatus.NotFound, ErrorMessage: "Exam session not found.");
            if (creditsSaved == AssistantStoreResult.LimitReached)
                return new AssistantChatOutcome(AssistantChatStatus.LimitReached, ErrorMessage: $"Session conversation limit reached ({AssistantPolicy.MaxUserTurnsPerSession} messages).");
            return new AssistantChatOutcome(AssistantChatStatus.Ok,
                Response: new AssistantChatResponse(creditsReplyId, sessionId, details?.Session.DeviceId,
                    language, creditsReply, "policy", "project_identity", true, nowUtc, summary,
                    transient ? [.. assessment.SafetyFlags, "transient_voice"] : assessment.SafetyFlags,
                    Persisted: !transient, SpokenReply: creditsReply, Channel: channel, ExamSnapshot: snapshot));
        }

        if (provider.RequiresExternalConsent && !input.ExternalAiConsent)
        {
            var consentMsg = string.Equals(language, "en", StringComparison.Ordinal)
                ? "Explicit consent is required before sending anonymized session measurement context to the external AI provider. Local session data and emergency guidance remain available."
                : "يلزم تأكيد الموافقة الصريحة قبل إرسال سياق القراءات التجريبية (دون بيانات شخصية) إلى مزود الذكاء الاصطناعي الخارجي. تبقى القراءات المحلية وإرشادات الطوارئ متاحة.";
            return new AssistantChatOutcome(
                AssistantChatStatus.ConsentRequired,
                ErrorMessage: consentMsg,
                ProviderName: provider.Name,
                ProviderStatus: "consent_required");
        }

        IReadOnlyList<AssistantMessageRecord> recentHistory = transient
            ? (history ?? []).Select(turn => new AssistantMessageRecord(Guid.Empty, turn!.Role!, turn.Content!, "transient", nowUtc)).ToArray()
            : store.RecentAssistantMessages(sessionId!.Value, AssistantPolicy.RecentHistoryMessageLimit, channel);
        var latestReading = details is not null && details.Readings.Count > 0 ? details.Readings[^1] : null;
        var promptContext = new AiPromptContext(
            details?.Session,
            latestReading,
            summary,
            recentHistory,
            message,
            assessment.SafetyFlags,
            channel,
            snapshot,
            historicalContext,
            optionalProfile,
            previousComparison);

        if (transient && (!TryReserveVoiceRequest() || !voiceConcurrency.Wait(0)))
            return new AssistantChatOutcome(AssistantChatStatus.LimitReached, ErrorMessage: "المساعد مشغول مؤقتًا. حاول بعد قليل.");

        AiProviderResult providerResult;
        try
        {
            using (var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(requestAborted))
            {
                timeoutCts.CancelAfter(providerTimeout);
                try
                {
                    providerResult = await provider.GenerateReplyAsync(promptContext, timeoutCts.Token);
                }
                catch (AiProviderUnavailableException)
                {
                    return new AssistantChatOutcome(
                        AssistantChatStatus.ProviderUnavailable,
                        ErrorMessage: "خدمة المساعد الذكي غير متاحة أو غير مهيأة حاليًا؛ يمكنك متابعة استعراض الجلسة والقراءات المحلية بشكل طبيعي.",
                        ProviderName: provider.Name,
                        ProviderStatus: "unavailable");
                }
                catch (AiProviderException ex)
                {
                    return MapProviderException(ex, provider.Name);
                }
                catch (OperationCanceledException ex) when (!requestAborted.IsCancellationRequested)
                {
                    return new AssistantChatOutcome(
                        AssistantChatStatus.ProviderTimeout,
                        ErrorMessage: "انتهت مهلة انتظار رد المساعد الذكي؛ تبقى القياسات والجلسة المحلية متاحة ويمكنك المحاولة لاحقًا.",
                        ProviderName: provider.Name,
                        ProviderStatus: "timeout",
                        FailureException: ex);
                }
                catch (OperationCanceledException) when (requestAborted.IsCancellationRequested) { throw; }
                catch (Exception ex)
                {
                    return new AssistantChatOutcome(
                        AssistantChatStatus.ProviderError,
                        ErrorMessage: "تعذر توليد رد المساعد الذكي مؤقتًا؛ تبقى القراءات وسجل الجلسة متاحين محليًا.",
                        ProviderName: provider.Name,
                        ProviderStatus: "error",
                        FailureException: ex);
                }
            }

        }
        finally
        {
            if (transient) voiceConcurrency.Release();
        }

        requestAborted.ThrowIfCancellationRequested();
        var spokenReply = string.IsNullOrWhiteSpace(providerResult.SpokenReply)
            ? SpeechTextFormatter.FormatForSpeech(providerResult.Reply, language)
            : SpeechTextFormatter.FormatForSpeech(providerResult.SpokenReply, language);

        var replyId = Guid.NewGuid();
        var replyTimestamp = DateTimeOffset.UtcNow;
        var saved = transient ? AssistantStoreResult.Saved : store.TryAppendAssistantTurn(
            sessionId!.Value,
            new AssistantMessageRecord(Guid.NewGuid(), "user", message, providerResult.Provider, nowUtc),
            new AssistantMessageRecord(replyId, "assistant", providerResult.Reply, providerResult.Provider, replyTimestamp),
            AssistantPolicy.MaxUserTurnsPerSession,
            channel);

        if (saved == AssistantStoreResult.NotFound)
            return new AssistantChatOutcome(AssistantChatStatus.NotFound, ErrorMessage: "Exam session not found.");
        if (saved == AssistantStoreResult.LimitReached)
        {
            return new AssistantChatOutcome(
                AssistantChatStatus.LimitReached,
                ErrorMessage: $"Session conversation limit reached ({AssistantPolicy.MaxUserTurnsPerSession} messages).");
        }

        return new AssistantChatOutcome(
            AssistantChatStatus.Ok,
            Response: new AssistantChatResponse(
                replyId,
                sessionId,
                details?.Session.DeviceId,
                language,
                providerResult.Reply,
                providerResult.Provider,
                providerResult.ProviderStatus,
                providerResult.IsSimulated,
                replyTimestamp,
                summary,
                transient ? [.. assessment.SafetyFlags, "transient_voice"] : assessment.SafetyFlags,
                !transient,
                providerResult.Model,
                providerResult.Usage,
                spokenReply,
                channel,
                snapshot));
    }

    private static AssistantChatOutcome MapProviderException(AiProviderException ex, string providerName) => ex.Kind switch
    {
        AiProviderFailureKind.Unavailable => new AssistantChatOutcome(
            AssistantChatStatus.ProviderUnavailable,
            ErrorMessage: "خدمة المساعد الذكي غير متاحة أو غير مهيأة حاليًا؛ يمكنك متابعة استعراض الجلسة والقراءات المحلية بشكل طبيعي.",
            ProviderName: providerName,
            ProviderStatus: "unavailable"),
        AiProviderFailureKind.AuthenticationFailed => new AssistantChatOutcome(
            AssistantChatStatus.ProviderError,
            ErrorMessage: "تعذر التحقق من صلاحية مفتاح مزود الذكاء الاصطناعي على الخادم؛ تبقى القراءات وسجل الجلسة متاحين محليًا.",
            ProviderName: providerName,
            ProviderStatus: "auth_error",
            FailureException: ex),
        AiProviderFailureKind.RateLimited => new AssistantChatOutcome(
            AssistantChatStatus.ProviderRateLimited,
            ErrorMessage: "تم تجاوز حد طلبات مزود الذكاء الاصطناعي مؤقتًا؛ يرجى المحاولة بعد قليل. تبقى القراءات المحلية متاحة.",
            ProviderName: providerName,
            ProviderStatus: "rate_limited",
            FailureException: ex),
        AiProviderFailureKind.UpstreamServerError => new AssistantChatOutcome(
            AssistantChatStatus.ProviderError,
            ErrorMessage: "يواجه مزود الذكاء الاصطناعي عطلًا مؤقتًا؛ تبقى القراءات وسجل الجلسة متاحين محليًا.",
            ProviderName: providerName,
            ProviderStatus: "upstream_error",
            FailureException: ex),
        AiProviderFailureKind.NetworkError => new AssistantChatOutcome(
            AssistantChatStatus.ProviderError,
            ErrorMessage: "تعذر الاتصال الشبكي بمزود الذكاء الاصطناعي؛ تبقى القراءات وسجل الجلسة متاحين محليًا.",
            ProviderName: providerName,
            ProviderStatus: "network_error",
            FailureException: ex),
        AiProviderFailureKind.InvalidResponse => new AssistantChatOutcome(
            AssistantChatStatus.ProviderError,
            ErrorMessage: "أعاد مزود الذكاء الاصطناعي استجابة غير صالحة أو فارغة؛ تبقى القراءات وسجل الجلسة متاحين محليًا.",
            ProviderName: providerName,
            ProviderStatus: "invalid_response",
            FailureException: ex),
        _ => new AssistantChatOutcome(
            AssistantChatStatus.ProviderError,
            ErrorMessage: "تعذر توليد رد المساعد الذكي مؤقتًا؛ تبقى القراءات وسجل الجلسة متاحين محليًا.",
            ProviderName: providerName,
            ProviderStatus: "error",
            FailureException: ex)
    };

    public AssistantHistoryResponse? GetHistory(
        Guid sessionId,
        string channel = AssistantPolicy.TextChannel,
        string? ownerUsername = null,
        bool allowLegacyUnowned = true)
    {
        var normalized = AssistantPolicy.NormalizeChannel(channel) ?? AssistantPolicy.TextChannel;
        var details = store.SessionDetails(sessionId);
        if (details is null) return null;
        if (ownerUsername is not null && !OwnershipRule.CanAccessOwnedRecord(details.Session.OwnerUsername, ownerUsername, allowLegacyUnowned))
            return null;
        var messages = store.AllAssistantMessages(sessionId, normalized);
        return new AssistantHistoryResponse(sessionId, details.Session.DeviceId, messages, normalized);
    }
}
