/**
 * ScopedHttp (05 §6 rule 1): the only network a connector run gets. It refuses any URL that
 * is not HTTPS or whose host is not in the manifest's `permissions.network.hosts` (exact
 * hosts or a one-label `*.example.com` wildcard), adds the binding's auth where the manifest
 * says, and never exposes the injected value. The actual socket belongs to the injectable
 * transport, so tests run fakes (the repository's tests block the network, AC-08-01).
 */
import type { HttpRequest, HttpResponse, ScopedHttp } from '@cc/connector-sdk';

import { HostError } from './errors.js';
import type { AuthMaterial } from './ports.js';

/** The request after scoping: one absolute URL, ready headers, one body string. */
export interface TransportRequest {
  readonly method: HttpRequest['method'];
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: string | undefined;
  readonly timeoutMs: number;
}

export interface TransportResponse {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: string;
}

/** The network the host injects; a fake in tests, node fetch in the app. */
export type HttpTransport = (req: TransportRequest) => Promise<TransportResponse>;

export const DEFAULT_TIMEOUT_MS = 30_000;

function hostAllowed(host: string, patterns: readonly string[]): boolean {
  const normalized = host.toLowerCase();
  for (const pattern of patterns) {
    const wanted = pattern.toLowerCase();
    if (wanted.startsWith('*.')) {
      const suffix = wanted.slice(1); // ".example.com"
      if (normalized.endsWith(suffix) && normalized.length > suffix.length) return true;
    } else if (normalized === wanted) {
      return true;
    }
  }
  return false;
}

/**
 * Builds the ScopedHttp for one run. `observe` lets the host watch statuses (401 maps to
 * `auth_expired`, 429 and 5xx make a failure retryable) without the connector noticing.
 */
export function createScopedHttp(options: {
  readonly hosts: readonly string[];
  readonly auth: AuthMaterial;
  readonly transport: HttpTransport;
  readonly observe?: (status: number | 'network_error') => void;
}): ScopedHttp {
  const { hosts, auth, transport, observe } = options;

  const apiKey = auth.method === 'api_key' ? auth : undefined;
  const injectHeader = apiKey?.inject.in === 'header' ? apiKey.inject : undefined;
  const injectQuery = apiKey?.inject.in === 'query' ? apiKey.inject : undefined;
  const bearer = auth.method === 'oauth2' ? auth : undefined;

  return {
    async request(req: HttpRequest): Promise<HttpResponse> {
      let url: URL;
      try {
        url = new URL(req.url);
      } catch {
        throw new HostError('E_PERMISSION', `not a valid URL: ${JSON.stringify(req.url)}`);
      }
      if (url.protocol !== 'https:') {
        throw new HostError('E_PERMISSION', `only https: URLs are allowed, not ${url.protocol}//`);
      }
      if (!hostAllowed(url.hostname, hosts)) {
        throw new HostError(
          'E_PERMISSION',
          `host ${url.hostname} is not in permissions.network.hosts`,
        );
      }

      const headers: Record<string, string> = { ...(req.headers ?? {}) };
      const lower = (name: string): boolean =>
        Object.keys(headers).some((existing) => existing.toLowerCase() === name.toLowerCase());
      if (injectHeader !== undefined && lower(injectHeader.name)) {
        throw new HostError(
          'E_FORBIDDEN',
          `the connector cannot set ${injectHeader.name}; the host injects it`,
        );
      }
      if (bearer && lower('authorization')) {
        throw new HostError(
          'E_FORBIDDEN',
          'the connector cannot set Authorization; the host injects it',
        );
      }
      for (const [name, value] of Object.entries(req.query ?? {})) {
        if (injectQuery !== undefined && name === injectQuery.name) {
          throw new HostError(
            'E_FORBIDDEN',
            `the connector cannot set query ${name}; the host injects it`,
          );
        }
        url.searchParams.set(name, value);
      }
      if (injectHeader !== undefined && apiKey !== undefined) {
        headers[injectHeader.name] = `${injectHeader.prefix ?? ''}${apiKey.value}`;
      }
      if (injectQuery !== undefined && apiKey !== undefined) {
        url.searchParams.set(injectQuery.name, `${injectQuery.prefix ?? ''}${apiKey.value}`);
      }
      if (bearer !== undefined) {
        headers['Authorization'] = `Bearer ${bearer.accessToken}`;
      }

      let body = req.body;
      if (req.json !== undefined) {
        body = JSON.stringify(req.json);
        if (!lower('content-type')) headers['Content-Type'] = 'application/json';
      }

      const sent: TransportRequest = {
        method: req.method,
        url: url.toString(),
        headers,
        body,
        timeoutMs: req.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      };
      let response: TransportResponse;
      try {
        response = await transport(sent);
      } catch (error) {
        observe?.('network_error');
        throw new HostError(
          'E_NETWORK',
          `request to ${url.hostname} failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      observe?.(response.status);
      const responseBody = response.body;
      return {
        status: response.status,
        headers: response.headers,
        async json(): Promise<unknown> {
          return JSON.parse(responseBody) as unknown;
        },
        async text(): Promise<string> {
          return responseBody;
        },
      };
    },
  };
}
