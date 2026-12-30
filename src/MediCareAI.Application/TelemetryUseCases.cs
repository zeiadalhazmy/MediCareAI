using System.Security.Cryptography;
using System.Text;
using MediCareAI.Domain;

namespace MediCareAI.Application;

public sealed record RegisterDeviceOutcome(
    bool Success,
    bool ValidationFailed,
    string? DeviceId = null,
    string? DeviceKey = null);

public sealed record IngestReadingOutcome(
    IngestResult Status,
    Reading? Reading = null,
    Dictionary<string, string[]>? ValidationErrors = null,
    bool IsDuplicate = false);

public sealed class TelemetryUseCases(ISimulationStore store, TimeSpan? deviceOnlineWindow = null, TimeSpan? staleReadingThreshold = null)
{
    private readonly TimeSpan _deviceOnlineWindow = deviceOnlineWindow ?? DeviceConnectionRule.DefaultOnlineWindow;
    private readonly TimeSpan _staleReadingThreshold = staleReadingThreshold ?? TimeSpan.FromSeconds(300);

    public TimeSpan DeviceOnlineWindow => _deviceOnlineWindow;
    public RegisterDeviceOutcome RegisterDevice(string? deviceId)
    {
        if (!DeviceIdRule.IsValid(deviceId))
            return new RegisterDeviceOutcome(false, true);

        var key = Convert.ToHexString(RandomNumberGenerator.GetBytes(32));
        if (!store.Register(deviceId!, KeyHash(key)))
            return new RegisterDeviceOutcome(false, false);

        return new RegisterDeviceOutcome(true, false, deviceId, key);
    }

    public IReadOnlyList<DeviceInfo> ListDevices()
    {
        var now = DateTimeOffset.UtcNow;
        return store.Devices()
            .Select(d => d with
            {
                ConnectionStatus = DeviceConnectionRule.Evaluate(d.Active, d.LastSeenUtc, now, _deviceOnlineWindow)
            })
            .ToArray();
    }

    public bool RevokeDevice(string deviceId) => store.Revoke(deviceId);

    public DeviceActiveSessionSync? RecordHeartbeat(string? deviceId, string? deviceKey, DeviceHeartbeatMetadata? metadata = null)
    {
        if (!DeviceIdRule.IsValid(deviceId) || string.IsNullOrEmpty(deviceKey))
            return null;

        return store.RecordHeartbeat(deviceId!, KeyHash(deviceKey), DateTimeOffset.UtcNow, _deviceOnlineWindow, metadata);
    }

    public DeviceActiveSessionSync? GetDeviceActiveSession(string? deviceId, string? deviceKey)
    {
        if (!DeviceIdRule.IsValid(deviceId) || string.IsNullOrEmpty(deviceKey))
            return null;

        return store.GetDeviceActiveSession(deviceId!, KeyHash(deviceKey), DateTimeOffset.UtcNow, _deviceOnlineWindow);
    }

    public IngestReadingOutcome IngestReading(ReadingInput input, string? deviceKey)
    {
        if (!DeviceIdRule.IsValid(input.DeviceId) || string.IsNullOrEmpty(deviceKey))
            return new IngestReadingOutcome(IngestResult.Unauthorized);

        var errors = ReadingValidation.Validate(input);
        var reading = new Reading(
            Guid.NewGuid(),
            input.DeviceId!,
            DateTimeOffset.UtcNow,
            input.TemperatureC,
            input.HeartRateBpm,
            input.Spo2Percent,
            input.ObjectDetected,
            "simulation",
            input.SessionId,
            input.MeasurementId,
            input.WeightKg,
            input.WeightStable,
            input.WeightSource,
            input.BodyComposition,
            input.MeasurementCycleId,
            input.DistanceMm,
            input.PositioningStatus);

        var attempt = store.TryIngest(reading, KeyHash(deviceKey), errors.Count == 0);
        return attempt.Status switch
        {
            IngestResult.Accepted => new IngestReadingOutcome(IngestResult.Accepted, attempt.StoredReading ?? reading),
            IngestResult.Duplicate => new IngestReadingOutcome(IngestResult.Duplicate, attempt.StoredReading, IsDuplicate: true),
            IngestResult.Invalid => new IngestReadingOutcome(IngestResult.Invalid, null, errors),
            _ => new IngestReadingOutcome(attempt.Status)
        };
    }

    public Reading? GetLatestReading(string deviceId, string? ownerUsername = null, bool allowLegacyUnowned = true) =>
        ownerUsername is null
            ? store.Readings(deviceId, 1).FirstOrDefault()
            : store.ReadingsForActor(deviceId, 1, OwnershipRule.NormalizeUsername(ownerUsername), allowLegacyUnowned).FirstOrDefault();

    public IReadOnlyList<Reading>? GetReadingHistory(string deviceId, int limit, string? ownerUsername = null, bool allowLegacyUnowned = true) =>
        !store.Exists(deviceId)
            ? null
            : ownerUsername is null
                ? store.Readings(deviceId, limit)
                : store.ReadingsForActor(deviceId, limit, OwnershipRule.NormalizeUsername(ownerUsername), allowLegacyUnowned);

    public (SessionChange Status, ExamSession? Session) StartSession(string deviceId, string? ownerUsername = null, string? scope = null) =>
        store.StartSession(
            deviceId,
            ownerUsername is null ? null : OwnershipRule.NormalizeUsername(ownerUsername),
            ExamScopeRule.Normalize(scope));

    public (SessionChange Status, ExamSession? Session) EndSession(
        Guid sessionId,
        string outcome,
        string? ownerUsername = null,
        bool allowLegacyUnowned = true)
    {
        if (ownerUsername is not null)
        {
            var details = store.SessionDetails(sessionId);
            if (details is null || !OwnershipRule.CanAccessOwnedRecord(details.Session.OwnerUsername, ownerUsername, allowLegacyUnowned))
                return (SessionChange.NotFound, null);
        }
        return store.EndSession(sessionId, outcome);
    }

    public IReadOnlyList<ExamSession> ListSessions(string? deviceId, string? ownerUsername = null, bool allowLegacyUnowned = true) =>
        ownerUsername is null
            ? store.Sessions(deviceId)
            : store.Sessions(deviceId, OwnershipRule.NormalizeUsername(ownerUsername), allowLegacyUnowned);

    public ExamDetails? GetSessionDetails(Guid sessionId, string? ownerUsername = null, bool allowLegacyUnowned = true)
    {
        var details = store.SessionDetails(sessionId);
        if (details is null) return null;
        if (ownerUsername is not null && !OwnershipRule.CanAccessOwnedRecord(details.Session.OwnerUsername, ownerUsername, allowLegacyUnowned))
            return null;
        var profileOwner = details.Session.OwnerUsername ?? ownerUsername;
        var profileHeightCm = string.IsNullOrWhiteSpace(profileOwner)
            ? null
            : store.GetHealthProfile(profileOwner)?.HeightCm;
        var snapshot = ExamResultSnapshotEvaluator.Build(details, DateTimeOffset.UtcNow, _staleReadingThreshold, profileHeightCm);
        return details with { Snapshot = snapshot };
    }

    public ExamResultSnapshot? GetSessionSnapshot(Guid sessionId, string? ownerUsername = null, bool allowLegacyUnowned = true) =>
        GetSessionDetails(sessionId, ownerUsername, allowLegacyUnowned)?.Snapshot;

    private static byte[] KeyHash(string key) => SHA256.HashData(Encoding.UTF8.GetBytes(key));
}
