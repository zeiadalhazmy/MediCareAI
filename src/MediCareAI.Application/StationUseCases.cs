using MediCareAI.Domain;

namespace MediCareAI.Application;

public sealed record BindStationRequest(
    string? SensorDeviceId = null,
    string? AudioDeviceId = null,
    string? LeaseMode = null,
    string? AudioOwnerPreference = null,
    int? LeaseMinutes = null);

public sealed record UpdateAudioOwnerRequest(string? AudioOwnerPreference);

public sealed record StationSpeakRequest(
    string? Text,
    string? Language = "ar",
    string? Priority = "normal");

public sealed record StationSpeakResult(
    bool Delivered,
    string ActiveAudioOwner,
    bool FallbackToBrowser,
    long? TurnId = null,
    string? Provider = null,
    string? Reason = null);

public sealed record StationMutationOutcome(
    bool Success,
    int StatusCode,
    string? Error = null,
    PhysicalStationBinding? Binding = null);

/// <summary>
/// Manages Dual-ESP32 physical station association (Sensor Node + Audio Node),
/// explicit authenticated user lease binding, strict cross-user isolation, and active audioOwner arbitration.
/// </summary>
public sealed class StationUseCases(ISimulationStore store, TelemetryUseCases telemetry)
{
    public const int DefaultTimedLeaseMinutes = 120;

    public string ResolveEffectiveSensorDeviceId(
        string? requestedSensorId,
        string? existingSensorId,
        string stationId,
        string audioDeviceId,
        IReadOnlyDictionary<string, DeviceInfo> devices)
    {
        if (!string.IsNullOrWhiteSpace(requestedSensorId) &&
            devices.TryGetValue(requestedSensorId.Trim(), out var reqDev) &&
            reqDev.Active &&
            !string.Equals(reqDev.DeviceId, audioDeviceId, StringComparison.Ordinal))
        {
            return reqDev.DeviceId;
        }

        if (!string.IsNullOrWhiteSpace(existingSensorId) &&
            devices.TryGetValue(existingSensorId.Trim(), out var exDev) &&
            exDev.Active &&
            !string.Equals(exDev.DeviceId, audioDeviceId, StringComparison.Ordinal))
        {
            return exDev.DeviceId;
        }

        var candidates = devices.Values
            .Where(d => d.Active &&
                        !string.Equals(d.DeviceId, audioDeviceId, StringComparison.Ordinal) &&
                        !string.Equals(d.NodeRole, "audio", StringComparison.OrdinalIgnoreCase))
            .OrderByDescending(d => string.Equals(d.NodeRole, "sensor", StringComparison.OrdinalIgnoreCase) &&
                                    string.Equals(d.StationId, stationId, StringComparison.OrdinalIgnoreCase))
            .ThenByDescending(d => string.Equals(d.NodeRole, "sensor", StringComparison.OrdinalIgnoreCase))
            .ThenByDescending(d => string.Equals(d.ConnectionStatus, DeviceConnectionStatus.Online, StringComparison.OrdinalIgnoreCase))
            .ThenByDescending(d => d.LastSeenUtc ?? DateTimeOffset.MinValue)
            .ThenBy(d => d.DeviceId, StringComparer.Ordinal)
            .ToArray();

        if (candidates.Length > 0)
            return candidates[0].DeviceId;

        if (!string.IsNullOrWhiteSpace(requestedSensorId)) return requestedSensorId.Trim();
        if (!string.IsNullOrWhiteSpace(existingSensorId)) return existingSensorId.Trim();
        return StationRule.DefaultSensorDeviceId;
    }

    public string ResolveEffectiveSensorDeviceIdForStation(PhysicalStationBinding? binding)
    {
        var devices = telemetry.ListDevices().ToDictionary(d => d.DeviceId, StringComparer.Ordinal);
        var stationId = binding?.StationId ?? StationRule.DefaultStationId;
        var audioId = binding?.AudioDeviceId ?? StationRule.DefaultAudioDeviceId;
        return ResolveEffectiveSensorDeviceId(null, binding?.SensorDeviceId, stationId, audioId, devices);
    }

    public IReadOnlyList<StationStatusSnapshot> ListStationsForActor(
        AuthenticatedActor actor,
        Func<string, bool> isAudioNodeConnected,
        DateTimeOffset? nowUtc = null)
    {
        var now = nowUtc ?? DateTimeOffset.UtcNow;
        var devices = telemetry.ListDevices().ToDictionary(d => d.DeviceId, StringComparer.Ordinal);
        var stored = store.ListStations();
        var list = stored.Count > 0
            ? stored.ToList()
            :
            [
                new PhysicalStationBinding(
                    StationRule.DefaultStationId,
                    ResolveEffectiveSensorDeviceId(null, null, StationRule.DefaultStationId, StationRule.DefaultAudioDeviceId, devices),
                    StationRule.DefaultAudioDeviceId,
                    null,
                    StationRule.LeaseTimedSession,
                    StationRule.AudioOwnerAuto,
                    null,
                    null,
                    now)
            ];

        var healed = new List<PhysicalStationBinding>(list.Count);
        foreach (var b in list)
        {
            var resolvedSensor = ResolveEffectiveSensorDeviceId(null, b.SensorDeviceId, b.StationId, b.AudioDeviceId, devices);
            if (!string.Equals(resolvedSensor, b.SensorDeviceId, StringComparison.Ordinal) &&
                devices.ContainsKey(resolvedSensor))
            {
                // Auto-heal stale placeholder sensor ID (e.g. yaraani-sensor-01 -> esp32-medical-demo)
                // while preserving existing binding ownership, lease, audioOwner, and all historical records.
                var updated = b with { SensorDeviceId = resolvedSensor, UpdatedAtUtc = now };
                if (stored.Count > 0) store.UpsertStation(updated);
                healed.Add(updated);
            }
            else
            {
                healed.Add(b);
            }
        }

        return healed.Select(b => ProjectSnapshot(b, actor, devices, isAudioNodeConnected, now)).ToArray();
    }

    public StationMutationOutcome BindStation(
        string stationId,
        AuthenticatedActor actor,
        BindStationRequest? request,
        DateTimeOffset? nowUtc = null)
    {
        if (!StationRule.IsValidStationId(stationId))
            return new StationMutationOutcome(false, 400, "Invalid stationId.");

        var now = nowUtc ?? DateTimeOffset.UtcNow;
        var existing = store.GetStation(stationId);
        var normalizedActor = OwnershipRule.NormalizeUsername(actor.Username);

        // Strict isolation: never silently steal a station actively bound to another user unless Admin.
        if (StationRule.IsLeaseActive(existing, now) &&
            !string.Equals(existing!.BoundUsername, normalizedActor, StringComparison.OrdinalIgnoreCase) &&
            actor.Role != AppRole.Admin)
        {
            return new StationMutationOutcome(
                false,
                409,
                "المحطة مرتبطة حاليًا بمستخدم آخر. يجب فك الربط أولًا لحماية الخصوصية.");
        }

        var devices = telemetry.ListDevices().ToDictionary(d => d.DeviceId, StringComparer.Ordinal);
        var audioId = string.IsNullOrWhiteSpace(request?.AudioDeviceId)
            ? (existing?.AudioDeviceId ?? StationRule.DefaultAudioDeviceId)
            : request.AudioDeviceId.Trim();
        var sensorId = ResolveEffectiveSensorDeviceId(request?.SensorDeviceId, existing?.SensorDeviceId, stationId, audioId, devices);

        if (!DeviceIdRule.IsValid(sensorId) || !DeviceIdRule.IsValid(audioId))
            return new StationMutationOutcome(false, 400, "Invalid sensorDeviceId or audioDeviceId.");

        var leaseMode = StationRule.NormalizeLeaseMode(request?.LeaseMode ?? existing?.LeaseMode);
        var audioPref = StationRule.NormalizeAudioOwnerPreference(request?.AudioOwnerPreference ?? existing?.AudioOwnerPreference);
        DateTimeOffset? expiresAt = leaseMode == StationRule.LeaseDedicatedHome
            ? null
            : now.AddMinutes(Math.Clamp(request?.LeaseMinutes ?? DefaultTimedLeaseMinutes, 5, 1440));

        var binding = new PhysicalStationBinding(
            stationId,
            sensorId,
            audioId,
            normalizedActor,
            leaseMode,
            audioPref,
            now,
            expiresAt,
            now);

        store.UpsertStation(binding);
        return new StationMutationOutcome(true, 200, null, binding);
    }

    public StationMutationOutcome UnbindStation(
        string stationId,
        AuthenticatedActor actor,
        DateTimeOffset? nowUtc = null)
    {
        if (!StationRule.IsValidStationId(stationId))
            return new StationMutationOutcome(false, 400, "Invalid stationId.");

        var existing = store.GetStation(stationId);
        if (existing is null)
            return new StationMutationOutcome(true, 200, null, null);

        var normalizedActor = OwnershipRule.NormalizeUsername(actor.Username);
        var now = nowUtc ?? DateTimeOffset.UtcNow;
        if (StationRule.IsLeaseActive(existing, now) &&
            !string.Equals(existing.BoundUsername, normalizedActor, StringComparison.OrdinalIgnoreCase) &&
            actor.Role != AppRole.Admin)
        {
            return new StationMutationOutcome(false, 403, "لا يمكنك فك ربط محطة مملوكة لمستخدم آخر.");
        }

        var unbound = existing with
        {
            BoundUsername = null,
            BoundAtUtc = null,
            ExpiresAtUtc = null,
            UpdatedAtUtc = now
        };
        store.UpsertStation(unbound);
        return new StationMutationOutcome(true, 200, null, unbound);
    }

    public StationMutationOutcome SetAudioOwnerPreference(
        string stationId,
        AuthenticatedActor actor,
        string? preference,
        DateTimeOffset? nowUtc = null)
    {
        if (!StationRule.IsValidStationId(stationId))
            return new StationMutationOutcome(false, 400, "Invalid stationId.");

        var now = nowUtc ?? DateTimeOffset.UtcNow;
        var existing = store.GetStation(stationId);
        if (existing is null || !StationRule.IsLeaseActive(existing, now))
            return new StationMutationOutcome(false, 409, "اربط المحطة بحسابك أولًا قبل تعديل مخرج الصوت.");

        var normalizedActor = OwnershipRule.NormalizeUsername(actor.Username);
        if (!string.Equals(existing.BoundUsername, normalizedActor, StringComparison.OrdinalIgnoreCase) &&
            actor.Role != AppRole.Admin)
        {
            return new StationMutationOutcome(false, 403, "لا تملك صلاحية تعديل مخرج الصوت لمحطة مستخدم آخر.");
        }

        var updated = existing with
        {
            AudioOwnerPreference = StationRule.NormalizeAudioOwnerPreference(preference),
            UpdatedAtUtc = now
        };
        store.UpsertStation(updated);
        return new StationMutationOutcome(true, 200, null, updated);
    }

    public PhysicalStationBinding? FindStationForAudioDevice(string audioDeviceId, string? stationHint = null)
    {
        if (!string.IsNullOrWhiteSpace(stationHint))
        {
            var byId = store.GetStation(stationHint.Trim());
            if (byId is not null && string.Equals(byId.AudioDeviceId, audioDeviceId, StringComparison.Ordinal))
                return byId;
        }
        return store.ListStations()
            .FirstOrDefault(s => string.Equals(s.AudioDeviceId, audioDeviceId, StringComparison.Ordinal));
    }

    public PhysicalStationBinding? FindStationForSensorDevice(string sensorDeviceId)
    {
        var all = store.ListStations();
        var exact = all.FirstOrDefault(s => string.Equals(s.SensorDeviceId, sensorDeviceId, StringComparison.Ordinal));
        if (exact is not null) return exact;
        var devices = telemetry.ListDevices().ToDictionary(d => d.DeviceId, StringComparer.Ordinal);
        return all.FirstOrDefault(s =>
            string.Equals(ResolveEffectiveSensorDeviceId(null, s.SensorDeviceId, s.StationId, s.AudioDeviceId, devices),
                          sensorDeviceId,
                          StringComparison.Ordinal));
    }

    public string? ResolveActiveBoundUsername(string audioDeviceId, string? stationHint, DateTimeOffset? nowUtc = null)
    {
        var now = nowUtc ?? DateTimeOffset.UtcNow;
        var binding = FindStationForAudioDevice(audioDeviceId, stationHint);
        return StationRule.IsLeaseActive(binding, now) ? binding!.BoundUsername : null;
    }

    public StationStatusSnapshot ProjectSnapshot(
        PhysicalStationBinding binding,
        AuthenticatedActor actor,
        IReadOnlyDictionary<string, DeviceInfo> devices,
        Func<string, bool> isAudioNodeConnected,
        DateTimeOffset nowUtc)
    {
        var leaseActive = StationRule.IsLeaseActive(binding, nowUtc);
        var normalizedActor = OwnershipRule.NormalizeUsername(actor.Username);
        var isMine = leaseActive && string.Equals(binding.BoundUsername, normalizedActor, StringComparison.OrdinalIgnoreCase);
        var visibleOwner = isMine || actor.Role == AppRole.Admin ? (leaseActive ? binding.BoundUsername : null) : null;

        devices.TryGetValue(binding.SensorDeviceId, out var sensorNode);
        devices.TryGetValue(binding.AudioDeviceId, out var audioNode);
        var audioWsConnected = isAudioNodeConnected(binding.AudioDeviceId);
        var effectiveOwner = StationRule.ResolveEffectiveAudioOwner(binding, audioWsConnected, nowUtc);
        var fallback = leaseActive &&
                       !string.Equals(binding.AudioOwnerPreference, StationRule.AudioOwnerWeb, StringComparison.OrdinalIgnoreCase) &&
                       !audioWsConnected;

        return new StationStatusSnapshot(
            binding.StationId,
            binding.SensorDeviceId,
            binding.AudioDeviceId,
            leaseActive,
            isMine,
            visibleOwner,
            binding.LeaseMode,
            leaseActive ? binding.ExpiresAtUtc : null,
            binding.AudioOwnerPreference,
            effectiveOwner,
            audioWsConnected,
            fallback,
            sensorNode,
            audioNode,
            nowUtc);
    }
}
