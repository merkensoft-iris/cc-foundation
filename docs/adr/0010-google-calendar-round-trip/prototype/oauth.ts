import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ProviderError, type HttpClient, type UtcTimestamp } from './types.ts';

export const GOOGLE_AUTHORIZE_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';

export interface ByoDesktopClient {
  clientId: string;
  /** Google Desktop clients are issued a client_secret; RFC 8252 treats it as public, not secret. */
  clientSecret?: string;
}

export interface TokenSet {
  accessToken: string;
  refreshToken: string;
  expiresAt: UtcTimestamp;
  grantedScopes: string[];
}

export class OAuthDeniedError extends Error {
  readonly oauthError: string;

  constructor(oauthError: string) {
    super(`OAuth authorization was not granted (${oauthError})`);
    this.name = 'OAuthDeniedError';
    this.oauthError = oauthError;
  }
}

function base64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64url');
}

export function createPkcePair(randomBytes: (size: number) => Uint8Array): {
  codeVerifier: string;
  codeChallenge: string;
  codeChallengeMethod: 'S256';
} {
  const codeVerifier = base64Url(randomBytes(32));
  const codeChallenge = base64Url(createHash('sha256').update(codeVerifier, 'ascii').digest());
  return { codeVerifier, codeChallenge, codeChallengeMethod: 'S256' };
}

export function buildAuthorizationUrl(input: {
  clientId: string;
  redirectUri: string;
  scopes: readonly string[];
  state: string;
  codeChallenge: string;
  loginHint?: string;
  authorizeUrl?: string;
}): string {
  const url = new URL(input.authorizeUrl ?? GOOGLE_AUTHORIZE_URL);
  url.searchParams.set('client_id', input.clientId);
  url.searchParams.set('redirect_uri', input.redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', input.scopes.join(' '));
  url.searchParams.set('state', input.state);
  url.searchParams.set('code_challenge', input.codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('access_type', 'offline');
  url.searchParams.set('prompt', 'consent');
  if (input.loginHint !== undefined) url.searchParams.set('login_hint', input.loginHint);
  return url.toString();
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

export interface LoopbackListener {
  readonly port: number;
  readonly redirectUri: string;
  readonly code: Promise<{ code: string; redirectUri: string }>;
  close(): Promise<void>;
}

/**
 * Host-side RFC 8252 §7.3 loopback redirect listener. Runs in Electron main / the Connector
 * Host, never inside a connector run (05 §12 denies node:http to connectors).
 */
export async function startLoopbackListener(options: {
  expectedState: string;
  host?: '127.0.0.1' | '::1';
  path?: string;
  timeoutMs?: number;
}): Promise<LoopbackListener> {
  const host = options.host ?? '127.0.0.1';
  const path = options.path ?? '/callback';
  const timeoutMs = options.timeoutMs ?? 300_000;
  let settled = false;
  const timers: ReturnType<typeof setTimeout>[] = [];
  let redirectUri = '';

  let finish: (outcome: { code: string } | { error: unknown }) => void = () => undefined;
  const code = new Promise<{ code: string; redirectUri: string }>((resolve, reject) => {
    finish = (outcome) => {
      if (settled) return;
      settled = true;
      if ('code' in outcome) resolve({ code: outcome.code, redirectUri });
      else reject(outcome.error);
    };
  });

  const server: Server = createServer((req, res) => {
    const port = (server.address() as AddressInfo | null)?.port;
    const expectedHost = host === '::1' ? `[::1]:${String(port)}` : `127.0.0.1:${String(port)}`;
    if (req.headers.host !== expectedHost) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Forbidden host');
      return;
    }
    const url = new URL(req.url ?? '/', `http://${expectedHost}`);
    if (url.pathname !== path) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    const state = url.searchParams.get('state') ?? '';
    if (!safeEqual(state, options.expectedState)) {
      res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Invalid state');
      return;
    }
    const oauthError = url.searchParams.get('error');
    if (oauthError !== null) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        '<!doctype html><title>Command Center</title><p>Sign-in was cancelled. You can close this tab.</p>',
      );
      finish({ error: new OAuthDeniedError(oauthError) });
      return;
    }
    const authCode = url.searchParams.get('code');
    if (authCode === null || authCode === '') {
      res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Missing code');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(
      '<!doctype html><title>Command Center</title><p>Command Center is connected. You can close this tab.</p>',
    );
    finish({ code: authCode });
  });

  async function close(): Promise<void> {
    for (const timer of timers.splice(0)) clearTimeout(timer);
    if (!server.listening) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }

  code.catch(() => undefined);
  const result = code.finally(() => close());

  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, host, () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
  } catch (error) {
    finish({ error });
    throw error;
  }

  const { port } = server.address() as AddressInfo;
  const expectedHost = host === '::1' ? `[::1]:${String(port)}` : `127.0.0.1:${String(port)}`;
  redirectUri = `http://${expectedHost}${path}`;

  server.on('error', (error) => finish({ error }));
  timers.push(
    setTimeout(() => {
      finish({ error: new ProviderError('E_UPSTREAM', 'OAuth loopback listener timed out') });
    }, timeoutMs),
  );

  return { port, redirectUri, code: result, close };
}

interface TokenEndpointResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  token_type?: string;
  error?: string;
  error_description?: string;
}

async function callTokenEndpoint(
  http: HttpClient,
  tokenUrl: string,
  form: Record<string, string>,
  now: () => number,
  previousRefreshToken?: string,
): Promise<TokenSet> {
  const res = await http({
    method: 'POST',
    url: tokenUrl,
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form).toString(),
  });
  const body = (await res.json()) as TokenEndpointResponse;
  if (res.status >= 400 || body.error !== undefined) {
    if (body.error === 'invalid_grant') {
      if (previousRefreshToken !== undefined) {
        throw new ProviderError(
          'E_AUTH_EXPIRED',
          'Google refresh token was revoked or expired; the user must sign in again',
          res.status,
        );
      }
      throw new ProviderError(
        'E_FORBIDDEN',
        'Google authorization code was invalid, expired, replayed or failed PKCE verification',
        res.status,
      );
    }
    if (res.status === 429 || body.error === 'temporarily_unavailable') {
      throw new ProviderError('E_RATE_LIMITED', 'Google token endpoint rate limited', res.status);
    }
    throw new ProviderError(
      'E_FORBIDDEN',
      `Google token endpoint refused the request (${body.error ?? String(res.status)})`,
      res.status,
    );
  }
  if (body.access_token === undefined || body.expires_in === undefined) {
    throw new ProviderError(
      'E_UPSTREAM',
      'Google token response omitted access_token or expires_in',
    );
  }
  const refreshToken = body.refresh_token ?? previousRefreshToken;
  if (refreshToken === undefined) {
    throw new ProviderError(
      'E_AUTH_EXPIRED',
      'Google returned no refresh token; re-run consent with access_type=offline and prompt=consent',
    );
  }
  return {
    accessToken: body.access_token,
    refreshToken,
    expiresAt: new Date(now() + body.expires_in * 1000).toISOString(),
    grantedScopes: (body.scope ?? '').split(' ').filter((scope) => scope !== ''),
  };
}

export async function exchangeAuthorizationCode(
  http: HttpClient,
  input: {
    client: ByoDesktopClient;
    code: string;
    codeVerifier: string;
    redirectUri: string;
    requiredScopes: readonly string[];
    tokenUrl?: string;
    now?: () => number;
  },
): Promise<TokenSet> {
  const form: Record<string, string> = {
    grant_type: 'authorization_code',
    client_id: input.client.clientId,
    code: input.code,
    code_verifier: input.codeVerifier,
    redirect_uri: input.redirectUri,
  };
  if (input.client.clientSecret !== undefined) form['client_secret'] = input.client.clientSecret;
  const tokens = await callTokenEndpoint(
    http,
    input.tokenUrl ?? GOOGLE_TOKEN_URL,
    form,
    input.now ?? Date.now,
  );
  assertRequiredScopes(tokens.grantedScopes, input.requiredScopes);
  return tokens;
}

export async function refreshAccessToken(
  http: HttpClient,
  input: {
    client: ByoDesktopClient;
    refreshToken: string;
    requiredScopes: readonly string[];
    tokenUrl?: string;
    now?: () => number;
  },
): Promise<TokenSet> {
  const form: Record<string, string> = {
    grant_type: 'refresh_token',
    client_id: input.client.clientId,
    refresh_token: input.refreshToken,
  };
  if (input.client.clientSecret !== undefined) form['client_secret'] = input.client.clientSecret;
  const tokens = await callTokenEndpoint(
    http,
    input.tokenUrl ?? GOOGLE_TOKEN_URL,
    form,
    input.now ?? Date.now,
    input.refreshToken,
  );
  assertRequiredScopes(tokens.grantedScopes, input.requiredScopes);
  return tokens;
}

function assertRequiredScopes(granted: readonly string[], required: readonly string[]): void {
  const missing = required.filter((scope) => !granted.includes(scope));
  if (missing.length > 0) {
    throw new ProviderError(
      'E_FORBIDDEN',
      `required OAuth scope was not granted: ${missing.join(', ')}`,
    );
  }
}
