using MediCareAI.Domain;

namespace MediCareAI.Application;

public sealed record DeviceRegistration(string? DeviceId);

public sealed record SessionStart(string? DeviceId);

public sealed record LoginRequest(string? Username, string? Password);

public sealed record AuthenticatedActor(
    string Username,
    AppRole Role,
    string AuthMethod,
    DateTimeOffset? ExpiresAtUtc,
    string? SessionTokenHashHex = null)
{
    public string RoleName => Role == AppRole.Admin ? "admin" : "user";
}

public sealed record AssistantChatRequest(
    Guid? SessionId,
    string? Message,
    string? DeviceId = null,
    bool ExternalAiConsent = false,
    string? Channel = null);

// Voice conversation context is request-scoped, never persisted by this endpoint.
public sealed record VoiceConversationTurn(string? Role, string? Content);
public sealed record VoiceConversationRequest(
    string? Message,
    Guid? SessionId = null,
    bool ExternalAiConsent = false,
    IReadOnlyList<VoiceConversationTurn?>? History = null);

public sealed record AiTokenUsage(
    int PromptTokens,
    int CompletionTokens,
    int TotalTokens);

public sealed record AssistantHistoryResponse(
    Guid SessionId,
    string DeviceId,
    IReadOnlyList<AssistantMessageRecord> Messages,
    string Channel = "text");

public sealed record AssistantChatResponse(
    Guid ReplyId,
    Guid? SessionId,
    string? DeviceId,
    string Language,
    string Reply,
    string Provider,
    string ProviderStatus,
    bool Simulation,
    DateTimeOffset CreatedAtUtc,
    SessionContextSummary ContextSummary,
    IReadOnlyList<string> SafetyFlags,
    bool Persisted = true,
    string? Model = null,
    AiTokenUsage? Usage = null,
    string? SpokenReply = null,
    string Channel = "text",
    ExamResultSnapshot? ExamSnapshot = null);

public sealed record UserPreferencesUpdateRequest(
    bool? AutoSaveVoiceSummaries = null,
    bool? ExternalAiConsentDefault = null,
    bool? VoicePrivacyPromptCompleted = null);

public sealed record AiPromptContext(
    ExamSession? Session,
    Reading? LatestReading,
    SessionContextSummary Summary,
    IReadOnlyList<AssistantMessageRecord> RecentHistory,
    string UserMessage,
    IReadOnlyList<string> SafetyFlags,
    string Channel = "text",
    ExamResultSnapshot? Snapshot = null,
    IReadOnlyList<HistoricalSummarySnippet>? HistoricalContext = null);

public sealed record AiProviderResult(
    string Reply,
    string Provider,
    string ProviderStatus,
    bool IsSimulated,
    string? Model = null,
    AiTokenUsage? Usage = null,
    string? SpokenReply = null);

public enum AiProviderFailureKind
{
    Unavailable,
    AuthenticationFailed,
    RateLimited,
    UpstreamServerError,
    NetworkError,
    InvalidResponse,
    BadRequest
}

public sealed class AiProviderException(
    AiProviderFailureKind kind,
    string message,
    Exception? innerException = null) : Exception(message, innerException)
{
    public AiProviderFailureKind Kind { get; } = kind;
}

public sealed class AiProviderUnavailableException(string message) : Exception(message);

public interface IAiProvider
{
    string Name { get; }
    bool IsAvailable { get; }
    string Mode { get; }
    string? Model => null;
    bool RequiresExternalConsent => false;
    bool SupportsStreaming => false;
    Task<AiProviderResult> GenerateReplyAsync(AiPromptContext context, CancellationToken cancellationToken);

    async IAsyncEnumerable<string> StreamReplyTokensAsync(
        AiPromptContext context,
        [System.Runtime.CompilerServices.EnumeratorCancellation] CancellationToken cancellationToken)
    {
        var result = await GenerateReplyAsync(context, cancellationToken);
        if (!string.IsNullOrEmpty(result.Reply))
            yield return result.Reply;
    }
}

public sealed record SpeechWorkerHealth(
    bool Available,
    string SttEngine,
    string TtsEngine,
    string VadEngine,
    string Device);

public sealed record SpeechSynthesisOutcome(
    int StatusCode,
    byte[]? WavBytes = null,
    string? Provider = null,
    string? DiagnosticCode = null,
    double? QueueWaitMs = null,
    double? InferenceMs = null);

public sealed record SpeechTranscriptionOutcome(
    int StatusCode,
    string? Text = null,
    string? Language = null,
    double? DurationMs = null,
    string? DiagnosticCode = null,
    double? QueueWaitMs = null,
    double? InferenceMs = null);

public interface ISpeechWorkerClient
{
    bool IsConfigured { get; }
    Uri? BaseUri { get; }
    Task<SpeechWorkerHealth> GetHealthAsync(CancellationToken cancellationToken);
    Task<SpeechTranscriptionOutcome> TranscribePcm16Async(byte[] pcm16Bytes, string languageHint, CancellationToken cancellationToken);
    Task<SpeechSynthesisOutcome> SynthesizeAsync(string text, string language, CancellationToken cancellationToken);
}

public interface IRealtimeEventBus
{
    void PublishReading(Reading reading);
    void PublishSession(ExamSession session);
    void PublishDevice(DeviceInfo device);
}

public sealed record IngestAttempt(IngestResult Status, Reading? StoredReading = null);

public interface ISimulationStore
{
    bool Register(string id, byte[] hash);
    IReadOnlyList<DeviceInfo> Devices();
    bool Authenticate(string id, byte[] hash);
    bool Exists(string id);
    bool Revoke(string id);
    DeviceActiveSessionSync? RecordHeartbeat(string deviceId, byte[] hash, DateTimeOffset seenAtUtc, TimeSpan onlineWindow);
    DeviceActiveSessionSync? GetDeviceActiveSession(string deviceId, byte[] hash, DateTimeOffset nowUtc, TimeSpan onlineWindow);
    IngestAttempt TryIngest(Reading reading, byte[] hash, bool valid);
    IReadOnlyList<Reading> Readings(string id, int limit);

    (SessionChange Status, ExamSession? Session) StartSession(string deviceId);
    (SessionChange Status, ExamSession? Session) EndSession(Guid id, string outcome);
    IReadOnlyList<ExamSession> Sessions(string? deviceId);
    ExamDetails? SessionDetails(Guid id);

    int CountAssistantUserTurns(Guid sessionId, string channel = "text");
    AssistantStoreResult TryAppendAssistantTurn(
        Guid sessionId,
        AssistantMessageRecord userMessage,
        AssistantMessageRecord assistantMessage,
        int maxUserTurns,
        string channel = "text");
    IReadOnlyList<AssistantMessageRecord> RecentAssistantMessages(Guid sessionId, int limit, string channel = "text");
    IReadOnlyList<AssistantMessageRecord> AllAssistantMessages(Guid sessionId, string channel = "text");

    UserPreferencesRecord GetUserPreferences(string username);
    UserPreferencesRecord SaveUserPreferences(UserPreferencesRecord preferences);
    VoiceConversationSummary? UpsertConversationSummary(VoiceConversationSummary summary);
    IReadOnlyList<VoiceConversationSummary> ListConversationSummaries(string ownerUsername, string? query = null, int limit = 50);
    VoiceConversationSummary? GetConversationSummary(string ownerUsername, Guid id);
    bool DeleteConversationSummary(string ownerUsername, Guid id);
}
