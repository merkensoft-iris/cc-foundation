/**
 * ScopedHttp (05 §6 rule 1): https and the manifest host allowlist only, auth injected by
 * the host, and nothing else. All transports here are fakes — the repository's tests block
 * the network (AC-08-01).
 */
import { describe, expect, it } from 'vitest';

import { HostError } from '@cc/connector-host';
import { createScopedHttp, type HttpTransport, type TransportRequest } from '@cc/connector-host';

const ok: HttpTransport = async () => ({
  status: 200,
  headers: { 'content-type': 'application/json' },
  body: '{"ok":true}',
});

function capture(transport: HttpTransport = ok): {
  http: ReturnType<typeof createScopedHttp>;
  requests: TransportRequest[];
} {
  const requests: TransportRequest[] = [];
  const http = createScopedHttp({
    hosts: ['api.example.com', '*.example.org'],
    auth: { method: 'none' },
    transport: async (req) => {
      requests.push(req);
      return transport(req);
    },
  });
  return { http, requests };
}

describe('ScopedHttp (05 §6 rule 1)', () => {
  it('sends an https request to an allowed exact host', async () => {
    const { http, requests } = capture();
    const response = await http.request({
      method: 'GET',
      url: 'https://api.example.com/v1/things',
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(requests[0]?.url).toBe('https://api.example.com/v1/things');
  });

  it('allows a subdomain of a "*.example.org" wildcard pattern', async () => {
    const { http, requests } = capture();
    await http.request({ method: 'GET', url: 'https://any.deep.example.org/x' });
    expect(requests[0]?.url).toBe('https://any.deep.example.org/x');
  });

  it('refuses http:// even on an allowed host', async () => {
    const { http } = capture();
    await expect(
      http.request({ method: 'GET', url: 'http://api.example.com/x' }),
    ).rejects.toMatchObject({
      code: 'E_PERMISSION',
    });
  });

  it('refuses a host outside the allowlist, naming it', async () => {
    const { http } = capture();
    const error = await http
      .request({ method: 'GET', url: 'https://evil.example.net/x' })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HostError);
    expect((error as HostError).code).toBe('E_PERMISSION');
    expect((error as Error).message).toContain('evil.example.net');
  });

  it('refuses a wildcard sibling that is not a subdomain', async () => {
    const { http } = capture();
    await expect(
      http.request({ method: 'GET', url: 'https://example.org/x' }),
    ).rejects.toMatchObject({
      code: 'E_PERMISSION',
    });
  });

  it('injects an api key header with its prefix', async () => {
    const { requests } = capture();
    const http = createScopedHttp({
      hosts: ['api.example.com'],
      auth: {
        method: 'api_key',
        inject: { in: 'header', name: 'X-Key', prefix: 'Bearer ' },
        value: 'SECRET',
      },
      transport: async (req) => {
        requests.push(req);
        return ok(req);
      },
    });
    await http.request({ method: 'GET', url: 'https://api.example.com/x' });
    expect(requests[0]?.headers['X-Key']).toBe('Bearer SECRET');
  });

  it('injects an api key as a query value and merges connector query params', async () => {
    const { requests } = capture();
    const http = createScopedHttp({
      hosts: ['api.example.com'],
      auth: { method: 'api_key', inject: { in: 'query', name: 'key' }, value: 'SECRET' },
      transport: async (req) => {
        requests.push(req);
        return ok(req);
      },
    });
    await http.request({ method: 'GET', url: 'https://api.example.com/x?a=1', query: { b: '2' } });
    const url = new URL(requests[0]?.url ?? '');
    expect(url.searchParams.get('key')).toBe('SECRET');
    expect(url.searchParams.get('a')).toBe('1');
    expect(url.searchParams.get('b')).toBe('2');
  });

  it('injects the oauth2 bearer token', async () => {
    const { requests } = capture();
    const http = createScopedHttp({
      hosts: ['api.example.com'],
      auth: { method: 'oauth2', accessToken: 'TOKEN' },
      transport: async (req) => {
        requests.push(req);
        return ok(req);
      },
    });
    await http.request({ method: 'GET', url: 'https://api.example.com/x' });
    expect(requests[0]?.headers['Authorization']).toBe('Bearer TOKEN');
  });

  it('refuses a connector trying to set the injected header itself', async () => {
    const http = createScopedHttp({
      hosts: ['api.example.com'],
      auth: { method: 'api_key', inject: { in: 'header', name: 'X-Key' }, value: 'SECRET' },
      transport: ok,
    });
    await expect(
      http.request({
        method: 'GET',
        url: 'https://api.example.com/x',
        headers: { 'x-key': 'mine' },
      }),
    ).rejects.toMatchObject({ code: 'E_FORBIDDEN' });
  });

  it('refuses a connector trying to set the injected query param itself', async () => {
    const http = createScopedHttp({
      hosts: ['api.example.com'],
      auth: { method: 'api_key', inject: { in: 'query', name: 'key' }, value: 'SECRET' },
      transport: ok,
    });
    await expect(
      http.request({ method: 'GET', url: 'https://api.example.com/x', query: { key: 'mine' } }),
    ).rejects.toMatchObject({ code: 'E_FORBIDDEN' });
  });

  it('serializes json bodies and reports the status to the observer', async () => {
    const seen: (number | 'network_error')[] = [];
    const http = createScopedHttp({
      hosts: ['api.example.com'],
      auth: { method: 'none' },
      transport: async () => ({ status: 429, headers: {}, body: 'slow down' }),
      observe: (status) => seen.push(status),
    });
    const response = await http.request({
      method: 'POST',
      url: 'https://api.example.com/x',
      json: { a: 1 },
    });
    expect(response.status).toBe(429);
    expect(await response.text()).toBe('slow down');
    expect(seen).toEqual([429]);
  });
});
