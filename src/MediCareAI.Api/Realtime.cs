using System.Threading.Channels;
using Microsoft.AspNetCore.SignalR;

public sealed record RealtimeEvent(string Method, object Payload);

public sealed class RequireAdminKeyMetadata;

public sealed class SimulationHub : Hub;

public sealed class RealtimeEventBus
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

    public void PublishReading(Reading reading) => Enqueue("ReadingReceived", reading);
    public void PublishSession(ExamSession session) => Enqueue("SessionChanged", session);
    public void PublishDevice(DeviceInfo device) => Enqueue("DeviceChanged", device);

    private void Enqueue(string method, object payload) =>
        _channel.Writer.TryWrite(new RealtimeEvent(method, payload));
}

public sealed class RealtimeBroadcaster(
    RealtimeEventBus bus,
    IHubContext<SimulationHub> hub,
    ILogger<RealtimeBroadcaster> logger) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        try
        {
            await foreach (var evt in bus.Reader.ReadAllAsync(stoppingToken))
            {
                try
                {
                    await hub.Clients.All.SendAsync(evt.Method, evt.Payload, stoppingToken);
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
    }
}
