using System.Text.RegularExpressions;

namespace MediCareAI.Domain;

public static class DeviceIdRule
{
    public static bool IsValid(string? id) =>
        id is not null && Regex.IsMatch(id, @"\A[A-Za-z0-9_-]{1,64}\z");
}

public static class StationRule
{
    public const string DefaultStationId = "station-01";
    public const string DefaultSensorDeviceId = "yaraani-sensor-01";
    public const string DefaultAudioDeviceId = "yaraani-audio-01";
    public const string LeaseTimedSession = "timed_session";
    public const string LeaseDedicatedHome = "dedicated_home_user";
    public const string AudioOwnerAuto = "auto";
    public const string AudioOwnerPhysical = "physical_device";
    public const string AudioOwnerWeb = "web_client";
    public const string AudioOwnerHybrid = "hybrid"; // Browser microphone, robot speaker.

    public static bool IsValidStationId(string? id) => DeviceIdRule.IsValid(id);

    public static string NormalizeLeaseMode(string? mode) =>
        string.Equals(mode?.Trim(), LeaseDedicatedHome, StringComparison.OrdinalIgnoreCase)
            ? LeaseDedicatedHome
            : LeaseTimedSession;

    public static string NormalizeAudioOwnerPreference(string? pref)
    {
        if (string.Equals(pref?.Trim(), AudioOwnerPhysical, StringComparison.OrdinalIgnoreCase))
            return AudioOwnerPhysical;
        if (string.Equals(pref?.Trim(), AudioOwnerWeb, StringComparison.OrdinalIgnoreCase))
            return AudioOwnerWeb;
        if (string.Equals(pref?.Trim(), AudioOwnerHybrid, StringComparison.OrdinalIgnoreCase))
            return AudioOwnerHybrid;
        return AudioOwnerAuto;
    }

    public static bool IsLeaseActive(PhysicalStationBinding? binding, DateTimeOffset nowUtc) =>
        binding is not null &&
        !string.IsNullOrWhiteSpace(binding.BoundUsername) &&
        (binding.ExpiresAtUtc is null || binding.ExpiresAtUtc.Value > nowUtc);

    public static string ResolveEffectiveAudioOwner(
        PhysicalStationBinding? binding,
        bool audioNodeSocketConnected,
        DateTimeOffset nowUtc)
    {
        if (!IsLeaseActive(binding, nowUtc) || !audioNodeSocketConnected)
            return AudioOwnerWeb;
        return NormalizeAudioOwnerPreference(binding!.AudioOwnerPreference) switch
        {
            AudioOwnerWeb => AudioOwnerWeb,
            AudioOwnerHybrid => AudioOwnerHybrid,
            _ => AudioOwnerPhysical
        };
    }
}

public static class MeasurementIdRule
{
    public static bool IsValid(string? id) =>
        id is not null && Regex.IsMatch(id, @"\A[A-Za-z0-9_.:-]{1,128}\z");

    public static bool MatchesOriginalPayload(Reading existing, Reading incoming) =>
        string.Equals(existing.DeviceId, incoming.DeviceId, StringComparison.Ordinal) &&
        existing.SessionId == incoming.SessionId &&
        existing.TemperatureC == incoming.TemperatureC &&
        existing.HeartRateBpm == incoming.HeartRateBpm &&
        existing.Spo2Percent == incoming.Spo2Percent &&
        existing.ObjectDetected == incoming.ObjectDetected &&
        existing.WeightKg == incoming.WeightKg &&
        existing.WeightStable == incoming.WeightStable &&
        string.Equals(existing.WeightSource, incoming.WeightSource, StringComparison.Ordinal) &&
        string.Equals(existing.MeasurementCycleId, incoming.MeasurementCycleId, StringComparison.Ordinal) &&
        Equals(existing.BodyComposition, incoming.BodyComposition) &&
        existing.DistanceMm == incoming.DistanceMm &&
        string.Equals(existing.PositioningStatus, incoming.PositioningStatus, StringComparison.Ordinal);
}

public static class DeviceConnectionRule
{
    public static readonly TimeSpan DefaultOnlineWindow = TimeSpan.FromSeconds(60);

    public static string Evaluate(
        bool active,
        DateTimeOffset? lastSeenUtc,
        DateTimeOffset nowUtc,
        TimeSpan onlineWindow)
    {
        if (lastSeenUtc is null) return DeviceConnectionStatus.NeverSeen;
        if (!active) return DeviceConnectionStatus.Offline;
        return (nowUtc - lastSeenUtc.Value) <= onlineWindow
            ? DeviceConnectionStatus.Online
            : DeviceConnectionStatus.Offline;
    }
}

public static class PositioningStatusRule
{
    public const int MinDistanceMm = 20;
    public const int MaxDistanceMm = 4000;

    public static bool IsValid(string? status) => Normalize(status) is not null;

    public static string? Normalize(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return null;
        return raw.Trim().ToLowerInvariant() switch
        {
            "unknown" or "no_target" or "target_detected" or "approaching" or "moving_away" or
            "too_close" or "in_range" or "too_far" or "unstable" or "sensor_fault" or "unavailable"
                => raw.Trim().ToLowerInvariant(),
            _ => null
        };
    }

    public static bool ClearsDistance(string? status) =>
        Normalize(status) is "no_target" or "sensor_fault" or "unavailable" or "unknown";
}

public static class ReadingValidation
{
    public static Dictionary<string, string[]> Validate(ReadingInput input)
    {
        var errors = new Dictionary<string, string[]>();
        // Input sanity limits, NOT clinical thresholds.
        if (input.TemperatureC is not null && (input.TemperatureC < 0 || input.TemperatureC > 60))
            errors["temperatureC"] = ["Expected 0–60 Celsius or null."];
        if (input.HeartRateBpm is not null && (input.HeartRateBpm < 0 || input.HeartRateBpm > 300))
            errors["heartRateBpm"] = ["Expected 0–300 or null."];
        if (input.Spo2Percent is not null && (input.Spo2Percent < 0 || input.Spo2Percent > 100))
            errors["spo2Percent"] = ["Expected 0–100 or null."];
        if (input.WeightKg is not null && (input.WeightKg < 2m || input.WeightKg > 300m))
            errors["weightKg"] = ["Expected 2–300 kg or null (kilograms only; zero-weight frames rejected)."];
        if (input.WeightSource is not null && !Regex.IsMatch(input.WeightSource, @"\A[A-Za-z0-9_.:-]{1,64}\z"))
            errors["weightSource"] = ["Use 1–64 safe ASCII identifier characters."];
        if (input.MeasurementCycleId is not null && !Regex.IsMatch(input.MeasurementCycleId, @"\A[A-Za-z0-9_.:-]{1,64}\z"))
            errors["measurementCycleId"] = ["Use 1–64 safe ASCII identifier characters."];
        if (input.BodyComposition is { } bc)
        {
            if (bc.BodyFatPercent is < 1m or > 75m)
                errors["bodyComposition.bodyFatPercent"] = ["Expected 1–75% or null."];
            if (bc.BodyFatMassKg is <= 0m or > 200m)
                errors["bodyComposition.bodyFatMassKg"] = ["Expected >0–200 kg or null."];
            if (bc.MusclePercent is < 5m or > 90m)
                errors["bodyComposition.musclePercent"] = ["Expected 5–90% or null."];
            if (bc.MuscleMassKg is <= 0m or > 150m)
                errors["bodyComposition.muscleMassKg"] = ["Expected >0–150 kg or null."];
            if (bc.BodyWaterPercent is < 20m or > 85m)
                errors["bodyComposition.bodyWaterPercent"] = ["Expected 20–85% or null."];
            if (bc.BodyWaterMassKg is <= 0m or > 150m)
                errors["bodyComposition.bodyWaterMassKg"] = ["Expected >0–150 kg or null."];
            if (bc.BoneMassKg is <= 0m or > 20m)
                errors["bodyComposition.boneMassKg"] = ["Expected >0–20 kg or null."];
            if (bc.FatFreeMassKg is <= 0m or > 200m)
                errors["bodyComposition.fatFreeMassKg"] = ["Expected >0–200 kg or null."];
            if (bc.VisceralFatIndicator is < 1m or > 60m)
                errors["bodyComposition.visceralFatIndicator"] = ["Expected 1–60 or null."];
            if (bc.BasalMetabolicRateKcal is < 400 or > 6000)
                errors["bodyComposition.basalMetabolicRateKcal"] = ["Expected 400–6000 kcal or null."];
            if (bc.MetabolicAgeYears is < 5 or > 120)
                errors["bodyComposition.metabolicAgeYears"] = ["Expected 5–120 years or null."];
            if (bc.ImpedanceOhm is < 50m or > 2000m)
                errors["bodyComposition.impedanceOhm"] = ["Expected 50–2000 Ohm or null."];
        }
        if (input.MeasurementId is not null && !MeasurementIdRule.IsValid(input.MeasurementId))
            errors["measurementId"] = ["Use 1–128 ASCII letters, digits, '.', ':', '-' or '_'."];
        if (input.DistanceMm is not null &&
            (input.DistanceMm < PositioningStatusRule.MinDistanceMm || input.DistanceMm > PositioningStatusRule.MaxDistanceMm))
            errors["distanceMm"] = ["Expected 20–4000 mm or null (positioning assistance only)."];
        if (input.PositioningStatus is not null && !PositioningStatusRule.IsValid(input.PositioningStatus))
            errors["positioningStatus"] = ["Expected a valid positioning status (unknown, no_target, target_detected, approaching, moving_away, too_close, in_range, too_far, unstable, sensor_fault, or unavailable)."];
        if (input.TemperatureC is null && input.HeartRateBpm is null && input.Spo2Percent is null &&
            input.ObjectDetected is null && input.WeightKg is null && input.DistanceMm is null &&
            (input.BodyComposition is null || !input.BodyComposition.HasAnyMetric))
            errors["measurements"] = ["Provide at least one measurement or objectDetected."];
        return errors;
    }
}

public static class SessionContextEvaluator
{
    public static SessionContextSummary Evaluate(ExamDetails details, DateTimeOffset nowUtc, TimeSpan staleThreshold)
    {
        var scope = ExamScopeRule.Normalize(details.Session.ExamScope);
        var includeTemp = ExamScopeRule.IncludesField(scope, "temperatureC");
        var includeHr = ExamScopeRule.IncludesField(scope, "heartRateBpm");
        var includeSpo2 = ExamScopeRule.IncludesField(scope, "spo2Percent");
        var includeWeight = ExamScopeRule.IncludesField(scope, "weightKg");

        var latest = details.Readings.Count > 0 ? details.Readings[^1] : null;
        if (latest is null)
        {
            var initialMissing = new List<string>(ExamScopeRule.RequiredFields(scope));
            if (includeTemp) initialMissing.Add("objectDetected");
            return new SessionContextSummary(
                details.Session.Status,
                0,
                null,
                null,
                "none",
                false,
                initialMissing,
                []);
        }

        var missing = new List<string>();
        var unreliable = new List<string>();

        if (includeTemp && latest.TemperatureC is null) missing.Add("temperatureC");
        if (includeHr && latest.HeartRateBpm is null) missing.Add("heartRateBpm");
        if (includeSpo2 && latest.Spo2Percent is null) missing.Add("spo2Percent");
        if (includeWeight && latest.WeightKg is null) missing.Add("weightKg");
        if (includeTemp && latest.ObjectDetected is null) missing.Add("objectDetected");

        // HW-511 binary IR presence is an auxiliary positioning cue (never a mandatory hard blocker).
        // MLX90614 surface temperature, MAX30100 pulse/SpO2, and BLE scale are validated independently.
        if (includeTemp && latest.TemperatureC is not null && (latest.TemperatureC < 25m || latest.TemperatureC > 45m))
            unreliable.Add("temperatureC");
        if (includeHr && latest.HeartRateBpm is not null && (latest.HeartRateBpm < 30 || latest.HeartRateBpm > 220))
            unreliable.Add("heartRateBpm");
        if (includeSpo2 && latest.Spo2Percent is not null && (latest.Spo2Percent < 50m || latest.Spo2Percent > 100m))
            unreliable.Add("spo2Percent");
        if (includeWeight && latest.WeightKg is not null && (latest.WeightKg < 2m || latest.WeightKg > 300m || latest.WeightStable == false))
            unreliable.Add("weightKg");

        var isCompleted = string.Equals(details.Session.Status, "completed", StringComparison.OrdinalIgnoreCase);
        var isStale = !isCompleted && (nowUtc - latest.ReceivedAtUtc) > staleThreshold;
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

public static class ExamResultSnapshotEvaluator
{
    public static ExamResultSnapshot Build(
        ExamDetails details,
        DateTimeOffset nowUtc,
        TimeSpan staleThreshold,
        decimal? profileHeightCm = null)
    {
        var session = details.Session;
        var scope = ExamScopeRule.Normalize(session.ExamScope);
        var requiredFields = ExamScopeRule.RequiredFields(scope);
        var unrequestedFields = ExamScopeRule.UnrequestedFields(scope);
        var includeTemp = ExamScopeRule.IncludesField(scope, "temperatureC");
        var includeHr = ExamScopeRule.IncludesField(scope, "heartRateBpm");
        var includeSpo2 = ExamScopeRule.IncludesField(scope, "spo2Percent");
        var includeWeight = ExamScopeRule.IncludesField(scope, "weightKg");

        CapturedMetric? singleTemp = null, confirmedTemp = null;
        CapturedMetric? singleHr = null, confirmedHr = null;
        CapturedMetric? singleSpo2 = null, confirmedSpo2 = null;
        CapturedMetric? singleWeight = null, confirmedWeight = null;
        BodyCompositionMetrics? acceptedBodyComp = null;

        decimal? prevTemp = null;
        int? prevHr = null;
        decimal? prevSpo2 = null;
        decimal? prevWeight = null;
        bool? latestObject = null;
        DateTimeOffset? latestReadingAt = null;
        int validOwnedCount = 0;

        // Order owned session readings chronologically (preserving arrival tie-break) so out-of-order
        // deliveries cannot corrupt consecutive-stability checks or roll back latestReadingAt.
        var orderedOwned = details.Readings
            .Select((reading, index) => (reading, index))
            .Where(x => string.Equals(x.reading.DeviceId, session.DeviceId, StringComparison.Ordinal) &&
                        x.reading.SessionId == session.Id)
            .OrderBy(x => x.reading.ReceivedAtUtc)
            .ThenBy(x => x.index);

        foreach (var (r, _) in orderedOwned)
        {
            validOwnedCount++;
            latestReadingAt = r.ReceivedAtUtc;
            if (r.ObjectDetected is not null)
                latestObject = r.ObjectDetected;

            // Only evaluate and accept measurements that belong to the requested examination scope.
            // Out-of-scope sensor fields are never promoted into accepted or confirmed examination results.
            if (includeTemp)
            {
                // Surface temperature relies on MLX90614 plausibility and consecutive stability;
                // HW-511 (ObjectDetected) is kept as honest auxiliary telemetry rather than an exclusive blocker.
                if (r.TemperatureC is >= 25m and <= 45m)
                {
                    var rounded = Math.Round(r.TemperatureC.Value, 1, MidpointRounding.AwayFromZero);
                    var metric = new CapturedMetric(rounded, r.Id, r.ReceivedAtUtc, "single_reading", "°C", "mlx90614", "direct_measurement");
                    singleTemp = metric;
                    if (prevTemp is not null && Math.Abs(r.TemperatureC.Value - prevTemp.Value) <= 1.5m)
                        confirmedTemp = metric with { Provenance = "confirmed_stable" };
                    prevTemp = r.TemperatureC.Value;
                }
                else
                {
                    prevTemp = null;
                }
            }

            if (includeHr)
            {
                // MAX30100 optical pulse is physically independent of the separate HW-511 IR sensor.
                if (r.HeartRateBpm is >= 30 and <= 220)
                {
                    var metric = new CapturedMetric(r.HeartRateBpm.Value, r.Id, r.ReceivedAtUtc, "single_reading", "نبضة/د", "max30100", "direct_measurement");
                    singleHr = metric;
                    if (prevHr is not null && Math.Abs(r.HeartRateBpm.Value - prevHr.Value) <= 15)
                        confirmedHr = metric with { Provenance = "confirmed_stable" };
                    prevHr = r.HeartRateBpm.Value;
                }
                else
                {
                    prevHr = null;
                }
            }

            if (includeSpo2)
            {
                // MAX30100 optical SpO2 estimate is physically independent of HW-511 IR sensor.
                if (r.Spo2Percent is >= 50m and <= 100m)
                {
                    var rounded = Math.Round(r.Spo2Percent.Value, 0, MidpointRounding.AwayFromZero);
                    var metric = new CapturedMetric(rounded, r.Id, r.ReceivedAtUtc, "single_reading", "%", "max30100", "direct_measurement");
                    singleSpo2 = metric;
                    if (prevSpo2 is not null && Math.Abs(r.Spo2Percent.Value - prevSpo2.Value) <= 4m)
                        confirmedSpo2 = metric with { Provenance = "confirmed_stable" };
                    prevSpo2 = r.Spo2Percent.Value;
                }
                else
                {
                    prevSpo2 = null;
                }
            }

            if (includeWeight)
            {
                // Kilograms only (2..300 kg). Hardware-locked stable frames (weightStable == true, e.g. IF 0xAA
                // or standard SIG 0x2A9D) confirm immediately; live unstable frames (weightStable == false)
                // NEVER become confirmed_stable even if repeated.
                if (r.WeightKg is >= 2m and <= 300m)
                {
                    var roundedKg = Math.Round(r.WeightKg.Value, 2, MidpointRounding.AwayFromZero);
                    var src = string.IsNullOrWhiteSpace(r.WeightSource) ? "ble_scale" : r.WeightSource;
                    var metric = new CapturedMetric(roundedKg, r.Id, r.ReceivedAtUtc, "single_reading", "kg", src, "direct_measurement");
                    singleWeight = metric;
                    if (r.WeightStable == true)
                    {
                        confirmedWeight = metric with { Provenance = "confirmed_stable" };
                        prevWeight = r.WeightKg.Value;

                        // Bind body composition ATOMICALLY to this confirmed stable reading's cycle, source, and timestamp.
                        // Explicitly clear any body composition from an earlier cycle so cycles can NEVER mix!
                        if (r.BodyComposition is { HasAnyMetric: true } bc &&
                            IsVerifiedBodyCompositionSource(bc.Source) &&
                            CycleIdsCompatible(r.MeasurementCycleId, bc.MeasurementCycleId))
                        {
                            acceptedBodyComp = bc with
                            {
                                Source = bc.Source,
                                Provenance = "scale_estimate",
                                ReadingId = r.Id,
                                CapturedAtUtc = r.ReceivedAtUtc,
                                MeasurementCycleId = r.MeasurementCycleId ?? bc.MeasurementCycleId
                            };
                        }
                        else
                        {
                            acceptedBodyComp = null;
                        }
                    }
                    else if (r.WeightStable is null && prevWeight is not null && Math.Abs(r.WeightKg.Value - prevWeight.Value) <= 0.15m)
                    {
                        confirmedWeight = metric with { Provenance = "confirmed_stable" };
                        prevWeight = r.WeightKg.Value;
                        acceptedBodyComp = null;
                    }
                    else if (r.WeightStable == false)
                    {
                        prevWeight = null;
                    }
                    else
                    {
                        prevWeight = r.WeightKg.Value;
                    }
                }
                else
                {
                    prevWeight = null;
                }
            }
        }

        var temp = includeTemp ? (confirmedTemp ?? singleTemp) : null;
        var hr = includeHr ? (confirmedHr ?? singleHr) : null;
        var spo2 = includeSpo2 ? (confirmedSpo2 ?? singleSpo2) : null;
        var weight = includeWeight ? (confirmedWeight ?? singleWeight) : null;

        // Calculate BMI strictly from confirmed weight (kg) and recorded height (m); never fabricate BMI.
        CapturedMetric? bmi = null;
        decimal? usedHeightCm = null;
        if (includeWeight && confirmedWeight is not null && profileHeightCm is >= 50m and <= 250m)
        {
            var heightM = profileHeightCm.Value / 100m;
            var bmiVal = Math.Round(confirmedWeight.Value / (heightM * heightM), 1, MidpointRounding.AwayFromZero);
            usedHeightCm = Math.Round(profileHeightCm.Value, 1, MidpointRounding.AwayFromZero);
            bmi = new CapturedMetric(
                bmiVal,
                confirmedWeight.ReadingId,
                confirmedWeight.CapturedAtUtc,
                "server_calculated",
                "kg/m²",
                "calculated_from_weight_and_profile_height",
                "server_calculated");
        }

        var missing = new List<string>(requiredFields.Count);
        if (includeTemp && temp is null) missing.Add("temperatureC");
        if (includeHr && hr is null) missing.Add("heartRateBpm");
        if (includeSpo2 && spo2 is null) missing.Add("spo2Percent");
        if (includeWeight && weight is null) missing.Add("weightKg");

        var confirmedFields = new List<string>(requiredFields.Count);
        if (includeTemp && confirmedTemp is not null) confirmedFields.Add("temperatureC");
        if (includeHr && confirmedHr is not null) confirmedFields.Add("heartRateBpm");
        if (includeSpo2 && confirmedSpo2 is not null) confirmedFields.Add("spo2Percent");
        if (includeWeight && confirmedWeight is not null) confirmedFields.Add("weightKg");

        var isActive = string.Equals(session.Status, "active", StringComparison.OrdinalIgnoreCase);
        var isLiveCurrent = isActive && latestReadingAt is not null && (nowUtc - latestReadingAt.Value) <= staleThreshold;
        var hasAny = temp is not null || hr is not null || spo2 is not null || weight is not null;
        var hasConfirmedStable = confirmedFields.Count > 0;
        var completionStatus = missing.Count == 0
            ? "complete"
            : hasAny
                ? "partial"
                : "empty";
        var stabilityStatus = confirmedFields.Count == requiredFields.Count
            ? "confirmed_stable"
            : hasConfirmedStable
                ? "partial_stable"
                : hasAny
                    ? "unconfirmed"
                    : "empty";

        return new ExamResultSnapshot(
            session.Id,
            session.DeviceId,
            session.Status,
            session.StartedAtUtc,
            session.EndedAtUtc,
            validOwnedCount,
            temp,
            hr,
            spo2,
            latestObject,
            latestReadingAt,
            isLiveCurrent,
            hasAny,
            missing,
            completionStatus,
            hasConfirmedStable,
            stabilityStatus,
            confirmedFields,
            scope,
            requiredFields,
            unrequestedFields,
            weight,
            bmi,
            includeWeight ? acceptedBodyComp : null,
            usedHeightCm);
    }

    private static bool IsVerifiedBodyCompositionSource(string? source) =>
        string.Equals(source, "ble_scale_sig_181b", StringComparison.OrdinalIgnoreCase);

    private static bool CycleIdsCompatible(string? readingCycleId, string? bodyCompCycleId) =>
        string.IsNullOrWhiteSpace(readingCycleId) ||
        string.IsNullOrWhiteSpace(bodyCompCycleId) ||
        string.Equals(readingCycleId, bodyCompCycleId, StringComparison.Ordinal);
}

public static class ExamScopeRule
{
    public const string Full = "full";
    public const string Temperature = "temperature";
    public const string Pulse = "pulse";
    public const string Weight = "weight";

    private static readonly string[] FullRequired = ["temperatureC", "heartRateBpm", "spo2Percent", "weightKg"];
    private static readonly string[] TempRequired = ["temperatureC"];
    private static readonly string[] PulseRequired = ["heartRateBpm", "spo2Percent"];
    private static readonly string[] WeightRequired = ["weightKg"];
    private static readonly string[] TempUnrequested = ["heartRateBpm", "spo2Percent", "weightKg"];
    private static readonly string[] PulseUnrequested = ["temperatureC", "weightKg"];
    private static readonly string[] WeightUnrequested = ["temperatureC", "heartRateBpm", "spo2Percent"];
    private static readonly string[] NoneUnrequested = [];

    public static string Normalize(string? scope)
    {
        if (string.IsNullOrWhiteSpace(scope)) return Full;
        return scope.Trim().ToLowerInvariant() switch
        {
            Temperature => Temperature,
            Pulse => Pulse,
            Weight or "body_composition" => Weight,
            _ => Full
        };
    }

    public static IReadOnlyList<string> RequiredFields(string? scope) => Normalize(scope) switch
    {
        Temperature => TempRequired,
        Pulse => PulseRequired,
        Weight => WeightRequired,
        _ => FullRequired
    };

    public static IReadOnlyList<string> UnrequestedFields(string? scope) => Normalize(scope) switch
    {
        Temperature => TempUnrequested,
        Pulse => PulseUnrequested,
        Weight => WeightUnrequested,
        _ => NoneUnrequested
    };

    public static bool IncludesField(string? scope, string field) => Normalize(scope) switch
    {
        Temperature => string.Equals(field, "temperatureC", StringComparison.Ordinal),
        Pulse => string.Equals(field, "heartRateBpm", StringComparison.Ordinal) ||
                 string.Equals(field, "spo2Percent", StringComparison.Ordinal),
        Weight => string.Equals(field, "weightKg", StringComparison.Ordinal),
        _ => string.Equals(field, "temperatureC", StringComparison.Ordinal) ||
             string.Equals(field, "heartRateBpm", StringComparison.Ordinal) ||
             string.Equals(field, "spo2Percent", StringComparison.Ordinal) ||
             string.Equals(field, "weightKg", StringComparison.Ordinal)
    };

    public static bool IsValidFilter(string? scope)
    {
        if (string.IsNullOrWhiteSpace(scope)) return true;
        return scope.Trim().ToLowerInvariant() is "all" or Full or Temperature or Pulse or Weight;
    }
}

public static class OwnershipRule
{
    public static string NormalizeUsername(string? username) =>
        string.IsNullOrWhiteSpace(username) ? "anonymous" : username.Trim().ToLowerInvariant();

    /// <summary>
    /// Enforces strict per-user ownership on owned records. Even Admin accounts cannot access
    /// records owned by another user. Pre-P23 legacy records (OwnerUsername == null) remain
    /// excluded from personal records and are only accessible via explicit legacy maintenance.
    /// </summary>
    public static bool CanAccessOwnedRecord(string? ownerUsername, string actorUsername, bool allowLegacyUnowned = false)
    {
        if (string.IsNullOrWhiteSpace(ownerUsername))
            return allowLegacyUnowned;
        return string.Equals(ownerUsername.Trim(), NormalizeUsername(actorUsername), StringComparison.OrdinalIgnoreCase);
    }
}

public static class HealthProfileValidation
{
    public const int MaxPreferredNameLength = 60;
    public const int MaxNotesLength = 400;

    public static Dictionary<string, string[]> Validate(
        string? preferredName,
        int? ageYears,
        string? birthDate,
        string? chronicConditions,
        string? allergies,
        string? currentMedications,
        decimal? heightCm = null)
    {
        var errors = new Dictionary<string, string[]>();

        if (!string.IsNullOrEmpty(preferredName))
        {
            if (preferredName.Trim().Length > MaxPreferredNameLength || HasDisallowedControl(preferredName))
                errors["preferredName"] = [$"Preferred name must be at most {MaxPreferredNameLength} characters."];
        }

        if (ageYears.HasValue && (ageYears.Value < 1 || ageYears.Value > 120))
            errors["ageYears"] = ["Age must be between 1 and 120 years."];

        if (heightCm.HasValue && (heightCm.Value < 50m || heightCm.Value > 250m))
            errors["heightCm"] = ["Height must be between 50 and 250 cm."];

        if (!string.IsNullOrWhiteSpace(birthDate))
        {
            var trimmedDate = birthDate.Trim();
            if (!DateOnly.TryParseExact(trimmedDate, "yyyy-MM-dd", System.Globalization.CultureInfo.InvariantCulture,
                    System.Globalization.DateTimeStyles.None, out var parsed)
                || parsed > DateOnly.FromDateTime(DateTime.UtcNow)
                || parsed < new DateOnly(1900, 1, 1))
            {
                errors["birthDate"] = ["Birth date must be a valid past date in YYYY-MM-DD format."];
            }
        }

        ValidateOptionalNote(errors, "chronicConditions", chronicConditions);
        ValidateOptionalNote(errors, "allergies", allergies);
        ValidateOptionalNote(errors, "currentMedications", currentMedications);
        return errors;
    }

    private static void ValidateOptionalNote(Dictionary<string, string[]> errors, string field, string? value)
    {
        if (string.IsNullOrEmpty(value)) return;
        if (value.Trim().Length > MaxNotesLength || HasDisallowedControl(value))
            errors[field] = [$"{field} must be at most {MaxNotesLength} characters without control characters."];
    }

    private static bool HasDisallowedControl(string text) =>
        text.Any(ch => char.IsControl(ch) && ch is not ('\n' or '\r' or '\t'));
}
