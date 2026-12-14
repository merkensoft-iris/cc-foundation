import {
  ProviderError,
  type CalendarEvent,
  type CalendarEventInput,
  type HttpClient,
} from './types.ts';

export const CC_PRIVATE_KEYS = {
  ws: 'cc_ws',
  series: 'cc_series',
  instance: 'cc_instance',
  rev: 'cc_rev',
} as const;

export const GOOGLE_LIMITS = {
  maxPropertyKeyChars: 44,
  maxPropertyValueChars: 1024,
  maxProperties: 300,
  maxPropertiesBytes: 32_768,
  maxReminders: 5,
  maxReminderMinutes: 40_320,
  defaultPageSize: 250,
} as const;

export interface GoogleEventResource {
  kind?: string;
  id?: string;
  iCalUID?: string;
  etag?: string;
  status?: 'confirmed' | 'tentative' | 'cancelled';
  summary?: string;
  description?: string;
  colorId?: string;
  created?: string;
  updated?: string;
  start?: { dateTime?: string; date?: string; timeZone?: string };
  end?: { dateTime?: string; date?: string; timeZone?: string };
  transparency?: 'opaque' | 'transparent';
  reminders?: { useDefault: boolean; overrides?: { method: string; minutes: number }[] };
  extendedProperties?: { private?: Record<string, string>; shared?: Record<string, string> };
}

interface EventsListResponse {
  kind: 'calendar#events';
  items: GoogleEventResource[];
  nextPageToken?: string;
  nextSyncToken?: string;
}

export interface ChangesCursor {
  v: 1;
  syncToken?: string;
  knownCcIds: string[];
}

export interface SyncResult {
  cursor: ChangesCursor;
  events: CalendarEvent[];
  fullSync: boolean;
  pages: number;
}

export interface PollResult {
  events: CalendarEvent[];
  deletedEventIds: string[];
  nextUpdatedMin: string;
  pages: number;
}

export interface GoogleCalendarProviderOptions {
  workspaceHash: string;
  baseUrl?: string;
  pageSize?: number;
  /**
   * Binding-scoped eventId -> ccInstanceId map (backed by ctx.state in P2-07, capped well
   * below its 64 kB budget). Google guarantees only `id` on a deleted event, so an event
   * created and deleted between two syncs has a tombstone that carries no cc_ws marker.
   */
  ownedEventIds?: Map<string, string>;
}

export const WORKSPACE_HASH_PATTERN = /^[0-9a-f]{64}$/;

export function assertValidWorkspaceHash(workspaceHash: string): void {
  if (!WORKSPACE_HASH_PATTERN.test(workspaceHash)) {
    throw new ProviderError(
      'E_INVARIANT',
      'cc_ws must be the 64-character lowercase hex SHA-256 of the workspace ID, never the raw ID',
    );
  }
}

function validateMarker(marker: Record<string, string>): void {
  const entries = Object.entries(marker);
  if (entries.length > GOOGLE_LIMITS.maxProperties) {
    throw new ProviderError('E_INVARIANT', 'too many extended properties');
  }
  let bytes = 0;
  for (const [key, value] of entries) {
    if (key.length === 0 || key.length > GOOGLE_LIMITS.maxPropertyKeyChars) {
      throw new ProviderError('E_INVARIANT', `extended property key out of range: ${key}`);
    }
    if (value.length > GOOGLE_LIMITS.maxPropertyValueChars) {
      throw new ProviderError('E_INVARIANT', `extended property value too long for key: ${key}`);
    }
    bytes += Buffer.byteLength(key, 'utf8') + Buffer.byteLength(value, 'utf8');
  }
  if (bytes > GOOGLE_LIMITS.maxPropertiesBytes) {
    throw new ProviderError('E_INVARIANT', 'extended properties exceed 32 kB');
  }
}

function assertSafeFilterValue(value: string): void {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new ProviderError(
      'E_INVARIANT',
      'extended-property filter values must not contain "=", whitespace or URL-reserved characters',
    );
  }
}

function mapHttpError(status: number, body: unknown): ProviderError {
  const reason =
    typeof body === 'object' && body !== null && 'error' in body
      ? JSON.stringify((body as { error: unknown }).error)
      : '';
  if (status === 410) return new ProviderError('E_SYNC_TOKEN_EXPIRED', '410 Gone', status);
  if (status === 412) return new ProviderError('E_PRECONDITION', '412 Precondition Failed', status);
  if (status === 401) return new ProviderError('E_AUTH_EXPIRED', '401 Unauthorized', status);
  if (status === 403) {
    if (reason.includes('invalidGrant') || reason.includes('authError')) {
      return new ProviderError('E_AUTH_EXPIRED', '403 authError', status);
    }
    if (reason.includes('rateLimit') || reason.includes('userRateLimit')) {
      return new ProviderError('E_RATE_LIMITED', '403 rate limit', status);
    }
    return new ProviderError('E_FORBIDDEN', '403 Forbidden', status);
  }
  if (status === 404) return new ProviderError('E_NOT_FOUND', '404 Not Found', status);
  if (status === 429) return new ProviderError('E_RATE_LIMITED', '429 Too Many Requests', status);
  return new ProviderError('E_UPSTREAM', `Google Calendar HTTP ${status}`, status);
}

export function toCalendarEvent(
  calendarId: string,
  resource: GoogleEventResource & { id: string },
  knownCcInstanceId?: string,
): CalendarEvent {
  const priv = resource.extendedProperties?.private;
  const deleted = resource.status === 'cancelled';
  const event: CalendarEvent = {
    calendarId,
    eventId: resource.id,
    etag: resource.etag ?? '',
    start: {
      dateTime: resource.start?.dateTime ?? resource.start?.date ?? '',
      timeZone: resource.start?.timeZone ?? 'UTC',
    },
    end: {
      dateTime: resource.end?.dateTime ?? resource.end?.date ?? '',
      timeZone: resource.end?.timeZone ?? 'UTC',
    },
    summary: resource.summary ?? '',
    deleted,
    updatedAt: resource.updated ?? '',
  };
  const instanceId = priv?.[CC_PRIVATE_KEYS.instance];
  const ws = priv?.[CC_PRIVATE_KEYS.ws];
  const seriesId = priv?.[CC_PRIVATE_KEYS.series];
  const revText = priv?.[CC_PRIVATE_KEYS.rev];
  if (instanceId !== undefined) {
    event.ccInstanceId = instanceId;
  } else if (deleted && knownCcInstanceId !== undefined) {
    event.ccInstanceId = knownCcInstanceId;
  }
  if (ws !== undefined) {
    event.ccWorkspaceHash = ws;
  }
  if (seriesId !== undefined) {
    event.ccSeriesId = seriesId;
  }
  if (revText !== undefined) {
    const rev = Number(revText);
    if (Number.isInteger(rev) && rev >= 0) event.ccRev = rev;
  }
  return event;
}

function sameWriteContent(existing: GoogleEventResource, desired: GoogleEventResource): boolean {
  const a = existing.extendedProperties?.private ?? {};
  const b = desired.extendedProperties?.private ?? {};
  return (
    (existing.summary ?? '') === (desired.summary ?? '') &&
    (existing.description ?? '') === (desired.description ?? '') &&
    existing.start?.dateTime === desired.start?.dateTime &&
    existing.end?.dateTime === desired.end?.dateTime &&
    (existing.transparency ?? 'opaque') === (desired.transparency ?? 'opaque') &&
    JSON.stringify(existing.reminders?.overrides ?? []) ===
      JSON.stringify(desired.reminders?.overrides ?? []) &&
    a[CC_PRIVATE_KEYS.ws] === b[CC_PRIVATE_KEYS.ws] &&
    a[CC_PRIVATE_KEYS.series] === b[CC_PRIVATE_KEYS.series] &&
    a[CC_PRIVATE_KEYS.instance] === b[CC_PRIVATE_KEYS.instance] &&
    a[CC_PRIVATE_KEYS.rev] === b[CC_PRIVATE_KEYS.rev]
  );
}

export function createGoogleCalendarProvider(
  http: HttpClient,
  options: GoogleCalendarProviderOptions,
) {
  const { workspaceHash } = options;
  assertValidWorkspaceHash(workspaceHash);
  const baseUrl = options.baseUrl ?? 'https://www.googleapis.com';
  const pageSize = options.pageSize ?? GOOGLE_LIMITS.defaultPageSize;
  const ownedEventIds = options.ownedEventIds ?? new Map<string, string>();

  async function request(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    path: string,
    query?: Record<string, string | string[]>,
    json?: unknown,
    headers?: Record<string, string>,
  ): Promise<{ status: number; body: unknown }> {
    const res = await http({
      method,
      url: `${baseUrl}${path}`,
      ...(query === undefined ? {} : { query }),
      ...(json === undefined ? {} : { json }),
      ...(headers === undefined ? {} : { headers }),
    });
    const text = await res.text();
    let body: unknown;
    try {
      body = text === '' ? undefined : JSON.parse(text);
    } catch {
      body = text;
    }
    if (res.status >= 400) throw mapHttpError(res.status, body);
    return { status: res.status, body };
  }

  async function listAllPages(
    calendarId: string,
    query: Record<string, string | string[]>,
  ): Promise<{ items: GoogleEventResource[]; nextSyncToken: string; pages: number }> {
    const items: GoogleEventResource[] = [];
    let pageToken: string | undefined;
    let pages = 0;
    for (;;) {
      const merged: Record<string, string | string[]> = { ...query, maxResults: String(pageSize) };
      if (pageToken !== undefined) merged['pageToken'] = pageToken;
      const { body } = await request(
        'GET',
        `/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`,
        merged,
      );
      const page = body as EventsListResponse;
      pages += 1;
      items.push(...(page.items ?? []));
      if (page.nextPageToken !== undefined) {
        pageToken = page.nextPageToken;
        continue;
      }
      if (page.nextSyncToken === undefined) {
        throw new ProviderError('E_UPSTREAM', 'last events.list page omitted nextSyncToken');
      }
      return { items, nextSyncToken: page.nextSyncToken, pages };
    }
  }

  async function findOwnedEvent(
    calendarId: string,
    ccInstanceId: string,
  ): Promise<GoogleEventResource | undefined> {
    assertSafeFilterValue(ccInstanceId);
    const { items } = await listAllPages(calendarId, {
      privateExtendedProperty: `${CC_PRIVATE_KEYS.instance}=${ccInstanceId}`,
      showDeleted: 'false',
    });
    return items.find(
      (item) =>
        item.status !== 'cancelled' &&
        item.extendedProperties?.private?.[CC_PRIVATE_KEYS.ws] === workspaceHash &&
        item.extendedProperties?.private?.[CC_PRIVATE_KEYS.instance] === ccInstanceId,
    );
  }

  function buildResource(
    input: CalendarEventInput,
    preservedPrivate: Record<string, string>,
  ): GoogleEventResource {
    if (input.ccWorkspaceHash !== workspaceHash) {
      throw new ProviderError('E_FORBIDDEN', 'refusing to write an event for another workspace');
    }
    assertSafeFilterValue(input.ccInstanceId);
    assertSafeFilterValue(input.ccSeriesId);
    if (!Number.isInteger(input.ccRev) || input.ccRev < 0) {
      throw new ProviderError('E_INVARIANT', 'ccRev must be a non-negative integer');
    }
    if (input.reminderMinutes.length > GOOGLE_LIMITS.maxReminders) {
      throw new ProviderError('E_INVARIANT', 'Google Calendar allows at most 5 reminder overrides');
    }
    for (const minutes of input.reminderMinutes) {
      if (!Number.isInteger(minutes) || minutes < 0 || minutes > GOOGLE_LIMITS.maxReminderMinutes) {
        throw new ProviderError('E_INVARIANT', 'reminder minutes must be an integer in 0..40320');
      }
    }
    const marker: Record<string, string> = {
      ...preservedPrivate,
      [CC_PRIVATE_KEYS.ws]: input.ccWorkspaceHash,
      [CC_PRIVATE_KEYS.series]: input.ccSeriesId,
      [CC_PRIVATE_KEYS.instance]: input.ccInstanceId,
      [CC_PRIVATE_KEYS.rev]: String(input.ccRev),
    };
    validateMarker(marker);
    const resource: GoogleEventResource = {
      summary: input.summary,
      description: input.description,
      start: { dateTime: input.start.dateTime, timeZone: input.start.timeZone },
      end: { dateTime: input.end.dateTime, timeZone: input.end.timeZone },
      transparency: input.busy ? 'opaque' : 'transparent',
      reminders: {
        useDefault: false,
        overrides: input.reminderMinutes.map((minutes) => ({ method: 'popup', minutes })),
      },
      extendedProperties: { private: marker },
    };
    if (input.colour !== undefined) resource.colorId = input.colour;
    return resource;
  }

  return {
    async listCalendars(): Promise<
      { id: string; name: string; writable: boolean; timeZone?: string }[]
    > {
      const out: { id: string; name: string; writable: boolean; timeZone?: string }[] = [];
      let pageToken: string | undefined;
      for (;;) {
        const query: Record<string, string> = { maxResults: '250' };
        if (pageToken !== undefined) query['pageToken'] = pageToken;
        const { body } = await request('GET', '/calendar/v3/users/me/calendarList', query);
        const page = body as {
          items?: {
            id: string;
            summary?: string;
            accessRole?: string;
            timeZone?: string;
            deleted?: boolean;
          }[];
          nextPageToken?: string;
        };
        for (const item of page.items ?? []) {
          if (item.deleted === true) continue;
          const entry: { id: string; name: string; writable: boolean; timeZone?: string } = {
            id: item.id,
            name: item.summary ?? item.id,
            writable: item.accessRole === 'owner' || item.accessRole === 'writer',
          };
          if (item.timeZone !== undefined) entry.timeZone = item.timeZone;
          out.push(entry);
        }
        if (page.nextPageToken === undefined) return out;
        pageToken = page.nextPageToken;
      }
    },

    async upsertEvent(
      input: CalendarEventInput,
    ): Promise<{ eventId: string; etag: string; status: 'created' | 'updated' | 'no-op' }> {
      const existing = await findOwnedEvent(input.calendarId, input.ccInstanceId);
      const resource = buildResource(input, existing?.extendedProperties?.private ?? {});
      if (existing === undefined) {
        const { body } = await request(
          'POST',
          `/calendar/v3/calendars/${encodeURIComponent(input.calendarId)}/events`,
          { sendUpdates: 'none' },
          resource,
        );
        const created = body as GoogleEventResource;
        if (created.id === undefined) {
          throw new ProviderError('E_UPSTREAM', 'events.insert response omitted id');
        }
        ownedEventIds.set(created.id, input.ccInstanceId);
        return { eventId: created.id, etag: created.etag ?? '', status: 'created' };
      }
      if (existing.id === undefined) {
        throw new ProviderError('E_UPSTREAM', 'stored event omitted id');
      }
      if (input.ifMatch !== undefined && input.ifMatch !== existing.etag) {
        throw new ProviderError('E_PRECONDITION', 'local ifMatch does not match server etag', 412);
      }
      if (sameWriteContent(existing, resource)) {
        return { eventId: existing.id, etag: existing.etag ?? '', status: 'no-op' };
      }
      const { body } = await request(
        'PUT',
        `/calendar/v3/calendars/${encodeURIComponent(input.calendarId)}/events/${encodeURIComponent(existing.id)}`,
        { sendUpdates: 'none' },
        resource,
        existing.etag === undefined ? {} : { 'If-Match': existing.etag },
      );
      const updated = body as GoogleEventResource;
      if (updated.id === undefined) {
        throw new ProviderError('E_UPSTREAM', 'events.update response omitted id');
      }
      ownedEventIds.set(updated.id, input.ccInstanceId);
      return { eventId: updated.id, etag: updated.etag ?? '', status: 'updated' };
    },

    async deleteEvent(input: {
      calendarId: string;
      ccInstanceId: string;
      ifMatch?: string;
    }): Promise<{ status: 'deleted' | 'no-op' }> {
      const existing = await findOwnedEvent(input.calendarId, input.ccInstanceId);
      if (existing === undefined) return { status: 'no-op' };
      if (existing.id === undefined) {
        throw new ProviderError('E_UPSTREAM', 'stored event omitted id');
      }
      if (input.ifMatch !== undefined && input.ifMatch !== existing.etag) {
        throw new ProviderError('E_PRECONDITION', 'local ifMatch does not match server etag', 412);
      }
      await request(
        'DELETE',
        `/calendar/v3/calendars/${encodeURIComponent(input.calendarId)}/events/${encodeURIComponent(existing.id)}`,
        { sendUpdates: 'none' },
        undefined,
        existing.etag === undefined ? {} : { 'If-Match': existing.etag },
      );
      return { status: 'deleted' };
    },

    async listEvents(input: {
      calendarId: string;
      from: string;
      to: string;
      ccOwnedOnly: boolean;
    }): Promise<CalendarEvent[]> {
      const query: Record<string, string | string[]> = {
        timeMin: input.from,
        timeMax: input.to,
        showDeleted: 'false',
      };
      if (input.ccOwnedOnly) {
        query['privateExtendedProperty'] = `${CC_PRIVATE_KEYS.ws}=${workspaceHash}`;
      }
      const { items } = await listAllPages(input.calendarId, query);
      return items
        .filter(
          (item): item is GoogleEventResource & { id: string } =>
            item.id !== undefined &&
            (!input.ccOwnedOnly ||
              item.extendedProperties?.private?.[CC_PRIVATE_KEYS.ws] === workspaceHash),
        )
        .map((item) => toCalendarEvent(input.calendarId, item));
    },

    async syncChanges(input: {
      calendarId: string;
      cursor: ChangesCursor | null;
    }): Promise<SyncResult> {
      const known = new Map<string, string | undefined>(ownedEventIds);
      for (const id of input.cursor?.knownCcIds ?? []) {
        if (!known.has(id)) known.set(id, undefined);
      }

      if (input.cursor?.syncToken !== undefined) {
        try {
          const { items, nextSyncToken, pages } = await listAllPages(input.calendarId, {
            syncToken: input.cursor.syncToken,
          });
          const events: CalendarEvent[] = [];
          for (const item of items) {
            if (item.id === undefined) continue;
            if (item.status === 'cancelled') {
              const priv = item.extendedProperties?.private;
              let instanceId = priv?.[CC_PRIVATE_KEYS.instance] ?? known.get(item.id);
              let owned = priv?.[CC_PRIVATE_KEYS.ws] === workspaceHash || known.has(item.id);
              if (!owned && priv === undefined) {
                const fetched = await request(
                  'GET',
                  `/calendar/v3/calendars/${encodeURIComponent(input.calendarId)}/events/${encodeURIComponent(item.id)}`,
                ).catch((error: unknown) => {
                  if (error instanceof ProviderError && error.code === 'E_NOT_FOUND')
                    return undefined;
                  throw error;
                });
                const details = fetched?.body as GoogleEventResource | undefined;
                if (details?.extendedProperties?.private?.[CC_PRIVATE_KEYS.ws] === workspaceHash) {
                  owned = true;
                  instanceId = details.extendedProperties.private[CC_PRIVATE_KEYS.instance];
                }
              }
              if (owned) {
                events.push(
                  toCalendarEvent(
                    input.calendarId,
                    { ...item, id: item.id },
                    instanceId ?? undefined,
                  ),
                );
                known.delete(item.id);
                ownedEventIds.delete(item.id);
              }
              continue;
            }
            if (item.extendedProperties?.private?.[CC_PRIVATE_KEYS.ws] === workspaceHash) {
              const instanceId = item.extendedProperties.private[CC_PRIVATE_KEYS.instance];
              known.set(item.id, instanceId);
              if (instanceId !== undefined) ownedEventIds.set(item.id, instanceId);
              events.push(toCalendarEvent(input.calendarId, { ...item, id: item.id }));
            }
          }
          return {
            events,
            fullSync: false,
            pages,
            cursor: { v: 1, syncToken: nextSyncToken, knownCcIds: [...known.keys()] },
          };
        } catch (error) {
          if (!(error instanceof ProviderError) || error.code !== 'E_SYNC_TOKEN_EXPIRED')
            throw error;
          known.clear();
        }
      }

      const { items, nextSyncToken, pages } = await listAllPages(input.calendarId, {
        privateExtendedProperty: `${CC_PRIVATE_KEYS.ws}=${workspaceHash}`,
        showDeleted: 'true',
      });
      const events: CalendarEvent[] = [];
      const nextKnown = new Map<string, string | undefined>();
      for (const item of items) {
        if (item.id === undefined) continue;
        const priv = item.extendedProperties?.private;
        if (item.status === 'cancelled') {
          if (priv?.[CC_PRIVATE_KEYS.ws] === workspaceHash) {
            events.push(toCalendarEvent(input.calendarId, { ...item, id: item.id }));
          }
          continue;
        }
        if (priv?.[CC_PRIVATE_KEYS.ws] !== workspaceHash) continue;
        const instanceId = priv[CC_PRIVATE_KEYS.instance];
        nextKnown.set(item.id, instanceId);
        if (instanceId !== undefined) ownedEventIds.set(item.id, instanceId);
        events.push(toCalendarEvent(input.calendarId, { ...item, id: item.id }));
      }
      return {
        events,
        fullSync: true,
        pages,
        cursor: { v: 1, syncToken: nextSyncToken, knownCcIds: [...nextKnown.keys()] },
      };
    },

    async pollWindow(input: {
      calendarId: string;
      from: string;
      to: string;
      updatedMin: string;
      knownCcIds: readonly string[];
    }): Promise<PollResult> {
      const { items, pages } = await listAllPages(input.calendarId, {
        privateExtendedProperty: `${CC_PRIVATE_KEYS.ws}=${workspaceHash}`,
        timeMin: input.from,
        timeMax: input.to,
        updatedMin: input.updatedMin,
        showDeleted: 'true',
      });
      const events: CalendarEvent[] = [];
      const deletedEventIds: string[] = [];
      let maxUpdated = input.updatedMin;
      for (const item of items) {
        if (item.updated !== undefined && item.updated > maxUpdated) maxUpdated = item.updated;
        if (item.id === undefined) continue;
        if (item.status === 'cancelled') {
          deletedEventIds.push(item.id);
          continue;
        }
        events.push(toCalendarEvent(input.calendarId, { ...item, id: item.id }));
      }
      return { events, deletedEventIds, nextUpdatedMin: maxUpdated, pages };
    },
  };
}

export type GoogleCalendarProvider = ReturnType<typeof createGoogleCalendarProvider>;
