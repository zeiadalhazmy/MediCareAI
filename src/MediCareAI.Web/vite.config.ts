import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { defineConfig, type Plugin, type ProxyOptions } from 'vite';
import react from '@vitejs/plugin-react';
import {
  DEFAULT_PROXY_HOST,
  DEFAULT_PROXY_PORT,
  isAllowedHostHeader,
  isProtectedProxyPath,
  resolveTrustedLoopbackTarget,
  validateProxyRequest,
} from './proxySecurity';

function writeForbiddenHttp(res: ServerResponse, reason: string): void {
  res.statusCode = 403;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify({ error: reason }));
}

function writeForbiddenWs(socket: Duplex): void {
  if (!socket.destroyed) {
    socket.write(
      'HTTP/1.1 403 Forbidden\r\nConnection: close\r\nCache-Control: no-store\r\nContent-Type: text/plain\r\nContent-Length: 9\r\n\r\nForbidden',
    );
    socket.destroy();
  }
}

function attachLoopbackGuard(
  server: {
    middlewares: { use: (fn: (req: IncomingMessage, res: ServerResponse, next: () => void) => void) => void };
    httpServer: {
      listeners: (event: string) => Function[];
      removeAllListeners: (event: string) => unknown;
      on: (event: string, listener: (req: IncomingMessage, socket: Duplex, head: Buffer) => void) => unknown;
    } | null;
  },
  port: number,
) {
  server.middlewares.use((req, res, next) => {
    if (!isAllowedHostHeader(req.headers, port)) {
      writeForbiddenHttp(res, `Forbidden Host header. Expected ${DEFAULT_PROXY_HOST}:${port}.`);
      return;
    }
    if (isProtectedProxyPath(req.url)) {
      const check = validateProxyRequest(req, port, false);
      if (!check.allowed) {
        writeForbiddenHttp(res, check.reason);
        return;
      }
    }
    next();
  });

  // Post-hook runs after Vite registers its WebSocket proxy upgrade listeners,
  // ensuring unauthorized WebSocket upgrades are rejected BEFORE http-proxy runs.
  return () => {
    const httpServer = server.httpServer;
    if (!httpServer) return;
    const existingListeners = httpServer.listeners('upgrade').slice();
    httpServer.removeAllListeners('upgrade');
    httpServer.on('upgrade', (req, socket, head) => {
      if (isProtectedProxyPath(req.url)) {
        const check = validateProxyRequest(req, port, true);
        if (!check.allowed) {
          writeForbiddenWs(socket);
          return;
        }
      } else if (!isAllowedHostHeader(req.headers, port)) {
        writeForbiddenWs(socket);
        return;
      }
      for (const listener of existingListeners) {
        listener.call(httpServer, req, socket, head);
      }
    });
  };
}

function medicareLoopbackGuardPlugin(port: number): Plugin {
  return {
    name: 'medicare-loopback-proxy-guard',
    configureServer(server) {
      return attachLoopbackGuard(server, port);
    },
    configurePreviewServer(server) {
      return attachLoopbackGuard(server, port);
    },
  };
}

/**
 * Local loopback development/preview proxy.
 * - Target is strictly restricted to literal loopback (127.0.0.1 or [::1]).
 * - MEDICARE_ADMIN_KEY is read ONLY on the Node.js server side and attached ONLY
 *   after request Host/Origin validation succeeds — never exposed to browser JS.
 */
function buildLoopbackProxy(port: number): Record<string, ProxyOptions> {
  const apiTarget = resolveTrustedLoopbackTarget(process.env.MEDICARE_API_URL);
  const adminKey = process.env.MEDICARE_ADMIN_KEY;

  const configureProtectedProxy = (isHub: boolean): ProxyOptions['configure'] => (proxy) => {
    proxy.on('proxyReq', (proxyReq, req) => {
      const check = validateProxyRequest(req, port, false);
      if (!check.allowed) {
        proxyReq.destroy();
        return;
      }
      if (adminKey) {
        proxyReq.setHeader('X-Admin-Key', adminKey);
      }
    });

    if (isHub) {
      proxy.on('proxyReqWs', (proxyReq, req) => {
        const check = validateProxyRequest(req, port, true);
        if (!check.allowed) {
          proxyReq.destroy();
          return;
        }
        if (adminKey) {
          proxyReq.setHeader('X-Admin-Key', adminKey);
        }
      });
    }
  };

  return {
    '/health': {
      target: apiTarget,
      changeOrigin: false,
    },
    '/api': {
      target: apiTarget,
      changeOrigin: false,
      configure: configureProtectedProxy(false),
    },
    '/hubs': {
      target: apiTarget,
      changeOrigin: false,
      ws: true,
      configure: configureProtectedProxy(true),
    },
  };
}

export default defineConfig(() => {
  const port = DEFAULT_PROXY_PORT;
  const proxy = buildLoopbackProxy(port);

  return {
    plugins: [react(), medicareLoopbackGuardPlugin(port)],
    server: {
      host: DEFAULT_PROXY_HOST,
      port,
      strictPort: true,
      allowedHosts: [DEFAULT_PROXY_HOST],
      proxy,
    },
    preview: {
      host: DEFAULT_PROXY_HOST,
      port,
      strictPort: true,
      allowedHosts: [DEFAULT_PROXY_HOST],
      proxy,
    },
  };
});
