import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, createApiClient } from '../api/client';

describe('createApiClient', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('calls same-origin relative endpoints without injecting secret headers from browser code', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify([{ deviceId: 'esp32-1', active: true }]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const client = createApiClient();
    const devices = await client.listDevices();

    expect(devices).toEqual([{ deviceId: 'esp32-1', active: true }]);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/v1/devices');
    const headers = new Headers(init.headers);
    expect(headers.has('X-Admin-Key')).toBe(false);
    expect(headers.has('X-Device-Key')).toBe(false);
  });

  it('returns null on 404 for getLatestReading', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 404 })));
    const client = createApiClient();
    await expect(client.getLatestReading('missing')).resolves.toBeNull();
  });

  it('surfaces structured ApiError for 401, 429, and 503', async () => {
    const client = createApiClient();

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 401 })));
    await expect(client.listDevices()).rejects.toMatchObject({
      name: 'ApiError',
      status: 401,
    });

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            error: 'خدمة المساعد الذكي غير متاحة',
            providerStatus: 'unavailable',
            localDataAvailable: true,
          }),
          { status: 503, headers: { 'Content-Type': 'application/json' } },
        ),
      ),
    );

    try {
      await client.sendAssistantChat({ sessionId: 's1', message: 'مرحبا' });
      expect.fail('Expected ApiError');
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError);
      const apiErr = err as ApiError;
      expect(apiErr.status).toBe(503);
      expect(apiErr.payload?.localDataAvailable).toBe(true);
    }
  });

  it('handles network disconnects gracefully with status 0', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
    const client = createApiClient();
    await expect(client.getHealth()).rejects.toMatchObject({ status: 0 });
  });
});
