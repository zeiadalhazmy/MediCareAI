import type { IncomingHttpHeaders } from 'node:http';

export const DEFAULT_PROXY_HOST = '127.0.0.1';
export const DEFAULT_PROXY_PORT = 5173;
export const DEFAULT_TRUSTED_API_TARGET = 'http://127.0.0.1:5100';

const PROTECTED_PREFIXES = ['/health', '/api', '/hubs'];
const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const TRUSTED_LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', '[::1]', '::1']);

export type ProxyValidationResult =
  | { allowed: true }
  | { allowed: false; status: 403; reason: string };

/**
 * Restricts MEDICARE_API_URL strictly to a literal local loopback endpoint
 * so the server-side proxy can never forward X-Admin-Key to any external host.
 */
export function resolveTrustedLoopbackTarget(rawTarget?: string): string {
  const candidate = (rawTarget ?? '').trim() || DEFAULT_TRUSTED_API_TARGET;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error(`Invalid MEDICARE_API_URL: "${candidate}".`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Untrusted MEDICARE_API_URL protocol "${parsed.protocol}". Use http://127.0.0.1:<port>.`);
  }

  if (parsed.username || parsed.password) {
    throw new Error('MEDICARE_API_URL must not contain embedded credentials.');
  }

  if (!TRUSTED_LOOPBACK_HOSTNAMES.has(parsed.hostname)) {
    throw new Error(
      `Untrusted MEDICARE_API_URL host "${parsed.hostname}". Only literal loopback (127.0.0.1 or [::1]) is allowed.`,
    );
  }

  if ((parsed.pathname && parsed.pathname !== '/') || parsed.search || parsed.hash) {
    throw new Error('MEDICARE_API_URL must not include a path, query string, or fragment.');
  }

  return parsed.origin;
}

export function isProtectedProxyPath(urlPath?: string): boolean {
  if (!urlPath) return false;
  for (const prefix of PROTECTED_PREFIXES) {
    if (
      urlPath === prefix ||
      urlPath.startsWith(`${prefix}/`) ||
      urlPath.startsWith(`${prefix}?`)
    ) {
      return true;
    }
  }
  return false;
}

function singleHeader(value: string | string[] | undefined): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  return null;
}

export function isAllowedHostHeader(
  headers: IncomingHttpHeaders,
  port: number = DEFAULT_PROXY_PORT,
): boolean {
  const host = singleHeader(headers.host) ?? singleHeader(headers[':authority']);
  if (!host) return false;
  return host.toLowerCase() === `${DEFAULT_PROXY_HOST}:${port}`;
}

export function validateProxyRequest(
  req: { method?: string; url?: string; headers: IncomingHttpHeaders },
  port: number = DEFAULT_PROXY_PORT,
  isWebSocket: boolean = false,
  scheme: 'http' | 'https' = 'http',
): ProxyValidationResult {
  const expectedHost = `${DEFAULT_PROXY_HOST}:${port}`;
  const expectedOrigin = `${scheme}://${expectedHost}`;

  if (!isAllowedHostHeader(req.headers, port)) {
    return {
      allowed: false,
      status: 403,
      reason: `Forbidden Host header. Expected ${expectedHost}.`,
    };
  }

  const secFetchSite = singleHeader(req.headers['sec-fetch-site'])?.toLowerCase();
  if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
    return {
      allowed: false,
      status: 403,
      reason: `Forbidden cross-site request (Sec-Fetch-Site: ${secFetchSite}).`,
    };
  }

  const origin = singleHeader(req.headers.origin);
  if (isWebSocket) {
    if (!origin || origin !== expectedOrigin) {
      return {
        allowed: false,
        status: 403,
        reason: `Forbidden WebSocket Origin. Expected ${expectedOrigin}.`,
      };
    }
    return { allowed: true };
  }

  if (origin && origin !== expectedOrigin) {
    return {
      allowed: false,
      status: 403,
      reason: `Forbidden Origin header. Expected ${expectedOrigin}.`,
    };
  }

  const method = (req.method ?? 'GET').toUpperCase();
  if (MUTATING_METHODS.has(method) && origin !== expectedOrigin) {
    return {
      allowed: false,
      status: 403,
      reason: `Missing or invalid Origin header for ${method} request. Expected ${expectedOrigin}.`,
    };
  }

  return { allowed: true };
}

export function isWebAppAuthMode(env: Record<string, string | undefined>): boolean {
  const mode = (env.MEDICARE_WEB_AUTH_MODE ?? '').trim().toLowerCase();
  if (mode === 'cookie' || mode === 'app-auth') return true;
  if ((env.MEDICARE_NETWORK_MODE ?? '').trim().toLowerCase() === 'lan-demo') return true;
  if (env.MEDICARE_ADMIN_PASSWORD?.trim() || env.MEDICARE_USER_PASSWORD?.trim()) return true;
  return false;
}

export function hasSessionCookie(headers: IncomingHttpHeaders): boolean {
  const cookie = headers.cookie;
  if (!cookie) return false;
  const raw = Array.isArray(cookie) ? cookie.join('; ') : cookie;
  return /(?:^|;\s*)medicare_session=/.test(raw);
}

/**
 * Only inject X-Admin-Key in legacy loopback dev mode when web app auth is NOT active
 * and the browser request does not carry a medicare_session cookie.
 * Prevents a User-role cookie session from ever being elevated to Admin via the proxy.
 */
export function shouldInjectProxyAdminKey(
  env: Record<string, string | undefined>,
  req: { url?: string; headers: IncomingHttpHeaders },
): boolean {
  if (!env.MEDICARE_ADMIN_KEY?.trim()) return false;
  if (isWebAppAuthMode(env)) return false;
  if (hasSessionCookie(req.headers)) return false;
  const path = req.url ?? '';
  if (path.startsWith('/api/v1/auth/login') || path.startsWith('/api/v1/auth/logout')) {
    return false;
  }
  return true;
}
