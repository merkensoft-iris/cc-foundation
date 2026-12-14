import { randomBytes } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { startFixtureServer, type FixtureServer } from '@cc/test-kit';

import {
  createPkcePair,
  buildAuthorizationUrl,
  exchangeAuthorizationCode,
  OAuthDeniedError,
  refreshAccessToken,
  startLoopbackListener,
} from '../../docs/adr/0010-google-calendar-round-trip/prototype/oauth.ts';
import {
  createGoogleCalendarProvider,
  type ChangesCursor,
} from '../../docs/adr/0010-google-calendar-round-trip/prototype/provider.ts';
import {
  jsonResponse,
  ProviderError,
  type CalendarEventInput,
  type HttpClient,
  type HttpRequest,
} from '../../docs/adr/0010-google-calendar-round-trip/prototype/types.ts';
import {
  FakeGoogle,
  type FakeGoogleOptions,
} from '../../docs/adr/0010-google-calendar-round-trip/prototype/fake-google.ts';

const SCOPES = {
  events: 'https://www.googleapis.com/auth/calendar.events',
  readOnly: 'https://www.googleapis.com/auth/calendar.readonly',
  calendars: 'https://www.googleapis.com/auth/calendar.calendars',
};

const CLIENT = {
  clientId: 'synthetic-desktop-client@example.invalid',
  clientSecret: 'synthetic-desktop-client-secret',
};

const servers: FixtureServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function loopbackGoogle(options?: Omit<FakeGoogleOptions, 'clientId'>): Promise<{
  fake: FakeGoogle;
  url: string;
  http: HttpClient;
}> {
  const fake = new FakeGoogle({
    clientId: CLIENT.clientId,
    grantedScopes: [SCOPES.events, SCOPES.readOnly],
    ...options,
  });
  const server = await startFixtureServer(fake.listener());
  servers.push(server);
  portByFake.set(fake, Number(new URL(server.url).port));
  return { fake, url: server.url, http: fetchClient(fake) };
}

function fetchClient(fake: FakeGoogle): HttpClient {
  const route = (url: string): string => {
    const parsed = new URL(url);
    if (parsed.hostname === 'www.googleapis.com' || parsed.hostname === 'oauth2.googleapis.com') {
      return `http://127.0.0.1:${String(fakePort(fake))}${parsed.pathname}${parsed.search}`;
    }
    return url;
  };
  return async (req: HttpRequest) => {
    const url = new URL(route(req.url));
    for (const [key, value] of Object.entries(req.query ?? {})) {
      for (const one of Array.isArray(value) ? value : [value]) url.searchParams.append(key, one);
    }
    const headers = new Headers(req.headers);
    let body: string | undefined = req.body;
    if (req.json !== undefined) {
      headers.set('content-type', 'application/json');
      body = JSON.stringify(req.json);
    }
    const res = await fetch(url, {
      method: req.method,
      headers,
      ...(body === undefined ? {} : { body }),
      redirect: 'manual',
    });
    const text = await res.text();
    return {
      status: res.status,
      headers: Object.fromEntries(res.headers),
      json: () => Promise.resolve(text === '' ? undefined : JSON.parse(text)),
      text: () => Promise.resolve(text),
    };
  };
}

const portByFake = new WeakMap<FakeGoogle, number>();
function fakePort(fake: FakeGoogle): number {
  const port = portByFake.get(fake);
  if (port === undefined) throw new Error('fake has no loopback port');
  return port;
}

function inMemoryGoogle(options?: Omit<FakeGoogleOptions, 'clientId'>): {
  fake: FakeGoogle;
  http: HttpClient;
  accessToken: string;
  authedHttp: HttpClient;
} {
  const fake = new FakeGoogle({
    clientId: CLIENT.clientId,
    grantedScopes: [SCOPES.events, SCOPES.readOnly],
    ...options,
  });
  const accessToken = fake.issueAccessToken(
    options?.grantedScopes ?? [SCOPES.events, SCOPES.readOnly],
  );
  const authedHttp: HttpClient = (req) =>
    fake.handle({
      ...req,
      headers: { ...req.headers, authorization: `Bearer ${accessToken}` },
    });
  return { fake, http: fake.handle, accessToken, authedHttp };
}

function weeklyInput(overrides: Partial<CalendarEventInput> = {}): CalendarEventInput {
  return {
    calendarId: 'primary',
    ccInstanceId: 'mtg_m0042',
    ccSeriesId: 'ser_ceo_weekly',
    ccWorkspaceHash: 'a'.repeat(64),
    ccRev: 1,
    summary: '[CC] Weekly CEO review',
    description:
      'Agenda: Scorecard (10m) | Review (20m) | Decisions (20m) | Priorities (10m)\ncommandcenter://meeting/mtg_m0042',
    start: { dateTime: '2026-12-18T15:00:00+05:30', timeZone: 'Asia/Kolkata' },
    end: { dateTime: '2026-12-18T16:00:00+05:30', timeZone: 'Asia/Kolkata' },
    busy: true,
    reminderMinutes: [15],
    ...overrides,
  };
}

describe('P0-07 S4 Google Calendar spike (ADR 0010)', () => {
  it('P0-07 extended properties: writes cc_ws, cc_series, cc_instance and cc_rev as private properties and validates Google limits', async () => {
    const { fake, authedHttp } = inMemoryGoogle();
    const provider = createGoogleCalendarProvider(authedHttp, { workspaceHash: 'a'.repeat(64) });

    const created = await provider.upsertEvent(weeklyInput());
    expect(created.status).toBe('created');
    const stored = fake.events.get('primary')?.get(created.eventId);
    expect(stored?.extendedProperties?.private).toEqual({
      cc_ws: 'a'.repeat(64),
      cc_series: 'ser_ceo_weekly',
      cc_instance: 'mtg_m0042',
      cc_rev: '1',
    });
    expect(stored?.extendedProperties?.shared).toBeUndefined();
    expect(stored?.reminders).toEqual({
      useDefault: false,
      overrides: [{ method: 'popup', minutes: 15 }],
    });

    expect(() =>
      createGoogleCalendarProvider(authedHttp, { workspaceHash: 'ws_alderwick' }),
    ).toThrowError(ProviderError);
    await expect(
      provider.upsertEvent(weeklyInput({ reminderMinutes: [1, 2, 3, 4, 5, 6] })),
    ).rejects.toMatchObject({ code: 'E_INVARIANT' });
    await expect(
      provider.upsertEvent(weeklyInput({ reminderMinutes: [40_321] })),
    ).rejects.toMatchObject({ code: 'E_INVARIANT' });

    fake.seedEvent('primary', {
      id: 'synthetic-long-props',
      summary: 'Limit probe',
      start: { dateTime: '2026-12-18T15:00:00+05:30' },
      end: { dateTime: '2026-12-18T16:00:00+05:30' },
      extendedProperties: { private: { ['k'.repeat(45)]: 'dropped', kept: 'v'.repeat(1100) } },
    });
    const probed = fake.events.get('primary')?.get('synthetic-long-props');
    expect(probed?.extendedProperties?.private?.['k'.repeat(45)]).toBeUndefined();
    expect(probed?.extendedProperties?.private?.['kept']).toHaveLength(1024);
  });

  it('P0-07 lookup by property: finds an instance without a time window even after the user moved it out of the horizon', async () => {
    const { fake, authedHttp } = inMemoryGoogle();
    const provider = createGoogleCalendarProvider(authedHttp, { workspaceHash: 'a'.repeat(64) });
    const created = await provider.upsertEvent(weeklyInput());

    fake.seedEvent('primary', {
      id: created.eventId,
      summary: '[CC] Weekly CEO review',
      start: { dateTime: '2027-06-18T15:00:00+05:30', timeZone: 'Asia/Kolkata' },
      end: { dateTime: '2027-06-18T16:00:00+05:30', timeZone: 'Asia/Kolkata' },
      extendedProperties: {
        private: {
          cc_ws: 'a'.repeat(64),
          cc_series: 'ser_ceo_weekly',
          cc_instance: 'mtg_m0042',
          cc_rev: '1',
        },
      },
    });

    const updated = await provider.upsertEvent(weeklyInput({ ccRev: 2 }));
    expect(updated).toMatchObject({ eventId: created.eventId, status: 'updated' });
    expect(fake.events.get('primary')?.size).toBe(1);
    const lookups = fake.requests.filter(
      (req) => req.query['privateExtendedProperty']?.[0] === 'cc_instance=mtg_m0042',
    );
    expect(lookups.length).toBeGreaterThanOrEqual(2);
    expect(lookups[0]?.query['timeMin']).toBeUndefined();
    expect(lookups[0]?.query['timeMax']).toBeUndefined();
  });

  it('C-02-01 P0-07 ownership marker: never reads, updates or deletes events without this workspace cc_ws', async () => {
    const { fake, authedHttp } = inMemoryGoogle();
    const provider = createGoogleCalendarProvider(authedHttp, { workspaceHash: 'a'.repeat(64) });
    fake.seedEvent('primary', {
      id: 'hand-made',
      summary: 'Hand-made block',
      start: { dateTime: '2026-12-18T15:00:00+05:30' },
      end: { dateTime: '2026-12-18T16:00:00+05:30' },
    });
    fake.seedEvent('primary', {
      id: 'other-workspace',
      summary: '[CC] Other workspace',
      start: { dateTime: '2026-12-18T15:00:00+05:30' },
      end: { dateTime: '2026-12-18T16:00:00+05:30' },
      extendedProperties: {
        private: {
          cc_ws: 'b'.repeat(64),
          cc_series: 'ser_other',
          cc_instance: 'mtg_m0042',
          cc_rev: '1',
        },
      },
    });

    const listed = await provider.listEvents({
      calendarId: 'primary',
      from: '2026-12-01T00:00:00Z',
      to: '2027-01-01T00:00:00Z',
      ccOwnedOnly: true,
    });
    expect(listed).toEqual([]);

    const created = await provider.upsertEvent(weeklyInput());
    expect(created.eventId).not.toBe('other-workspace');
    const second = await provider.upsertEvent(weeklyInput({ ccInstanceId: 'mtg_m0043', ccRev: 1 }));
    expect(fake.events.get('primary')?.get('hand-made')?.summary).toBe('Hand-made block');
    expect(fake.events.get('primary')?.get('other-workspace')?.summary).toBe(
      '[CC] Other workspace',
    );

    const deletedOther = await provider.deleteEvent({
      calendarId: 'primary',
      ccInstanceId: 'mtg_missing',
    });
    expect(deletedOther).toEqual({ status: 'no-op' });
    expect(fake.events.get('primary')?.get('hand-made')?.status).toBe('confirmed');
    expect(fake.events.get('primary')?.get('other-workspace')?.status).toBe('confirmed');

    const sync = await provider.syncChanges({ calendarId: 'primary', cursor: null });
    expect(sync.events.map((event) => event.eventId).sort()).toEqual(
      [created.eventId, second.eventId].sort(),
    );
  });

  it('P0-07 update semantics: PUT preserves unrelated private properties while a bare PUT wipes the ownership marker', async () => {
    const { fake, authedHttp } = inMemoryGoogle();
    const provider = createGoogleCalendarProvider(authedHttp, { workspaceHash: 'a'.repeat(64) });
    const created = await provider.upsertEvent(weeklyInput());
    const stored = fake.events.get('primary')?.get(created.eventId);
    if (stored === undefined) throw new Error('missing stored event');
    stored.extendedProperties = {
      private: { ...stored.extendedProperties?.private, other_app: 'keep-me' },
    };

    await provider.upsertEvent(
      weeklyInput({ ccRev: 2, summary: '[CC] Weekly CEO review (moved)' }),
    );
    expect(
      fake.events.get('primary')?.get(created.eventId)?.extendedProperties?.private,
    ).toMatchObject({
      cc_ws: 'a'.repeat(64),
      cc_rev: '2',
      other_app: 'keep-me',
    });

    await authedHttp({
      method: 'PUT',
      url: `https://www.googleapis.com/calendar/v3/calendars/primary/events/${created.eventId}`,
      json: {
        summary: 'Bare PUT',
        start: { dateTime: '2026-12-18T15:00:00+05:30' },
        end: { dateTime: '2026-12-18T16:00:00+05:30' },
      },
    });
    expect(
      fake.events.get('primary')?.get(created.eventId)?.extendedProperties?.private,
    ).toBeUndefined();
  });

  it('AC-05-04 P0-07 upsert_event is idempotent on ccInstanceId: an unchanged repeat writes nothing', async () => {
    const { fake, authedHttp } = inMemoryGoogle();
    const provider = createGoogleCalendarProvider(authedHttp, { workspaceHash: 'a'.repeat(64) });
    const first = await provider.upsertEvent(weeklyInput());
    expect(first.status).toBe('created');
    const writesAfterCreate = fake.requests.filter((req) => req.method !== 'GET').length;

    const second = await provider.upsertEvent(weeklyInput());
    expect(second).toEqual({ eventId: first.eventId, etag: first.etag, status: 'no-op' });
    const third = await provider.upsertEvent(weeklyInput());
    expect(third.status).toBe('no-op');
    expect(fake.requests.filter((req) => req.method !== 'GET')).toHaveLength(writesAfterCreate);

    const bumped = await provider.upsertEvent(weeklyInput({ ccRev: 2 }));
    expect(bumped.status).toBe('updated');
    const again = await provider.upsertEvent(weeklyInput({ ccRev: 2 }));
    expect(again).toEqual({ eventId: first.eventId, etag: bumped.etag, status: 'no-op' });
  });

  it('P0-07 ifMatch: a user edit in Google Calendar turns a stale write into E_PRECONDITION (412) and re-read reconciles', async () => {
    const { fake, authedHttp } = inMemoryGoogle();
    const provider = createGoogleCalendarProvider(authedHttp, { workspaceHash: 'a'.repeat(64) });
    const created = await provider.upsertEvent(weeklyInput());

    fake.seedEvent('primary', {
      id: created.eventId,
      summary: '[CC] Weekly CEO review',
      start: { dateTime: '2026-12-18T16:30:00+05:30', timeZone: 'Asia/Kolkata' },
      end: { dateTime: '2026-12-18T17:30:00+05:30', timeZone: 'Asia/Kolkata' },
      extendedProperties: {
        private: {
          cc_ws: 'a'.repeat(64),
          cc_series: 'ser_ceo_weekly',
          cc_instance: 'mtg_m0042',
          cc_rev: '1',
        },
      },
    });

    await expect(
      provider.upsertEvent(weeklyInput({ ccRev: 2, ifMatch: created.etag })),
    ).rejects.toMatchObject({ code: 'E_PRECONDITION', status: 412 });
    await expect(
      provider.deleteEvent({
        calendarId: 'primary',
        ccInstanceId: 'mtg_m0042',
        ifMatch: created.etag,
      }),
    ).rejects.toMatchObject({ code: 'E_PRECONDITION', status: 412 });

    const sync = await provider.syncChanges({ calendarId: 'primary', cursor: null });
    expect(sync.events[0]?.start.dateTime).toBe('2026-12-18T16:30:00+05:30');
    expect(fake.events.get('primary')?.get(created.eventId)?.status).toBe('confirmed');
  });

  it('P0-07 syncToken detects create, move and delete on a calendar, including out-of-window moves and stripped tombstones', async () => {
    const { fake, authedHttp } = inMemoryGoogle();
    const provider = createGoogleCalendarProvider(authedHttp, { workspaceHash: 'a'.repeat(64) });

    const initial = await provider.syncChanges({ calendarId: 'primary', cursor: null });
    expect(initial.fullSync).toBe(true);
    expect(initial.events).toEqual([]);
    expect(initial.cursor.syncToken).toBeDefined();

    const created = await provider.upsertEvent(weeklyInput());
    const moved = await provider.upsertEvent(
      weeklyInput({
        ccInstanceId: 'mtg_m0043',
        summary: '[CC] Weekly CEO review (later instance)',
        start: { dateTime: '2026-12-25T15:00:00+05:30', timeZone: 'Asia/Kolkata' },
        end: { dateTime: '2026-12-25T16:00:00+05:30', timeZone: 'Asia/Kolkata' },
      }),
    );
    const deleted = await provider.upsertEvent(
      weeklyInput({ ccInstanceId: 'mtg_m0044', summary: '[CC] Weekly CEO review (to delete)' }),
    );
    await provider.deleteEvent({ calendarId: 'primary', ccInstanceId: 'mtg_m0044' });
    fake.seedEvent('primary', {
      id: 'user-lunch',
      summary: 'Lunch',
      start: { dateTime: '2026-12-18T13:00:00+05:30' },
      end: { dateTime: '2026-12-18T14:00:00+05:30' },
    });

    fake.seedEvent('primary', {
      id: moved.eventId,
      summary: '[CC] Weekly CEO review (later instance)',
      start: { dateTime: '2027-03-26T15:00:00+05:30', timeZone: 'Asia/Kolkata' },
      end: { dateTime: '2027-03-26T16:00:00+05:30', timeZone: 'Asia/Kolkata' },
      extendedProperties: {
        private: {
          cc_ws: 'a'.repeat(64),
          cc_series: 'ser_ceo_weekly',
          cc_instance: 'mtg_m0043',
          cc_rev: '1',
        },
      },
    });

    const incremental = await provider.syncChanges({
      calendarId: 'primary',
      cursor: initial.cursor,
    });
    expect(incremental.fullSync).toBe(false);
    const byId = [...incremental.events].sort((a, b) => a.eventId.localeCompare(b.eventId));
    expect(byId.map((event) => [event.eventId, event.deleted, event.start.dateTime])).toEqual(
      [
        [created.eventId, false, '2026-12-18T15:00:00+05:30'],
        [deleted.eventId, true, ''],
        [moved.eventId, false, '2027-03-26T15:00:00+05:30'],
      ].sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    );
    const tombstone = incremental.events.find((event) => event.deleted);
    expect(tombstone).toMatchObject({
      eventId: deleted.eventId,
      ccInstanceId: 'mtg_m0044',
      deleted: true,
    });
    expect(incremental.cursor.knownCcIds.sort()).toEqual([created.eventId, moved.eventId].sort());
  });

  it('P0-07 stripped tombstone fallback: resolves an unseen CC deletion via events.get and ignores non-CC tombstones', async () => {
    const { fake, authedHttp } = inMemoryGoogle();
    const writer = createGoogleCalendarProvider(authedHttp, { workspaceHash: 'a'.repeat(64) });
    const reader = createGoogleCalendarProvider(authedHttp, {
      workspaceHash: 'a'.repeat(64),
      ownedEventIds: new Map(),
    });
    const initial = await reader.syncChanges({ calendarId: 'primary', cursor: null });

    const ccEvent = await writer.upsertEvent(weeklyInput({ ccInstanceId: 'mtg_m0060' }));
    await writer.deleteEvent({ calendarId: 'primary', ccInstanceId: 'mtg_m0060' });
    fake.seedEvent('primary', {
      id: 'user-deleted-event',
      summary: 'User appointment',
      start: { dateTime: '2026-12-18T11:00:00+05:30' },
      end: { dateTime: '2026-12-18T12:00:00+05:30' },
    });
    await authedHttp({
      method: 'DELETE',
      url: 'https://www.googleapis.com/calendar/v3/calendars/primary/events/user-deleted-event',
    });

    fake.requests.length = 0;
    const sync = await reader.syncChanges({ calendarId: 'primary', cursor: initial.cursor });
    expect(sync.events).toHaveLength(1);
    expect(sync.events[0]).toMatchObject({
      eventId: ccEvent.eventId,
      ccInstanceId: 'mtg_m0060',
      deleted: true,
    });
    const gets = fake.requests.filter((req) => /\/events\/[^/]+$/.test(req.path));
    expect(gets.map((req) => req.path)).toEqual([
      `/calendar/v3/calendars/primary/events/${ccEvent.eventId}`,
      '/calendar/v3/calendars/primary/events/user-deleted-event',
    ]);
  });

  it('P0-07 syncToken rules: Google rejects privateExtendedProperty or showDeleted=false with syncToken', async () => {
    const { fake, authedHttp } = inMemoryGoogle();
    const provider = createGoogleCalendarProvider(authedHttp, { workspaceHash: 'a'.repeat(64) });
    const initial = await provider.syncChanges({ calendarId: 'primary', cursor: null });
    const token = initial.cursor.syncToken;
    expect(token).toBeDefined();

    for (const extra of [
      { privateExtendedProperty: 'cc_ws=' + 'a'.repeat(64) },
      { showDeleted: 'false' },
      { timeMin: '2026-12-01T00:00:00Z' },
    ]) {
      const res = await authedHttp({
        method: 'GET',
        url: 'https://www.googleapis.com/calendar/v3/calendars/primary/events',
        query: { syncToken: token ?? '', ...extra },
      });
      expect(res.status).toBe(400);
    }
    fake.requests.length = 0;
    await provider.syncChanges({ calendarId: 'primary', cursor: initial.cursor });
    const syncRequests = fake.requests.filter((req) => req.query['syncToken'] !== undefined);
    expect(syncRequests.length).toBeGreaterThan(0);
    for (const req of syncRequests) {
      expect(req.query['privateExtendedProperty']).toBeUndefined();
      expect(req.query['showDeleted']).toBeUndefined();
    }
  });

  it('P0-07 pagination: reads nextSyncToken only from the last page on full and incremental syncs', async () => {
    const { authedHttp } = inMemoryGoogle();
    const provider = createGoogleCalendarProvider(authedHttp, {
      workspaceHash: 'a'.repeat(64),
      pageSize: 2,
    });
    for (let i = 0; i < 5; i++) {
      await provider.upsertEvent(
        weeklyInput({
          ccInstanceId: `mtg_bulk_${String(i)}`,
          summary: `[CC] Bulk ${String(i)}`,
        }),
      );
    }
    const full = await provider.syncChanges({ calendarId: 'primary', cursor: null });
    expect(full.pages).toBe(3);
    expect(full.events).toHaveLength(5);
    expect(full.cursor.syncToken).toBeDefined();

    await provider.upsertEvent(weeklyInput({ ccInstanceId: 'mtg_bulk_0', ccRev: 2 }));
    await provider.upsertEvent(weeklyInput({ ccInstanceId: 'mtg_bulk_2', ccRev: 2 }));
    await provider.deleteEvent({ calendarId: 'primary', ccInstanceId: 'mtg_bulk_1' });
    const incremental = await provider.syncChanges({ calendarId: 'primary', cursor: full.cursor });
    expect(incremental.pages).toBe(2);
    expect(incremental.events).toHaveLength(3);
    expect(incremental.cursor.syncToken).toBeDefined();
    expect(incremental.cursor.syncToken).not.toBe(full.cursor.syncToken);
  });

  it('P0-07 410 Gone: an expired sync token wipes the cursor and performs a full resync in the same run', async () => {
    const { fake, authedHttp } = inMemoryGoogle();
    const provider = createGoogleCalendarProvider(authedHttp, { workspaceHash: 'a'.repeat(64) });
    const created = await provider.upsertEvent(weeklyInput());
    const initial = await provider.syncChanges({ calendarId: 'primary', cursor: null });

    fake.expireSyncTokens();
    await provider.upsertEvent(
      weeklyInput({ ccRev: 2, summary: '[CC] Weekly CEO review (rescheduled)' }),
    );
    await provider.upsertEvent(weeklyInput({ ccInstanceId: 'mtg_m0050' }));
    await provider.deleteEvent({ calendarId: 'primary', ccInstanceId: 'mtg_m0050' });

    const recovered = await provider.syncChanges({ calendarId: 'primary', cursor: initial.cursor });
    expect(recovered.fullSync).toBe(true);
    const live = recovered.events.filter((event) => !event.deleted);
    expect(live).toHaveLength(1);
    expect(live[0]).toMatchObject({
      eventId: created.eventId,
      ccRev: 2,
      summary: '[CC] Weekly CEO review (rescheduled)',
    });
    expect(
      recovered.events.filter((event) => event.deleted).map((event) => event.ccInstanceId),
    ).toEqual(['mtg_m0050']);
    expect(recovered.cursor.syncToken).toBeDefined();
    expect(recovered.cursor.syncToken).not.toBe(initial.cursor.syncToken);

    const after = await provider.syncChanges({ calendarId: 'primary', cursor: recovered.cursor });
    expect(after.fullSync).toBe(false);
    expect(after.events).toEqual([]);
  });

  it('P0-07 syncToken vs polling: compares request counts and out-of-window deletion detection', async () => {
    const { fake, authedHttp } = inMemoryGoogle();
    const provider = createGoogleCalendarProvider(authedHttp, { workspaceHash: 'a'.repeat(64) });
    for (let i = 0; i < 4; i++) {
      await provider.upsertEvent(weeklyInput({ ccInstanceId: `mtg_cmp_${String(i)}` }));
    }
    const initial = await provider.syncChanges({ calendarId: 'primary', cursor: null });
    fake.requests.length = 0;

    let cursor: ChangesCursor | null = initial.cursor;
    for (let cycle = 0; cycle < 96; cycle++) {
      const result = await provider.syncChanges({ calendarId: 'primary', cursor });
      cursor = result.cursor;
    }
    const syncTokenRequests = fake.requests.length;

    fake.requests.length = 0;
    const knownIds = [...(initial.cursor?.knownCcIds ?? [])];
    let updatedMin = '2026-12-14T00:00:00Z';
    let missedOutOfWindowDelete = false;
    for (let cycle = 0; cycle < 96; cycle++) {
      if (cycle === 1) {
        const victim = knownIds[0];
        if (victim === undefined) throw new Error('missing victim');
        const existing = fake.events.get('primary')?.get(victim);
        if (existing === undefined) throw new Error('missing event');
        fake.seedEvent('primary', {
          ...existing,
          id: victim,
          start: { dateTime: '2027-08-18T15:00:00+05:30', timeZone: 'Asia/Kolkata' },
          end: { dateTime: '2027-08-18T16:00:00+05:30', timeZone: 'Asia/Kolkata' },
        });
        await provider.deleteEvent({ calendarId: 'primary', ccInstanceId: 'mtg_cmp_0' });
      }
      const poll = await provider.pollWindow({
        calendarId: 'primary',
        from: '2026-12-14T00:00:00Z',
        to: '2027-03-14T00:00:00Z',
        updatedMin,
        knownCcIds: knownIds,
      });
      updatedMin = poll.nextUpdatedMin;
      if (cycle === 1 && !poll.deletedEventIds.includes(knownIds[0] ?? '')) {
        missedOutOfWindowDelete = true;
      }
    }
    const pollingRequests = fake.requests.length;

    expect(missedOutOfWindowDelete).toBe(true);
    expect(pollingRequests).toBeGreaterThan(syncTokenRequests);
    expect(syncTokenRequests).toBe(96);
  });

  it('P0-07 recorded fixture: replays create, lookup, stale-update 412, delete and stripped-tombstone sync offline', async () => {
    const fixturePath = fileURLToPath(
      new URL(
        '../../docs/adr/0010-google-calendar-round-trip/fixtures/round-trip.json',
        import.meta.url,
      ),
    );
    const fixture = JSON.parse(readFileSync(fixturePath, 'utf8')) as {
      workspaceHash: string;
      exchanges: {
        name: string;
        request: {
          method: HttpRequest['method'];
          path: string;
          query?: Record<string, string[]>;
          headers?: Record<string, string>;
          body?: unknown;
        };
        response: { status: number; body?: unknown };
      }[];
    };
    const seen: string[] = [];
    let nextIndex = 0;
    const replay: HttpClient = (req) => {
      const exchange = fixture.exchanges[nextIndex];
      if (exchange === undefined) throw new Error('unexpected extra request');
      nextIndex += 1;
      seen.push(exchange.name);
      const url = new URL(req.url);
      for (const [key, value] of Object.entries(req.query ?? {})) {
        for (const one of Array.isArray(value) ? value : [value]) url.searchParams.append(key, one);
      }
      expect(req.method).toBe(exchange.request.method);
      expect(url.pathname).toBe(exchange.request.path);
      for (const [key, values] of Object.entries(exchange.request.query ?? {})) {
        expect(url.searchParams.getAll(key)).toEqual(values);
      }
      for (const [key, value] of Object.entries(exchange.request.headers ?? {})) {
        const sent = Object.entries(req.headers ?? {}).find(
          ([name]) => name.toLowerCase() === key.toLowerCase(),
        );
        expect(sent?.[1]).toBe(value);
      }
      if (exchange.request.body !== undefined) expect(req.json).toEqual(exchange.request.body);
      return Promise.resolve(jsonResponse(exchange.response.status, exchange.response.body));
    };

    const provider = createGoogleCalendarProvider(replay, { workspaceHash: fixture.workspaceHash });
    const input = weeklyInput({ ccWorkspaceHash: fixture.workspaceHash });
    const created = await provider.upsertEvent(input);
    expect(created).toEqual({
      eventId: 'synthetic-evt-0042',
      etag: '"synthetic-etag-1"',
      status: 'created',
    });

    const found = await provider.listEvents({
      calendarId: 'primary',
      from: '2026-12-01T00:00:00Z',
      to: '2027-01-01T00:00:00Z',
      ccOwnedOnly: true,
    });
    expect(found).toHaveLength(1);
    expect(found[0]?.ccInstanceId).toBe('mtg_m0042');

    await expect(
      provider.upsertEvent({ ...input, ccRev: 2, ifMatch: '"synthetic-etag-2"' }),
    ).rejects.toMatchObject({ code: 'E_PRECONDITION', status: 412 });

    const deleted = await provider.deleteEvent({
      calendarId: 'primary',
      ccInstanceId: 'mtg_m0042',
      ifMatch: '"synthetic-etag-2"',
    });
    expect(deleted).toEqual({ status: 'deleted' });

    const sync = await provider.syncChanges({
      calendarId: 'primary',
      cursor: { v: 1, syncToken: 'synthetic-sync-0042b', knownCcIds: ['synthetic-evt-0042'] },
    });
    expect(sync.events).toHaveLength(1);
    expect(sync.events[0]).toMatchObject({
      eventId: 'synthetic-evt-0042',
      deleted: true,
      ccInstanceId: 'mtg_m0042',
    });
    expect(seen).toEqual(fixture.exchanges.map((exchange) => exchange.name));
  });

  it('P0-07 OAuth loopback + PKCE S256: real 127.0.0.1 redirect exchanges code, refreshes token and injects auth without exposing it to the connector', async () => {
    const { fake, url } = await loopbackGoogle();
    const http = fetchClient(fake);

    const state = randomBytes(32).toString('base64url');
    const pkce = createPkcePair((size) => randomBytes(size));
    const listener = await startLoopbackListener({ expectedState: state });
    expect(listener.redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);

    const authUrl = buildAuthorizationUrl({
      clientId: CLIENT.clientId,
      redirectUri: listener.redirectUri,
      scopes: [SCOPES.events, SCOPES.readOnly],
      state,
      codeChallenge: pkce.codeChallenge,
    });
    const parsedAuth = new URL(authUrl);
    expect(parsedAuth.searchParams.get('access_type')).toBe('offline');
    expect(parsedAuth.searchParams.get('prompt')).toBe('consent');
    expect(parsedAuth.searchParams.get('code_challenge_method')).toBe('S256');
    expect(parsedAuth.searchParams.get('code_challenge')).toBe(pkce.codeChallenge);

    const consent = await fetch(`${url}${parsedAuth.pathname}${parsedAuth.search}`, {
      redirect: 'manual',
    });
    expect(consent.status).toBe(302);
    const redirectTo = consent.headers.get('location');
    expect(redirectTo).toBeDefined();
    const browserRedirect = await fetch(redirectTo ?? '');
    expect(browserRedirect.status).toBe(200);
    expect(await browserRedirect.text()).toContain('close this tab');

    const { code, redirectUri } = await listener.code;
    expect(redirectUri).toBe(listener.redirectUri);
    await expect(fetch(`${listener.redirectUri}?code=replay&state=${state}`)).rejects.toThrow();

    const tokens = await exchangeAuthorizationCode(http, {
      client: CLIENT,
      code,
      codeVerifier: pkce.codeVerifier,
      redirectUri,
      requiredScopes: [SCOPES.events],
    });
    expect(tokens.grantedScopes).toContain(SCOPES.events);

    fake.advanceClock(3_601_000);
    const refreshed = await refreshAccessToken(http, {
      client: CLIENT,
      refreshToken: tokens.refreshToken,
      requiredScopes: [SCOPES.events],
    });
    expect(refreshed.accessToken).not.toBe(tokens.accessToken);
    expect(refreshed.refreshToken).toBe(tokens.refreshToken);

    const hostScopedHttp: HttpClient = (req) =>
      http({
        ...req,
        headers: { ...req.headers, authorization: `Bearer ${refreshed.accessToken}` },
      });
    const provider = createGoogleCalendarProvider(hostScopedHttp, {
      workspaceHash: 'a'.repeat(64),
    });
    const created = await provider.upsertEvent(weeklyInput());
    expect(created.status).toBe('created');

    const sync = await provider.syncChanges({ calendarId: 'primary', cursor: null });
    expect(sync.events.map((event) => event.eventId)).toEqual([created.eventId]);
    expect(JSON.stringify(fake.requests)).not.toContain(tokens.accessToken);
    expect(JSON.stringify(fake.requests)).not.toContain(refreshed.accessToken);
  });

  it('P0-07 OAuth loopback hardening: rejects DNS-rebinding Host, wrong path and wrong state without consuming the pending sign-in', async () => {
    const state = randomBytes(32).toString('base64url');
    const listener = await startLoopbackListener({ expectedState: state, timeoutMs: 5_000 });
    try {
      const rebinding = await new Promise<number>((resolve, reject) => {
        const req = httpRequest(
          {
            host: '127.0.0.1',
            port: listener.port,
            path: `/callback?code=x&state=${state}`,
            headers: { Host: 'attacker.example' },
          },
          (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode ?? 0));
          },
        );
        req.on('error', reject);
        req.end();
      });
      expect(rebinding).toBe(403);

      const wrongPath = await fetch(
        `http://127.0.0.1:${String(listener.port)}/other?code=x&state=${state}`,
      );
      expect(wrongPath.status).toBe(404);

      const wrongState = await fetch(`${listener.redirectUri}?code=x&state=wrong`);
      expect(wrongState.status).toBe(400);

      const valid = await fetch(`${listener.redirectUri}?code=good-code&state=${state}`);
      expect(valid.status).toBe(200);
      await expect(listener.code).resolves.toMatchObject({ code: 'good-code' });
    } finally {
      await listener.close();
    }
  });

  it('P0-07 OAuth denial, PKCE mismatch, code replay and expired refresh token map to explicit errors', async () => {
    const { fake, url } = await loopbackGoogle();
    const http = fetchClient(fake);

    const deniedFake = new FakeGoogle({ clientId: CLIENT.clientId, denyAuthorization: true });
    const deniedState = randomBytes(32).toString('base64url');
    const deniedListener = await startLoopbackListener({ expectedState: deniedState });
    const deniedPkce = createPkcePair((size) => randomBytes(size));
    const deniedUrl = buildAuthorizationUrl({
      clientId: CLIENT.clientId,
      redirectUri: deniedListener.redirectUri,
      scopes: [SCOPES.events],
      state: deniedState,
      codeChallenge: deniedPkce.codeChallenge,
    });
    const deniedConsent = await deniedFake.handle({ method: 'GET', url: deniedUrl });
    expect(deniedConsent.status).toBe(302);
    const deniedRedirect = new URL(deniedConsent.headers['location'] ?? '');
    const deniedAssertion = expect(deniedListener.code).rejects.toBeInstanceOf(OAuthDeniedError);
    await fetch(
      `http://127.0.0.1:${String(deniedListener.port)}${deniedRedirect.pathname}${deniedRedirect.search}`,
    );
    await deniedAssertion;

    const state = randomBytes(32).toString('base64url');
    const listener = await startLoopbackListener({ expectedState: state });
    const pkce = createPkcePair((size) => randomBytes(size));
    const authUrl = buildAuthorizationUrl({
      clientId: CLIENT.clientId,
      redirectUri: listener.redirectUri,
      scopes: [SCOPES.events],
      state,
      codeChallenge: pkce.codeChallenge,
    });
    const consent = await fetch(`${url}${new URL(authUrl).pathname}${new URL(authUrl).search}`, {
      redirect: 'manual',
    });
    const redirect = await fetch(consent.headers.get('location') ?? '');
    expect(redirect.status).toBe(200);
    const { code, redirectUri } = await listener.code;

    await expect(
      exchangeAuthorizationCode(http, {
        client: CLIENT,
        code,
        codeVerifier: randomBytes(32).toString('base64url'),
        redirectUri,
        requiredScopes: [SCOPES.events],
      }),
    ).rejects.toMatchObject({ code: 'E_FORBIDDEN' });

    const tokens = await exchangeAuthorizationCode(http, {
      client: CLIENT,
      code,
      codeVerifier: pkce.codeVerifier,
      redirectUri,
      requiredScopes: [SCOPES.events],
    });
    await expect(
      exchangeAuthorizationCode(http, {
        client: CLIENT,
        code,
        codeVerifier: pkce.codeVerifier,
        redirectUri,
        requiredScopes: [SCOPES.events],
      }),
    ).rejects.toMatchObject({ code: 'E_FORBIDDEN' });

    fake.expireRefreshTokens();
    await expect(
      refreshAccessToken(http, {
        client: CLIENT,
        refreshToken: tokens.refreshToken,
        requiredScopes: [SCOPES.events],
      }),
    ).rejects.toMatchObject({ code: 'E_AUTH_EXPIRED' });
  });

  it('P0-07 OAuth scopes: calendarList.list and calendars.insert need scopes beyond calendar.events, and missing required scope fails closed', async () => {
    const eventsOnly = inMemoryGoogle({ grantedScopes: [SCOPES.events] });
    const provider = createGoogleCalendarProvider(eventsOnly.authedHttp, {
      workspaceHash: 'a'.repeat(64),
    });
    await expect(provider.listCalendars()).rejects.toMatchObject({ code: 'E_FORBIDDEN' });

    const createCal = await eventsOnly.authedHttp({
      method: 'POST',
      url: 'https://www.googleapis.com/calendar/v3/calendars',
      json: { summary: 'Command Center', timeZone: 'Asia/Kolkata' },
    });
    expect(createCal.status).toBe(403);

    const withList = inMemoryGoogle({
      grantedScopes: [SCOPES.events, SCOPES.readOnly, SCOPES.calendars],
    });
    const fullProvider = createGoogleCalendarProvider(withList.authedHttp, {
      workspaceHash: 'a'.repeat(64),
    });
    expect((await fullProvider.listCalendars()).map((cal) => cal.id)).toContain('primary');
    const createdCal = await withList.authedHttp({
      method: 'POST',
      url: 'https://www.googleapis.com/calendar/v3/calendars',
      json: { summary: 'Command Center', timeZone: 'Asia/Kolkata' },
    });
    expect(createdCal.status).toBe(200);

    const partial = await loopbackGoogle({ grantedScopes: [SCOPES.readOnly] });
    const state = randomBytes(32).toString('base64url');
    const listener = await startLoopbackListener({ expectedState: state });
    const pkce = createPkcePair((size) => randomBytes(size));
    const authUrl = buildAuthorizationUrl({
      clientId: CLIENT.clientId,
      redirectUri: listener.redirectUri,
      scopes: [SCOPES.events, SCOPES.readOnly],
      state,
      codeChallenge: pkce.codeChallenge,
    });
    const consent = await fetch(
      `${partial.url}${new URL(authUrl).pathname}${new URL(authUrl).search}`,
      {
        redirect: 'manual',
      },
    );
    await fetch(consent.headers.get('location') ?? '');
    const { code, redirectUri } = await listener.code;
    await expect(
      exchangeAuthorizationCode(partial.http, {
        client: CLIENT,
        code,
        codeVerifier: pkce.codeVerifier,
        redirectUri,
        requiredScopes: [SCOPES.events],
      }),
    ).rejects.toMatchObject({ code: 'E_FORBIDDEN' });
  });
});
