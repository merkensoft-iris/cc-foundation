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

/**
 * The network the host injects; a fake in tests, node fetch in the app. A transport must
 * never follow redirects: it returns the 3xx, and ScopedHttp decides.
 */
export type HttpTransport = (req: TransportRequest) => Promise<TransportResponse>;

export const DEFAULT_TIMEOUT_MS = 30_000;

/** The redirects ScopedHttp follows itself, each hop re-checked; transports never follow. */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
export const MAX_REDIRECTS = 5;

function headerValue(headers: Record<string, string>, name: string): string | undefined {
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name) return value;
  }
  return undefined;
}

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

  /** Refuses a URL that is not HTTPS on an allowlisted host; `what` names it in the error. */
  const checkTarget = (raw: string, base: URL | undefined, what: string): URL => {
    let url: URL;
    try {
      url = base === undefined ? new URL(raw) : new URL(raw, base);
    } catch {
      throw new HostError('E_PERMISSION', `not a valid URL${what}: ${JSON.stringify(raw)}`);
    }
    if (url.protocol !== 'https:') {
      throw new HostError(
        'E_PERMISSION',
        `only https: URLs are allowed${what}, not ${url.protocol}//`,
      );
    }
    if (!hostAllowed(url.hostname, hosts)) {
      throw new HostError(
        'E_PERMISSION',
        `host ${url.hostname}${what} is not in permissions.network.hosts`,
      );
    }
    return url;
  };

  return {
    async request(req: HttpRequest): Promise<HttpResponse> {
      const first = checkTarget(req.url, undefined, '');

      const connectorHeaders: Record<string, string> = { ...(req.headers ?? {}) };
      const has = (headers: Record<string, string>, name: string): boolean =>
        Object.keys(headers).some((existing) => existing.toLowerCase() === name.toLowerCase());
      if (injectHeader !== undefined && has(connectorHeaders, injectHeader.name)) {
        throw new HostError(
          'E_FORBIDDEN',
          `the connector cannot set ${injectHeader.name}; the host injects it`,
        );
      }
      if (bearer && has(connectorHeaders, 'authorization')) {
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
        first.searchParams.set(name, value);
      }

      let body = req.body;
      if (req.json !== undefined) {
        body = JSON.stringify(req.json);
        if (!has(connectorHeaders, 'content-type')) {
          connectorHeaders['Content-Type'] = 'application/json';
        }
      }

      // The binding's auth goes only to the origin the connector asked for. A redirect is
      // followed by the host, never by the transport, and every hop is checked again: HTTPS,
      // an allowlisted host, and no injected auth once the origin changes.
      const authOrigin = first.origin;
      let url = first;
      let method = req.method;
      // One deadline for the whole redirect chain, not a fresh timeout per hop.
      const deadline = Date.now() + (req.timeoutMs ?? DEFAULT_TIMEOUT_MS);
      for (let hop = 0; ; hop++) {
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) {
          observe?.('network_error');
          throw new HostError(
            'E_NETWORK',
            `request to ${first.hostname} timed out across its redirects`,
          );
        }
        const headers: Record<string, string> = { ...connectorHeaders };
        const target = new URL(url.toString());
        if (target.origin === authOrigin) {
          if (injectHeader !== undefined && apiKey !== undefined) {
            headers[injectHeader.name] = `${injectHeader.prefix ?? ''}${apiKey.value}`;
          }
          if (injectQuery !== undefined && apiKey !== undefined) {
            target.searchParams.set(injectQuery.name, `${injectQuery.prefix ?? ''}${apiKey.value}`);
          }
          if (bearer !== undefined) {
            headers['Authorization'] = `Bearer ${bearer.accessToken}`;
          }
        }
        const sent: TransportRequest = {
          method,
          url: target.toString(),
          headers,
          body,
          timeoutMs: remainingMs,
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

        const location = headerValue(response.headers, 'location');
        if (REDIRECT_STATUSES.has(response.status) && location !== undefined) {
          if (hop + 1 > MAX_REDIRECTS) {
            throw new HostError(
              'E_PERMISSION',
              `more than ${String(MAX_REDIRECTS)} redirects from ${first.hostname}`,
            );
          }
          url = checkTarget(location, url, ' (redirect target)');
          // As fetch does: 303 becomes GET; 301 and 302 turn a POST into a GET.
          if (
            response.status === 303 ||
            ((response.status === 301 || response.status === 302) && method === 'POST')
          ) {
            method = 'GET';
            body = undefined;
            for (const name of Object.keys(connectorHeaders)) {
              if (name.toLowerCase() === 'content-type') delete connectorHeaders[name];
            }
          }
          continue;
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
      }
    },
  };
}
