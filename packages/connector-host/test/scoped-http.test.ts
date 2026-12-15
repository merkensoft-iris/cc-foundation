/**
 * ScopedHttp (05 §6 rule 1): https and the manifest host allowlist only, auth injected by
 * the host, and nothing else. The transports are fakes, except one test that drives the
 * real fetch transport against fixture servers on 127.0.0.1 (AC-08-01, AGENTS.md rule 8).
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { describe, expect, it } from 'vitest';

import { HostError } from '@cc/connector-host';
import {
  createScopedHttp,
  nodeFetchTransport,
  type HttpTransport,
  type TransportRequest,
} from '@cc/connector-host';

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

describe('ScopedHttp redirects (05 §6 rule 1): every hop is checked again', () => {
  /** A transport that answers by URL: redirects from a map, 200 everywhere else. */
  function routed(redirects: Record<string, { status: number; location: string }>): {
    transport: HttpTransport;
    requests: TransportRequest[];
  } {
    const requests: TransportRequest[] = [];
    return {
      requests,
      transport: async (req) => {
        requests.push(req);
        const key = req.url.split('?')[0] ?? req.url;
        const hop = redirects[key];
        return hop === undefined
          ? { status: 200, headers: {}, body: `reached ${key}` }
          : { status: hop.status, headers: { Location: hop.location }, body: '' };
      },
    };
  }

  const apiKeyHeader = {
    method: 'api_key',
    inject: { in: 'header', name: 'X-Api-Key' },
    value: 'KEY-fixture',
  } as const;

  it('refuses a redirect to plain http, before any request reaches it', async () => {
    const { transport, requests } = routed({
      'https://api.example.com/x': {
        status: 302,
        location: 'http://127.0.0.1:9/latest/meta-data/',
      },
    });
    const http = createScopedHttp({ hosts: ['api.example.com'], auth: apiKeyHeader, transport });
    await expect(
      http.request({ method: 'GET', url: 'https://api.example.com/x' }),
    ).rejects.toMatchObject({ code: 'E_PERMISSION' });
    expect(requests.map((req) => req.url)).toEqual(['https://api.example.com/x']);
  });

  it('refuses a redirect to a host outside the allowlist, naming it', async () => {
    const { transport, requests } = routed({
      'https://api.example.com/x': { status: 307, location: 'https://api.anthropic.com/v1' },
    });
    const http = createScopedHttp({ hosts: ['api.example.com'], auth: apiKeyHeader, transport });
    await expect(http.request({ method: 'GET', url: 'https://api.example.com/x' })).rejects.toThrow(
      /api\.anthropic\.com \(redirect target\) is not in permissions\.network\.hosts/,
    );
    expect(requests).toHaveLength(1);
  });

  it('follows a same-origin redirect with the auth, and drops injected auth on another allowed origin', async () => {
    const { transport, requests } = routed({
      'https://api.example.com/x': { status: 301, location: '/y' },
      'https://api.example.com/y': { status: 302, location: 'https://cdn.example.org/z' },
    });
    const http = createScopedHttp({
      hosts: ['api.example.com', '*.example.org'],
      auth: {
        method: 'api_key',
        inject: { in: 'query', name: 'key' },
        value: 'KEY-fixture',
      },
      transport,
    });
    const response = await http.request({ method: 'GET', url: 'https://api.example.com/x' });
    expect(await response.text()).toBe('reached https://cdn.example.org/z');
    expect(requests.map((req) => req.url)).toEqual([
      'https://api.example.com/x?key=KEY-fixture',
      'https://api.example.com/y?key=KEY-fixture',
      'https://cdn.example.org/z',
    ]);
  });

  it('drops the injected header and bearer on another allowed origin', async () => {
    for (const auth of [
      apiKeyHeader,
      { method: 'oauth2', accessToken: 'TOKEN-fixture' } as const,
    ]) {
      const { transport, requests } = routed({
        'https://api.example.com/x': { status: 308, location: 'https://cdn.example.org/z' },
      });
      const http = createScopedHttp({
        hosts: ['api.example.com', '*.example.org'],
        auth,
        transport,
      });
      await http.request({ method: 'GET', url: 'https://api.example.com/x' });
      expect(Object.keys(requests[0]?.headers ?? {})).toHaveLength(1);
      expect(requests[1]?.headers).toEqual({});
    }
  });

  it('turns a POST into a GET without a body on 303, and stops after 5 redirects', async () => {
    const posted = routed({
      'https://api.example.com/x': { status: 303, location: '/done' },
    });
    const http = createScopedHttp({
      hosts: ['api.example.com'],
      auth: { method: 'none' },
      transport: posted.transport,
    });
    await http.request({ method: 'POST', url: 'https://api.example.com/x', json: { a: 1 } });
    expect(posted.requests[1]).toMatchObject({ method: 'GET', body: undefined, headers: {} });

    const loop = routed({ 'https://api.example.com/loop': { status: 302, location: '/loop' } });
    const looping = createScopedHttp({
      hosts: ['api.example.com'],
      auth: { method: 'none' },
      transport: loop.transport,
    });
    await expect(
      looping.request({ method: 'GET', url: 'https://api.example.com/loop' }),
    ).rejects.toThrow(/more than 5 redirects/);
    expect(loop.requests).toHaveLength(6);
  });
});

describe('nodeFetchTransport never follows a redirect itself', () => {
  it('returns the 3xx to ScopedHttp instead of fetching the Location (fixture servers on 127.0.0.1)', async () => {
    const internalHits: string[] = [];
    const internal = createServer((req, res) => {
      internalHits.push(req.url ?? '');
      res.end('evil-internal-body');
    });
    await new Promise<void>((resolve) => internal.listen(0, '127.0.0.1', resolve));
    const internalPort = (internal.address() as AddressInfo).port;
    const allowed = createServer((_req, res) => {
      res.writeHead(302, {
        Location: `http://127.0.0.1:${String(internalPort)}/latest/meta-data/`,
      });
      res.end();
    });
    await new Promise<void>((resolve) => allowed.listen(0, '127.0.0.1', resolve));
    const allowedPort = (allowed.address() as AddressInfo).port;
    try {
      const response = await nodeFetchTransport({
        method: 'GET',
        url: `http://127.0.0.1:${String(allowedPort)}/x`,
        headers: { 'X-Api-Key': 'KEY-fixture' },
        body: undefined,
        timeoutMs: 5_000,
      });
      expect(response.status).toBe(302);
      expect(response.headers['location']).toBe(
        `http://127.0.0.1:${String(internalPort)}/latest/meta-data/`,
      );
      expect(internalHits).toEqual([]);
    } finally {
      await new Promise((resolve) => internal.close(resolve));
      await new Promise((resolve) => allowed.close(resolve));
    }
  });
});

describe('ScopedHttp timeouts', () => {
  it('gives a redirect chain one deadline, not a fresh timeout per hop', async () => {
    const budgets: number[] = [];
    const http = createScopedHttp({
      hosts: ['api.example.com'],
      auth: { method: 'none' },
      transport: async (req) => {
        budgets.push(req.timeoutMs);
        await new Promise((resolve) => setTimeout(resolve, 50));
        return req.url.endsWith('/x')
          ? { status: 302, headers: { location: '/y' }, body: '' }
          : { status: 200, headers: {}, body: 'ok' };
      },
    });
    await http.request({ method: 'GET', url: 'https://api.example.com/x', timeoutMs: 1_000 });
    expect(budgets[0]).toBeLessThanOrEqual(1_000);
    expect(budgets[1]).toBeLessThanOrEqual(1_000 - 40);
  });
});
