using MediCareAI.Domain;

namespace MediCareAI.Application;

public enum AssistantChatStatus
{
    Ok,
    ValidationFailed,
    NotFound,
    OwnershipConflict,
    LimitReached,
    ProviderUnavailable,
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

public sealed class AssistantUseCases(
    ISimulationStore store,
    IAiProvider provider,
    TimeSpan providerTimeout,
    TimeSpan staleThreshold)
{
    public async Task<AssistantChatOutcome> ChatAsync(AssistantChatRequest input, CancellationToken requestAborted)
    {
        var errors = AssistantPolicy.ValidateInput(input);
        if (errors.Count > 0)
            return new AssistantChatOutcome(AssistantChatStatus.ValidationFailed, ValidationErrors: errors);

        var sessionId = input.SessionId!.Value;
        var message = input.Message!.Trim();

        var details = store.SessionDetails(sessionId);
        if (details is null)
            return new AssistantChatOutcome(AssistantChatStatus.NotFound, ErrorMessage: "Exam session not found.");

        if (input.DeviceId is not null && !string.Equals(details.Session.DeviceId, input.DeviceId, StringComparison.Ordinal))
            return new AssistantChatOutcome(AssistantChatStatus.OwnershipConflict, ErrorMessage: "Session does not belong to the specified device.");

        var nowUtc = DateTimeOffset.UtcNow;
        var summary = SessionContextEvaluator.Evaluate(details, nowUtc, staleThreshold);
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
                return new AssistantChatOutcome(AssistantChatStatus.NotFound, ErrorMessage: "Exam session not found.");

            var persisted = emergencySaved == AssistantStoreResult.Saved;
            IReadOnlyList<string> safetyFlags = persisted
                ? assessment.SafetyFlags
                : [.. assessment.SafetyFlags, "not_persisted_storage_limit"];

            return new AssistantChatOutcome(
                AssistantChatStatus.Ok,
                Response: new AssistantChatResponse(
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
        {
            return new AssistantChatOutcome(
                AssistantChatStatus.LimitReached,
                ErrorMessage: $"Session conversation limit reached ({AssistantPolicy.MaxUserTurnsPerSession} messages).");
        }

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
                return new AssistantChatOutcome(
                    AssistantChatStatus.ProviderUnavailable,
                    ErrorMessage: "خدمة المساعد الذكي غير متاحة أو غير مهيأة حاليًا؛ يمكنك متابعة استعراض الجلسة والقراءات المحلية بشكل طبيعي.",
                    ProviderName: provider.Name,
                    ProviderStatus: "unavailable");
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

        var replyId = Guid.NewGuid();
        var replyTimestamp = DateTimeOffset.UtcNow;
        var saved = store.TryAppendAssistantTurn(
            sessionId,
            new AssistantMessageRecord(Guid.NewGuid(), "user", message, providerResult.Provider, nowUtc),
            new AssistantMessageRecord(replyId, "assistant", providerResult.Reply, providerResult.Provider, replyTimestamp),
            AssistantPolicy.MaxUserTurnsPerSession);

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
                details.Session.DeviceId,
                "ar",
                providerResult.Reply,
                providerResult.Provider,
                providerResult.ProviderStatus,
                providerResult.IsSimulated,
                replyTimestamp,
                summary,
                assessment.SafetyFlags,
                true));
    }

    public AssistantHistoryResponse? GetHistory(Guid sessionId)
    {
        var details = store.SessionDetails(sessionId);
        if (details is null) return null;
        var messages = store.AllAssistantMessages(sessionId);
        return new AssistantHistoryResponse(sessionId, details.Session.DeviceId, messages);
    }
}
