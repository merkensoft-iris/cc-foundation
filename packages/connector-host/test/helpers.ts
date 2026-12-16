/**
 * Test support for the Connector Host tests: fixture connector packages on disk (a
 * connector.json plus a plain-JS dist/index.js the bundled Node child imports) and in-memory
 * fakes for every host port. Runs the real run child in a real bundled-Node process — the
 * isolation assertions only mean something against the actual permission model.
 */
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type {
  AuthMaterial,
  BindingHealth,
  BindingInfo,
  ConnectorHostPorts,
  StoredRecord,
} from '@cc/connector-host';
import type { HttpTransport, TransportRequest, TransportResponse } from '@cc/connector-host';

/** The built run child the host spawns (pnpm test builds the packages first). */
export const WRAPPER_PATH = fileURLToPath(new URL('../dist/run-child.js', import.meta.url));

/** A mutable clock so tests control deadlines and the 30-day windows. */
export class TestClock {
  #now: Date;

  constructor(iso = '2026-12-15T09:00:00Z') {
    this.#now = new Date(iso);
  }

  now(): Date {
    return this.#now;
  }

  tick(ms: number): void {
    this.#now = new Date(this.#now.getTime() + ms);
  }
}

/** Writes a fixture connector package and returns its directory. */
export async function fixturePackage(options: {
  readonly dir: string;
  readonly id?: string;
  readonly manifest?: Record<string, unknown>;
  /** Plain-JS ESM source for dist/index.js. */
  readonly module: string;
}): Promise<string> {
  const dir = options.dir;
  await mkdir(path.join(dir, 'dist'), { recursive: true });
  const base = {
    manifestVersion: 1,
    id: options.id ?? 'test-cal',
    name: 'Fixture',
    version: '1.0.0',
    kind: 'api',
    publisher: { id: 'test', name: 'Test' },
    description: 'A fixture connector',
    categories: ['calendar'],
    engines: { foundation: '>=1.0.0 <2.0.0', connectorApi: '1' },
    auth: { method: 'none' },
    permissions: {
      network: { hosts: ['api.example.com'] },
      records: { write: ['test.record@1'] },
      ccData: { read: [] },
      secrets: { custom: false },
    },
    actions: [
      {
        name: 'do_thing',
        title: 'Do the thing',
        risk: 'read',
        inputSchema: { type: 'object' },
        outputSchema: { type: 'object' },
        idempotent: true,
        confirmation: 'policy',
      },
    ],
    syncs: [
      {
        name: 'changes',
        title: 'Changes',
        defaultSchedule: { kind: 'interval', minutes: 15 },
        emits: ['test.record@1'],
        cursor: true,
      },
    ],
    settingsSchema: { type: 'object', properties: { calendarId: { type: 'string' } } },
    records: ['test.record@1'],
    limits: { timeoutSeconds: 10, maxMemoryMb: 128, minSyncIntervalMinutes: 5 },
    flags: [],
  };
  const manifest = { ...base, ...(options.manifest ?? {}) };
  await writeFile(path.join(dir, 'connector.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  await writeFile(path.join(dir, 'dist', 'index.js'), options.module);
  return dir;
}

export interface FakeBinding {
  info: BindingInfo;
  fixItems: { label: string; health: BindingHealth; detail: string }[];
  restored: string[];
}

/** In-memory fakes for every port, with the binding and its recordings in one place. */
export class FakePorts {
  readonly clock = new TestClock();
  readonly cursors = new Map<string, Map<string, string>>();
  readonly records: StoredRecord[] = [];
  readonly idempotency = new Map<string, { output: unknown; at: Date }>();
  readonly runsLog: unknown[] = [];
  readonly ingestDrafts: unknown[] = [];
  readonly seenStatuses: (number | 'network_error')[];
  readonly requests: TransportRequest[];
  readonly bindings = new Map<string, FakeBinding>();
  auth: AuthMaterial = { method: 'none' };
  sleepCalls: number[] = [];
  /** Queued transport responses; the last one repeats. */
  transport: (req: TransportRequest) => Promise<TransportResponse>;

  constructor(transport?: HttpTransport) {
    const queue: TransportResponse[] = [];
    const statuses: (number | 'network_error')[] = [];
    this.seenStatuses = statuses;
    this.requests = [];
    this.transport =
      transport ??
      (async (req) => {
        this.requests.push(req);
        const next = queue.shift() ?? { status: 200, headers: {}, body: '{"ok":true}' };
        if (next.status >= 0) statuses.push(next.status);
        return next;
      });
    this.#queue = queue;
  }

  readonly #queue: TransportResponse[];

  enqueue(response: TransportResponse): void {
    this.#queue.push(response);
  }

  addBinding(id: string, label: string, connectorId = 'test-cal'): FakeBinding {
    const fake: FakeBinding = {
      info: {
        id,
        label,
        connectorId,
        settings: { calendarId: 'primary' },
        workstreamIds: ['ws_01HZZZZZZZZZZZZZZZZZZZZZZZ'],
        health: { state: 'ok', checkedAt: '', detail: '' },
      },
      fixItems: [],
      restored: [],
    };
    this.bindings.set(id, fake);
    return fake;
  }

  async ports(): Promise<ConnectorHostPorts> {
    return {
      clock: this.clock,
      directory: {
        binding: async (id) => {
          return this.bindings.get(id)?.info;
        },
        setHealth: async (id, health) => {
          const fake = this.bindings.get(id);
          if (fake !== undefined) {
            fake.info = {
              ...fake.info,
              health: { state: health.state, checkedAt: health.checkedAt, detail: health.detail },
            };
          }
        },
      },
      cursors: {
        get: async (bindingId, key) => {
          return this.cursors.get(bindingId)?.get(key) ?? null;
        },
        set: async (bindingId, key, value) => {
          const keys = this.cursors.get(bindingId) ?? new Map<string, string>();
          keys.set(key, value);
          this.cursors.set(bindingId, keys);
        },
        usage: async (bindingId) => {
          return [...(this.cursors.get(bindingId)?.values() ?? [])].reduce(
            (total, value) => total + value.length,
            0,
          );
        },
      },
      records: {
        upsert: async (record) => {
          this.records.push(record);
        },
      },
      recordSchemas: {
        get: (type) => {
          return type === 'test.record@1'
            ? {
                type: 'object',
                required: ['message'],
                properties: { message: { type: 'string' } },
                additionalProperties: false,
              }
            : undefined;
        },
      },
      idempotency: {
        get: async (bindingId, action, key) => {
          return this.idempotency.get(`${bindingId}\n${action}\n${key}`);
        },
        put: async (bindingId, action, key, output, at) => {
          this.idempotency.set(`${bindingId}\n${action}\n${key}`, { output, at });
        },
      },
      secrets: {
        authFor: async () => {
          return this.auth;
        },
      },
      runs: {
        write: async (entry) => {
          this.runsLog.push(entry);
        },
      },
      fixItems: {
        ensureFixItem: async (input) => {
          const fake = this.bindings.get(input.bindingId);
          fake?.fixItems.push({
            label: input.label,
            health: input.health,
            detail: input.detail,
          });
        },
        noteHealthRestored: async (input) => {
          const fake = this.bindings.get(input.bindingId);
          fake?.restored.push(input.label);
        },
      },
      ingest: {
        createDraftItem: async (input) => {
          this.ingestDrafts.push(input);
        },
      },
      sleep: async (ms) => {
        this.sleepCalls.push(ms);
      },
    };
  }
}

/** A per-test temp directory, removed with the test. */
export async function tempDir(
  prefix: string,
): Promise<{ dir: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  return {
    dir,
    // On Windows a process that just exited may hold its files a moment longer.
    cleanup: async () => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }),
  };
}
