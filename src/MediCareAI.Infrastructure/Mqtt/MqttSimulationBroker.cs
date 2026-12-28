using System.Buffers;
using System.Net;
using System.Security.Authentication;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using MediCareAI.Application;
using MediCareAI.Domain;
using MediCareAI.Infrastructure.Security;
using MQTTnet.Protocol;
using MQTTnet.Server;

namespace MediCareAI.Infrastructure.Mqtt;

public sealed class MqttSimulationBroker(ISimulationStore store, NetworkSecurityConfig security)
{
    private MqttServer? _server;
    private const string Prefix = "medicare/v1/simulation/devices/";
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web);

    public async Task StartAsync(CancellationToken cancellationToken)
    {
        var builder = new MqttServerOptionsBuilder()
            .WithPersistentSessions(false);

        if (security.MqttTlsEnabled)
        {
            builder
                .WithoutDefaultEndpoint()
                .WithEncryptedEndpoint()
                .WithEncryptedEndpointBoundIPAddress(security.MqttBindIPv4)
                .WithEncryptedEndpointPort(security.MqttTlsPort)
                .WithEncryptionCertificate(security.TlsCertificate!)
                .WithEncryptionSslProtocol(SslProtocols.Tls12 | SslProtocols.Tls13);
            if (IPAddress.IsLoopback(security.MqttBindIPv4))
            {
                builder.WithEncryptedEndpointBoundIPV6Address(IPAddress.IPv6Loopback);
            }
        }
        else
        {
            builder
                .WithDefaultEndpoint()
                .WithDefaultEndpointBoundIPAddress(IPAddress.Loopback)
                .WithDefaultEndpointBoundIPV6Address(IPAddress.IPv6Loopback)
                .WithDefaultEndpointPort(security.MqttPort)
                .WithoutEncryptedEndpoint();
        }

        _server = new MqttServerFactory().CreateMqttServer(builder.Build());
        _server.ValidatingConnectionAsync += e =>
        {
            e.ReasonCode = MqttConnectReasonCode.BadUserNameOrPassword;
            var remoteIp = (e.RemoteEndPoint as IPEndPoint)?.Address;
            if (!security.IsIpAllowed(remoteIp))
            {
                e.ReasonCode = MqttConnectReasonCode.NotAuthorized;
                return Task.CompletedTask;
            }
            if (!DeviceIdRule.IsValid(e.ClientId)
                || e.UserName != e.ClientId || e.Password.Length is < 1 or > 256 || e.CleanSession != true)
                return Task.CompletedTask;
            var hash = SHA256.HashData(Encoding.UTF8.GetBytes(e.Password));
            if (store.Authenticate(e.ClientId!, hash))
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
                input.TemperatureC, input.HeartRateBpm, input.Spo2Percent, input.ObjectDetected, "simulation", input.SessionId, input.MeasurementId,
                input.WeightKg, input.WeightStable, input.WeightSource, input.BodyComposition, input.MeasurementCycleId,
                input.DistanceMm, input.PositioningStatus);
            var attempt = store.TryIngest(reading, hash, ReadingValidation.Validate(input).Count == 0);
            e.Response.ReasonCode = attempt.Status switch
            {
                IngestResult.Accepted or IngestResult.Duplicate => MqttPubAckReasonCode.Success,
                IngestResult.DuplicateConflict => MqttPubAckReasonCode.ImplementationSpecificError,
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
        _server = null;
    }
}
