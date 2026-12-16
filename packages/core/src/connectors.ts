/**
 * The core's wiring of the Connector Host (P2-02): the ports of @cc/connector-host over the
 * workspace store and the domain. D5 keeps every store reach in this package; the host
 * stays storage-agnostic and testable with fakes.
 *
 * - connector_records / connector_cursors / connector_idempotency (migration 0004) hold
 *   records, per-binding state and the 30-day idempotency table; every write is one command
 *   with its event (03 §12 point 4).
 * - The "Fix connector <label>" item and ingest drafts are domain action items: the fix
 *   item is opened by the system (05 §10.3 rule 2) with the health recovery as its
 *   evidence; ingest items use the ingest_rule source, which the domain keeps in draft
 *   (05 §11 rule 3).
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { addEvidence, createActionItem, isActive } from '@cc/domain';
import type {
  AuthMaterial,
  BindingHealth,
  ConnectorHostPorts,
  FixItemSink,
  IngestSink,
  RecordStore,
  RunLogLine,
  RunSink,
} from '@cc/connector-host';
import type { ActionItem, Actor, Run } from '@cc/schemas';
import { blobPath, type Store, type ReadTx, type WriteTx } from '@cc/store';

import type { Clock } from './clock.js';
import { domainContext } from './domain.js';
import { newId } from './ids.js';
import type { StoreRecordStore } from './store-records.js';

/** The ID shapes of @cc/schemas (its zod consts carry no exported type aliases). */
type BindingId = `bnd_${string}`;
type WorkstreamId = `ws_${string}`;

/** The system component that owns connector ingest and health (04 §3). */
const CONNECTOR_SYSTEM: Actor = { kind: 'system', component: 'ingest' };

/** Writes a run log as a content-addressed blob and returns its sha256. */
function writeLogBlob(blobsDir: string, log: readonly RunLogLine[]): string {
  const bytes = Buffer.from(log.map((line) => `${JSON.stringify(line)}\n`).join(''), 'utf8');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const target = blobPath(blobsDir, sha256);
  if (!existsSync(target)) {
    mkdirSync(dirname(target), { recursive: true });
    const partial = `${target}.${String(process.pid)}.partial`;
    writeFileSync(partial, bytes);
    renameSync(partial, target);
  }
  return sha256;
}

/** Row IDs are a sha256 of the natural key, so an upsert reads by primary key. */
function rowId(...parts: string[]): string {
  return createHash('sha256').update(parts.join('\n')).digest('hex');
}

const HEALTH_STATES: readonly BindingHealth[] = [
  'ok',
  'degraded',
  'needs_user',
  'auth_expired',
  'failing',
  'disabled',
];

/** The binding fields the host needs, from the binding row's unspecified doc (05 §9). */
interface BindingDoc {
  readonly label: string;
  readonly connectorId: string;
  readonly version?: string;
  readonly settings: Record<string, unknown>;
  readonly workstreamIds: readonly string[];
  readonly health: { state: BindingHealth; checkedAt: string; detail: string };
}

function bindingDoc(row: {
  readonly id: string;
  readonly doc: Record<string, unknown>;
}): BindingDoc | undefined {
  const { label, connectorId } = row.doc;
  if (typeof label !== 'string' || typeof connectorId !== 'string') return undefined;
  const docHealth = row.doc['health'];
  const health =
    typeof docHealth === 'object' && docHealth !== null
      ? (docHealth as { state?: unknown; checkedAt?: unknown; detail?: unknown })
      : {};
  const state = HEALTH_STATES.includes(health.state as BindingHealth)
    ? (health.state as BindingHealth)
    : 'ok';
  return {
    label,
    connectorId,
    ...(typeof row.doc['version'] === 'string' ? { version: row.doc['version'] as string } : {}),
    settings:
      typeof row.doc['settings'] === 'object' && row.doc['settings'] !== null
        ? (row.doc['settings'] as Record<string, unknown>)
        : {},
    workstreamIds: Array.isArray(row.doc['workstreamIds'])
      ? (row.doc['workstreamIds'] as readonly string[]).filter(
          (id): id is string => typeof id === 'string',
        )
      : [],
    health: {
      state,
      checkedAt: typeof health.checkedAt === 'string' ? health.checkedAt : '',
      detail: typeof health.detail === 'string' ? health.detail : '',
    },
  };
}

/** Builds the host's ports over the workspace store and the domain command runner. */
export function connectorHostPorts(deps: {
  readonly store: Store;
  readonly records: StoreRecordStore;
  readonly clock: Clock;
}): ConnectorHostPorts {
  const { store, records, clock } = deps;

  const append = (
    tx: WriteTx,
    type: string,
    entity: { kind: string; id: string },
    after: unknown,
  ): void => {
    tx.event({ type, entity, after, actor: CONNECTOR_SYSTEM });
  };

  const directory: ConnectorHostPorts['directory'] = {
    async binding(id) {
      const row = store.read((tx) => tx.get('connector_bindings', id));
      if (row === undefined) return undefined;
      const doc = bindingDoc(row);
      if (doc === undefined) return undefined;
      return { id: row.id, ...doc };
    },
    async setHealth(id, health) {
      store.command({ actor: CONNECTOR_SYSTEM }, (tx) => {
        const row = tx.require('connector_bindings', id);
        const doc = { ...row.doc, health };
        tx.update('connector_bindings', { ...row, doc }, row.version);
        append(tx, 'connector_binding.health', { kind: 'connector_binding', id }, health);
      });
    },
  };

  const cursors: ConnectorHostPorts['cursors'] = {
    async get(bindingId, key) {
      const value = store.read(
        (tx) => tx.get('connector_cursors', rowId(bindingId, key))?.doc['value'],
      );
      return typeof value === 'string' ? value : null;
    },
    async set(bindingId, key, value) {
      store.command({ actor: CONNECTOR_SYSTEM }, (tx) => {
        const id = rowId(bindingId, key);
        const existing = tx.get('connector_cursors', id);
        if (existing === undefined) {
          tx.insert('connector_cursors', {
            id,
            doc: { bindingId, key, value },
            createdAt: clock.now().toISOString(),
            createdBy: CONNECTOR_SYSTEM,
            updatedAt: clock.now().toISOString(),
            updatedBy: CONNECTOR_SYSTEM,
            version: 1,
          });
        } else {
          tx.update(
            'connector_cursors',
            {
              ...existing,
              doc: { ...existing.doc, value },
              updatedAt: clock.now().toISOString(),
              version: existing.version + 1,
            },
            existing.version,
          );
        }
        append(tx, 'connector_cursor.set', { kind: 'connector_cursor', id }, { bindingId, key });
      });
    },
    async usage(bindingId) {
      return store
        .read((tx) => tx.list('connector_cursors'))
        .filter((row) => row.doc['bindingId'] === bindingId)
        .reduce((total, row) => total + String(row.doc['value'] ?? '').length, 0);
    },
  };

  const recordRows: RecordStore = {
    async upsert(record, seenAt) {
      store.command({ actor: CONNECTOR_SYSTEM }, (tx) => {
        const id = rowId(record.bindingId, record.type, record.externalId);
        const seenAtIso = seenAt.toISOString();
        const existing = tx.get('connector_records', id);
        if (existing === undefined) {
          const doc = {
            bindingId: record.bindingId,
            type: record.type,
            externalId: record.externalId,
            occurredAt: record.occurredAt,
            data: record.data,
            firstSeenAt: seenAtIso,
            lastSeenAt: seenAtIso,
          };
          tx.insert('connector_records', {
            id,
            doc,
            createdAt: clock.now().toISOString(),
            createdBy: CONNECTOR_SYSTEM,
            updatedAt: clock.now().toISOString(),
            updatedBy: CONNECTOR_SYSTEM,
            version: 1,
          });
          append(tx, 'connector_record.stored', { kind: 'connector_record', id }, doc);
        } else {
          const doc = { ...existing.doc, lastSeenAt: seenAtIso };
          tx.update(
            'connector_records',
            {
              ...existing,
              doc,
              updatedAt: clock.now().toISOString(),
              version: existing.version + 1,
            },
            existing.version,
          );
          append(
            tx,
            'connector_record.seen',
            { kind: 'connector_record', id },
            {
              lastSeenAt: seenAtIso,
            },
          );
        }
      });
    },
  };

  const idempotency: ConnectorHostPorts['idempotency'] = {
    async get(bindingId, action, key) {
      const row = store.read((tx) =>
        tx.get('connector_idempotency', rowId(bindingId, action, key)),
      );
      if (row === undefined) return undefined;
      return { output: row.doc['output'], at: new Date(String(row.doc['at'])) };
    },
    async put(bindingId, action, key, output, at) {
      store.command({ actor: CONNECTOR_SYSTEM }, (tx) => {
        const id = rowId(bindingId, action, key);
        const existing = tx.get('connector_idempotency', id);
        const doc = { bindingId, action, key, output, at: at.toISOString() };
        if (existing === undefined) {
          tx.insert('connector_idempotency', {
            id,
            doc,
            createdAt: clock.now().toISOString(),
            createdBy: CONNECTOR_SYSTEM,
            updatedAt: clock.now().toISOString(),
            updatedBy: CONNECTOR_SYSTEM,
            version: 1,
          });
        } else {
          tx.update(
            'connector_idempotency',
            {
              ...existing,
              doc,
              updatedAt: clock.now().toISOString(),
              version: existing.version + 1,
            },
            existing.version,
          );
        }
        append(
          tx,
          'connector_idempotency.put',
          { kind: 'connector_idempotency', id },
          {
            bindingId,
            action,
          },
        );
      });
    },
  };

  // The Run record of 03 §5.8 has no connector-action field (that correlation arrives with
  // the step runner, P2-05); until then the run's binding and action live in the events.
  const runSink: RunSink = {
    async write(entry) {
      // The redacted run log (05 §10.2 rule 6) is a content-addressed blob, one JSON line
      // per entry, referenced by Run.logSha256 (03 §5.8). Writing it first is safe: a blob
      // nobody references is harmless, and the same log always lands at the same path.
      const logSha256 =
        entry.log.length === 0 ? undefined : writeLogBlob(store.blobsDir, entry.log);
      store.command({ actor: CONNECTOR_SYSTEM }, (tx) => {
        const runId = newId('run', clock);
        const run: Run = {
          id: runId,
          kind: entry.kind,
          startedAt: entry.startedAt,
          ...(entry.endedAt === undefined ? {} : { endedAt: entry.endedAt }),
          status: entry.status,
          actor: {
            kind: 'connector',
            bindingId: entry.bindingId as BindingId,
            runId,
          },
          ...(logSha256 === undefined ? {} : { logSha256 }),
        };
        tx.insert('runs', { ...run, version: 1 });
        append(
          tx,
          'run.completed',
          { kind: 'run', id: runId },
          {
            kind: entry.kind,
            bindingId: entry.bindingId,
            status: entry.status,
            detail: entry.detail ?? null,
          },
        );
      });
    },
  };

  const fixItemTitle = (label: string): string => `Fix connector ${label}`;

  const findFixItem = (label: string): ActionItem | undefined =>
    store
      .read((tx) => tx.list('action_items'))
      .find((item) => item.title === fixItemTitle(label) && isActive(item));

  /** The workspace row of the one workspace, for defaults the domain needs. */
  const workspaceOf = (tx: ReadTx): { timeZone: string } => {
    const row = tx.list('workspace', { limit: 1 })[0];
    if (row === undefined) {
      throw new Error('this profile has no workspace yet');
    }
    return row;
  };

  const fixItems: FixItemSink = {
    async ensureFixItem({ bindingId, label, checkedAt }) {
      if (findFixItem(label) !== undefined) return; // one open item per binding
      records.command(CONNECTOR_SYSTEM, (view) => {
        const ctx = domainContext(view, clock);
        const workstreamId = (
          bindingDoc(view.tx.require('connector_bindings', bindingId)) ?? {
            workstreamIds: [],
          }
        ).workstreamIds[0];
        if (workstreamId === undefined) {
          throw new Error(
            `binding ${bindingId} has no workstream; a fix item needs one to live in`,
          );
        }
        const workspace = workspaceOf(view.tx);
        const outcome = createActionItem(
          ctx,
          { actor: CONNECTOR_SYSTEM },
          {
            workstreamId: workstreamId as WorkstreamId,
            title: fixItemTitle(label),
            doneMeans: `The health check of the binding "${label}" returns ok`,
            evidenceRequirements: [
              {
                id: 'er1',
                description: `The binding "${label}" health is ok`,
                required: true,
                acceptedKinds: ['note'],
              },
            ],
            due: {
              date: checkedAt.toISOString().slice(0, 10),
              timeZone: workspace.timeZone,
            },
            lifecycle: 'open',
            source: { kind: 'manual' },
          },
        );
        return { result: outcome.record, changes: outcome.changes };
      });
    },
    async noteHealthRestored({ label, checkedAt }) {
      const item = findFixItem(label);
      if (item === undefined) return;
      records.command(CONNECTOR_SYSTEM, (view) => {
        const ctx = domainContext(view, clock);
        const outcome = addEvidence(
          ctx,
          { actor: CONNECTOR_SYSTEM },
          item,
          view.evidenceOf(item.id),
          {
            requirementId: 'er1',
            kind: 'note',
            summary: `Health returned to ok at ${checkedAt.toISOString()}`,
          },
        );
        return { result: outcome.record, changes: outcome.changes };
      });
    },
  };

  const ingest: IngestSink = {
    async createDraftItem({ bindingId, recordId, title, doneMeans, workstreamId }) {
      records.command(CONNECTOR_SYSTEM, (view) => {
        const ctx = domainContext(view, clock);
        const binding = view.tx.get('connector_bindings', bindingId);
        const doc = binding === undefined ? undefined : bindingDoc(binding);
        const resolved = workstreamId ?? doc?.workstreamIds[0];
        if (resolved === undefined) {
          throw new Error(`binding ${bindingId} has no workstream for the ingest draft`);
        }
        const workspace = workspaceOf(view.tx);
        const outcome = createActionItem(
          ctx,
          { actor: CONNECTOR_SYSTEM },
          {
            workstreamId: resolved as WorkstreamId,
            title,
            doneMeans,
            due: {
              date: clock.now().toISOString().slice(0, 10),
              timeZone: workspace.timeZone,
            },
            // The ingest_rule source always starts as draft (03 §5.7, 05 §11 rule 3).
            source: { kind: 'ingest_rule', bindingId: bindingId as BindingId, recordId },
          },
        );
        return { result: outcome.record, changes: outcome.changes };
      });
    },
  };

  return {
    clock,
    directory,
    cursors,
    records: recordRows,
    idempotency,
    runs: runSink,
    fixItems,
    ingest,
    // The host asks the app for auth material; P2-03 wires the real secret refs. Tests and
    // headless runs inject a SecretProvider before any connector is invoked.
    secrets: {
      async authFor(): Promise<AuthMaterial> {
        throw new Error('no secret provider is wired yet (P2-03 wires the safeStorage refs)');
      },
    },
    recordSchemas: {
      get() {
        return undefined; // connector record schemas install per record type (05 §11)
      },
    },
  };
}
