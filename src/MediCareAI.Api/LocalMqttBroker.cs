using System.Buffers;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using MQTTnet.Protocol;
using MQTTnet.Server;

public sealed class LocalMqttBroker(SimulationStore store) : IHostedService
{
    private MqttServer? _server;
    private const string Prefix = "medicare/v1/simulation/devices/";
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web);
    public async Task StartAsync(CancellationToken cancellationToken)
    {
        var options = new MqttServerOptionsBuilder()
            .WithDefaultEndpoint()
            .WithDefaultEndpointBoundIPAddress(IPAddress.Loopback)
            .WithDefaultEndpointBoundIPV6Address(IPAddress.IPv6Loopback)
            .WithDefaultEndpointPort(1883)
            .WithoutEncryptedEndpoint()
            .WithPersistentSessions(false)
            .Build();
        _server = new MqttServerFactory().CreateMqttServer(options);
        _server.ValidatingConnectionAsync += e =>
        {
            e.ReasonCode = MqttConnectReasonCode.BadUserNameOrPassword;
            if (e.ClientId is null || !Regex.IsMatch(e.ClientId, @"\A[A-Za-z0-9_-]{1,64}\z")
                || e.UserName != e.ClientId || e.Password.Length is < 1 or > 256 || e.CleanSession != true)
                return Task.CompletedTask;
            var hash = SHA256.HashData(Encoding.UTF8.GetBytes(e.Password));
            if (store.Authenticate(e.ClientId, hash))
            {
                e.SessionItems["medicare-key-hash"] = hash;
                e.ReasonCode = MqttConnectReasonCode.Success;
            }
            return Task.CompletedTask;
        };
        _server.InterceptingSubscriptionAsync += e =>
        {
            e.ProcessSubscription = false;
            e.Response.ReasonCode = MqttSubscribeReasonCode.UnspecifiedError;
            return Task.CompletedTask;
        };
        _server.InterceptingPublishAsync += e =>
        {
            // Ingress only: do not broadcast or retain any submitted measurement.
            e.ProcessPublish = false;
            e.Response.ReasonCode = MqttPubAckReasonCode.NotAuthorized;
            var m = e.ApplicationMessage;
            if (e.SessionItems["medicare-key-hash"] is not byte[] hash ||
                m.Topic != Prefix + e.ClientId + "/readings" || m.Retain ||
                m.QualityOfServiceLevel == MqttQualityOfServiceLevel.ExactlyOnce)
                return Task.CompletedTask;
            if (m.Payload.Length is < 1 or > 4096)
            {
                e.Response.ReasonCode = MqttPubAckReasonCode.PayloadFormatInvalid;
                return Task.CompletedTask;
            }
            ReadingInput? input;
            try { input = JsonSerializer.Deserialize<ReadingInput>(m.Payload.ToArray(), JsonOptions); }
            catch (JsonException)
            {
                e.Response.ReasonCode = MqttPubAckReasonCode.PayloadFormatInvalid;
                return Task.CompletedTask;
            }
            if (input is null || input.DeviceId != e.ClientId)
                return Task.CompletedTask;
            var reading = new Reading(Guid.NewGuid(), e.ClientId, DateTimeOffset.UtcNow,
                input.TemperatureC, input.HeartRateBpm, input.Spo2Percent, input.ObjectDetected, "simulation", input.SessionId);
            var result = store.TryIngest(reading, hash, ReadingValidation.Validate(input).Count == 0);
            e.Response.ReasonCode = result switch
            {
                IngestResult.Accepted => MqttPubAckReasonCode.Success,
                IngestResult.Invalid => MqttPubAckReasonCode.PayloadFormatInvalid,
                _ => MqttPubAckReasonCode.NotAuthorized
            };
            return Task.CompletedTask;
        };
        await _server.StartAsync();
    }
    public async Task StopAsync(CancellationToken cancellationToken)
    {
        if (_server is null) return;
        await _server.StopAsync();
        _server.Dispose();
    }
}
