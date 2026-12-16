using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;

var builder = WebApplication.CreateBuilder(args);
var adminKey = builder.Configuration["MEDICARE_ADMIN_KEY"];
if (string.IsNullOrWhiteSpace(adminKey) || adminKey.Length < 32)
    throw new InvalidOperationException("Set MEDICARE_ADMIN_KEY to a secret of at least 32 characters.");
var adminHash = KeyHash(adminKey);
var dbPath = builder.Configuration["MEDICARE_DB_PATH"] ?? Path.Combine(builder.Environment.ContentRootPath, "data", "medicare.db");
builder.WebHost.ConfigureKestrel(o => o.Limits.MaxRequestBodySize = 16384);
var store = new SimulationStore(dbPath);
var app = builder.Build();
app.Use(async (context, next) =>
{
    var ip = context.Connection.RemoteIpAddress;
    if (ip is null || !IPAddress.IsLoopback(ip.IsIPv4MappedToIPv6 ? ip.MapToIPv4() : ip))
    {
        context.Response.StatusCode = 403;
        return;
    }
    context.Response.Headers.CacheControl = "no-store";
    await next(context);
});
app.MapGet("/health", () => Results.Ok(new { status = "ready", mode = "simulation", version = "0.2.0" }));
var api = app.MapGroup("/api/v1");
api.MapGet("/capabilities", () => Results.Ok(new {
    mode = "simulation", realPatientData = false, mqtt = false, persistence = true,
    deviceAuthentication = true, ai = false, voice = false,
    measurements = new[] { "temperatureC", "heartRateBpm", "spo2Percent" }
}));
var admin = api.MapGroup("");
admin.AddEndpointFilter(async (context, next) =>
{
    var key = Header(context.HttpContext, "X-Admin-Key");
    if (key is null || !CryptographicOperations.FixedTimeEquals(adminHash, KeyHash(key)))
        return Results.Unauthorized();
    return await next(context);
});
admin.MapPost("/devices", (DeviceRegistration input) =>
{
    if (!ValidId(input.DeviceId))
        return Results.ValidationProblem(new Dictionary<string, string[]> {
            ["deviceId"] = ["Use 1–64 ASCII letters, digits, hyphens or underscores."] });
    var key = Convert.ToHexString(RandomNumberGenerator.GetBytes(32));
    if (!store.Register(input.DeviceId!, KeyHash(key)))
        return Results.Conflict(new { error = "Device already exists or registration limit reached." });
    return Results.Created("/api/v1/devices", new { deviceId = input.DeviceId, deviceKey = key });
});
admin.MapGet("/devices", () => Results.Ok(store.Devices()));
admin.MapPost("/devices/{deviceId}/revoke", (string deviceId) =>
    store.Revoke(deviceId) ? Results.NoContent() : Results.NotFound());
api.MapPost("/simulation/readings", (HttpContext context, ReadingInput input) =>
{
    var key = Header(context, "X-Device-Key");
    if (!ValidId(input.DeviceId) || key is null)
        return Results.Unauthorized();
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
    var reading = new Reading(Guid.NewGuid(), input.DeviceId!, DateTimeOffset.UtcNow,
        input.TemperatureC, input.HeartRateBpm, input.Spo2Percent, input.ObjectDetected, "simulation");
    var result = store.TryIngest(reading, KeyHash(key), errors.Count == 0);
    if (result == IngestResult.Unauthorized) return Results.Unauthorized();
    if (result == IngestResult.Invalid) return Results.ValidationProblem(errors);
    return Results.Ok(reading);
});
admin.MapGet("/simulation/readings/{deviceId}/latest", (string deviceId) =>
{
    var latest = store.Readings(deviceId, 1).FirstOrDefault();
    return latest is null ? Results.NotFound() : Results.Ok(latest);
});
admin.MapGet("/simulation/readings/{deviceId}/history", (string deviceId, int? limit) =>
{
    if (limit is < 1 or > 100) return Results.BadRequest(new { error = "limit must be 1–100." });
    if (!store.Exists(deviceId)) return Results.NotFound();
    return Results.Ok(store.Readings(deviceId, limit ?? 20));
});
app.Run();

static bool ValidId(string? id) => id is not null && Regex.IsMatch(id, @"\A[A-Za-z0-9_-]{1,64}\z");
static byte[] KeyHash(string key) => SHA256.HashData(Encoding.UTF8.GetBytes(key));
static string? Header(HttpContext context, string name) =>
    context.Request.Headers.TryGetValue(name, out var value) && value.Count == 1 && value[0] is { Length: > 0 and <= 256 } key ? key : null;

public sealed record DeviceRegistration(string? DeviceId);
public sealed record DeviceInfo(string DeviceId, bool Active);
public sealed record ReadingInput(string? DeviceId, decimal? TemperatureC, int? HeartRateBpm,
    decimal? Spo2Percent, bool? ObjectDetected);
public sealed record Reading(Guid Id, string DeviceId, DateTimeOffset ReceivedAtUtc,
    decimal? TemperatureC, int? HeartRateBpm, decimal? Spo2Percent, bool? ObjectDetected, string Source);
