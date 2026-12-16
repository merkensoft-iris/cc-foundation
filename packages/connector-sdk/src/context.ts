/**
 * The connector runtime API of 05 §6: what a connector module sees at run time. These types
 * compile into the connector; the host hands the real implementations over the run protocol,
 * so nothing here does I/O of its own.
 *
 * `GuardedPage` stays opaque on purpose: the Playwright `Page` the browser sandbox wraps
 * (04 §5.5 guards G1-G8) arrives with the browser handle in P4; API connectors never see it.
 */

export interface RunDescriptor {
  readonly id: string;
  readonly connectorId: string;
  readonly version: string;
  readonly bindingId: string;
  readonly action?: string;
  readonly sync?: string;
  readonly idempotencyKey?: string;
  /** When the host stops the run (limits.timeoutSeconds). */
  readonly deadline: string;
}

export interface HttpRequest {
  readonly method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  readonly url: string;
  readonly headers?: Record<string, string>;
  readonly query?: Record<string, string>;
  readonly json?: unknown;
  readonly body?: string;
  readonly timeoutMs?: number;
}

export interface HttpResponse {
  readonly status: number;
  readonly headers: Record<string, string>;
  json(): Promise<unknown>;
  text(): Promise<string>;
}

/**
 * The only network a connector gets (05 §6 rule 1): HTTPS hosts of
 * `permissions.network.hosts` (exact or `*.example.com`), with the binding's auth injected
 * by the host. Connector code cannot read the injected value.
 */
export interface ScopedHttp {
  request(req: HttpRequest): Promise<HttpResponse>;
}

/** A Playwright `Page` wrapped so credential-field input, storage export and off-origin navigation throw (04 §5.5). */
export type GuardedPage = unknown;

export interface BrowserHandle {
  /** A page in the bound session's context, guards applied. */
  page(): Promise<GuardedPage>;
  /** Parsed response body of a matching request; no headers. */
  waitForJson(urlPattern: string, timeoutMs?: number): Promise<unknown>;
}

/** One record a run emits; the host validates it against the record schema before storing. */
export interface ConnectorRecord {
  /** "social.post@1", one of the manifest's `records`. */
  readonly type: string;
  /** Stable ID in the service. */
  readonly externalId: string;
  readonly occurredAt: string;
  readonly data: unknown;
}

export type NeedsUserReason =
  'signed_out' | 'challenge' | 'two_factor' | 'consent_screen' | 'unexpected_page' | 'auth_expired';

/** What one run of one binding receives (05 §6). */
export interface ConnectorContext {
  readonly run: RunDescriptor;
  /** Validated against the manifest's settingsSchema. */
  readonly settings: Readonly<Record<string, unknown>>;
  /** API connectors only. */
  readonly http: ScopedHttp;
  /** Browser connectors only. */
  readonly browser?: BrowserHandle;
  /** One binding's cursor and scratch space; 64 KB per binding, enforced by the host. */
  readonly state: {
    get(key: string): Promise<string | null>;
    set(key: string, value: string): Promise<void>;
  };
  emit(record: ConnectorRecord): void;
  log(
    level: 'debug' | 'info' | 'warn' | 'error',
    msg: string,
    fields?: Record<string, string | number | boolean>,
  ): void;
  /** Stops the run and hands the binding to the user; never returns. */
  needsUser(reason: NeedsUserReason, detail: string): never;
  readonly signal: AbortSignal;
  /** Injectable clock, for deterministic tests (05 §13 item 4). */
  readonly clock: { now(): string };
}

export type ActionHandler = (ctx: ConnectorContext, input: unknown) => Promise<unknown>;
export type SyncHandler = (
  ctx: ConnectorContext,
  cursor: string | null,
) => Promise<{ nextCursor: string | null }>;

/** What `src/index.ts` of a connector package exports (05 §6). */
export interface ConnectorModule {
  readonly actions: Record<string, ActionHandler>;
  readonly syncs?: Record<string, SyncHandler>;
  /** Browser connectors only: read-only DOM checks. */
  readonly probeSignedIn?: (page: GuardedPage) => Promise<boolean>;
  readonly healthCheck: (ctx: ConnectorContext) => Promise<{ ok: boolean; detail: string }>;
}
