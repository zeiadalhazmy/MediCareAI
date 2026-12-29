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
    Conflict,
    OwnerCapacityExceeded,
    GlobalCapacityExceeded
}

public sealed record SessionCapacityPolicy(
    int MaxSessionsPerOwner = SessionCapacityPolicy.DefaultMaxSessionsPerOwner,
    int MaxSessionsGlobal = SessionCapacityPolicy.DefaultMaxSessionsGlobal)
{
    public const int DefaultMaxSessionsPerOwner = 500;
    public const int DefaultMaxSessionsGlobal = 5000;
    public const int DefaultHistoryScanLimit = 500;

    public static SessionCapacityPolicy CreateClamped(int? maxPerOwner, int? maxGlobal)
    {
        var perOwner = Math.Clamp(maxPerOwner ?? DefaultMaxSessionsPerOwner, 1, 10_000);
        var global = Math.Clamp(maxGlobal ?? DefaultMaxSessionsGlobal, 1, 100_000);
        return new SessionCapacityPolicy(perOwner, global);
    }
}

public sealed record SessionCapacitySnapshot(
    int OwnerSessionCount,
    int MaxSessionsPerOwner,
    int RemainingForOwner,
    bool GlobalCeilingReached);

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

public sealed record DeviceHardwareDiagnostics(
    bool? MlxReady = null,
    bool? MaxReady = null,
    bool? DistanceReady = null,
    bool? MicReady = null,
    bool? SpeakerReady = null,
    string? AudioOutputSafetyMode = null,
    int? SampleRateHz = null,
    long? FreeHeapBytes = null,
    int? MaxPulseGapMs = null,
    string? ScaleState = null,
    int? DistanceMm = null,
    string? PositioningStatus = null,
    string? ProximityState = null,
    int? DistanceNoEchoCount = null);

public sealed record DeviceHeartbeatMetadata(
    bool? ScaleConnected = null,
    string? ScaleProtocol = null,
    bool? ScaleSupportsWeight = null,
    bool? ScaleSupportsBodyComp = null,
    bool? ScaleSelectionRequired = null,
    string? NodeRole = null,
    string? StationId = null,
    string? FirmwareVersion = null,
    bool? MlxReady = null,
    bool? MaxReady = null,
    bool? DistanceReady = null,
    bool? MicReady = null,
    bool? SpeakerReady = null,
    string? AudioOutputSafetyMode = null,
    int? SampleRateHz = null,
    long? FreeHeapBytes = null,
    int? MaxPulseGapMs = null,
    string? ScaleState = null,
    int? DistanceMm = null,
    string? PositioningStatus = null,
    string? ProximityState = null,
    int? DistanceNoEchoCount = null);

public sealed record DeviceInfo(
    string DeviceId,
    bool Active,
    DateTimeOffset? LastSeenUtc = null,
    string ConnectionStatus = DeviceConnectionStatus.NeverSeen,
    bool? ScaleConnected = null,
    string? ScaleProtocol = null,
    IReadOnlyList<string>? ScaleCapabilities = null,
    string? NodeRole = null,
    string? StationId = null,
    string? FirmwareVersion = null,
    DeviceHardwareDiagnostics? Diagnostics = null,
    string? ScaleState = null);

public sealed record PhysicalStationBinding(
    string StationId,
    string SensorDeviceId,
    string AudioDeviceId,
    string? BoundUsername,
    string LeaseMode,
    string AudioOwnerPreference,
    DateTimeOffset? BoundAtUtc,
    DateTimeOffset? ExpiresAtUtc,
    DateTimeOffset UpdatedAtUtc);

public sealed record StationStatusSnapshot(
    string StationId,
    string SensorDeviceId,
    string AudioDeviceId,
    bool IsBound,
    bool IsBoundToCurrentUser,
    string? BoundUsername,
    string LeaseMode,
    DateTimeOffset? ExpiresAtUtc,
    string AudioOwnerPreference,
    string ActiveAudioOwner,
    bool AudioNodeSocketConnected,
    bool AudioFallbackToBrowser,
    DeviceInfo? SensorNode,
    DeviceInfo? AudioNode,
    DateTimeOffset ServerTimeUtc);

public sealed record DeviceActiveSessionSync(
    string DeviceId,
    bool Active,
    DateTimeOffset? LastSeenUtc,
    string ConnectionStatus,
    DateTimeOffset ServerTimeUtc,
    ExamSession? ActiveSession,
    ExamSession? LastEndedSession = null,
    bool? ScaleConnected = null,
    string? ScaleProtocol = null,
    IReadOnlyList<string>? ScaleCapabilities = null);

public sealed record BodyCompositionMetrics(
    decimal? BodyFatPercent = null,
    decimal? BodyFatMassKg = null,
    decimal? MusclePercent = null,
    decimal? MuscleMassKg = null,
    decimal? BodyWaterPercent = null,
    decimal? BodyWaterMassKg = null,
    decimal? BoneMassKg = null,
    decimal? FatFreeMassKg = null,
    decimal? VisceralFatIndicator = null,
    int? BasalMetabolicRateKcal = null,
    int? MetabolicAgeYears = null,
    decimal? ImpedanceOhm = null,
    string? Source = null,
    string Provenance = "scale_estimate",
    Guid? ReadingId = null,
    DateTimeOffset? CapturedAtUtc = null,
    string? MeasurementCycleId = null)
{
    public bool HasAnyMetric =>
        BodyFatPercent.HasValue || BodyFatMassKg.HasValue ||
        MusclePercent.HasValue || MuscleMassKg.HasValue ||
        BodyWaterPercent.HasValue || BodyWaterMassKg.HasValue ||
        BoneMassKg.HasValue || FatFreeMassKg.HasValue ||
        VisceralFatIndicator.HasValue || BasalMetabolicRateKcal.HasValue ||
        MetabolicAgeYears.HasValue || ImpedanceOhm.HasValue;
}

public sealed record ReadingInput(
    string? DeviceId,
    decimal? TemperatureC,
    int? HeartRateBpm,
    decimal? Spo2Percent,
    bool? ObjectDetected,
    Guid? SessionId = null,
    string? MeasurementId = null,
    decimal? WeightKg = null,
    bool? WeightStable = null,
    string? WeightSource = null,
    BodyCompositionMetrics? BodyComposition = null,
    string? MeasurementCycleId = null,
    int? DistanceMm = null,
    string? PositioningStatus = null);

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
    string? MeasurementId = null,
    decimal? WeightKg = null,
    bool? WeightStable = null,
    string? WeightSource = null,
    BodyCompositionMetrics? BodyComposition = null,
    string? MeasurementCycleId = null,
    int? DistanceMm = null,
    string? PositioningStatus = null);

public sealed record ExamSession(
    Guid Id,
    string DeviceId,
    string Status,
    DateTimeOffset StartedAtUtc,
    DateTimeOffset? EndedAtUtc,
    string Source = "simulation",
    string? OwnerUsername = null,
    string ExamScope = "full");

public sealed record CapturedMetric(
    decimal Value,
    Guid ReadingId,
    DateTimeOffset CapturedAtUtc,
    string Provenance,
    string? Unit = null,
    string? Source = null,
    string? MeasurementKind = null);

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
    IReadOnlyList<string>? ConfirmedFields = null,
    string ExamScope = "full",
    IReadOnlyList<string>? RequiredFields = null,
    IReadOnlyList<string>? UnrequestedFields = null,
    CapturedMetric? WeightKg = null,
    CapturedMetric? Bmi = null,
    BodyCompositionMetrics? BodyComposition = null,
    decimal? HeightCmUsedForBmi = null);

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
    DateTimeOffset UpdatedAtUtc,
    bool ProactiveRemindersEnabled = false,
    bool BrowserNotificationsEnabled = false,
    bool SensitiveNotificationPreview = false,
    bool ShareRemindersWithAiConsent = false,
    string? PreferredTimeZoneId = null);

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

public sealed record UserHealthProfile(
    string Username,
    string? PreferredName,
    int? AgeYears,
    string? BirthDate,
    string? ChronicConditions,
    string? Allergies,
    string? CurrentMedications,
    bool ShareWithAiConsent,
    DateTimeOffset UpdatedAtUtc,
    decimal? HeightCm = null);

public sealed record HealthExamRecordSummary(
    Guid SessionId,
    string DeviceId,
    string ExamScope,
    string SessionStatus,
    DateTimeOffset StartedAtUtc,
    DateTimeOffset? EndedAtUtc,
    string CompletionStatus,
    string StabilityStatus,
    bool HasConfirmedStableMeasurement,
    CapturedMetric? SurfaceTemperatureC,
    CapturedMetric? HeartRateBpm,
    CapturedMetric? Spo2Percent,
    IReadOnlyList<string> MissingFields,
    IReadOnlyList<string> ConfirmedFields,
    int ReadingCount,
    string Source,
    int LinkedSummaryCount = 0,
    IReadOnlyList<string>? UnrequestedFields = null,
    CapturedMetric? WeightKg = null,
    CapturedMetric? Bmi = null,
    BodyCompositionMetrics? BodyComposition = null,
    decimal? HeightCmUsedForBmi = null);

public sealed record LatestConfirmedExamResult(
    string Status,
    bool VerifiedComplete,
    int TotalCompletedInspected,
    HealthExamRecordSummary? Record);

public sealed record HealthExamPage(
    IReadOnlyList<HealthExamRecordSummary> Items,
    int TotalCount,
    int Page,
    int PageSize,
    bool HasMore,
    DateTimeOffset ServerTimeUtc);

public sealed record ExamMetricDelta(
    decimal? Current,
    decimal? Previous,
    decimal? Delta,
    DateTimeOffset? CurrentCapturedAtUtc = null,
    DateTimeOffset? PreviousCapturedAtUtc = null,
    string? Unit = null);

public sealed record ExamComparison(
    Guid PreviousSessionId,
    DateTimeOffset PreviousEndedAtUtc,
    ExamMetricDelta? SurfaceTemperatureC,
    ExamMetricDelta? HeartRateBpm,
    ExamMetricDelta? Spo2Percent,
    ExamMetricDelta? WeightKg = null,
    ExamMetricDelta? Bmi = null);

public sealed record HealthExamRecordDetail(
    HealthExamRecordSummary Record,
    ExamResultSnapshot Snapshot,
    IReadOnlyList<Reading> Readings,
    ExamComparison? PreviousComparison,
    IReadOnlyList<VoiceConversationSummary> LinkedSummaries);

public sealed record AnalyticsPoint(
    Guid SessionId,
    DateTimeOffset TimestampUtc,
    decimal? Value,
    string Source);

public sealed record AnalyticsMetricSummary(
    int Count,
    decimal? Min,
    decimal? Max,
    decimal? Latest,
    decimal? Previous,
    decimal? Delta,
    string Unit);

public sealed record HealthAnalyticsResponse(
    string Range,
    string? DeviceId,
    string ExamType,
    int CompletedExamCount,
    int ConfirmedExamCount,
    HealthExamRecordSummary? LatestConfirmed,
    IReadOnlyList<AnalyticsPoint> TemperatureSeries,
    IReadOnlyList<AnalyticsPoint> HeartRateSeries,
    IReadOnlyList<AnalyticsPoint> Spo2Series,
    AnalyticsMetricSummary TemperatureStats,
    AnalyticsMetricSummary HeartRateStats,
    AnalyticsMetricSummary Spo2Stats,
    DateTimeOffset GeneratedAtUtc,
    IReadOnlyList<AnalyticsPoint>? WeightSeries = null,
    AnalyticsMetricSummary? WeightStats = null,
    IReadOnlyList<AnalyticsPoint>? BmiSeries = null,
    AnalyticsMetricSummary? BmiStats = null);

public sealed record HealthReportUserInfo(
    string DisplayName,
    int? AgeYears,
    string? BirthDate,
    string? ChronicConditions,
    string? Allergies,
    string? CurrentMedications,
    decimal? HeightCm = null);

public sealed record HealthReportSummarySection(
    Guid SummaryId,
    DateTimeOffset StartedAtUtc,
    string Title,
    string Topic,
    string ConciseSummary,
    IReadOnlyList<string> ReportedSymptoms,
    string GuidanceProvided,
    IReadOnlyList<string> FollowUpRecommendations);

public sealed record HealthReportPayload(
    string ProductNameAr,
    string ProductSloganAr,
    DateTimeOffset GeneratedAtUtc,
    HealthExamRecordSummary Exam,
    HealthReportUserInfo? UserProfile,
    IReadOnlyList<string> ReportedSymptoms,
    HealthReportSummarySection? LinkedConversationSummary,
    ExamComparison? PreviousComparison,
    IReadOnlyList<string> MissingMetrics,
    string EducationalDisclaimerAr,
    IReadOnlyList<string>? UnrequestedMetrics = null);
