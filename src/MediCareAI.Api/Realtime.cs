using System.Collections.Concurrent;
using System.Threading.Channels;
using MediCareAI.Application;
using MediCareAI.Domain;
using Microsoft.AspNetCore.SignalR;

namespace MediCareAI.Api;

public sealed record RealtimeEvent(
    string Method,
    object Payload,
    string? TargetOwnerUsername = null,
    bool AllowLegacyAdminKey = false);

public sealed class SignalRSessionRegistry
{
    private sealed record TrackedConnection(
        string ConnectionId,
        string? SessionHashHex,
        string NormalizedUsername,
        bool IsAdminKey,
        HubCallerContext Context);

    private readonly object _gate = new();
    private readonly Dictionary<string, TrackedConnection> _byConnection = new(StringComparer.Ordinal);
    private readonly Dictionary<string, HashSet<string>> _bySession = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, byte> _abortedConnections = new(StringComparer.Ordinal);

    public void Register(string connectionId, AuthenticatedActor? actor, HubCallerContext context)
    {
        var normalizedUser = OwnershipRule.NormalizeUsername(actor?.Username);
        var isAdminKey = string.Equals(actor?.AuthMethod, "admin-key", StringComparison.OrdinalIgnoreCase);
        var sessionHashHex = actor?.SessionTokenHashHex;
        lock (_gate)
        {
            _byConnection[connectionId] = new TrackedConnection(connectionId, sessionHashHex, normalizedUser, isAdminKey, context);
            if (!string.IsNullOrEmpty(sessionHashHex))
            {
                if (!_bySession.TryGetValue(sessionHashHex, out var set))
                {
                    set = new HashSet<string>(StringComparer.Ordinal);
                    _bySession[sessionHashHex] = set;
                }
                set.Add(connectionId);
            }
        }
    }

    public void Unregister(string connectionId)
    {
        _abortedConnections.TryRemove(connectionId, out _);
        lock (_gate)
        {
            if (!_byConnection.Remove(connectionId, out var tracked)) return;
            if (!string.IsNullOrEmpty(tracked.SessionHashHex) &&
                _bySession.TryGetValue(tracked.SessionHashHex, out var set))
            {
                set.Remove(connectionId);
                if (set.Count == 0) _bySession.Remove(tracked.SessionHashHex);
            }
        }
    }

    public void InvalidateSession(string sessionHashHex)
    {
        List<TrackedConnection>? toAbort = null;
        lock (_gate)
        {
            if (!_bySession.Remove(sessionHashHex, out var connectionIds)) return;
            toAbort = new List<TrackedConnection>(connectionIds.Count);
            foreach (var connId in connectionIds)
            {
                if (_byConnection.Remove(connId, out var tracked))
                {
                    _abortedConnections[connId] = 0;
                    toAbort.Add(tracked);
                }
            }
        }

        if (toAbort is null) return;
        foreach (var tracked in toAbort)
        {
            try
            {
                tracked.Context.Abort();
            }
            catch
            {
                // Ignore errors if the transport already closed.
            }
        }
    }

    public IReadOnlyList<string> GetAbortedConnectionIds() =>
        _abortedConnections.IsEmpty ? Array.Empty<string>() : _abortedConnections.Keys.ToArray();

    /// <summary>
    /// Returns active connection IDs strictly authorized to receive an owner-scoped realtime event.
    /// </summary>
    public IReadOnlyList<string> GetAuthorizedConnectionIds(string? targetOwnerUsername, bool allowLegacyAdminKey)
    {
        var normalizedTarget = string.IsNullOrWhiteSpace(targetOwnerUsername)
            ? null
            : OwnershipRule.NormalizeUsername(targetOwnerUsername);
        lock (_gate)
        {
            var matched = new List<string>();
            foreach (var tracked in _byConnection.Values)
            {
                if (_abortedConnections.ContainsKey(tracked.ConnectionId))
                    continue;
                if (normalizedTarget is not null)
                {
                    if (string.Equals(tracked.NormalizedUsername, normalizedTarget, StringComparison.OrdinalIgnoreCase))
                        matched.Add(tracked.ConnectionId);
                }
                else if (allowLegacyAdminKey && tracked.IsAdminKey)
                {
                    matched.Add(tracked.ConnectionId);
                }
            }
            return matched;
        }
    }
}

public sealed class SimulationHub(AppAuthService auth, SignalRSessionRegistry registry) : Hub
{
    public override Task OnConnectedAsync()
    {
        var actor = Context.GetHttpContext()?.Items["medicare-actor"] as AuthenticatedActor;
        registry.Register(Context.ConnectionId, actor, Context);
        if (actor?.SessionTokenHashHex is string hashHex && !auth.IsSessionActive(hashHex))
        {
            registry.InvalidateSession(hashHex);
            Context.Abort();
        }
        return base.OnConnectedAsync();
    }

    public override Task OnDisconnectedAsync(Exception? exception)
    {
        registry.Unregister(Context.ConnectionId);
        return base.OnDisconnectedAsync(exception);
    }
}

public sealed class RealtimeEventBus : IRealtimeEventBus
{
    public const int QueueCapacity = 256;
    private readonly Channel<RealtimeEvent> _channel;

    public RealtimeEventBus(int capacity = QueueCapacity)
    {
        _channel = Channel.CreateBounded<RealtimeEvent>(new BoundedChannelOptions(capacity)
        {
            FullMode = BoundedChannelFullMode.DropOldest,
            SingleReader = true,
            SingleWriter = false
        });
    }

    public ChannelReader<RealtimeEvent> Reader => _channel.Reader;

    public void PublishReading(Reading reading, string? sessionOwnerUsername = null)
    {
        if (reading.SessionId.HasValue)
        {
            // Session-bound readings are strictly isolated to the session owner (or legacy X-Admin-Key if pre-P23 unowned).
            Enqueue("ReadingReceived", reading, sessionOwnerUsername, allowLegacyAdminKey: string.IsNullOrWhiteSpace(sessionOwnerUsername));
        }
        else
        {
            // P23-R01: Unattached physiological measurements (SessionId == null) have no verified user owner.
            // NEVER broadcast to ordinary web users or web cookie admins; route ONLY to explicit local X-Admin-Key maintenance connections.
            Enqueue("ReadingReceived", reading, targetOwnerUsername: null, allowLegacyAdminKey: true);
        }
    }

    public void PublishSession(ExamSession session) =>
        Enqueue("SessionChanged", session, session.OwnerUsername, allowLegacyAdminKey: string.IsNullOrWhiteSpace(session.OwnerUsername));

    public void PublishDevice(DeviceInfo device) =>
        Enqueue("DeviceChanged", device, targetOwnerUsername: null, allowLegacyAdminKey: false);

    public void PublishReminder(PersonalReminder reminder, bool isDueNotification = false) =>
        Enqueue(
            isDueNotification ? "ReminderDue" : "ReminderChanged",
            reminder,
            targetOwnerUsername: reminder.OwnerUsername,
            allowLegacyAdminKey: false);

    public void PublishStationEvent(string? targetOwnerUsername, object payload)
    {
        if (string.IsNullOrWhiteSpace(targetOwnerUsername)) return;
        Enqueue("StationAudioEvent", payload, targetOwnerUsername, allowLegacyAdminKey: false);
    }

    private void Enqueue(string method, object payload, string? targetOwnerUsername, bool allowLegacyAdminKey) =>
        _channel.Writer.TryWrite(new RealtimeEvent(method, payload, targetOwnerUsername, allowLegacyAdminKey));
}

public sealed class RealtimeBroadcaster(
    RealtimeEventBus bus,
    IHubContext<SimulationHub> hub,
    AppAuthService auth,
    SignalRSessionRegistry registry,
    TelemetryUseCases telemetry,
    RemindersAndFollowUpUseCases reminders,
    ILogger<RealtimeBroadcaster> logger) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        using var sweepTimer = new PeriodicTimer(TimeSpan.FromSeconds(1));
        var sweepTask = RunSessionSweepAsync(sweepTimer, stoppingToken);
        try
        {
            await foreach (var evt in bus.Reader.ReadAllAsync(stoppingToken))
            {
                try
                {
                    auth.PurgeExpiredSessions();
                    var isOwnerScoped = evt.Method is "SessionChanged" or "ReadingReceived" or "ReminderChanged" or "ReminderDue" or "StationAudioEvent";
                    if (isOwnerScoped)
                    {
                        var targetConnections = registry.GetAuthorizedConnectionIds(evt.TargetOwnerUsername, evt.AllowLegacyAdminKey);
                        if (targetConnections.Count > 0)
                        {
                            await hub.Clients.Clients(targetConnections).SendAsync(evt.Method, evt.Payload, stoppingToken);
                        }
                    }
                    else
                    {
                        // Non-sensitive hardware connectivity metadata (DeviceChanged) only.
                        var excluded = registry.GetAbortedConnectionIds();
                        var clients = excluded.Count == 0 ? hub.Clients.All : hub.Clients.AllExcept(excluded);
                        await clients.SendAsync(evt.Method, evt.Payload, stoppingToken);
                    }
                }
                catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
                {
                    break;
                }
                catch (Exception ex)
                {
                    logger.LogWarning(ex, "Failed to broadcast realtime event {EventMethod}.", evt.Method);
                }
            }
        }
        catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
        {
        }
        finally
        {
            await sweepTask;
        }
    }

    private async Task RunSessionSweepAsync(PeriodicTimer timer, CancellationToken stoppingToken)
    {
        var knownOnlineDevices = new HashSet<string>(StringComparer.Ordinal);
        try
        {
            while (await timer.WaitForNextTickAsync(stoppingToken))
            {
                auth.PurgeExpiredSessions();
                try
                {
                    foreach (var device in telemetry.ListDevices())
                    {
                        if (device.Active && device.ConnectionStatus == DeviceConnectionStatus.Online)
                        {
                            knownOnlineDevices.Add(device.DeviceId);
                        }
                        else if (knownOnlineDevices.Remove(device.DeviceId) && device.Active)
                        {
                            bus.PublishDevice(device);
                        }
                        else if (!device.Active)
                        {
                            knownOnlineDevices.Remove(device.DeviceId);
                        }
                    }
                }
                catch (Exception ex)
                {
                    logger.LogWarning(ex, "Failed to evaluate device connectivity transitions.");
                }
                try
                {
                    reminders.EvaluateAllDueReminders();
                }
                catch (Exception ex)
                {
                    logger.LogWarning(ex, "Failed to evaluate due personal reminders.");
                }
            }
        }
        catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
        {
        }
    }
}
