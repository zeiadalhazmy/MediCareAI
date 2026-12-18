import { defineConfig, type ProxyOptions } from 'vite';
import react from '@vitejs/plugin-react';

/**
 * Local loopback development/preview proxy.
 * MEDICARE_ADMIN_KEY is read ONLY on the Node.js server side and injected on
 * loopback requests to the local API/SignalR hub — never exposed to browser JS.
 */
function buildLoopbackProxy(): Record<string, ProxyOptions> {
  const apiTarget = process.env.MEDICARE_API_URL || 'http://127.0.0.1:5100';
  const adminKey = process.env.MEDICARE_ADMIN_KEY;
  const adminHeaders = adminKey ? { 'X-Admin-Key': adminKey } : undefined;

  return {
    '/health': {
      target: apiTarget,
      changeOrigin: false,
    },
    '/api': {
      target: apiTarget,
      changeOrigin: false,
      headers: adminHeaders,
    },
    '/hubs': {
      target: apiTarget,
      changeOrigin: false,
      ws: true,
      headers: adminHeaders,
      configure: (proxy) => {
        proxy.on('proxyReqWs', (proxyReq) => {
          if (adminKey) {
            proxyReq.setHeader('X-Admin-Key', adminKey);
          }
        });
      },
    },
  };
}

export default defineConfig({
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy: buildLoopbackProxy(),
  },
  preview: {
    host: '127.0.0.1',
    port: 5173,
    proxy: buildLoopbackProxy(),
  },
});
