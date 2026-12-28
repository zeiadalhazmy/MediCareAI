const RECONNECT_DELAYS_MS = [0, 1000, 2500, 5000, 10000];

/**
 * Local SignalR wrapper around /vendor/signalr.min.js (zero CDN).
 * Uses same-origin HttpOnly cookie auth over WebSockets / WSS.
 */
export function createSimulationHubClient(
  hubUrl = '/hubs/simulation',
  getSignalR = () => globalThis.signalR,
) {
  let connection = null;
  let stopped = false;

  return {
    async start(handlers) {
      stopped = false;
      if (connection) {
        await connection.stop().catch(() => undefined);
        connection = null;
      }

      const signalR = getSignalR();
      if (!signalR) {
        handlers.onStatusChange('disconnected', 'مكتبة SignalR المحلية غير محملة.');
        return;
      }

      handlers.onStatusChange('connecting');

      const hub = new signalR.HubConnectionBuilder()
        .withUrl(hubUrl, {
          transport: signalR.HttpTransportType.WebSockets,
        })
        .withAutomaticReconnect(RECONNECT_DELAYS_MS)
        .configureLogging(signalR.LogLevel.Warning)
        .build();

      hub.on('ReadingReceived', (reading) => {
        if (!stopped) handlers.onReadingReceived(reading);
      });
      hub.on('SessionChanged', (session) => {
        if (!stopped) handlers.onSessionChanged(session);
      });
      hub.on('DeviceChanged', (device) => {
        if (!stopped) handlers.onDeviceChanged(device);
      });
      hub.on('ReminderChanged', (reminder) => {
        if (!stopped) handlers.onReminderChanged?.(reminder);
      });
      hub.on('ReminderDue', (reminder) => {
        if (!stopped) handlers.onReminderDue?.(reminder);
      });
      hub.on('StationAudioEvent', (evt) => {
        if (!stopped) handlers.onStationAudioEvent?.(evt);
      });

      hub.onreconnecting((err) => {
        if (!stopped) {
          handlers.onStatusChange('reconnecting', err?.message);
        }
      });

      hub.onreconnected(() => {
        if (!stopped) {
          handlers.onStatusChange('connected');
          handlers.onReconnected();
        }
      });

      hub.onclose((err) => {
        if (!stopped) {
          handlers.onStatusChange('disconnected', err?.message);
          handlers.onClosed?.(err);
        }
      });

      connection = hub;

      try {
        await hub.start();
        if (!stopped) {
          handlers.onStatusChange('connected');
        }
      } catch (err) {
        if (!stopped) {
          const msg = err instanceof Error ? err.message : 'تعذر الاتصال بالبث اللحظي SignalR.';
          handlers.onStatusChange('disconnected', msg);
        }
      }
    },

    async stop() {
      stopped = true;
      const current = connection;
      connection = null;
      if (current) {
        await current.stop().catch(() => undefined);
      }
    },
  };
}
