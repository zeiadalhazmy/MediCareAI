using MediCareAI.Infrastructure.Mqtt;

namespace MediCareAI.Api;

public sealed class MqttBrokerHostedService(MqttSimulationBroker broker) : IHostedService
{
    public Task StartAsync(CancellationToken cancellationToken) => broker.StartAsync(cancellationToken);
    public Task StopAsync(CancellationToken cancellationToken) => broker.StopAsync(cancellationToken);
}
