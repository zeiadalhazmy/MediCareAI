import { describe, expect, it } from 'vitest';
import {
  isAllowedHostHeader,
  isProtectedProxyPath,
  resolveTrustedLoopbackTarget,
  shouldInjectProxyAdminKey,
  validateProxyRequest,
} from '../../proxySecurity';

describe('resolveTrustedLoopbackTarget', () => {
  it('defaults to http://127.0.0.1:5100 and accepts literal loopback targets', () => {
    expect(resolveTrustedLoopbackTarget()).toBe('http://127.0.0.1:5100');
    expect(resolveTrustedLoopbackTarget('')).toBe('http://127.0.0.1:5100');
    expect(resolveTrustedLoopbackTarget('http://127.0.0.1:5200')).toBe('http://127.0.0.1:5200');
    expect(resolveTrustedLoopbackTarget('https://127.0.0.1:5443')).toBe('https://127.0.0.1:5443');
    expect(resolveTrustedLoopbackTarget('http://[::1]:5100')).toBe('http://[::1]:5100');
  });

  it('rejects untrusted external, LAN, wildcard, DNS, credentialed, or path-bearing targets', () => {
    expect(() => resolveTrustedLoopbackTarget('https://evil.example')).toThrow(/Untrusted/);
    expect(() => resolveTrustedLoopbackTarget('http://192.168.1.20:5100')).toThrow(/Untrusted/);
    expect(() => resolveTrustedLoopbackTarget('http://0.0.0.0:5100')).toThrow(/Untrusted/);
    expect(() => resolveTrustedLoopbackTarget('http://localhost:5100')).toThrow(/Untrusted/);
    expect(() => resolveTrustedLoopbackTarget('ftp://127.0.0.1:5100')).toThrow(/protocol/);
    expect(() => resolveTrustedLoopbackTarget('http://admin:secret@127.0.0.1:5100')).toThrow(
      /credentials/,
    );
    expect(() => resolveTrustedLoopbackTarget('http://127.0.0.1:5100/steal')).toThrow(/path/);
    expect(() => resolveTrustedLoopbackTarget('not-a-url')).toThrow(/Invalid/);
  });
});

describe('isProtectedProxyPath and Host validation', () => {
  it('matches protected proxy prefixes accurately', () => {
    expect(isProtectedProxyPath('/health')).toBe(true);
    expect(isProtectedProxyPath('/api/v1/devices')).toBe(true);
    expect(isProtectedProxyPath('/hubs/simulation?id=123')).toBe(true);
    expect(isProtectedProxyPath('/assets/index.js')).toBe(false);
    expect(isProtectedProxyPath('/apiv2')).toBe(false);
  });

  it('allows only exact 127.0.0.1:<port> Host header', () => {
    expect(isAllowedHostHeader({ host: '127.0.0.1:5173' }, 5173)).toBe(true);
    expect(isAllowedHostHeader({ host: 'evil.example:5173' }, 5173)).toBe(false);
    expect(isAllowedHostHeader({ host: 'localhost:5173' }, 5173)).toBe(false);
    expect(isAllowedHostHeader({ host: '127.0.0.1:9999' }, 5173)).toBe(false);
    expect(isAllowedHostHeader({}, 5173)).toBe(false);
  });
});

describe('validateProxyRequest', () => {
  it('allows authorized same-origin HTTP GET and POST requests', () => {
    expect(
      validateProxyRequest(
        {
          method: 'GET',
          url: '/api/v1/devices',
          headers: { host: '127.0.0.1:5173', 'sec-fetch-site': 'same-origin' },
        },
        5173,
        false,
      ),
    ).toEqual({ allowed: true });

    expect(
      validateProxyRequest(
        {
          method: 'POST',
          url: '/api/v1/devices',
          headers: {
            host: '127.0.0.1:5173',
            origin: 'http://127.0.0.1:5173',
            'sec-fetch-site': 'same-origin',
          },
        },
        5173,
        false,
      ),
    ).toEqual({ allowed: true });
  });

  it('rejects DNS rebinding Host, cross-site Sec-Fetch-Site, bad Origin, and Origin-less POST', () => {
    expect(
      validateProxyRequest(
        { method: 'GET', url: '/api/v1/devices', headers: { host: 'evil.example:5173' } },
        5173,
        false,
      ).allowed,
    ).toBe(false);

    expect(
      validateProxyRequest(
        {
          method: 'GET',
          url: '/api/v1/devices',
          headers: { host: '127.0.0.1:5173', origin: 'https://evil.example' },
        },
        5173,
        false,
      ).allowed,
    ).toBe(false);

    expect(
      validateProxyRequest(
        {
          method: 'GET',
          url: '/api/v1/devices',
          headers: { host: '127.0.0.1:5173', 'sec-fetch-site': 'cross-site' },
        },
        5173,
        false,
      ).allowed,
    ).toBe(false);

    expect(
      validateProxyRequest(
        {
          method: 'POST',
          url: '/api/v1/devices',
          headers: { host: '127.0.0.1:5173' },
        },
        5173,
        false,
      ).allowed,
    ).toBe(false);

    expect(
      validateProxyRequest(
        {
          method: 'POST',
          url: '/api/v1/devices',
          headers: { host: '127.0.0.1:5173', origin: 'http://127.0.0.1:5173.evil.example' },
        },
        5173,
        false,
      ).allowed,
    ).toBe(false);
  });

  it('enforces exact Host and Origin on WebSocket upgrades', () => {
    expect(
      validateProxyRequest(
        {
          method: 'GET',
          url: '/hubs/simulation?id=abc',
          headers: { host: '127.0.0.1:5173', origin: 'http://127.0.0.1:5173' },
        },
        5173,
        true,
      ),
    ).toEqual({ allowed: true });

    expect(
      validateProxyRequest(
        {
          method: 'GET',
          url: '/hubs/simulation?id=abc',
          headers: { host: '127.0.0.1:5173' },
        },
        5173,
        true,
      ).allowed,
    ).toBe(false);

    expect(
      validateProxyRequest(
        {
          method: 'GET',
          url: '/hubs/simulation?id=abc',
          headers: { host: '127.0.0.1:5173', origin: 'https://evil.example' },
        },
        5173,
        true,
      ).allowed,
    ).toBe(false);

    expect(
      validateProxyRequest(
        {
          method: 'GET',
          url: '/hubs/simulation?id=abc',
          headers: { host: '127.0.0.1:5173', origin: 'null' },
        },
        5173,
        true,
      ).allowed,
    ).toBe(false);

    expect(
      validateProxyRequest(
        {
          method: 'GET',
          url: '/hubs/simulation?id=abc',
          headers: { host: 'evil.example:5173', origin: 'http://127.0.0.1:5173' },
        },
        5173,
        true,
      ).allowed,
    ).toBe(false);
  });
});

describe('shouldInjectProxyAdminKey', () => {
  it('injects X-Admin-Key only in legacy loopback mode without web auth or session cookies', () => {
    expect(
      shouldInjectProxyAdminKey(
        { MEDICARE_ADMIN_KEY: 'secret-admin-key' },
        { url: '/api/v1/devices', headers: { host: '127.0.0.1:5173' } },
      ),
    ).toBe(true);
  });

  it('never injects X-Admin-Key in web auth mode, lan-demo mode, or when a session cookie is present', () => {
    expect(
      shouldInjectProxyAdminKey(
        { MEDICARE_ADMIN_KEY: 'secret', MEDICARE_WEB_AUTH_MODE: 'cookie' },
        { url: '/api/v1/devices', headers: {} },
      ),
    ).toBe(false);

    expect(
      shouldInjectProxyAdminKey(
        { MEDICARE_ADMIN_KEY: 'secret', MEDICARE_NETWORK_MODE: 'lan-demo' },
        { url: '/api/v1/devices', headers: {} },
      ),
    ).toBe(false);

    expect(
      shouldInjectProxyAdminKey(
        { MEDICARE_ADMIN_KEY: 'secret', MEDICARE_USER_PASSWORD: 'StrongUserPass123!' },
        { url: '/api/v1/devices', headers: {} },
      ),
    ).toBe(false);

    expect(
      shouldInjectProxyAdminKey(
        { MEDICARE_ADMIN_KEY: 'secret' },
        { url: '/api/v1/devices', headers: { cookie: 'medicare_session=abc123' } },
      ),
    ).toBe(false);

    expect(
      shouldInjectProxyAdminKey(
        { MEDICARE_ADMIN_KEY: 'secret' },
        { url: '/api/v1/auth/login', headers: {} },
      ),
    ).toBe(false);
  });
});
