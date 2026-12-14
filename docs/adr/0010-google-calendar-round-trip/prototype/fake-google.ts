import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { jsonResponse, type HttpClient, type HttpRequest, type HttpResponse } from './types.ts';
import type { GoogleEventResource } from './provider.ts';

export interface RecordedRequest {
  method: string;
  path: string;
  query: Record<string, string[]>;
  headers: Record<string, string>;
  body?: unknown;
}

interface StoredEvent extends GoogleEventResource {
  id: string;
  etag: string;
  created: string;
  updated: string;
  status: 'confirmed' | 'tentative' | 'cancelled';
}

interface SyncTokenRecord {
  calendarId: string;
  seq: number;
}

interface AuthCodeRecord {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  scopes: string[];
  used: boolean;
}

interface RefreshTokenRecord {
  clientId: string;
  scopes: string[];
  expired: boolean;
  revoked: boolean;
}

interface AccessTokenRecord {
  scopes: string[];
  expiresAt: number;
}

export interface FakeGoogleOptions {
  clientId: string;
  grantedScopes?: readonly string[];
  denyAuthorization?: boolean;
  /** Google guarantees only `id` on deleted events; default true models the stripped tombstone. */
  stripTombstones?: boolean;
  accessTokenTtlMs?: number;
  syncTokenTtlMs?: number;
}

const EVENT_READ_SCOPES = new Set([
  'https://www.googleapis.com/auth/calendar.readonly',
  'https://www.googleapis.com/auth/calendar',
  'https://www.googleapis.com/auth/calendar.events.readonly',
  'https://www.googleapis.com/auth/calendar.events',
  'https://www.googleapis.com/auth/calendar.app.created',
  'https://www.googleapis.com/auth/calendar.events.owned',
  'https://www.googleapis.com/auth/calendar.events.owned.readonly',
]);
const EVENT_WRITE_SCOPES = new Set([
  'https://www.googleapis.com/auth/calendar',
  'https://www.googleapis.com/auth/calendar.events',
  'https://www.googleapis.com/auth/calendar.app.created',
  'https://www.googleapis.com/auth/calendar.events.owned',
]);
const CALENDAR_LIST_SCOPES = new Set([
  'https://www.googleapis.com/auth/calendar.readonly',
  'https://www.googleapis.com/auth/calendar',
  'https://www.googleapis.com/auth/calendar.calendarlist',
  'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
]);
const CALENDAR_CREATE_SCOPES = new Set([
  'https://www.googleapis.com/auth/calendar',
  'https://www.googleapis.com/auth/calendar.app.created',
  'https://www.googleapis.com/auth/calendar.calendars',
]);

const SYNC_TOKEN_INCOMPATIBLE_PARAMS = [
  'iCalUID',
  'orderBy',
  'privateExtendedProperty',
  'q',
  'sharedExtendedProperty',
  'timeMin',
  'timeMax',
  'updatedMin',
];

function googleError(status: number, reason: string, message: string): HttpResponse {
  return jsonResponse(status, { error: { code: status, message, errors: [{ reason, message }] } });
}

function oauthError(status: number, error: string, description: string): HttpResponse {
  return jsonResponse(status, { error, error_description: description });
}

export class FakeGoogle {
  readonly clientId: string;
  readonly grantedScopes: string[];
  readonly denyAuthorization: boolean;
  readonly stripTombstones: boolean;
  readonly accessTokenTtlMs: number;
  readonly syncTokenTtlMs: number;

  readonly requests: RecordedRequest[] = [];
  readonly calendars = new Map<
    string,
    { id: string; summary: string; timeZone: string; accessRole: string }
  >();
  readonly events = new Map<string, Map<string, StoredEvent>>();

  private readonly changeLog = new Map<string, { seq: number; event: StoredEvent }[]>();
  private readonly syncTokens = new Map<string, SyncTokenRecord & { expiresAt: number }>();
  private readonly authCodes = new Map<string, AuthCodeRecord>();
  private readonly refreshTokens = new Map<string, RefreshTokenRecord>();
  private readonly accessTokens = new Map<string, AccessTokenRecord>();
  private seq = 0;
  private etagCounter = 0;
  private idCounter = 0;
  private nowMs = Date.parse('2026-12-14T04:00:00.000Z');

  constructor(options: FakeGoogleOptions) {
    this.clientId = options.clientId;
    this.grantedScopes = [...(options.grantedScopes ?? [])];
    this.denyAuthorization = options.denyAuthorization ?? false;
    this.stripTombstones = options.stripTombstones ?? true;
    this.accessTokenTtlMs = options.accessTokenTtlMs ?? 3_600_000;
    this.syncTokenTtlMs = options.syncTokenTtlMs ?? 30 * 24 * 3_600_000;
    this.calendars.set('primary', {
      id: 'primary',
      summary: 'A. Quill (synthetic)',
      timeZone: 'Asia/Kolkata',
      accessRole: 'owner',
    });
  }

  now(): number {
    return this.nowMs;
  }

  advanceClock(ms: number): void {
    this.nowMs += ms;
  }

  expireSyncTokens(): void {
    this.syncTokens.clear();
  }

  expireRefreshTokens(): void {
    for (const record of this.refreshTokens.values()) record.expired = true;
  }

  revokeRefreshTokens(): void {
    for (const record of this.refreshTokens.values()) record.revoked = true;
  }

  expireAccessTokens(): void {
    for (const record of this.accessTokens.values()) record.expiresAt = 0;
  }

  seedCalendar(id: string, summary: string, timeZone = 'Asia/Kolkata', accessRole = 'owner'): void {
    this.calendars.set(id, { id, summary, timeZone, accessRole });
  }

  seedEvent(calendarId: string, event: Partial<StoredEvent> & { id: string }): void {
    const now = new Date(this.nowMs).toISOString();
    const stored: StoredEvent = {
      kind: 'calendar#event',
      status: 'confirmed',
      created: now,
      updated: now,
      ...event,
      etag: this.nextEtag(),
    };
    assignLimitedProperties(stored);
    this.bucket(calendarId).set(stored.id, stored);
    this.recordChange(calendarId, stored);
  }

  issueAccessToken(scopes: readonly string[]): string {
    const token = `synthetic-at-${String(++this.idCounter)}`;
    this.accessTokens.set(token, {
      scopes: [...scopes],
      expiresAt: this.nowMs + this.accessTokenTtlMs,
    });
    return token;
  }

  readonly handle: HttpClient = async (req: HttpRequest): Promise<HttpResponse> => {
    const url = new URL(req.url);
    const query: Record<string, string[]> = {};
    for (const [key, value] of url.searchParams) {
      (query[key] ??= []).push(value);
    }
    for (const [key, value] of Object.entries(req.query ?? {})) {
      query[key] = Array.isArray(value) ? value : [value];
    }
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(req.headers ?? {})) {
      headers[key.toLowerCase()] =
        key.toLowerCase() === 'authorization' ? 'Bearer <redacted>' : value;
    }
    let parsedBody: unknown;
    if (req.json !== undefined) parsedBody = req.json;
    else if (req.body !== undefined) {
      parsedBody = Object.fromEntries(new URLSearchParams(req.body));
    }
    const recorded: RecordedRequest = {
      method: req.method,
      path: url.pathname,
      query,
      headers,
      ...(parsedBody === undefined ? {} : { body: parsedBody }),
    };
    this.requests.push(recorded);

    if (url.pathname === '/o/oauth2/v2/auth' || url.pathname === '/oauth2/v2/auth') {
      return this.handleAuthorize(query);
    }
    if (url.pathname === '/token') {
      return this.handleToken(typeof req.body === 'string' ? req.body : '');
    }

    const auth = this.authorizeRequest(req.headers?.['authorization']);
    if (auth instanceof Object && 'status' in auth) return auth;

    if (url.pathname === '/calendar/v3/users/me/calendarList' && req.method === 'GET') {
      if (!this.hasAnyScope(auth.scopes, CALENDAR_LIST_SCOPES)) {
        return googleError(
          403,
          'insufficientPermissions',
          'calendarList.list requires a calendar list scope',
        );
      }
      const items = [...this.calendars.values()].map((cal) => ({
        kind: 'calendar#calendarListEntry',
        ...cal,
      }));
      return jsonResponse(200, { kind: 'calendar#calendarList', items });
    }

    if (url.pathname === '/calendar/v3/calendars' && req.method === 'POST') {
      if (!this.hasAnyScope(auth.scopes, CALENDAR_CREATE_SCOPES)) {
        return googleError(
          403,
          'insufficientPermissions',
          'calendars.insert requires a calendar management scope',
        );
      }
      const body = (req.json ?? {}) as { summary?: string; timeZone?: string };
      if (body.summary === undefined) return googleError(400, 'required', 'summary is required');
      const id = `synthetic-cal-${String(++this.idCounter)}@group.calendar.google.com`;
      this.seedCalendar(id, body.summary, body.timeZone ?? 'UTC');
      return jsonResponse(200, this.calendars.get(id));
    }

    const eventsMatch = /^\/calendar\/v3\/calendars\/([^/]+)\/events$/.exec(url.pathname);
    if (eventsMatch !== null) {
      const calendarId = decodeURIComponent(eventsMatch[1] ?? '');
      if (req.method === 'GET') {
        if (!this.hasAnyScope(auth.scopes, EVENT_READ_SCOPES)) {
          return googleError(
            403,
            'insufficientPermissions',
            'events.list requires an event read scope',
          );
        }
        return this.handleEventsList(calendarId, query);
      }
      if (req.method === 'POST') {
        if (!this.hasAnyScope(auth.scopes, EVENT_WRITE_SCOPES)) {
          return googleError(
            403,
            'insufficientPermissions',
            'events.insert requires an event write scope',
          );
        }
        return this.handleEventInsert(calendarId, (req.json ?? {}) as GoogleEventResource);
      }
    }

    const eventMatch = /^\/calendar\/v3\/calendars\/([^/]+)\/events\/([^/]+)$/.exec(url.pathname);
    if (eventMatch !== null) {
      const calendarId = decodeURIComponent(eventMatch[1] ?? '');
      const eventId = decodeURIComponent(eventMatch[2] ?? '');
      const write = req.method !== 'GET';
      const allowed = write ? EVENT_WRITE_SCOPES : EVENT_READ_SCOPES;
      if (!this.hasAnyScope(auth.scopes, allowed)) {
        return googleError(
          403,
          'insufficientPermissions',
          'insufficient scope for events resource',
        );
      }
      if (req.method === 'GET') return this.handleEventGet(calendarId, eventId);
      if (req.method === 'PUT' || req.method === 'PATCH') {
        return this.handleEventWrite(
          calendarId,
          eventId,
          req.method,
          (req.json ?? {}) as GoogleEventResource,
          req.headers?.['if-match'],
        );
      }
      if (req.method === 'DELETE') {
        return this.handleEventDelete(calendarId, eventId, req.headers?.['if-match']);
      }
    }

    return googleError(404, 'notFound', `No fake route for ${req.method} ${url.pathname}`);
  };

  listener(): (req: IncomingMessage, res: ServerResponse) => void {
    return (req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8');
        const contentType = req.headers['content-type'] ?? '';
        const headers: Record<string, string> = {};
        for (const [key, value] of Object.entries(req.headers)) {
          if (typeof value === 'string') headers[key] = value;
        }
        const isJson = contentType.includes('application/json');
        const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
        const method = (req.method ?? 'GET') as HttpRequest['method'];
        const request: HttpRequest = {
          method,
          url: `http://127.0.0.1${parsedUrl.pathname}${parsedUrl.search}`,
          headers,
          ...(isJson && rawBody !== '' ? { json: JSON.parse(rawBody) } : {}),
          ...(!isJson && rawBody !== '' ? { body: rawBody } : {}),
        };
        this.handle(request)
          .then(async (response) => {
            res.writeHead(response.status, response.headers);
            res.end(await response.text());
          })
          .catch((error: unknown) => {
            res.writeHead(500, { 'content-type': 'text/plain' });
            res.end(error instanceof Error ? error.message : String(error));
          });
      });
    };
  }

  private bucket(calendarId: string): Map<string, StoredEvent> {
    let map = this.events.get(calendarId);
    if (map === undefined) {
      map = new Map();
      this.events.set(calendarId, map);
    }
    return map;
  }

  private nextEtag(): string {
    return `"synthetic-etag-${String(++this.etagCounter)}"`;
  }

  private recordChange(calendarId: string, event: StoredEvent): void {
    const list = this.changeLog.get(calendarId) ?? [];
    list.push({ seq: ++this.seq, event: structuredClone(event) });
    this.changeLog.set(calendarId, list);
  }

  private currentSeq(): number {
    return this.seq;
  }

  private authorizeRequest(authorization: string | undefined): { scopes: string[] } | HttpResponse {
    if (authorization === undefined || !authorization.startsWith('Bearer ')) {
      return googleError(401, 'unauthorized', 'Missing bearer token');
    }
    const token = this.accessTokens.get(authorization.slice('Bearer '.length));
    if (token === undefined) return googleError(401, 'unauthorized', 'Unknown bearer token');
    if (token.expiresAt <= this.nowMs) {
      return googleError(401, 'unauthorized', 'Access token expired');
    }
    return { scopes: token.scopes };
  }

  private hasAnyScope(granted: readonly string[], allowed: ReadonlySet<string>): boolean {
    return granted.some((scope) => allowed.has(scope));
  }

  private handleAuthorize(query: Record<string, string[]>): HttpResponse {
    const clientId = query['client_id']?.[0];
    const redirectUri = query['redirect_uri']?.[0];
    const state = query['state']?.[0];
    const challenge = query['code_challenge']?.[0];
    const method = query['code_challenge_method']?.[0];
    if (clientId !== this.clientId) {
      return oauthError(400, 'invalid_request', 'unknown synthetic client_id');
    }
    if (
      redirectUri === undefined ||
      !/^http:\/\/(127\.0\.0\.1|\[::1\]):\d+\/callback$/.test(redirectUri)
    ) {
      return oauthError(
        400,
        'redirect_uri_mismatch',
        'Desktop clients require a loopback IP redirect URI',
      );
    }
    if (query['response_type']?.[0] !== 'code' || state === undefined) {
      return oauthError(400, 'invalid_request', 'response_type=code and state are required');
    }
    if (challenge === undefined || method !== 'S256') {
      return oauthError(400, 'invalid_request', 'PKCE S256 is required');
    }
    const target = new URL(redirectUri);
    target.searchParams.set('state', state);
    if (this.denyAuthorization) {
      target.searchParams.set('error', 'access_denied');
      return {
        status: 302,
        headers: { location: target.toString() },
        json: () => Promise.reject(new Error('302 has no JSON body')),
        text: () => Promise.resolve(''),
      };
    }
    const code = `synthetic-code-${String(++this.idCounter)}`;
    this.authCodes.set(code, {
      clientId,
      redirectUri,
      codeChallenge: challenge,
      scopes: [...this.grantedScopes],
      used: false,
    });
    target.searchParams.set('code', code);
    return {
      status: 302,
      headers: { location: target.toString() },
      json: () => Promise.reject(new Error('302 has no JSON body')),
      text: () => Promise.resolve(''),
    };
  }

  private handleToken(rawBody: string): HttpResponse {
    const form = new URLSearchParams(rawBody);
    const grantType = form.get('grant_type');
    const clientId = form.get('client_id');
    if (clientId !== this.clientId) {
      return oauthError(400, 'invalid_client', 'unknown synthetic client_id');
    }
    if (grantType === 'authorization_code') {
      const code = form.get('code') ?? '';
      const record = this.authCodes.get(code);
      const verifier = form.get('code_verifier') ?? '';
      const challenge = createHash('sha256').update(verifier, 'ascii').digest('base64url');
      if (
        record === undefined ||
        record.used ||
        form.get('redirect_uri') !== record.redirectUri ||
        verifier.length < 43 ||
        verifier.length > 128 ||
        challenge !== record.codeChallenge
      ) {
        return oauthError(
          400,
          'invalid_grant',
          'Invalid, replayed or PKCE-mismatched authorization code',
        );
      }
      record.used = true;
      const refreshToken = `synthetic-rt-${String(++this.idCounter)}`;
      this.refreshTokens.set(refreshToken, {
        clientId,
        scopes: record.scopes,
        expired: false,
        revoked: false,
      });
      return this.tokenResponse(refreshToken, record.scopes);
    }
    if (grantType === 'refresh_token') {
      const refreshToken = form.get('refresh_token') ?? '';
      const record = this.refreshTokens.get(refreshToken);
      if (record === undefined || record.expired || record.revoked) {
        return oauthError(400, 'invalid_grant', 'Refresh token expired or revoked');
      }
      return this.tokenResponse(refreshToken, record.scopes);
    }
    return oauthError(400, 'unsupported_grant_type', 'Unsupported grant_type');
  }

  private tokenResponse(refreshToken: string, scopes: readonly string[]): HttpResponse {
    const accessToken = this.issueAccessToken(scopes);
    return jsonResponse(200, {
      access_token: accessToken,
      refresh_token: refreshToken,
      expires_in: Math.floor(this.accessTokenTtlMs / 1000),
      scope: scopes.join(' '),
      token_type: 'Bearer',
    });
  }

  private handleEventsList(calendarId: string, query: Record<string, string[]>): HttpResponse {
    const bucket = this.bucket(calendarId);
    const syncToken = query['syncToken']?.[0];
    const maxResults = Math.min(Number(query['maxResults']?.[0] ?? '250'), 2500);
    const pageToken = query['pageToken']?.[0];
    const pageOffset = pageToken === undefined ? 0 : Number(pageToken.replace('page-', ''));

    if (syncToken !== undefined) {
      for (const param of SYNC_TOKEN_INCOMPATIBLE_PARAMS) {
        if (query[param] !== undefined) {
          return googleError(
            400,
            'invalid',
            `syncToken cannot be combined with ${param}; filter client-side`,
          );
        }
      }
      if (query['showDeleted']?.[0] === 'false') {
        return googleError(400, 'invalid', 'showDeleted=false is not allowed with syncToken');
      }
      const token = this.syncTokens.get(syncToken);
      if (token === undefined || token.expiresAt <= this.nowMs) {
        return googleError(410, 'gone', 'Sync token expired or invalidated; perform a full sync');
      }
      const latestById = new Map<string, { seq: number; event: StoredEvent }>();
      for (const entry of this.changeLog.get(calendarId) ?? []) {
        if (entry.seq > token.seq) latestById.set(entry.event.id, entry);
      }
      const changes = [...latestById.values()].sort((a, b) => a.seq - b.seq);
      const items = changes.slice(pageOffset, pageOffset + maxResults).map((entry) => {
        if (entry.event.status === 'cancelled' && this.stripTombstones) {
          return { kind: 'calendar#event', id: entry.event.id, status: 'cancelled' as const };
        }
        return structuredClone(entry.event);
      });
      const nextOffset = pageOffset + items.length;
      if (nextOffset < changes.length) {
        return jsonResponse(200, {
          kind: 'calendar#events',
          items,
          nextPageToken: `page-${String(nextOffset)}`,
        });
      }
      const nextSyncToken = this.mintSyncToken(calendarId, this.currentSeq());
      return jsonResponse(200, { kind: 'calendar#events', items, nextSyncToken });
    }

    const privFilters = query['privateExtendedProperty'] ?? [];
    const sharedFilters = query['sharedExtendedProperty'] ?? [];
    const timeMin = query['timeMin']?.[0];
    const timeMax = query['timeMax']?.[0];
    const updatedMin = query['updatedMin']?.[0];
    const showDeleted = query['showDeleted']?.[0] === 'true' || updatedMin !== undefined;
    const iCalUid = query['iCalUID']?.[0];

    const filtered = [...bucket.values()].filter((event) => {
      if (!showDeleted && event.status === 'cancelled') return false;
      if (iCalUid !== undefined && event.iCalUID !== iCalUid) return false;
      if (timeMin !== undefined && (event.end?.dateTime ?? '') <= timeMin) return false;
      if (timeMax !== undefined && (event.start?.dateTime ?? '') >= timeMax) return false;
      if (updatedMin !== undefined && event.updated < updatedMin) return false;
      for (const constraint of privFilters) {
        const eq = constraint.indexOf('=');
        if (eq < 0) return false;
        const key = constraint.slice(0, eq);
        const value = constraint.slice(eq + 1);
        if (event.extendedProperties?.private?.[key] !== value) return false;
      }
      for (const constraint of sharedFilters) {
        const eq = constraint.indexOf('=');
        if (eq < 0) return false;
        const key = constraint.slice(0, eq);
        const value = constraint.slice(eq + 1);
        if (event.extendedProperties?.shared?.[key] !== value) return false;
      }
      return true;
    });

    const items = filtered
      .slice(pageOffset, pageOffset + maxResults)
      .map((event) => structuredClone(event));
    const nextOffset = pageOffset + items.length;
    if (nextOffset < filtered.length) {
      return jsonResponse(200, {
        kind: 'calendar#events',
        items,
        nextPageToken: `page-${String(nextOffset)}`,
      });
    }
    const nextSyncToken = this.mintSyncToken(calendarId, this.currentSeq());
    return jsonResponse(200, { kind: 'calendar#events', items, nextSyncToken });
  }

  private mintSyncToken(calendarId: string, seq: number): string {
    const token = `synthetic-sync-${String(++this.idCounter)}`;
    this.syncTokens.set(token, { calendarId, seq, expiresAt: this.nowMs + this.syncTokenTtlMs });
    return token;
  }

  private handleEventInsert(calendarId: string, body: GoogleEventResource): HttpResponse {
    const bucket = this.bucket(calendarId);
    let id = body.id;
    if (id !== undefined) {
      if (!/^[a-v0-9]{5,1024}$/.test(id)) {
        return googleError(
          400,
          'invalid',
          'Event id must be 5-1024 base32hex characters (a-v, 0-9)',
        );
      }
      if (bucket.has(id)) {
        return googleError(409, 'duplicate', 'Event id already exists on this calendar');
      }
    } else {
      id = `synthetic-evt-${String(++this.idCounter)}`;
    }
    if (body.start?.dateTime === undefined || body.end?.dateTime === undefined) {
      return googleError(400, 'required', 'start.dateTime and end.dateTime are required');
    }
    const now = new Date(this.nowMs).toISOString();
    const stored: StoredEvent = {
      ...structuredClone(body),
      kind: 'calendar#event',
      id,
      status: 'confirmed',
      created: now,
      updated: now,
      etag: this.nextEtag(),
    };
    assignLimitedProperties(stored);
    bucket.set(id, stored);
    this.recordChange(calendarId, stored);
    return jsonResponse(200, structuredClone(stored));
  }

  private handleEventGet(calendarId: string, eventId: string): HttpResponse {
    const event = this.bucket(calendarId).get(eventId);
    if (event === undefined) return googleError(404, 'notFound', 'Event not found');
    return jsonResponse(200, structuredClone(event));
  }

  private handleEventWrite(
    calendarId: string,
    eventId: string,
    method: 'PUT' | 'PATCH',
    body: GoogleEventResource,
    ifMatch: string | undefined,
  ): HttpResponse {
    const bucket = this.bucket(calendarId);
    const existing = bucket.get(eventId);
    if (existing === undefined) return googleError(404, 'notFound', 'Event not found');
    if (ifMatch !== undefined && ifMatch !== existing.etag) {
      return googleError(412, 'conditionNotMet', 'If-Match etag does not match current event etag');
    }
    const now = new Date(this.nowMs).toISOString();
    let next: StoredEvent;
    if (method === 'PUT') {
      next = {
        ...structuredClone(body),
        kind: 'calendar#event',
        id: eventId,
        status: body.status ?? 'confirmed',
        created: existing.created,
        updated: now,
        etag: this.nextEtag(),
      };
    } else {
      next = {
        ...existing,
        ...structuredClone(body),
        id: eventId,
        created: existing.created,
        updated: now,
        etag: this.nextEtag(),
      };
      if (body.extendedProperties !== undefined) {
        const merged: Record<string, string> = {
          ...(existing.extendedProperties?.private ?? {}),
        };
        for (const [key, value] of Object.entries(body.extendedProperties.private ?? {})) {
          if (value === null || value === undefined) delete merged[key];
          else merged[key] = value;
        }
        const shared = body.extendedProperties.shared ?? existing.extendedProperties?.shared;
        next.extendedProperties = {
          private: merged,
          ...(shared === undefined ? {} : { shared }),
        };
      }
    }
    assignLimitedProperties(next);
    bucket.set(eventId, next);
    this.recordChange(calendarId, next);
    return jsonResponse(200, structuredClone(next));
  }

  private handleEventDelete(
    calendarId: string,
    eventId: string,
    ifMatch: string | undefined,
  ): HttpResponse {
    const bucket = this.bucket(calendarId);
    const existing = bucket.get(eventId);
    if (existing === undefined) return googleError(404, 'notFound', 'Event not found');
    if (ifMatch !== undefined && ifMatch !== existing.etag) {
      return googleError(412, 'conditionNotMet', 'If-Match etag does not match current event etag');
    }
    const cancelled: StoredEvent = {
      ...existing,
      status: 'cancelled',
      updated: new Date(this.nowMs).toISOString(),
      etag: this.nextEtag(),
    };
    bucket.set(eventId, cancelled);
    this.recordChange(calendarId, cancelled);
    return {
      status: 204,
      headers: {},
      json: () => Promise.resolve(undefined),
      text: () => Promise.resolve(''),
    };
  }
}

function assignLimitedProperties(event: StoredEvent): void {
  const props = event.extendedProperties;
  if (props === undefined) return;
  const clean = (input: Record<string, string> | undefined): Record<string, string> | undefined => {
    if (input === undefined) return undefined;
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(input)) {
      if (key.length === 0 || key.length > 44) continue;
      out[key] = value.slice(0, 1024);
    }
    return out;
  };
  const priv = clean(props.private);
  const shared = clean(props.shared);
  event.extendedProperties = {
    ...(priv === undefined ? {} : { private: priv }),
    ...(shared === undefined ? {} : { shared }),
  };
}
