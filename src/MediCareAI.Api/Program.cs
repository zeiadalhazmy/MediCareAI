using System.Security.Authentication;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;

var builder = WebApplication.CreateBuilder(args);
var adminKey = builder.Configuration["MEDICARE_ADMIN_KEY"];
if (string.IsNullOrWhiteSpace(adminKey) || adminKey.Length < 32)
    throw new InvalidOperationException("Set MEDICARE_ADMIN_KEY to a secret of at least 32 characters.");
var adminHash = KeyHash(adminKey);
var security = SecurityConfig.Load(builder.Configuration);
var signalRRegistry = new SignalRSessionRegistry();
var auth = AppAuthService.Load(builder.Configuration, adminHash, security, signalRRegistry.InvalidateSession);
var dbPath = builder.Configuration["MEDICARE_DB_PATH"] ?? Path.Combine(builder.Environment.ContentRootPath, "data", "medicare.db");

builder.WebHost.ConfigureKestrel(o =>
{
    o.Limits.MaxRequestBodySize = 16384;
    if (security.TlsCertificate is not null)
    {
        o.ConfigureHttpsDefaults(https =>
        {
            https.ServerCertificate = security.TlsCertificate;
            https.SslProtocols = SslProtocols.Tls12 | SslProtocols.Tls13;
        });
    }
});

var realtime = new RealtimeEventBus();
var store = new SimulationStore(dbPath, realtime);
var aiProviderName = builder.Configuration["MEDICARE_AI_PROVIDER"];
IAiProvider aiProvider = string.IsNullOrWhiteSpace(aiProviderName) || string.Equals(aiProviderName.Trim(), "Fake", StringComparison.OrdinalIgnoreCase)
    ? new FakeAiProvider()
    : new UnavailableAiProvider(aiProviderName);
var aiTimeoutSeconds = Math.Clamp(builder.Configuration.GetValue<int?>("MEDICARE_AI_TIMEOUT_SECONDS") ?? 10, 1, 60);
var staleReadingSeconds = Math.Clamp(builder.Configuration.GetValue<int?>("MEDICARE_READING_STALE_SECONDS") ?? 300, 1, 86400);

builder.Services.AddSingleton(security);
builder.Services.AddSingleton(signalRRegistry);
builder.Services.AddSingleton(auth);
builder.Services.AddSingleton(realtime);
builder.Services.AddSingleton(store);
builder.Services.AddSingleton<IAiProvider>(aiProvider);
builder.Services.AddSingleton(sp => new AssistantService(
    store,
    aiProvider,
    TimeSpan.FromSeconds(aiTimeoutSeconds),
    TimeSpan.FromSeconds(staleReadingSeconds),
    sp.GetRequiredService<ILogger<AssistantService>>()));
builder.Services.AddSignalR(o => o.MaximumReceiveMessageSize = 4096);
builder.Services.AddHostedService<RealtimeBroadcaster>();
if (security.MqttEnabled)
{
    builder.Services.AddHostedService<LocalMqttBroker>();
}

var app = builder.Build();
app.Use(async (context, next) =>
{
    if (!security.IsIpAllowed(context.Connection.RemoteIpAddress))
    {
        context.Response.StatusCode = StatusCodes.Status403Forbidden;
        return;
    }
    if (security.RequireHttps && !context.Request.IsHttps)
    {
        context.Response.StatusCode = StatusCodes.Status403Forbidden;
        return;
    }
    context.Response.Headers.CacheControl = "no-store";
    context.Response.Headers["X-Content-Type-Options"] = "nosniff";
    context.Response.Headers["X-Frame-Options"] = "DENY";
    await next(context);
});

app.UseRouting();

app.Use(async (context, next) =>
{
    var requirement = context.GetEndpoint()?.Metadata.GetMetadata<RequireRoleMetadata>();
    if (requirement is not null)
    {
        var actor = auth.AuthenticateRequest(context, out var csrfViolation);
        if (csrfViolation)
        {
            context.Response.StatusCode = StatusCodes.Status403Forbidden;
            return;
        }
        if (actor is null)
        {
            context.Response.StatusCode = StatusCodes.Status401Unauthorized;
            return;
        }
        if (actor.Role < requirement.MinimumRole)
        {
            context.Response.StatusCode = StatusCodes.Status403Forbidden;
            return;
        }
        context.Items["medicare-actor"] = actor;
    }
    await next(context);
});

app.MapHub<SimulationHub>("/hubs/simulation").WithMetadata(new RequireRoleMetadata(AppRole.User));

app.MapGet("/health", () => Results.Ok(new
{
    status = "ready",
    mode = "simulation",
    version = "0.9.0",
    networkMode = security.NetworkMode
}));

var api = app.MapGroup("/api/v1");
api.MapGet("/capabilities", () => Results.Ok(new
{
    mode = "simulation",
    networkMode = security.NetworkMode,
    httpsRequired = security.RequireHttps,
    webAuth = auth.IsWebLoginEnabled,
    realPatientData = false,
    mqtt = security.MqttEnabled,
    mqttTls = security.MqttEnabled && security.MqttTlsEnabled,
    mqttMode = !security.MqttEnabled ? "disabled" : security.MqttTlsEnabled ? "tls-simulation-ingress" : "local-simulation-ingress",
    persistence = true,
    deviceAuthentication = true,
    examSessions = true,
    realtime = true,
    ai = aiProvider.IsAvailable,
    aiMode = aiProvider.Mode,
    voice = false,
    voiceMode = "browser-client-optional",
    measurements = new[] { "temperatureC", "heartRateBpm", "spo2Percent" }
}));

api.MapPost("/auth/login", (HttpContext context, LoginRequest input) =>
{
    if (!auth.IsWebLoginEnabled)
        return Results.Json(new { error = "Web login accounts are not configured on this server." }, statusCode: StatusCodes.Status503ServiceUnavailable);
    if (auth.IsLoginRateLimited(context.Connection.RemoteIpAddress))
        return Results.Json(new { error = "Too many failed login attempts. Try again later." }, statusCode: StatusCodes.Status429TooManyRequests);

    var login = auth.TryLogin(input.Username, input.Password, context.Connection.RemoteIpAddress);
    if (login is null)
        return Results.Unauthorized();

    auth.AppendSessionCookie(context, login.Value.Token, security.RequireHttps);
    return Results.Ok(new
    {
        authenticated = true,
        username = login.Value.Actor.Username,
        role = login.Value.Actor.RoleName,
        authMethod = login.Value.Actor.AuthMethod,
        expiresAtUtc = login.Value.Actor.ExpiresAtUtc
    });
});

api.MapPost("/auth/logout", (HttpContext context) =>
{
    auth.Logout(context);
    AppAuthService.ClearSessionCookie(context, security.RequireHttps);
    return Results.NoContent();
});

var operatorGroup = api.MapGroup("").WithMetadata(new RequireRoleMetadata(AppRole.User));
var adminOnlyGroup = api.MapGroup("").WithMetadata(new RequireRoleMetadata(AppRole.Admin));

operatorGroup.MapGet("/auth/me", (HttpContext context) =>
{
    var actor = (AuthenticatedActor)context.Items["medicare-actor"]!;
    return Results.Ok(new
    {
        authenticated = true,
        username = actor.Username,
        role = actor.RoleName,
        authMethod = actor.AuthMethod,
        expiresAtUtc = actor.ExpiresAtUtc
    });
});

adminOnlyGroup.MapPost("/devices", (DeviceRegistration input) =>
{
    if (!ValidId(input.DeviceId))
        return Results.ValidationProblem(new Dictionary<string, string[]>
        {
            ["deviceId"] = ["Use 1–64 ASCII letters, digits, hyphens or underscores."]
        });
    var key = Convert.ToHexString(RandomNumberGenerator.GetBytes(32));
    if (!store.Register(input.DeviceId!, KeyHash(key)))
        return Results.Conflict(new { error = "Device already exists or registration limit reached." });
    return Results.Created("/api/v1/devices", new { deviceId = input.DeviceId, deviceKey = key });
});

operatorGroup.MapGet("/devices", () => Results.Ok(store.Devices()));

adminOnlyGroup.MapPost("/devices/{deviceId}/revoke", (string deviceId) =>
    store.Revoke(deviceId) ? Results.NoContent() : Results.NotFound());

api.MapPost("/simulation/readings", (HttpContext context, ReadingInput input) =>
{
    var key = Header(context, "X-Device-Key");
    if (!ValidId(input.DeviceId) || key is null)
        return Results.Unauthorized();
    var errors = ReadingValidation.Validate(input);
    var reading = new Reading(Guid.NewGuid(), input.DeviceId!, DateTimeOffset.UtcNow,
        input.TemperatureC, input.HeartRateBpm, input.Spo2Percent, input.ObjectDetected, "simulation", input.SessionId);
    var result = store.TryIngest(reading, KeyHash(key), errors.Count == 0);
    if (result == IngestResult.Unauthorized) return Results.Unauthorized();
    if (result == IngestResult.Invalid) return Results.ValidationProblem(errors);
    if (result == IngestResult.SessionConflict) return Results.Conflict(new { error = "Session unavailable, belongs to another device, closed or full." });
    return Results.Ok(reading);
});

operatorGroup.MapGet("/simulation/readings/{deviceId}/latest", (string deviceId) =>
{
    var latest = store.Readings(deviceId, 1).FirstOrDefault();
    return latest is null ? Results.NotFound() : Results.Ok(latest);
});

operatorGroup.MapGet("/simulation/readings/{deviceId}/history", (string deviceId, int? limit) =>
{
    if (limit is < 1 or > 100) return Results.BadRequest(new { error = "limit must be 1–100." });
    if (!store.Exists(deviceId)) return Results.NotFound();
    return Results.Ok(store.Readings(deviceId, limit ?? 20));
});

operatorGroup.MapPost("/simulation/sessions", (SessionStart input) =>
{
    if (!ValidId(input.DeviceId))
        return Results.ValidationProblem(new Dictionary<string, string[]> { ["deviceId"] = ["Invalid device ID."] });
    var result = store.StartSession(input.DeviceId!);
    return result.Status switch
    {
        SessionChange.NotFound => Results.NotFound(),
        SessionChange.Conflict => Results.Conflict(new { error = "Device inactive, already examining, or simulation session limit reached." }),
        _ => Results.Created("/api/v1/simulation/sessions/" + result.Session!.Id, result.Session)
    };
});

operatorGroup.MapGet("/simulation/sessions/{id:guid}", (Guid id) =>
{
    var result = store.SessionDetails(id);
    return result is null ? Results.NotFound() : Results.Ok(result);
});

operatorGroup.MapGet("/simulation/sessions", (string? deviceId) => Results.Ok(store.Sessions(deviceId)));

operatorGroup.MapPost("/simulation/sessions/{id:guid}/finish", (Guid id) =>
    SessionResponse(store.EndSession(id, "completed")));

operatorGroup.MapPost("/simulation/sessions/{id:guid}/cancel", (Guid id) =>
    SessionResponse(store.EndSession(id, "cancelled")));

operatorGroup.MapPost("/assistant/chat", (AssistantChatRequest input, AssistantService assistant, CancellationToken cancellationToken) =>
    assistant.ChatAsync(input, cancellationToken));

operatorGroup.MapGet("/assistant/sessions/{sessionId:guid}/messages", (Guid sessionId, AssistantService assistant) =>
    assistant.GetHistory(sessionId));

app.Run();

static IResult SessionResponse((SessionChange Status, ExamSession? Session) result) => result.Status switch
{
    SessionChange.NotFound => Results.NotFound(),
    SessionChange.Conflict => Results.Conflict(new { error = "Session already closed with a different outcome." }),
    _ => Results.Ok(result.Session)
};

static bool ValidId(string? id) => id is not null && Regex.IsMatch(id, @"\A[A-Za-z0-9_-]{1,64}\z");
static byte[] KeyHash(string key) => SHA256.HashData(Encoding.UTF8.GetBytes(key));
static string? Header(HttpContext context, string name) =>
    context.Request.Headers.TryGetValue(name, out var value) && value.Count == 1 && value[0] is { Length: > 0 and <= 256 } key ? key : null;

public sealed record DeviceRegistration(string? DeviceId);
public sealed record DeviceInfo(string DeviceId, bool Active);
public sealed record ReadingInput(string? DeviceId, decimal? TemperatureC, int? HeartRateBpm,
    decimal? Spo2Percent, bool? ObjectDetected, Guid? SessionId = null);
public sealed record Reading(Guid Id, string DeviceId, DateTimeOffset ReceivedAtUtc,
    decimal? TemperatureC, int? HeartRateBpm, decimal? Spo2Percent, bool? ObjectDetected, string Source, Guid? SessionId = null);
