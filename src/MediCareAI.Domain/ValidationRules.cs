using System.Text.RegularExpressions;

namespace MediCareAI.Domain;

public static class DeviceIdRule
{
    public static bool IsValid(string? id) =>
        id is not null && Regex.IsMatch(id, @"\A[A-Za-z0-9_-]{1,64}\z");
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
        existing.ObjectDetected == incoming.ObjectDetected;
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
        if (input.MeasurementId is not null && !MeasurementIdRule.IsValid(input.MeasurementId))
            errors["measurementId"] = ["Use 1–128 ASCII letters, digits, '.', ':', '-' or '_'."];
        if (input.TemperatureC is null && input.HeartRateBpm is null && input.Spo2Percent is null && input.ObjectDetected is null)
            errors["measurements"] = ["Provide at least one measurement or objectDetected."];
        return errors;
    }
}

public static class SessionContextEvaluator
{
    public static SessionContextSummary Evaluate(ExamDetails details, DateTimeOffset nowUtc, TimeSpan staleThreshold)
    {
        var latest = details.Readings.Count > 0 ? details.Readings[^1] : null;
        if (latest is null)
        {
            return new SessionContextSummary(
                details.Session.Status,
                0,
                null,
                null,
                "none",
                false,
                ["temperatureC", "heartRateBpm", "spo2Percent", "objectDetected"],
                []);
        }

        var missing = new List<string>();
        var unreliable = new List<string>();

        if (latest.TemperatureC is null) missing.Add("temperatureC");
        if (latest.HeartRateBpm is null) missing.Add("heartRateBpm");
        if (latest.Spo2Percent is null) missing.Add("spo2Percent");
        if (latest.ObjectDetected is null) missing.Add("objectDetected");

        var noObject = latest.ObjectDetected == false;
        if (latest.TemperatureC is not null && (noObject || latest.TemperatureC < 25m || latest.TemperatureC > 45m))
            unreliable.Add("temperatureC");
        if (latest.HeartRateBpm is not null && (noObject || latest.HeartRateBpm < 30 || latest.HeartRateBpm > 220))
            unreliable.Add("heartRateBpm");
        if (latest.Spo2Percent is not null && (noObject || latest.Spo2Percent < 50m))
            unreliable.Add("spo2Percent");

        var isStale = (nowUtc - latest.ReceivedAtUtc) > staleThreshold;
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
