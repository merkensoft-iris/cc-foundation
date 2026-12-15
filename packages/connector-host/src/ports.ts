/**
 * The ports the Connector Host works through. The host owns no storage of its own (D5: only
 * @cc/core reaches @cc/store); the core service wires these to the workspace store and the
 * domain, and tests wire fakes. Everything is async so a port may cross a process boundary.
 */
import type { NeedsUserReason } from '@cc/connector-sdk';

/** The binding health states of 05 §9. */
export type BindingHealth =
  'ok' | 'degraded' | 'needs_user' | 'auth_expired' | 'failing' | 'disabled';

/** One binding as the host needs it (05 §9, without consent UI fields the host never reads). */
export interface BindingInfo {
  readonly id: string;
  /** The account label, such as "gcal-main" (05 §9). */
  readonly label: string;
  readonly connectorId: string;
  /** Pinned version; undefined means the newest loaded package of the connector. */
  readonly version?: string;
  readonly settings: Record<string, unknown>;
  readonly workstreamIds: readonly string[];
  readonly health: {
    readonly state: BindingHealth;
    readonly checkedAt: string;
    readonly detail: string;
  };
}

/** Where the host reads and persists binding health and facts. */
export interface ConnectorDirectory {
  binding(id: string): Promise<BindingInfo | undefined>;
  setHealth(
    id: string,
    health: { state: BindingHealth; checkedAt: string; detail: string },
  ): Promise<void>;
}

/** One binding's cursor and scratch space; the host enforces the 64 KB per-binding cap (05 §6). */
export interface CursorStore {
  get(bindingId: string, key: string): Promise<string | null>;
  set(bindingId: string, key: string, value: string): Promise<void>;
  /** Bytes stored for the binding across all keys. */
  usage(bindingId: string): Promise<number>;
}

/** A record the host validated and is about to store (05 §11). */
export interface StoredRecord {
  readonly bindingId: string;
  readonly type: string;
  readonly externalId: string;
  readonly occurredAt: string;
  readonly data: unknown;
}

/** Storage of connector records, deduplicated by (binding, type, externalId) (05 §11 rule 2). */
export interface RecordStore {
  upsert(record: StoredRecord, seenAt: Date): Promise<void>;
}

/**
 * The JSON Schema of one record type (05 §11 rule 1: packages/schemas/records/<type>.json).
 * Returning undefined for a type the manifest declares fails the run's emit closed
 * (C-05-05: a record without a schema is never stored).
 */
export interface RecordSchemaSource {
  get(type: string): Record<string, unknown> | undefined;
}

/** A completed idempotent invocation, replayed within 30 days (05 §10.2 rule 3). */
export interface StoredInvocation {
  readonly output: unknown;
  readonly at: Date;
}

export interface IdempotencyStore {
  get(bindingId: string, action: string, key: string): Promise<StoredInvocation | undefined>;
  put(bindingId: string, action: string, key: string, output: unknown, at: Date): Promise<void>;
}

/** The material the host injects into ScopedHttp requests; connector code never sees it (05 §6 rule 1, §7). */
export type AuthMaterial =
  | { readonly method: 'none' }
  | {
      readonly method: 'api_key';
      readonly inject: {
        readonly in: 'header' | 'query';
        readonly name: string;
        readonly prefix?: string;
      };
      readonly value: string;
    }
  | { readonly method: 'oauth2'; readonly accessToken: string };

/** Resolves a binding's auth material before a run. May throw AuthUnavailableError. */
export interface SecretProvider {
  authFor(bindingId: string): Promise<AuthMaterial>;
}

/** One redacted log line of a run (05 §10.2 rule 6). */
export interface RunLogLine {
  readonly at: string;
  readonly level: 'debug' | 'info' | 'warn' | 'error';
  readonly msg: string;
  readonly fields?: Record<string, string | number | boolean>;
}

/** What the host reports for one run; the core maps it to the `runs` table record (03 §5.8). */
export interface RunEntry {
  readonly id: string;
  readonly kind: 'connector_action' | 'connector_sync';
  readonly bindingId: string;
  readonly action?: string;
  readonly sync?: string;
  readonly startedAt: string;
  readonly endedAt?: string;
  readonly status: 'succeeded' | 'failed' | 'needs_user' | 'cancelled';
  readonly detail?: string;
  readonly log: readonly RunLogLine[];
}

export interface RunSink {
  write(entry: RunEntry): Promise<void>;
}

/** The "Fix connector <label>" item of 05 §10.3 rule 2, realised by the core on the domain. */
export interface FixItemSink {
  /** Idempotent: at most one open fix item per binding. */
  ensureFixItem(input: {
    readonly bindingId: string;
    readonly label: string;
    readonly health: BindingHealth;
    readonly detail: string;
    readonly checkedAt: Date;
  }): Promise<void>;
  /** The binding's health returned to ok: the fix item's evidence is satisfied. */
  noteHealthRestored(input: {
    readonly bindingId: string;
    readonly label: string;
    readonly checkedAt: Date;
  }): Promise<void>;
}

/** A draft item an ingest rule wants to create; committed items need the user (05 §11 rule 3). */
export interface IngestDraftItem {
  readonly title: string;
  readonly doneMeans: string;
  readonly workstreamId?: string;
}

export interface IngestSink {
  createDraftItem(
    input: IngestDraftItem & { readonly bindingId: string; readonly recordId: string },
  ): Promise<void>;
}

/** The only effect an ingest rule may have (05 §11 rule 3: drafts only). */
export type IngestEffect = { readonly kind: 'draft_item'; readonly item: IngestDraftItem };

/** A deterministic ingest rule over one record type (05 §11 rule 3). */
export interface IngestRule {
  readonly recordType: string;
  apply(record: StoredRecord): readonly IngestEffect[];
}

/** Everything the host needs that it does not do itself. */
export interface ConnectorHostPorts {
  readonly clock: { now(): Date };
  readonly directory: ConnectorDirectory;
  readonly cursors: CursorStore;
  readonly records: RecordStore;
  readonly recordSchemas: RecordSchemaSource;
  readonly idempotency: IdempotencyStore;
  readonly secrets: SecretProvider;
  readonly runs: RunSink;
  readonly fixItems: FixItemSink;
  /** Ingest effects reach this sink; undefined drops effects (rules still run). */
  readonly ingest?: IngestSink;
  /** Retry backoff sleep (05 §10.2 rule 4); defaults to a real timer. */
  readonly sleep?: (ms: number) => Promise<void>;
  readonly log?: (msg: string, fields?: Record<string, string | number | boolean>) => void;
}

export type { NeedsUserReason };
