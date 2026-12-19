import fs from 'node:fs';
import https from 'node:https';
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
  shouldInjectProxyAdminKey,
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
  scheme: 'http' | 'https',
) {
  server.middlewares.use((req, res, next) => {
    if (!isAllowedHostHeader(req.headers, port)) {
      writeForbiddenHttp(res, `Forbidden Host header. Expected ${DEFAULT_PROXY_HOST}:${port}.`);
      return;
    }
    if (isProtectedProxyPath(req.url)) {
      const check = validateProxyRequest(req, port, false, scheme);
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
        const check = validateProxyRequest(req, port, true, scheme);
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

function medicareLoopbackGuardPlugin(port: number, scheme: 'http' | 'https'): Plugin {
  return {
    name: 'medicare-loopback-proxy-guard',
    configureServer(server) {
      return attachLoopbackGuard(server, port, scheme);
    },
    configurePreviewServer(server) {
      return attachLoopbackGuard(server, port, scheme);
    },
  };
}

/**
 * Local loopback development/preview proxy.
 * - Target is strictly restricted to literal loopback (127.0.0.1 or [::1]).
 * - MEDICARE_ADMIN_KEY is read ONLY on the Node.js server side and attached ONLY
 *   after request Host/Origin validation succeeds — never exposed to browser JS.
 */
function buildLoopbackProxy(port: number, scheme: 'http' | 'https'): Record<string, ProxyOptions> {
  const apiTarget = resolveTrustedLoopbackTarget(process.env.MEDICARE_API_URL);
  const adminKey = process.env.MEDICARE_ADMIN_KEY;
  const caPath = process.env.MEDICARE_TLS_CA_PATH?.trim();

  // Always enforce certificate verification (secure: true); optional custom CA for local self-signed dev certs.
  const httpsAgent =
    apiTarget.startsWith('https://') && caPath
      ? new https.Agent({ ca: fs.readFileSync(caPath), rejectUnauthorized: true })
      : undefined;

  const configureProtectedProxy = (isHub: boolean): ProxyOptions['configure'] => (proxy) => {
    proxy.on('proxyReq', (proxyReq, req) => {
      const check = validateProxyRequest(req, port, false, scheme);
      if (!check.allowed) {
        proxyReq.destroy();
        return;
      }
      if (adminKey && shouldInjectProxyAdminKey(process.env, req)) {
        proxyReq.setHeader('X-Admin-Key', adminKey);
      } else {
        proxyReq.removeHeader('X-Admin-Key');
      }
    });

    if (isHub) {
      proxy.on('proxyReqWs', (proxyReq, req) => {
        const check = validateProxyRequest(req, port, true, scheme);
        if (!check.allowed) {
          proxyReq.destroy();
          return;
        }
        if (adminKey && shouldInjectProxyAdminKey(process.env, req)) {
          proxyReq.setHeader('X-Admin-Key', adminKey);
        } else {
          proxyReq.removeHeader('X-Admin-Key');
        }
      });
    }
  };

  return {
    '/health': {
      target: apiTarget,
      changeOrigin: false,
      secure: true,
      agent: httpsAgent,
    },
    '/api': {
      target: apiTarget,
      changeOrigin: false,
      secure: true,
      agent: httpsAgent,
      configure: configureProtectedProxy(false),
    },
    '/hubs': {
      target: apiTarget,
      changeOrigin: false,
      secure: true,
      agent: httpsAgent,
      ws: true,
      configure: configureProtectedProxy(true),
    },
  };
}

export default defineConfig(() => {
  const port = DEFAULT_PROXY_PORT;
  const webCertPath = process.env.MEDICARE_WEB_TLS_CERT_PATH?.trim();
  const webKeyPath = process.env.MEDICARE_WEB_TLS_KEY_PATH?.trim();
  const httpsOptions =
    webCertPath && webKeyPath
      ? { cert: fs.readFileSync(webCertPath), key: fs.readFileSync(webKeyPath) }
      : undefined;
  const scheme: 'http' | 'https' = httpsOptions ? 'https' : 'http';
  const proxy = buildLoopbackProxy(port, scheme);

  return {
    plugins: [react(), medicareLoopbackGuardPlugin(port, scheme)],
    server: {
      host: DEFAULT_PROXY_HOST,
      port,
      strictPort: true,
      allowedHosts: [DEFAULT_PROXY_HOST],
      https: httpsOptions,
      proxy,
    },
    preview: {
      host: DEFAULT_PROXY_HOST,
      port,
      strictPort: true,
      allowedHosts: [DEFAULT_PROXY_HOST],
      https: httpsOptions,
      proxy,
    },
  };
});
