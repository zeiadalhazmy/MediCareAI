namespace MediCareAI.Domain;

public enum AppRole
{
    User = 1,
    Admin = 2
}

public enum IngestResult
{
    Accepted,
    Duplicate,
    DuplicateConflict,
    Unauthorized,
    Invalid,
    SessionConflict
}

public enum SessionChange
{
    Success,
    NotFound,
    Conflict
}

public enum AssistantStoreResult
{
    Saved,
    NotFound,
    LimitReached
}

public static class DeviceConnectionStatus
{
    public const string Online = "online";
    public const string Offline = "offline";
    public const string NeverSeen = "never_seen";
}

public sealed record DeviceInfo(
    string DeviceId,
    bool Active,
    DateTimeOffset? LastSeenUtc = null,
    string ConnectionStatus = DeviceConnectionStatus.NeverSeen);

public sealed record DeviceActiveSessionSync(
    string DeviceId,
    bool Active,
    DateTimeOffset? LastSeenUtc,
    string ConnectionStatus,
    DateTimeOffset ServerTimeUtc,
    ExamSession? ActiveSession,
    ExamSession? LastEndedSession = null);

public sealed record ReadingInput(
    string? DeviceId,
    decimal? TemperatureC,
    int? HeartRateBpm,
    decimal? Spo2Percent,
    bool? ObjectDetected,
    Guid? SessionId = null,
    string? MeasurementId = null);

public sealed record Reading(
    Guid Id,
    string DeviceId,
    DateTimeOffset ReceivedAtUtc,
    decimal? TemperatureC,
    int? HeartRateBpm,
    decimal? Spo2Percent,
    bool? ObjectDetected,
    string Source,
    Guid? SessionId = null,
    string? MeasurementId = null);

public sealed record ExamSession(
    Guid Id,
    string DeviceId,
    string Status,
    DateTimeOffset StartedAtUtc,
    DateTimeOffset? EndedAtUtc,
    string Source = "simulation");

public sealed record CapturedMetric(
    decimal Value,
    Guid ReadingId,
    DateTimeOffset CapturedAtUtc,
    string Provenance);

public sealed record ExamResultSnapshot(
    Guid SessionId,
    string DeviceId,
    string SessionStatus,
    DateTimeOffset StartedAtUtc,
    DateTimeOffset? EndedAtUtc,
    int TotalReadings,
    CapturedMetric? SurfaceTemperatureC,
    CapturedMetric? HeartRateBpm,
    CapturedMetric? Spo2Percent,
    bool? LatestObjectDetected,
    DateTimeOffset? LatestReadingAtUtc,
    bool IsLiveCurrent,
    bool HasAnyAcceptedMeasurement,
    IReadOnlyList<string> MissingFields,
    string CompletionStatus = "empty",
    bool HasConfirmedStableMeasurement = false,
    string StabilityStatus = "empty",
    IReadOnlyList<string>? ConfirmedFields = null);

public sealed record ExamDetails(
    ExamSession Session,
    IReadOnlyList<Reading> Readings,
    ExamResultSnapshot? Snapshot = null);

public sealed record AssistantMessageRecord(
    Guid Id,
    string Role,
    string Content,
    string Provider,
    DateTimeOffset CreatedAtUtc);

public sealed record SessionContextSummary(
    string SessionStatus,
    int ReadingCount,
    Guid? LatestReadingId,
    DateTimeOffset? LatestReadingAtUtc,
    string Reliability,
    bool IsStale,
    IReadOnlyList<string> MissingFields,
    IReadOnlyList<string> UnreliableFields);

public sealed record UserPreferencesRecord(
    string Username,
    bool AutoSaveVoiceSummaries,
    bool ExternalAiConsentDefault,
    bool VoicePrivacyPromptCompleted,
    DateTimeOffset UpdatedAtUtc);

public sealed record VoiceConversationSummary(
    Guid Id,
    string OwnerUsername,
    DateTimeOffset StartedAtUtc,
    DateTimeOffset? EndedAtUtc,
    int DurationSeconds,
    int TurnCount,
    string Title,
    string Topic,
    string ConciseSummary,
    IReadOnlyList<string> ReportedSymptoms,
    IReadOnlyList<Guid> LinkedExamIds,
    string GuidanceProvided,
    IReadOnlyList<string> FollowUpRecommendations,
    string Status,
    DateTimeOffset UpdatedAtUtc);

public sealed record VoiceConversationSummaryDetail(
    VoiceConversationSummary Summary,
    IReadOnlyList<ExamResultSnapshot> LinkedExams);

public sealed record HistoricalSummarySnippet(
    Guid SummaryId,
    DateTimeOffset StartedAtUtc,
    string Title,
    string Topic,
    string ConciseSummary,
    IReadOnlyList<string> ReportedSymptoms,
    string GuidanceProvided,
    IReadOnlyList<string> FollowUpRecommendations,
    IReadOnlyList<ExamResultSnapshot> LinkedExams);
