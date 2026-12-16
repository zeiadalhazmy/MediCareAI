using System.Collections.Concurrent;
using System.Net;
using System.Text.RegularExpressions;

var builder = WebApplication.CreateBuilder(args);
var app = builder.Build();
// Phase 1 is explicitly a local simulation; no real patient data is accepted.
app.Use(async (context, next) =>
{
    var ip = context.Connection.RemoteIpAddress;
    if (ip is null || !IPAddress.IsLoopback(ip.IsIPv4MappedToIPv6 ? ip.MapToIPv4() : ip))
    {
        context.Response.StatusCode = 403;
        return;
    }
    await next(context);
});
var readings = new ConcurrentDictionary<string, Reading>();
var gate = new object();
const int maxDevices = 32;
app.MapGet("/health", () => Results.Ok(new { status = "ready", mode = "simulation", version = "0.1.0" }));
app.MapGet("/api/v1/capabilities", () => Results.Ok(new {
    mode = "simulation", realPatientData = false, mqtt = false, persistence = false,
    ai = false, voice = false, measurements = new[] { "temperatureC", "heartRateBpm", "spo2Percent" }
}));
app.MapPost("/api/v1/simulation/readings", (ReadingInput input) =>
{
    var errors = new Dictionary<string, string[]>();
    if (input.DeviceId is null || !Regex.IsMatch(input.DeviceId, @"\A[A-Za-z0-9_-]{1,64}\z"))
        errors["deviceId"] = ["Use 1–64 ASCII letters, digits, hyphens or underscores."];
    // These are input sanity limits, NOT clinical thresholds.
    if (input.TemperatureC is not null && (input.TemperatureC < 0 || input.TemperatureC > 60))
        errors["temperatureC"] = ["Expected 0–60 Celsius or null."];
    if (input.HeartRateBpm is not null && (input.HeartRateBpm < 0 || input.HeartRateBpm > 300))
        errors["heartRateBpm"] = ["Expected 0–300 or null."];
    if (input.Spo2Percent is not null && (input.Spo2Percent < 0 || input.Spo2Percent > 100))
        errors["spo2Percent"] = ["Expected 0–100 or null."];
    if (input.TemperatureC is null && input.HeartRateBpm is null && input.Spo2Percent is null && input.ObjectDetected is null)
        errors["measurements"] = ["Provide at least one measurement or objectDetected."];
    if (errors.Count != 0) return Results.ValidationProblem(errors);
    var reading = new Reading(Guid.NewGuid(), input.DeviceId!, DateTimeOffset.UtcNow,
        input.TemperatureC, input.HeartRateBpm, input.Spo2Percent, input.ObjectDetected, "simulation");
    lock (gate)
    {
        if (!readings.ContainsKey(reading.DeviceId) && readings.Count >= maxDevices)
            return Results.Problem("Simulation device limit reached.", statusCode: 409);
        readings[reading.DeviceId] = reading;
    }
    return Results.Ok(reading);
});
app.MapGet("/api/v1/simulation/readings/{deviceId}/latest", (string deviceId) =>
    readings.TryGetValue(deviceId, out var reading) ? Results.Ok(reading) : Results.NotFound());
app.Run();

public sealed record ReadingInput(string? DeviceId, decimal? TemperatureC, int? HeartRateBpm,
    decimal? Spo2Percent, bool? ObjectDetected);
public sealed record Reading(Guid Id, string DeviceId, DateTimeOffset ReceivedAtUtc,
    decimal? TemperatureC, int? HeartRateBpm, decimal? Spo2Percent, bool? ObjectDetected, string Source);
