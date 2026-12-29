using MediCareAI.Domain;

namespace MediCareAI.Application;

public sealed record DeviceRegistration(string? DeviceId);

public sealed record SessionStart(string? DeviceId, string? Scope = null);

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

// Voice conversation context is request-scoped; optional ConversationId enables consent-gated
// structured summary checkpointing in hybrid/HTTP mode without ever storing raw audio or verbatim logs.
public sealed record VoiceConversationTurn(string? Role, string? Content);
public sealed record VoiceConversationRequest(
    string? Message,
    Guid? SessionId = null,
    bool ExternalAiConsent = false,
    IReadOnlyList<VoiceConversationTurn?>? History = null,
    Guid? ContinueSummaryId = null,
    Guid? ConversationId = null);

public sealed record LinkSummaryExamRequest(Guid SessionId);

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
    bool? VoicePrivacyPromptCompleted = null,
    bool? ProactiveRemindersEnabled = null,
    bool? BrowserNotificationsEnabled = null,
    bool? SensitiveNotificationPreview = null,
    bool? ShareRemindersWithAiConsent = null,
    string? PreferredTimeZoneId = null);

public sealed record CreateReminderRequest(
    string? Title,
    string? Notes = null,
    string? Category = "custom",
    string? ExamScope = null,
    string? ScheduleType = "once",
    string? TimeZoneId = null,
    DateTimeOffset? ScheduledAtUtc = null,
    string? LocalDate = null,
    string? LocalTime = null,
    IReadOnlyList<int>? DaysOfWeek = null,
    int? IntervalMinutes = null,
    bool Enabled = true,
    Guid? LinkedSummaryId = null,
    string? LinkedSymptom = null,
    string? IdempotencyKey = null);

public sealed record UpdateReminderRequest(
    string? Title = null,
    string? Notes = null,
    string? Category = null,
    string? ExamScope = null,
    string? ScheduleType = null,
    string? TimeZoneId = null,
    DateTimeOffset? ScheduledAtUtc = null,
    string? LocalDate = null,
    string? LocalTime = null,
    IReadOnlyList<int>? DaysOfWeek = null,
    int? IntervalMinutes = null,
    bool? Enabled = null,
    int? ExpectedVersion = null);

public sealed record SnoozeReminderRequest(int? Minutes = 15);
public sealed record SetReminderEnabledRequest(bool Enabled);
public sealed record ClaimDueRemindersRequest(IReadOnlyList<Guid>? ReminderIds = null);
public sealed record ReserveDueRemindersRequest(IReadOnlyList<Guid>? ReminderIds = null, int? ReservationSeconds = 45);
public sealed record AckReminderDeliveryRequest(string? ReservationToken, IReadOnlyList<Guid>? ReminderIds = null);
public sealed record ReleaseReminderReservationRequest(string? ReservationToken, IReadOnlyList<Guid>? ReminderIds = null);

public sealed record ReminderStoreMutationResult(
    bool Found,
    bool VersionConflict,
    bool Changed,
    PersonalReminder? Reminder);

public sealed record SymptomFollowUpCheckInRequest(
    string? SymptomKey,
    string? SymptomLabelAr,
    string? Status,
    string? Note = null,
    Guid? SourceSummaryId = null);

public sealed record UserHealthProfileUpdateRequest(
    string? PreferredName = null,
    int? AgeYears = null,
    string? BirthDate = null,
    string? ChronicConditions = null,
    string? Allergies = null,
    string? CurrentMedications = null,
    bool? ShareWithAiConsent = null,
    decimal? HeightCm = null);

public sealed record OptionalHealthProfileAiContext(
    int? AgeYears,
    string? ChronicConditions,
    string? Allergies,
    string? CurrentMedications,
    decimal? HeightCm = null);

public sealed record AiPromptContext(
    ExamSession? Session,
    Reading? LatestReading,
    SessionContextSummary Summary,
    IReadOnlyList<AssistantMessageRecord> RecentHistory,
    string UserMessage,
    IReadOnlyList<string> SafetyFlags,
    string Channel = "text",
    ExamResultSnapshot? Snapshot = null,
    IReadOnlyList<HistoricalSummarySnippet>? HistoricalContext = null,
    OptionalHealthProfileAiContext? OptionalHealthProfile = null,
    ExamComparison? PreviousComparison = null);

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
    void PublishReading(Reading reading, string? sessionOwnerUsername = null);
    void PublishSession(ExamSession session);
    void PublishDevice(DeviceInfo device);
    void PublishReminder(PersonalReminder reminder, bool isDueNotification = false);
    void PublishStationEvent(string? targetOwnerUsername, object payload);
}

public sealed record IngestAttempt(IngestResult Status, Reading? StoredReading = null);

public interface ISimulationStore
{
    bool Register(string id, byte[] hash);
    IReadOnlyList<DeviceInfo> Devices();
    bool Authenticate(string id, byte[] hash);
    bool Exists(string id);
    bool Revoke(string id);
    DeviceActiveSessionSync? RecordHeartbeat(string deviceId, byte[] hash, DateTimeOffset seenAtUtc, TimeSpan onlineWindow, DeviceHeartbeatMetadata? metadata = null);
    DeviceActiveSessionSync? GetDeviceActiveSession(string deviceId, byte[] hash, DateTimeOffset nowUtc, TimeSpan onlineWindow);
    IngestAttempt TryIngest(Reading reading, byte[] hash, bool valid);
    IReadOnlyList<Reading> Readings(string id, int limit);
    IReadOnlyList<Reading> ReadingsForActor(string id, int limit, string? ownerUsername, bool includeUnownedLegacy);

    (SessionChange Status, ExamSession? Session) StartSession(string deviceId, string? ownerUsername = null, string examScope = "full");
    (SessionChange Status, ExamSession? Session) EndSession(Guid id, string outcome);
    IReadOnlyList<ExamSession> Sessions(string? deviceId, string? ownerUsername = null, bool includeUnownedLegacy = false, int? limit = null);
    ExamDetails? SessionDetails(Guid id);
    SessionCapacitySnapshot GetSessionCapacity(string ownerUsername);
    SessionCapacityPolicy SessionCapacityPolicy { get; }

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
    UserHealthProfile? GetHealthProfile(string username);
    UserHealthProfile SaveHealthProfile(UserHealthProfile profile);
    bool DeleteHealthProfile(string username);
    VoiceConversationSummary? UpsertConversationSummary(VoiceConversationSummary summary);
    IReadOnlyList<VoiceConversationSummary> ListConversationSummaries(string ownerUsername, string? query = null, int limit = 50);
    VoiceConversationSummary? GetConversationSummary(string ownerUsername, Guid id);
    bool DeleteConversationSummary(string ownerUsername, Guid id);

    (PersonalReminder? Reminder, bool Created, bool CapacityExceeded) CreateReminder(PersonalReminder reminder, int maxPerUser = ReminderScheduleRule.MaxRemindersPerUser);
    ReminderStoreMutationResult MutateReminder(string ownerUsername, Guid id, Func<PersonalReminder, PersonalReminder?> transform, int? expectedVersion = null);
    PersonalReminder? GetReminder(string ownerUsername, Guid id);
    IReadOnlyList<PersonalReminder> ListReminders(string ownerUsername);
    IReadOnlyList<PersonalReminder> ListAllEnabledReminders();
    IReadOnlyList<PersonalReminder> ClaimUnannouncedDueReminders(string ownerUsername, DateTimeOffset nowUtc, IReadOnlyList<Guid>? filterIds);
    ReminderReservationResult ReserveDueReminders(string ownerUsername, DateTimeOffset nowUtc, TimeSpan ttl, IReadOnlyList<Guid>? filterIds = null);
    IReadOnlyList<Guid> AcknowledgeReminderDelivery(string ownerUsername, string reservationToken, DateTimeOffset nowUtc, IReadOnlyList<Guid>? filterIds = null);
    IReadOnlyList<Guid> ReleaseReminderReservation(string ownerUsername, string reservationToken, DateTimeOffset nowUtc, IReadOnlyList<Guid>? filterIds = null);
    bool DeleteReminder(string ownerUsername, Guid id);

    SymptomFollowUpCheckIn AddFollowUpCheckIn(SymptomFollowUpCheckIn checkIn);
    IReadOnlyList<SymptomFollowUpCheckIn> ListFollowUpCheckIns(string ownerUsername, int limit = 30);

    PhysicalStationBinding? GetStation(string stationId);
    IReadOnlyList<PhysicalStationBinding> ListStations();
    PhysicalStationBinding UpsertStation(PhysicalStationBinding binding);
}
