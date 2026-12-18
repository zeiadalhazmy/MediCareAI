import {
  HubConnection,
  HubConnectionBuilder,
  HttpTransportType,
  LogLevel,
} from '@microsoft/signalr';
import type { DeviceInfo, ExamSession, Reading, RealtimeStatus } from '../types/api';

export interface RealtimeHandlers {
  onReadingReceived: (reading: Reading) => void;
  onSessionChanged: (session: ExamSession) => void;
  onDeviceChanged: (device: DeviceInfo) => void;
  onStatusChange: (status: RealtimeStatus, detail?: string) => void;
  onReconnected: () => void;
}

export interface SimulationRealtimeClient {
  start(handlers: RealtimeHandlers): Promise<void>;
  stop(): Promise<void>;
}

const RECONNECT_DELAYS_MS = [0, 1000, 2500, 5000, 10000];

export function createSimulationHubClient(hubUrl = '/hubs/simulation'): SimulationRealtimeClient {
  let connection: HubConnection | null = null;
  let stopped = false;

  return {
    async start(handlers: RealtimeHandlers) {
      stopped = false;
      if (connection) {
        await connection.stop().catch(() => undefined);
        connection = null;
      }

      handlers.onStatusChange('connecting');

      const hub = new HubConnectionBuilder()
        .withUrl(hubUrl, {
          transport: HttpTransportType.WebSockets,
        })
        .withAutomaticReconnect(RECONNECT_DELAYS_MS)
        .configureLogging(LogLevel.Warning)
        .build();

      hub.on('ReadingReceived', (reading: Reading) => {
        handlers.onReadingReceived(reading);
      });
      hub.on('SessionChanged', (session: ExamSession) => {
        handlers.onSessionChanged(session);
      });
      hub.on('DeviceChanged', (device: DeviceInfo) => {
        handlers.onDeviceChanged(device);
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
