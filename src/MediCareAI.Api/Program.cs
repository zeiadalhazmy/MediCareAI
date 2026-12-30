using System.Security.Authentication;
using System.Security.Cryptography;
using System.Text;
using MediCareAI.Api;
using MediCareAI.Application;
using MediCareAI.Domain;
using MediCareAI.Infrastructure.Ai;
using MediCareAI.Infrastructure.Mqtt;
using MediCareAI.Infrastructure.Persistence;
using MediCareAI.Infrastructure.Security;
using Microsoft.AspNetCore.StaticFiles;
using Microsoft.Extensions.FileProviders;

var builder = WebApplication.CreateBuilder(args);
var adminKey = builder.Configuration["MEDICARE_ADMIN_KEY"];
if (string.IsNullOrWhiteSpace(adminKey) || adminKey.Length < 32)
    throw new InvalidOperationException("Set MEDICARE_ADMIN_KEY to a secret of at least 32 characters.");
var adminHash = KeyHash(adminKey);

var security = NetworkSecurityConfig.Load(key => builder.Configuration[key]);
var signalRRegistry = new SignalRSessionRegistry();
var voiceSocketRegistry = new VoiceSocketRegistry();
var deviceAudioRegistry = new DeviceAudioSocketRegistry();
var auth = AppAuthService.Load(builder.Configuration, adminHash, security, hash =>
{
    signalRRegistry.InvalidateSession(hash);
    voiceSocketRegistry.InvalidateSession(hash);
});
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

var deviceOnlineSeconds = Math.Clamp(builder.Configuration.GetValue<int?>("MEDICARE_DEVICE_ONLINE_SECONDS") ?? 60, 5, 3600);
var deviceOnlineWindow = TimeSpan.FromSeconds(deviceOnlineSeconds);
var sessionCapacityPolicy = SessionCapacityPolicy.CreateClamped(
    builder.Configuration.GetValue<int?>("MEDICARE_MAX_SESSIONS_PER_OWNER"),
    builder.Configuration.GetValue<int?>("MEDICARE_MAX_SESSIONS_GLOBAL"));

var realtime = new RealtimeEventBus();
ISimulationStore store = new SqliteSimulationStore(dbPath, realtime, deviceOnlineWindow, sessionCapacityPolicy);
var aiProviderName = builder.Configuration["MEDICARE_AI_PROVIDER"]?.Trim();
IAiProvider aiProvider;
if (string.IsNullOrWhiteSpace(aiProviderName) || string.Equals(aiProviderName, "Fake", StringComparison.OrdinalIgnoreCase))
{
    aiProvider = new FakeAiProvider();
}
else if (string.Equals(aiProviderName, "Groq", StringComparison.OrdinalIgnoreCase))
{
    // Read GROQ_API_KEY exclusively from the server environment variable; never silently fall back to Fake.
    var groqApiKey = Environment.GetEnvironmentVariable("GROQ_API_KEY");
    if (string.IsNullOrWhiteSpace(groqApiKey))
    {
        aiProvider = new UnavailableAiProvider("groq");
    }
    else
    {
        var groqOptions = new GroqAiOptions(
            apiKey: groqApiKey,
            model: builder.Configuration["MEDICARE_GROQ_MODEL"],
            endpoint: builder.Configuration["MEDICARE_GROQ_ENDPOINT"],
            maxCompletionTokens: builder.Configuration.GetValue<int?>("MEDICARE_GROQ_MAX_TOKENS"),
            maxHistoryMessages: builder.Configuration.GetValue<int?>("MEDICARE_GROQ_MAX_HISTORY_MESSAGES"),
            reasoningEffort: builder.Configuration["MEDICARE_GROQ_REASONING_EFFORT"],
            temperature: builder.Configuration.GetValue<double?>("MEDICARE_GROQ_TEMPERATURE"),
            requireExternalConsent: builder.Configuration.GetValue<bool?>("MEDICARE_AI_REQUIRE_EXTERNAL_CONSENT") ?? true);
        aiProvider = new GroqAiProvider(groqOptions);
    }
}
else
{
    aiProvider = new UnavailableAiProvider(aiProviderName);
}
// Off by default: a separate opt-in for external synthesis, even when Groq chat is enabled.
var speechKey = Environment.GetEnvironmentVariable("GROQ_API_KEY");
var speechProvider = builder.Configuration.GetValue<bool>("MEDICARE_GROQ_SPEECH_ENABLED") &&
    !string.IsNullOrWhiteSpace(speechKey)
    ? new GroqSpeechProvider(speechKey, builder.Configuration["MEDICARE_GROQ_SPEECH_ENDPOINT"])
    : null;
var speechWorker = new SpeechWorkerClient(builder.Configuration["MEDICARE_SPEECH_WORKER_URL"]);
var defaultAiTimeoutSeconds = aiProvider is GroqAiProvider ? 20 : 10;
var aiTimeoutSeconds = Math.Clamp(builder.Configuration.GetValue<int?>("MEDICARE_AI_TIMEOUT_SECONDS") ?? defaultAiTimeoutSeconds, 1, 60);
var staleReadingSeconds = Math.Clamp(builder.Configuration.GetValue<int?>("MEDICARE_READING_STALE_SECONDS") ?? 300, 1, 86400);

builder.Services.AddSingleton(security);
builder.Services.AddSingleton(signalRRegistry);
builder.Services.AddSingleton(voiceSocketRegistry);
builder.Services.AddSingleton(deviceAudioRegistry);
builder.Services.AddSingleton(auth);
builder.Services.AddSingleton(realtime);
builder.Services.AddSingleton<IRealtimeEventBus>(realtime);
builder.Services.AddSingleton(store);
builder.Services.AddSingleton(aiProvider);
builder.Services.AddSingleton<ISpeechWorkerClient>(speechWorker);
var healthRecordsUseCases = new HealthRecordsUseCases(store, TimeSpan.FromSeconds(staleReadingSeconds));
var telemetryUseCases = new TelemetryUseCases(store, deviceOnlineWindow, TimeSpan.FromSeconds(staleReadingSeconds));
var conversationMemoryUseCases = new ConversationMemoryUseCases(store, TimeSpan.FromSeconds(staleReadingSeconds));
var voiceSummaryTracker = new VoiceSummarySessionTracker(conversationMemoryUseCases);
builder.Services.AddSingleton(telemetryUseCases);
builder.Services.AddSingleton(new StationUseCases(store, telemetryUseCases));
builder.Services.AddSingleton(conversationMemoryUseCases);
builder.Services.AddSingleton(voiceSummaryTracker);
builder.Services.AddSingleton(healthRecordsUseCases);
builder.Services.AddSingleton(new RemindersAndFollowUpUseCases(store, healthRecordsUseCases, realtime));
builder.Services.AddSingleton(new AssistantUseCases(
    store,
    aiProvider,
    TimeSpan.FromSeconds(aiTimeoutSeconds),
    TimeSpan.FromSeconds(staleReadingSeconds)));
builder.Services.AddSignalR(o => o.MaximumReceiveMessageSize = 4096);
builder.Services.AddHostedService<RealtimeBroadcaster>();

if (security.MqttEnabled)
{
    builder.Services.AddSingleton(new MqttSimulationBroker(store, security));
    builder.Services.AddHostedService<MqttBrokerHostedService>();
}

var app = builder.Build();
app.Lifetime.ApplicationStopping.Register(() =>
{
    (aiProvider as IDisposable)?.Dispose();
    speechProvider?.Dispose();
    speechWorker.Dispose();
});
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
    context.Response.Headers["Content-Security-Policy"] =
        "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'";
    await next(context);
});

var webRoot = Directory.Exists(Path.Combine(builder.Environment.ContentRootPath, "wwwroot"))
    ? Path.Combine(builder.Environment.ContentRootPath, "wwwroot")
    : Path.Combine(AppContext.BaseDirectory, "wwwroot");
if (Directory.Exists(webRoot))
{
    var fileProvider = new PhysicalFileProvider(webRoot);
    var contentTypes = new FileExtensionContentTypeProvider();
    contentTypes.Mappings[".glb"] = "model/gltf-binary";
    app.UseDefaultFiles(new DefaultFilesOptions { FileProvider = fileProvider });
    app.UseStaticFiles(new StaticFileOptions { FileProvider = fileProvider, ContentTypeProvider = contentTypes });
}

app.UseWebSockets(new WebSocketOptions
{
    KeepAliveInterval = TimeSpan.FromSeconds(20)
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
app.Map("/ws/voice", async (
    HttpContext context,
    VoiceSocketRegistry registry,
    AppAuthService authSvc,
    AssistantUseCases assistant,
    ConversationMemoryUseCases memory,
    VoiceSummarySessionTracker summaryTracker,
    TelemetryUseCases telemetry,
    HealthRecordsUseCases healthRecords,
    ISpeechWorkerClient worker,
    ILogger<VoiceSocketRegistry> logger) =>
{
    await VoiceWebSocketEndpoint.HandleAsync(context, registry, authSvc, assistant, memory, telemetry, healthRecords, worker, speechProvider, logger, summaryTracker);
}).WithMetadata(new RequireRoleMetadata(AppRole.User));

app.Map("/ws/device-audio", async (
    HttpContext context,
    DeviceAudioSocketRegistry audioRegistry,
    ISimulationStore simStore,
    StationUseCases stations,
    TelemetryUseCases telemetry,
    AssistantUseCases assistant,
    HealthRecordsUseCases healthRecords,
    ConversationMemoryUseCases memory,
    VoiceSummarySessionTracker summaryTracker,
    ISpeechWorkerClient worker,
    IRealtimeEventBus bus,
    ILogger<DeviceAudioSocketRegistry> logger) =>
{
    await DeviceAudioWebSocketEndpoint.HandleAsync(
        context, audioRegistry, simStore, stations, telemetry, assistant, healthRecords, memory, worker, bus, logger, summaryTracker);
});

app.MapGet("/health", () => Results.Ok(new
{
    status = "ready",
    mode = "simulation",
    version = "0.9.0",
    networkMode = security.NetworkMode,
    serverTimeUtc = DateTimeOffset.UtcNow
}));

var api = app.MapGroup("/api/v1");
api.MapGet("/capabilities", () => Results.Ok(new
{
    productName = ProductIdentity.PublicNameAr,
    productNameEn = ProductIdentity.PublicNameEn,
    productSlogan = ProductIdentity.SloganAr,
    internalName = ProductIdentity.InternalName,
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
    deviceSessionSync = true,
    deviceHeartbeat = true,
    measurementIdempotency = true,
    deviceOnlineWindowSeconds = deviceOnlineSeconds,
    serverTimeUtc = DateTimeOffset.UtcNow,
    examSessions = true,
    realtime = true,
    ai = aiProvider.IsAvailable,
    aiMode = aiProvider.Mode,
    aiProvider = aiProvider.Name,
    aiModel = aiProvider.Model,
    aiExternalConsentRequired = aiProvider.RequiresExternalConsent,
    assistantChannels = new[] { AssistantPolicy.TextChannel, AssistantPolicy.VoiceChannel },
    voice = speechWorker.IsConfigured,
    voiceMode = speechWorker.IsConfigured ? "local-speech-worker-wss" : "browser-client-optional",
    voiceWebSocket = true,
    localSpeechConfigured = speechWorker.IsConfigured,
    cloudSpeechAvailable = speechProvider is not null,
    streamingVoiceAi = aiProvider.SupportsStreaming,
    conversationMemory = true,
    personalHealthRecords = true,
    healthAnalytics = true,
    healthProfile = true,
    healthReports = true,
    dualEsp32Station = true,
    deviceAudioWebSocket = true,
    startupWelcomeSpoken = app.Services.GetRequiredService<DeviceAudioSocketRegistry>().StartupWelcomeSpoken,
    distancePositioning = true,
    measurements = new[] { "temperatureC", "heartRateBpm", "spo2Percent", "weightKg" }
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

api.MapPost("/auth/logout", (HttpContext context, VoiceSummarySessionTracker summaryTracker) =>
{
    if (!auth.PassesLogoutCsrfCheck(context))
        return Results.StatusCode(StatusCodes.Status403Forbidden);
    var actor = auth.AuthenticateRequest(context, out _);
    if (actor is not null)
        summaryTracker.FinalizeAllForUser(actor.Username, "completed");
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

adminOnlyGroup.MapPost("/devices", (DeviceRegistration input, TelemetryUseCases telemetry) =>
{
    var outcome = telemetry.RegisterDevice(input.DeviceId);
    if (outcome.ValidationFailed)
    {
        return Results.ValidationProblem(new Dictionary<string, string[]>
        {
            ["deviceId"] = ["Use 1–64 ASCII letters, digits, hyphens or underscores."]
        });
    }
    if (!outcome.Success)
        return Results.Conflict(new { error = "Device already exists or registration limit reached." });
    return Results.Created("/api/v1/devices", new { deviceId = outcome.DeviceId, deviceKey = outcome.DeviceKey });
});

operatorGroup.MapGet("/devices", (TelemetryUseCases telemetry) => Results.Ok(telemetry.ListDevices()));

adminOnlyGroup.MapPost("/devices/{deviceId}/revoke", (string deviceId, TelemetryUseCases telemetry, DeviceAudioSocketRegistry audioRegistry) =>
{
    if (!telemetry.RevokeDevice(deviceId)) return Results.NotFound();
    audioRegistry.DisconnectDevice(deviceId);
    return Results.NoContent();
});

operatorGroup.MapGet("/stations", (HttpContext context, StationUseCases stations, DeviceAudioSocketRegistry audioRegistry) =>
{
    var actor = (AuthenticatedActor)context.Items["medicare-actor"]!;
    return Results.Ok(stations.ListStationsForActor(actor, audioRegistry.IsDeviceConnected));
});

operatorGroup.MapPost("/stations/{stationId}/bind", async (
    HttpContext context,
    string stationId,
    BindStationRequest? request,
    StationUseCases stations,
    TelemetryUseCases telemetry,
    DeviceAudioSocketRegistry audioRegistry,
    IRealtimeEventBus bus) =>
{
    var actor = (AuthenticatedActor)context.Items["medicare-actor"]!;
    var outcome = stations.BindStation(stationId, actor, request);
    if (!outcome.Success || outcome.Binding is null)
        return Results.Json(new { error = outcome.Error }, statusCode: outcome.StatusCode);

    var now = DateTimeOffset.UtcNow;
    var connected = audioRegistry.IsDeviceConnected(outcome.Binding.AudioDeviceId);
    var activeOwner = StationRule.ResolveEffectiveAudioOwner(outcome.Binding, connected, now);
    var examActive = telemetry.ListSessions(outcome.Binding.SensorDeviceId)
        .Any(s => string.Equals(s.Status, "active", StringComparison.OrdinalIgnoreCase));
    await audioRegistry.NotifyStationStateAsync(outcome.Binding.AudioDeviceId, bound: true, activeOwner, examActive, context.RequestAborted);
    var devices = telemetry.ListDevices().ToDictionary(d => d.DeviceId, StringComparer.Ordinal);
    var snapshot = stations.ProjectSnapshot(outcome.Binding, actor, devices, audioRegistry.IsDeviceConnected, now);
    bus.PublishStationEvent(outcome.Binding.BoundUsername, new
    {
        stationId = snapshot.StationId,
        audioDeviceId = snapshot.AudioDeviceId,
        state = "bound",
        audioNodeSocketConnected = snapshot.AudioNodeSocketConnected,
        activeAudioOwner = snapshot.ActiveAudioOwner,
        audioFallbackToBrowser = snapshot.AudioFallbackToBrowser,
        timestampUtc = now
    });
    return Results.Ok(snapshot);
});

operatorGroup.MapPost("/stations/{stationId}/unbind", (
    HttpContext context,
    string stationId,
    StationUseCases stations,
    DeviceAudioSocketRegistry audioRegistry,
    IRealtimeEventBus bus) =>
{
    var actor = (AuthenticatedActor)context.Items["medicare-actor"]!;
    var outcome = stations.UnbindStation(stationId, actor);
    if (!outcome.Success)
        return Results.Json(new { error = outcome.Error }, statusCode: outcome.StatusCode);
    audioRegistry.DisconnectStation(stationId);
    bus.PublishStationEvent(actor.Username, new
    {
        stationId,
        state = "unbound",
        audioNodeSocketConnected = false,
        activeAudioOwner = StationRule.AudioOwnerWeb,
        audioFallbackToBrowser = false,
        timestampUtc = DateTimeOffset.UtcNow
    });
    return Results.NoContent();
});

operatorGroup.MapPatch("/stations/{stationId}/audio-owner", async (
    HttpContext context,
    string stationId,
    UpdateAudioOwnerRequest request,
    StationUseCases stations,
    TelemetryUseCases telemetry,
    DeviceAudioSocketRegistry audioRegistry,
    IRealtimeEventBus bus) =>
{
    var actor = (AuthenticatedActor)context.Items["medicare-actor"]!;
    var outcome = stations.SetAudioOwnerPreference(stationId, actor, request.AudioOwnerPreference);
    if (!outcome.Success || outcome.Binding is null)
        return Results.Json(new { error = outcome.Error }, statusCode: outcome.StatusCode);

    var now = DateTimeOffset.UtcNow;
    var connected = audioRegistry.IsDeviceConnected(outcome.Binding.AudioDeviceId);
    var activeOwner = StationRule.ResolveEffectiveAudioOwner(outcome.Binding, connected, now);
    var examActive = telemetry.ListSessions(outcome.Binding.SensorDeviceId)
        .Any(s => string.Equals(s.Status, "active", StringComparison.OrdinalIgnoreCase));
    await audioRegistry.NotifyStationStateAsync(outcome.Binding.AudioDeviceId, bound: true, activeOwner, examActive, context.RequestAborted);
    var devices = telemetry.ListDevices().ToDictionary(d => d.DeviceId, StringComparer.Ordinal);
    var snapshot = stations.ProjectSnapshot(outcome.Binding, actor, devices, audioRegistry.IsDeviceConnected, now);
    bus.PublishStationEvent(outcome.Binding.BoundUsername, new
    {
        stationId = snapshot.StationId,
        audioDeviceId = snapshot.AudioDeviceId,
        state = "audio_owner_changed",
        audioNodeSocketConnected = snapshot.AudioNodeSocketConnected,
        activeAudioOwner = snapshot.ActiveAudioOwner,
        audioFallbackToBrowser = snapshot.AudioFallbackToBrowser,
        timestampUtc = now
    });
    return Results.Ok(snapshot);
});

operatorGroup.MapPost("/stations/{stationId}/speak", async (
    HttpContext context,
    string stationId,
    StationSpeakRequest request,
    ISimulationStore simStore,
    DeviceAudioSocketRegistry audioRegistry) =>
{
    if (!StationRule.IsValidStationId(stationId))
        return Results.BadRequest(new { error = "Invalid stationId." });
    var text = request.Text?.Trim();
    if (string.IsNullOrWhiteSpace(text) || text.Length > SpeechTextFormatter.MaxSpokenCharacters)
        return Results.BadRequest(new { error = "Provide valid text within speech length limits." });

    var actor = (AuthenticatedActor)context.Items["medicare-actor"]!;
    var now = DateTimeOffset.UtcNow;
    var binding = simStore.GetStation(stationId);
    if (!StationRule.IsLeaseActive(binding, now))
        return Results.Json(new { error = "Station is not bound to an active user session." }, statusCode: StatusCodes.Status409Conflict);
    if (!string.Equals(binding!.BoundUsername, OwnershipRule.NormalizeUsername(actor.Username), StringComparison.OrdinalIgnoreCase) &&
        actor.Role != AppRole.Admin)
    {
        return Results.StatusCode(StatusCodes.Status403Forbidden);
    }

    var connected = audioRegistry.IsDeviceConnected(binding.AudioDeviceId);
    var activeOwner = StationRule.ResolveEffectiveAudioOwner(binding, connected, now);
    if (activeOwner != StationRule.AudioOwnerPhysical && activeOwner != StationRule.AudioOwnerHybrid)
    {
        return Results.Ok(new StationSpeakResult(false, StationRule.AudioOwnerWeb, true, Reason: connected ? "audio_owner_web_client" : "audio_node_disconnected"));
    }

    var lang = string.Equals(request.Language, "en", StringComparison.OrdinalIgnoreCase) ? "en" : "ar";
    var spoken = await audioRegistry.SpeakToAudioDeviceAsync(binding.AudioDeviceId, text, lang, context.RequestAborted);
    return Results.Ok(spoken);
});

// P31: Low-latency streamed Hybrid Audio voice turn — overlaps Groq SSE tokens directly into
// pipelined SILMA TTS -> ESP32 #2 (COM13) in one server round-trip (~800-1400 ms faster TTFA).
operatorGroup.MapPost("/stations/{stationId}/voice-turn", async (
    HttpContext context,
    string stationId,
    VoiceConversationRequest input,
    ISimulationStore simStore,
    DeviceAudioSocketRegistry audioRegistry,
    AssistantUseCases assistant,
    ConversationMemoryUseCases memory,
    VoiceSummarySessionTracker summaryTracker,
    HealthRecordsUseCases records,
    ILogger<AssistantUseCases> logger,
    CancellationToken cancellationToken) =>
{
    if (!StationRule.IsValidStationId(stationId))
        return Results.BadRequest(new { error = "Invalid stationId." });

    var actor = (AuthenticatedActor)context.Items["medicare-actor"]!;
    var now = DateTimeOffset.UtcNow;
    var binding = simStore.GetStation(stationId);
    if (!StationRule.IsLeaseActive(binding, now))
        return Results.Json(new { error = "Station is not bound to an active user session." }, statusCode: StatusCodes.Status409Conflict);
    if (!string.Equals(binding!.BoundUsername, OwnershipRule.NormalizeUsername(actor.Username), StringComparison.OrdinalIgnoreCase) &&
        actor.Role != AppRole.Admin)
    {
        return Results.StatusCode(StatusCodes.Status403Forbidden);
    }

    var turnSw = System.Diagnostics.Stopwatch.StartNew();
    var ctxSw = System.Diagnostics.Stopwatch.StartNew();
    Guid? validatedContinueId = null;
    if (input.ContinueSummaryId is Guid cid && cid != Guid.Empty &&
        memory.GetSummaryDetail(actor.Username, cid) is not null)
    {
        validatedContinueId = cid;
    }
    var historical = !string.IsNullOrWhiteSpace(input.Message)
        ? memory.SelectHistoricalContext(actor.Username, input.Message, validatedContinueId)
        : null;
    var optionalProfile = records.GetOptionalAiProfileContext(actor.Username);
    var previousComparison = input.SessionId is Guid sid && sid != Guid.Empty
        ? records.GetPreviousComparisonForSession(actor.Username, sid)
        : null;
    ctxSw.Stop();

    var prepared = assistant.PrepareVoiceStream(
        input,
        historical,
        actor.Username,
        allowLegacyUnowned: false,
        optionalProfile,
        previousComparison);

    var connected = audioRegistry.IsDeviceConnected(binding.AudioDeviceId);
    var activeOwner = StationRule.ResolveEffectiveAudioOwner(binding, connected, now);
    var canPlayOnStation = activeOwner is StationRule.AudioOwnerHybrid or StationRule.AudioOwnerPhysical;

    // 1. Immediate outcome (emergency override, consent required, validation error, rate limit)
    if (prepared.ImmediateOutcome is not null)
    {
        var outcome = prepared.ImmediateOutcome;
        if (outcome.Status != AssistantChatStatus.Ok || outcome.Response is null)
            return MapAssistantOutcome(outcome, logger);

        var resp = outcome.Response;
        var spoken = string.IsNullOrWhiteSpace(resp.SpokenReply) ? resp.Reply : resp.SpokenReply;
        StationSpeakResult speakRes = canPlayOnStation
            ? await audioRegistry.SpeakToAudioDeviceAsync(binding.AudioDeviceId, spoken, resp.Language, cancellationToken)
            : new StationSpeakResult(false, StationRule.AudioOwnerWeb, true, Reason: connected ? "audio_owner_web_client" : "audio_node_disconnected");
        return Results.Ok(new
        {
            response = resp,
            stationSpeak = speakRes,
            metrics = new
            {
                contextBuildMs = Math.Round(ctxSw.Elapsed.TotalMilliseconds, 1),
                llmTtftMs = 0.0,
                ttfaMs = Math.Round(turnSw.Elapsed.TotalMilliseconds, 1),
                totalMs = Math.Round(turnSw.Elapsed.TotalMilliseconds, 1)
            }
        });
    }

    // 2. Streamed Groq SSE -> COM13 SILMA TTS overlap (or clean non-station fallback if COM13 disconnected)
    using var lease = prepared.ConcurrencyLease;
    using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
    timeoutCts.CancelAfter(assistant.ProviderTimeout);

    try
    {
        StreamedStationSpeakResult streamed;
        if (canPlayOnStation)
        {
            var tokenStream = assistant.Provider.StreamReplyTokensAsync(prepared.PromptContext!, timeoutCts.Token);
            streamed = await audioRegistry.SpeakStreamedToAudioDeviceAsync(
                binding.AudioDeviceId,
                tokenStream,
                prepared.Language,
                timeoutCts.Token);
        }
        else
        {
            var sb = new StringBuilder();
            double? ttft = null;
            await foreach (var delta in assistant.Provider.StreamReplyTokensAsync(prepared.PromptContext!, timeoutCts.Token))
            {
                if (!string.IsNullOrEmpty(delta))
                {
                    ttft ??= turnSw.Elapsed.TotalMilliseconds;
                    sb.Append(delta);
                }
            }
            var raw = sb.ToString().Trim();
            streamed = new StreamedStationSpeakResult(
                false,
                StationRule.AudioOwnerWeb,
                true,
                raw,
                SpeechTextFormatter.FormatForSpeech(raw, prepared.Language),
                Reason: connected ? "audio_owner_web_client" : "audio_node_disconnected",
                LlmTtftMs: ttft);
        }

        var finalReply = string.IsNullOrWhiteSpace(streamed.SpokenReply) ? streamed.ReplyText : streamed.SpokenReply;
        var chatResp = new AssistantChatResponse(
            Guid.NewGuid(),
            prepared.SessionId,
            prepared.DeviceId,
            prepared.Language,
            finalReply,
            assistant.Provider.Name,
            "ok",
            false,
            DateTimeOffset.UtcNow,
            prepared.Summary!,
            prepared.SafetyFlags ?? ["transient_voice"],
            Persisted: false,
            SpokenReply: streamed.SpokenReply,
            Channel: AssistantPolicy.VoiceChannel,
            ExamSnapshot: prepared.Snapshot);

        if (!string.IsNullOrWhiteSpace(finalReply) && input.ConversationId is Guid convId && convId != Guid.Empty)
        {
            summaryTracker.RecordTurnAndCheckpoint(
                actor.Username,
                convId,
                input.Message ?? "",
                finalReply,
                prepared.SessionId);
        }

        return Results.Ok(new
        {
            response = chatResp,
            stationSpeak = new StationSpeakResult(
                streamed.Delivered,
                streamed.ActiveAudioOwner,
                streamed.FallbackToBrowser,
                streamed.TurnId,
                streamed.Provider,
                streamed.Reason),
            metrics = new
            {
                contextBuildMs = Math.Round(ctxSw.Elapsed.TotalMilliseconds, 1),
                llmTtftMs = streamed.LlmTtftMs is null ? (double?)null : Math.Round(streamed.LlmTtftMs.Value, 1),
                ttfaMs = streamed.TtfaMs is null ? (double?)null : Math.Round(streamed.TtfaMs.Value, 1),
                totalMs = Math.Round(turnSw.Elapsed.TotalMilliseconds, 1)
            }
        });
    }
    catch (Exception ex) when (ex is not OperationCanceledException || !cancellationToken.IsCancellationRequested)
    {
        return MapAssistantOutcome(assistant.MapStreamingFailure(ex), logger);
    }
});

api.MapGet("/simulation/devices/{deviceId}/session", (HttpContext context, string deviceId, TelemetryUseCases telemetry) =>
{
    var sync = telemetry.GetDeviceActiveSession(deviceId, Header(context, "X-Device-Key"));
    return sync is null ? Results.Unauthorized() : Results.Ok(sync);
});

api.MapPost("/simulation/devices/{deviceId}/heartbeat", async (HttpContext context, string deviceId, TelemetryUseCases telemetry) =>
{
    DeviceHeartbeatMetadata? metadata = null;
    if (context.Request.ContentLength is > 0 and <= 2048 ||
        (context.Request.ContentLength is null &&
         context.Request.ContentType?.Contains("application/json", StringComparison.OrdinalIgnoreCase) == true))
    {
        try
        {
            metadata = await System.Text.Json.JsonSerializer.DeserializeAsync<DeviceHeartbeatMetadata>(
                context.Request.Body,
                new System.Text.Json.JsonSerializerOptions(System.Text.Json.JsonSerializerDefaults.Web),
                context.RequestAborted);
        }
        catch (System.Text.Json.JsonException)
        {
            return Results.BadRequest(new { error = "Invalid heartbeat metadata JSON." });
        }
    }
    var sync = telemetry.RecordHeartbeat(deviceId, Header(context, "X-Device-Key"), metadata);
    return sync is null ? Results.Unauthorized() : Results.Ok(sync);
});

api.MapPost("/simulation/readings", (HttpContext context, ReadingInput input, TelemetryUseCases telemetry) =>
{
    var outcome = telemetry.IngestReading(input, Header(context, "X-Device-Key"));
    if (outcome.Status == IngestResult.Duplicate)
    {
        context.Response.Headers["X-Medicare-Duplicate"] = "true";
        return Results.Ok(outcome.Reading);
    }
    return outcome.Status switch
    {
        IngestResult.Unauthorized => Results.Unauthorized(),
        IngestResult.Invalid => Results.ValidationProblem(outcome.ValidationErrors!),
        IngestResult.DuplicateConflict => Results.Conflict(new { error = "measurementId was already used with a different payload or sessionId." }),
        IngestResult.SessionConflict => Results.Conflict(new { error = "Session unavailable, belongs to another device, closed or full." }),
        _ => Results.Ok(outcome.Reading)
    };
});

static bool AllowLegacyUnownedAccess(AuthenticatedActor actor) =>
    actor.Role == AppRole.Admin && string.Equals(actor.AuthMethod, "admin-key", StringComparison.OrdinalIgnoreCase);

operatorGroup.MapGet("/simulation/readings/{deviceId}/latest", (HttpContext context, string deviceId, TelemetryUseCases telemetry) =>
{
    var actor = (AuthenticatedActor)context.Items["medicare-actor"]!;
    var latest = telemetry.GetLatestReading(deviceId, actor.Username, AllowLegacyUnownedAccess(actor));
    return latest is null ? Results.NotFound() : Results.Ok(latest);
});

operatorGroup.MapGet("/simulation/readings/{deviceId}/history", (HttpContext context, string deviceId, int? limit, TelemetryUseCases telemetry) =>
{
    if (limit is < 1 or > 100) return Results.BadRequest(new { error = "limit must be 1–100." });
    var actor = (AuthenticatedActor)context.Items["medicare-actor"]!;
    var history = telemetry.GetReadingHistory(deviceId, limit ?? 20, actor.Username, AllowLegacyUnownedAccess(actor));
    return history is null ? Results.NotFound() : Results.Ok(history);
});

operatorGroup.MapPost("/simulation/sessions", async (
    HttpContext context,
    SessionStart input,
    TelemetryUseCases telemetry,
    StationUseCases stations,
    DeviceAudioSocketRegistry audioRegistry) =>
{
    if (!DeviceIdRule.IsValid(input.DeviceId))
        return Results.ValidationProblem(new Dictionary<string, string[]> { ["deviceId"] = ["Invalid device ID."] });
    var actor = (AuthenticatedActor)context.Items["medicare-actor"]!;
    var result = telemetry.StartSession(input.DeviceId!, actor.Username, input.Scope);
    if (result.Status == SessionChange.Success && result.Session is not null)
    {
        var station = stations.FindStationForSensorDevice(result.Session.DeviceId);
        if (station is not null)
            await audioRegistry.NotifyMicSuspendedAsync(station.AudioDeviceId, suspended: true, "exam_measurement", context.RequestAborted);
    }
    return result.Status switch
    {
        SessionChange.NotFound => Results.NotFound(),
        SessionChange.OwnerCapacityExceeded => Results.Json(
            new
            {
                error = $"Personal examination session limit reached ({store.SessionCapacityPolicy.MaxSessionsPerOwner}). Existing records are preserved.",
                code = "owner_session_capacity_exceeded",
                maxSessionsPerOwner = store.SessionCapacityPolicy.MaxSessionsPerOwner
            },
            statusCode: StatusCodes.Status429TooManyRequests),
        SessionChange.GlobalCapacityExceeded => Results.Json(
            new
            {
                error = "Global examination storage safety ceiling reached. Existing records are preserved.",
                code = "global_session_capacity_exceeded"
            },
            statusCode: StatusCodes.Status429TooManyRequests),
        SessionChange.Conflict => Results.Conflict(new { error = "Device is inactive or already has an active examination session." }),
        _ => Results.Created("/api/v1/simulation/sessions/" + result.Session!.Id, result.Session)
    };
});

operatorGroup.MapGet("/simulation/sessions/{id:guid}", (HttpContext context, Guid id, TelemetryUseCases telemetry) =>
{
    var actor = (AuthenticatedActor)context.Items["medicare-actor"]!;
    var result = telemetry.GetSessionDetails(id, actor.Username, AllowLegacyUnownedAccess(actor));
    return result is null ? Results.NotFound() : Results.Ok(result);
});

operatorGroup.MapGet("/simulation/sessions/{id:guid}/snapshot", (HttpContext context, Guid id, TelemetryUseCases telemetry) =>
{
    var actor = (AuthenticatedActor)context.Items["medicare-actor"]!;
    var snapshot = telemetry.GetSessionSnapshot(id, actor.Username, AllowLegacyUnownedAccess(actor));
    return snapshot is null ? Results.NotFound() : Results.Ok(snapshot);
});

operatorGroup.MapGet("/simulation/sessions", (HttpContext context, string? deviceId, TelemetryUseCases telemetry) =>
{
    var actor = (AuthenticatedActor)context.Items["medicare-actor"]!;
    return Results.Ok(telemetry.ListSessions(deviceId, actor.Username, AllowLegacyUnownedAccess(actor)));
});

operatorGroup.MapPost("/simulation/sessions/{id:guid}/finish", async (
    HttpContext context,
    Guid id,
    TelemetryUseCases telemetry,
    StationUseCases stations,
    DeviceAudioSocketRegistry audioRegistry) =>
{
    var actor = (AuthenticatedActor)context.Items["medicare-actor"]!;
    var ended = telemetry.EndSession(id, "completed", actor.Username, AllowLegacyUnownedAccess(actor));
    if (ended.Status == SessionChange.Success && ended.Session is not null)
    {
        var station = stations.FindStationForSensorDevice(ended.Session.DeviceId);
        if (station is not null)
            await audioRegistry.NotifyMicSuspendedAsync(station.AudioDeviceId, suspended: false, "exam_completed", context.RequestAborted);
    }
    return SessionResponse(ended);
});

operatorGroup.MapPost("/simulation/sessions/{id:guid}/cancel", async (
    HttpContext context,
    Guid id,
    TelemetryUseCases telemetry,
    StationUseCases stations,
    DeviceAudioSocketRegistry audioRegistry) =>
{
    var actor = (AuthenticatedActor)context.Items["medicare-actor"]!;
    var ended = telemetry.EndSession(id, "cancelled", actor.Username, AllowLegacyUnownedAccess(actor));
    if (ended.Status == SessionChange.Success && ended.Session is not null)
    {
        var station = stations.FindStationForSensorDevice(ended.Session.DeviceId);
        if (station is not null)
            await audioRegistry.NotifyMicSuspendedAsync(station.AudioDeviceId, suspended: false, "exam_cancelled", context.RequestAborted);
    }
    return SessionResponse(ended);
});

// P23 Track B, C, D, E: Strictly owner-isolated Personal Health Records, Analytics, Profile & Reports
// (pre-P23 legacy unattributed sessions are strictly excluded for every role including Admin).
operatorGroup.MapGet("/health-records/latest-confirmed", (HttpContext context, string? deviceId, HealthRecordsUseCases records) =>
{
    if (deviceId is not null && !DeviceIdRule.IsValid(deviceId))
        return Results.BadRequest(new { error = "Invalid deviceId." });
    var actor = (AuthenticatedActor)context.Items["medicare-actor"]!;
    return Results.Ok(records.GetLatestConfirmedExam(actor.Username, deviceId));
});

operatorGroup.MapGet("/health-records/capacity", (HttpContext context, HealthRecordsUseCases records) =>
{
    var actor = (AuthenticatedActor)context.Items["medicare-actor"]!;
    return Results.Ok(records.GetSessionCapacity(actor.Username));
});

operatorGroup.MapGet("/health-records/exams", (
    HttpContext context,
    string? deviceId,
    string? status,
    string? examType,
    DateTimeOffset? from,
    DateTimeOffset? to,
    string? q,
    int? page,
    int? pageSize,
    HealthRecordsUseCases records) =>
{
    if (deviceId is not null && !DeviceIdRule.IsValid(deviceId))
        return Results.BadRequest(new { error = "Invalid deviceId." });
    if (!ExamScopeRule.IsValidFilter(examType))
        return Results.BadRequest(new { error = "examType must be 'all', 'full', 'temperature', 'pulse', or 'weight'." });
    if (page is < 1 || pageSize is < 1 or > 50)
        return Results.BadRequest(new { error = "page must be >= 1 and pageSize must be 1–50." });
    var actor = (AuthenticatedActor)context.Items["medicare-actor"]!;
    return Results.Ok(records.ListPersonalExams(actor.Username, deviceId, status, examType, from, to, q, page ?? 1, pageSize ?? 15));
});

operatorGroup.MapGet("/health-records/exams/{sessionId:guid}", (HttpContext context, Guid sessionId, HealthRecordsUseCases records) =>
{
    var actor = (AuthenticatedActor)context.Items["medicare-actor"]!;
    var detail = records.GetPersonalExamDetail(actor.Username, sessionId);
    return detail is null ? Results.NotFound(new { error = "Personal examination record not found." }) : Results.Ok(detail);
});

operatorGroup.MapGet("/health-records/exams/{sessionId:guid}/report", (
    HttpContext context,
    Guid sessionId,
    bool? includeSummary,
    bool? includeProfile,
    HealthRecordsUseCases records) =>
{
    var actor = (AuthenticatedActor)context.Items["medicare-actor"]!;
    var report = records.BuildExamReport(actor.Username, sessionId, includeSummary ?? false, includeProfile ?? false);
    return report is null ? Results.NotFound(new { error = "Personal examination record not found." }) : Results.Ok(report);
});

operatorGroup.MapGet("/health-records/analytics", (
    HttpContext context,
    string? range,
    string? deviceId,
    string? examType,
    HealthRecordsUseCases records) =>
{
    if (deviceId is not null && !DeviceIdRule.IsValid(deviceId))
        return Results.BadRequest(new { error = "Invalid deviceId." });
    if (!ExamScopeRule.IsValidFilter(examType))
        return Results.BadRequest(new { error = "examType must be 'all', 'full', 'temperature', 'pulse', or 'weight'." });
    var actor = (AuthenticatedActor)context.Items["medicare-actor"]!;
    return Results.Ok(records.GetAnalytics(actor.Username, range, deviceId, examType));
});

operatorGroup.MapGet("/health-profile", (HttpContext context, HealthRecordsUseCases records) =>
{
    var actor = (AuthenticatedActor)context.Items["medicare-actor"]!;
    var profile = records.GetHealthProfile(actor.Username);
    return Results.Ok(new { exists = profile is not null, profile });
});

operatorGroup.MapPut("/health-profile", (HttpContext context, UserHealthProfileUpdateRequest input, HealthRecordsUseCases records) =>
{
    var actor = (AuthenticatedActor)context.Items["medicare-actor"]!;
    var outcome = records.SaveHealthProfile(actor.Username, input);
    if (!outcome.Success)
        return Results.ValidationProblem(outcome.ValidationErrors!);
    return Results.Ok(new { exists = true, profile = outcome.Profile });
});

operatorGroup.MapDelete("/health-profile", (HttpContext context, HealthRecordsUseCases records) =>
{
    var actor = (AuthenticatedActor)context.Items["medicare-actor"]!;
    records.DeleteHealthProfile(actor.Username);
    return Results.NoContent();
});

// P25: Owner-isolated Personal Reminders & Health Follow-Up APIs
operatorGroup.MapGet("/reminders", (HttpContext context, string? status, bool? includeCompleted, RemindersAndFollowUpUseCases reminders) =>
{
    var actor = (AuthenticatedActor)context.Items["medicare-actor"]!;
    return Results.Ok(reminders.ListReminders(actor.Username, status, includeCompleted ?? true));
});

operatorGroup.MapGet("/reminders/due", (HttpContext context, bool? unannouncedOnly, RemindersAndFollowUpUseCases reminders) =>
{
    var actor = (AuthenticatedActor)context.Items["medicare-actor"]!;
    return Results.Ok(reminders.GetDueReminders(actor.Username, unannouncedOnly ?? false));
});

operatorGroup.MapPost("/reminders/due/claim", (HttpContext context, ClaimDueRemindersRequest? input, RemindersAndFollowUpUseCases reminders) =>
{
    var actor = (AuthenticatedActor)context.Items["medicare-actor"]!;
    return Results.Ok(reminders.ClaimDueReminders(actor.Username, input?.ReminderIds));
});

operatorGroup.MapPost("/reminders/due/reserve", (HttpContext context, ReserveDueRemindersRequest? input, RemindersAndFollowUpUseCases reminders) =>
{
    var actor = (AuthenticatedActor)context.Items["medicare-actor"]!;
    return Results.Ok(reminders.ReserveDueReminders(actor.Username, input?.ReminderIds, input?.ReservationSeconds));
});

operatorGroup.MapPost("/reminders/due/ack", (HttpContext context, AckReminderDeliveryRequest input, RemindersAndFollowUpUseCases reminders) =>
{
    var actor = (AuthenticatedActor)context.Items["medicare-actor"]!;
    return Results.Ok(reminders.AcknowledgeReminderDelivery(actor.Username, input.ReservationToken, input.ReminderIds));
});

operatorGroup.MapPost("/reminders/due/release", (HttpContext context, ReleaseReminderReservationRequest input, RemindersAndFollowUpUseCases reminders) =>
{
    var actor = (AuthenticatedActor)context.Items["medicare-actor"]!;
    return Results.Ok(reminders.ReleaseReminderReservation(actor.Username, input.ReservationToken, input.ReminderIds));
});

operatorGroup.MapPost("/reminders", (HttpContext context, CreateReminderRequest input, RemindersAndFollowUpUseCases reminders) =>
{
    var actor = (AuthenticatedActor)context.Items["medicare-actor"]!;
    var outcome = reminders.CreateReminder(actor.Username, input);
    if (!outcome.Success)
    {
        if (outcome.CapacityExceeded)
            return Results.Json(new { error = "Maximum personal reminders limit reached." }, statusCode: StatusCodes.Status429TooManyRequests);
        return Results.ValidationProblem(outcome.ValidationErrors!);
    }
    return outcome.Created
        ? Results.Created($"/api/v1/reminders/{outcome.Reminder!.Id:D}", outcome.Reminder)
        : Results.Ok(outcome.Reminder);
});

operatorGroup.MapPut("/reminders/{id:guid}", (HttpContext context, Guid id, UpdateReminderRequest input, RemindersAndFollowUpUseCases reminders) =>
{
    var actor = (AuthenticatedActor)context.Items["medicare-actor"]!;
    var outcome = reminders.UpdateReminder(actor.Username, id, input);
    if (outcome.NotFound) return Results.NotFound(new { error = "Reminder not found." });
    if (outcome.VersionConflict) return Results.Conflict(new { error = "Reminder was modified concurrently. Refresh and retry.", code = "reminder_version_conflict" });
    if (!outcome.Success) return Results.ValidationProblem(outcome.ValidationErrors!);
    return Results.Ok(outcome.Reminder);
});

operatorGroup.MapPost("/reminders/{id:guid}/complete", (HttpContext context, Guid id, RemindersAndFollowUpUseCases reminders) =>
{
    var actor = (AuthenticatedActor)context.Items["medicare-actor"]!;
    var outcome = reminders.CompleteReminder(actor.Username, id);
    return outcome.NotFound ? Results.NotFound(new { error = "Reminder not found." }) : Results.Ok(outcome.Reminder);
});

operatorGroup.MapPost("/reminders/{id:guid}/snooze", (HttpContext context, Guid id, SnoozeReminderRequest? input, RemindersAndFollowUpUseCases reminders) =>
{
    var actor = (AuthenticatedActor)context.Items["medicare-actor"]!;
    var outcome = reminders.SnoozeReminder(actor.Username, id, input?.Minutes ?? 15);
    if (outcome.NotFound) return Results.NotFound(new { error = "Reminder not found." });
    if (!outcome.Success) return Results.ValidationProblem(outcome.ValidationErrors!);
    return Results.Ok(outcome.Reminder);
});

operatorGroup.MapPost("/reminders/{id:guid}/dismiss", (HttpContext context, Guid id, RemindersAndFollowUpUseCases reminders) =>
{
    var actor = (AuthenticatedActor)context.Items["medicare-actor"]!;
    var outcome = reminders.DismissReminder(actor.Username, id);
    return outcome.NotFound ? Results.NotFound(new { error = "Reminder not found." }) : Results.Ok(outcome.Reminder);
});

operatorGroup.MapPost("/reminders/{id:guid}/enabled", (HttpContext context, Guid id, SetReminderEnabledRequest input, RemindersAndFollowUpUseCases reminders) =>
{
    var actor = (AuthenticatedActor)context.Items["medicare-actor"]!;
    var outcome = reminders.SetEnabled(actor.Username, id, input.Enabled);
    return outcome.NotFound ? Results.NotFound(new { error = "Reminder not found." }) : Results.Ok(outcome.Reminder);
});

operatorGroup.MapDelete("/reminders/{id:guid}", (HttpContext context, Guid id, RemindersAndFollowUpUseCases reminders) =>
{
    var actor = (AuthenticatedActor)context.Items["medicare-actor"]!;
    return reminders.DeleteReminder(actor.Username, id) ? Results.NoContent() : Results.NotFound(new { error = "Reminder not found." });
});

operatorGroup.MapGet("/health-followup", (HttpContext context, string? deviceId, RemindersAndFollowUpUseCases reminders) =>
{
    if (deviceId is not null && !DeviceIdRule.IsValid(deviceId))
        return Results.BadRequest(new { error = "Invalid deviceId." });
    var actor = (AuthenticatedActor)context.Items["medicare-actor"]!;
    return Results.Ok(reminders.GetPersonalFollowUp(actor.Username, deviceId));
});

operatorGroup.MapPost("/health-followup/check-in", (HttpContext context, SymptomFollowUpCheckInRequest input, RemindersAndFollowUpUseCases reminders) =>
{
    var actor = (AuthenticatedActor)context.Items["medicare-actor"]!;
    var outcome = reminders.RecordSymptomCheckIn(actor.Username, input);
    if (!outcome.Success) return Results.ValidationProblem(outcome.ValidationErrors!);
    return Results.Created($"/api/v1/health-followup", outcome.CheckIn);
});

operatorGroup.MapPost("/assistant/chat", async (
    HttpContext context,
    AssistantChatRequest input,
    AssistantUseCases assistant,
    ConversationMemoryUseCases memory,
    HealthRecordsUseCases records,
    ILogger<AssistantUseCases> logger,
    CancellationToken cancellationToken) =>
{
    var actor = (AuthenticatedActor)context.Items["medicare-actor"]!;
    var historical = !string.IsNullOrWhiteSpace(input.Message)
        ? memory.SelectHistoricalContext(actor.Username, input.Message)
        : null;
    var optionalProfile = records.GetOptionalAiProfileContext(actor.Username);
    var previousComparison = input.SessionId is Guid sid && sid != Guid.Empty
        ? records.GetPreviousComparisonForSession(actor.Username, sid)
        : null;
    var outcome = await assistant.ChatAsync(
        input,
        cancellationToken,
        actor.Username,
        AllowLegacyUnownedAccess(actor),
        optionalProfile,
        historical,
        previousComparison);
    return MapAssistantOutcome(outcome, logger);
});

operatorGroup.MapPost("/assistant/voice", async (
    HttpContext context,
    VoiceConversationRequest input,
    AssistantUseCases assistant,
    ConversationMemoryUseCases memory,
    VoiceSummarySessionTracker summaryTracker,
    HealthRecordsUseCases records,
    ILogger<AssistantUseCases> logger,
    CancellationToken cancellationToken) =>
{
    var ctxSw = System.Diagnostics.Stopwatch.StartNew();
    var actor = (AuthenticatedActor)context.Items["medicare-actor"]!;
    Guid? validatedContinueId = null;
    if (input.ContinueSummaryId is Guid cid && cid != Guid.Empty &&
        memory.GetSummaryDetail(actor.Username, cid) is not null)
    {
        validatedContinueId = cid;
    }
    var historical = !string.IsNullOrWhiteSpace(input.Message)
        ? memory.SelectHistoricalContext(actor.Username, input.Message, validatedContinueId)
        : null;
    var optionalProfile = records.GetOptionalAiProfileContext(actor.Username);
    var previousComparison = input.SessionId is Guid sid && sid != Guid.Empty
        ? records.GetPreviousComparisonForSession(actor.Username, sid)
        : null;
    ctxSw.Stop();
    var llmSw = System.Diagnostics.Stopwatch.StartNew();
    var outcome = await assistant.VoiceAsync(
        input,
        cancellationToken,
        historical,
        actor.Username,
        allowLegacyUnowned: false,
        optionalProfile,
        previousComparison);
    llmSw.Stop();
    context.Response.Headers["X-Context-Build-Ms"] = ctxSw.Elapsed.TotalMilliseconds.ToString("0.0", System.Globalization.CultureInfo.InvariantCulture);
    context.Response.Headers["X-Llm-Total-Ms"] = llmSw.Elapsed.TotalMilliseconds.ToString("0.0", System.Globalization.CultureInfo.InvariantCulture);
    if (outcome.Status == AssistantChatStatus.Ok &&
        outcome.Response is not null &&
        input.ConversationId is Guid convId &&
        convId != Guid.Empty)
    {
        var isEmergency = outcome.Response.SafetyFlags.Contains("emergency_escalation") ||
                          string.Equals(outcome.Response.ProviderStatus, "emergency_override", StringComparison.OrdinalIgnoreCase);
        if (!isEmergency)
        {
            var replyForSummary = !string.IsNullOrWhiteSpace(outcome.Response.SpokenReply)
                ? outcome.Response.SpokenReply
                : outcome.Response.Reply;
            summaryTracker.RecordTurnAndCheckpoint(
                actor.Username,
                convId,
                input.Message ?? "",
                replyForSummary,
                outcome.Response.SessionId);
        }
    }
    return MapAssistantOutcome(outcome, logger);
});

operatorGroup.MapGet("/preferences", (HttpContext context, ConversationMemoryUseCases memory) =>
{
    var actor = (AuthenticatedActor)context.Items["medicare-actor"]!;
    return Results.Ok(memory.GetPreferences(actor.Username));
});

operatorGroup.MapPut("/preferences", (HttpContext context, UserPreferencesUpdateRequest input, ConversationMemoryUseCases memory) =>
{
    var actor = (AuthenticatedActor)context.Items["medicare-actor"]!;
    return Results.Ok(memory.UpdatePreferences(actor.Username, input));
});

operatorGroup.MapGet("/conversations/summaries", (HttpContext context, string? q, int? limit, ConversationMemoryUseCases memory) =>
{
    var actor = (AuthenticatedActor)context.Items["medicare-actor"]!;
    if (limit is < 1 or > 100) return Results.BadRequest(new { error = "limit must be 1–100." });
    return Results.Ok(memory.ListSummaries(actor.Username, q, limit ?? 50));
});

operatorGroup.MapGet("/conversations/summaries/{id:guid}", (HttpContext context, Guid id, ConversationMemoryUseCases memory) =>
{
    var actor = (AuthenticatedActor)context.Items["medicare-actor"]!;
    var detail = memory.GetSummaryDetail(actor.Username, id);
    return detail is null ? Results.NotFound(new { error = "Conversation summary not found." }) : Results.Ok(detail);
});

operatorGroup.MapDelete("/conversations/summaries/{id:guid}", (HttpContext context, Guid id, ConversationMemoryUseCases memory, VoiceSummarySessionTracker summaryTracker) =>
{
    var actor = (AuthenticatedActor)context.Items["medicare-actor"]!;
    summaryTracker.FinalizeConversation(actor.Username, id, "completed");
    return memory.DeleteSummary(actor.Username, id) ? Results.NoContent() : Results.NotFound(new { error = "Conversation summary not found." });
});

operatorGroup.MapPost("/conversations/summaries/{id:guid}/finalize", (HttpContext context, Guid id, VoiceSummarySessionTracker summaryTracker) =>
{
    var actor = (AuthenticatedActor)context.Items["medicare-actor"]!;
    var finalized = summaryTracker.FinalizeConversation(actor.Username, id, "completed");
    return finalized is null ? Results.NoContent() : Results.Ok(finalized);
});

operatorGroup.MapPost("/conversations/summaries/{id:guid}/link-exam", (
    HttpContext context,
    Guid id,
    LinkSummaryExamRequest input,
    TelemetryUseCases telemetry,
    VoiceSummarySessionTracker summaryTracker) =>
{
    var actor = (AuthenticatedActor)context.Items["medicare-actor"]!;
    if (input.SessionId == Guid.Empty ||
        telemetry.GetSessionDetails(input.SessionId, actor.Username, allowLegacyUnowned: false) is null)
    {
        return Results.NotFound(new { error = "Exam session not found." });
    }
    var updated = summaryTracker.LinkExamAndCheckpoint(actor.Username, id, input.SessionId);
    return updated is null ? Results.NoContent() : Results.Ok(updated);
});

operatorGroup.MapPost("/assistant/speech", async (
    SpeechRequest input,
    ILogger<GroqSpeechProvider> logger,
    CancellationToken cancellationToken) =>
{
    if (!input.ExternalSpeechConsent) return Results.StatusCode(428);
    if (speechProvider is null) return Results.StatusCode(503);
    var (status, bytes, diag) = await speechProvider.SynthesizeWithDiagnosticsAsync(input.Text ?? "", cancellationToken);
    if (bytes is null)
        logger.LogWarning("Groq speech synthesis returned HTTP {Status} (diag={Diag}).", status, diag ?? "none");
    return bytes is not null ? Results.File(bytes, "audio/wav") : Results.StatusCode(status);
});

operatorGroup.MapPost("/assistant/local-speech", async (
    LocalSpeechRequest input,
    ISpeechWorkerClient worker,
    CancellationToken cancellationToken) =>
{
    if (!worker.IsConfigured) return Results.StatusCode(503);
    var res = await worker.SynthesizeAsync(input.Text ?? "", input.Language ?? "ar", cancellationToken);
    return res.WavBytes is not null ? Results.File(res.WavBytes, "audio/wav") : Results.StatusCode(res.StatusCode);
});

operatorGroup.MapGet("/assistant/speech-status", async (ISpeechWorkerClient worker, CancellationToken cancellationToken) =>
{
    var health = await worker.GetHealthAsync(cancellationToken);
    return Results.Ok(new
    {
        localWorkerConfigured = worker.IsConfigured,
        localWorkerReady = health.Available,
        sttEngine = health.SttEngine,
        ttsEngine = health.TtsEngine,
        vadEngine = health.VadEngine,
        device = health.Device,
        cloudSpeechAvailable = speechProvider is not null
    });
});

operatorGroup.MapGet("/assistant/sessions/{sessionId:guid}/messages", (HttpContext context, Guid sessionId, string? channel, AssistantUseCases assistant) =>
{
    var normalized = AssistantPolicy.NormalizeChannel(channel);
    if (normalized is null)
        return Results.BadRequest(new { error = "channel must be 'text' or 'voice'." });
    var actor = (AuthenticatedActor)context.Items["medicare-actor"]!;
    var history = assistant.GetHistory(sessionId, normalized, actor.Username, AllowLegacyUnownedAccess(actor));
    return history is null ? Results.NotFound(new { error = "Exam session not found." }) : Results.Ok(history);
});

app.Run();

static IResult MapAssistantOutcome(AssistantChatOutcome outcome, ILogger logger)
{
    switch (outcome.Status)
    {
        case AssistantChatStatus.Ok:
            return Results.Ok(outcome.Response);
        case AssistantChatStatus.ValidationFailed:
            return Results.ValidationProblem(outcome.ValidationErrors!);
        case AssistantChatStatus.NotFound:
            return Results.NotFound(new { error = outcome.ErrorMessage });
        case AssistantChatStatus.OwnershipConflict:
            return Results.Conflict(new { error = outcome.ErrorMessage });
        case AssistantChatStatus.LimitReached:
            return Results.Json(new { error = outcome.ErrorMessage }, statusCode: StatusCodes.Status429TooManyRequests);
        case AssistantChatStatus.ConsentRequired:
            return Results.Json(new
            {
                error = outcome.ErrorMessage,
                code = "external_ai_consent_required",
                requiresExternalConsent = true,
                provider = outcome.ProviderName,
                providerStatus = outcome.ProviderStatus,
                localDataAvailable = true
            }, statusCode: StatusCodes.Status428PreconditionRequired);
        case AssistantChatStatus.ProviderRateLimited:
            logger.LogWarning("AI provider {Provider} rate-limited request.", outcome.ProviderName);
            return Results.Json(new
            {
                error = outcome.ErrorMessage,
                provider = outcome.ProviderName,
                providerStatus = outcome.ProviderStatus,
                simulation = true,
                localDataAvailable = true
            }, statusCode: StatusCodes.Status429TooManyRequests);
        case AssistantChatStatus.ProviderTimeout:
            logger.LogWarning("AI provider {Provider} timed out.", outcome.ProviderName);
            return Results.Json(new
            {
                error = outcome.ErrorMessage,
                provider = outcome.ProviderName,
                providerStatus = outcome.ProviderStatus,
                simulation = true,
                localDataAvailable = true
            }, statusCode: StatusCodes.Status504GatewayTimeout);
        case AssistantChatStatus.ProviderError:
            logger.LogWarning("AI provider {Provider} failed ({Status}): {Message}",
                outcome.ProviderName, outcome.ProviderStatus, outcome.FailureException?.Message ?? "unknown error");
            return Results.Json(new
            {
                error = outcome.ErrorMessage,
                provider = outcome.ProviderName,
                providerStatus = outcome.ProviderStatus,
                simulation = true,
                localDataAvailable = true
            }, statusCode: StatusCodes.Status503ServiceUnavailable);
        default:
            return Results.Json(new
            {
                error = outcome.ErrorMessage,
                provider = outcome.ProviderName,
                providerStatus = outcome.ProviderStatus,
                simulation = true,
                localDataAvailable = true
            }, statusCode: StatusCodes.Status503ServiceUnavailable);
    }
}

static IResult SessionResponse((SessionChange Status, ExamSession? Session) result) => result.Status switch
{
    SessionChange.NotFound => Results.NotFound(),
    SessionChange.Conflict => Results.Conflict(new { error = "Session already closed with a different outcome." }),
    _ => Results.Ok(result.Session)
};

static byte[] KeyHash(string key) => SHA256.HashData(Encoding.UTF8.GetBytes(key));
static string? Header(HttpContext context, string name) =>
    context.Request.Headers.TryGetValue(name, out var value) && value.Count == 1 && value[0] is { Length: > 0 and <= 256 } key ? key : null;

internal sealed record SpeechRequest(string? Text, bool ExternalSpeechConsent = false);
internal sealed record LocalSpeechRequest(string? Text, string? Language = "ar");
