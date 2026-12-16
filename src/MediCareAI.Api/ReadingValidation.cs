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
        if (input.TemperatureC is null && input.HeartRateBpm is null && input.Spo2Percent is null && input.ObjectDetected is null)
            errors["measurements"] = ["Provide at least one measurement or objectDetected."];
        return errors;
    }
}
