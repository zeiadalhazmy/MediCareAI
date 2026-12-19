namespace MediCareAI.Domain;

public enum AppRole
{
    User = 1,
    Admin = 2
}

public enum IngestResult
{
    Accepted,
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

public sealed record DeviceInfo(string DeviceId, bool Active);

public sealed record ReadingInput(
    string? DeviceId,
    decimal? TemperatureC,
    int? HeartRateBpm,
    decimal? Spo2Percent,
    bool? ObjectDetected,
    Guid? SessionId = null);

public sealed record Reading(
    Guid Id,
    string DeviceId,
    DateTimeOffset ReceivedAtUtc,
    decimal? TemperatureC,
    int? HeartRateBpm,
    decimal? Spo2Percent,
    bool? ObjectDetected,
    string Source,
    Guid? SessionId = null);

public sealed record ExamSession(
    Guid Id,
    string DeviceId,
    string Status,
    DateTimeOffset StartedAtUtc,
    DateTimeOffset? EndedAtUtc,
    string Source = "simulation");

public sealed record ExamDetails(
    ExamSession Session,
    IReadOnlyList<Reading> Readings);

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
