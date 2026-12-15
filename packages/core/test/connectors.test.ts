/**
 * AC-05-06 end to end through the core: the Connector Host runs on the core's store and
 * domain wiring (connectors.ts). A revoked token fails the run at the next invoke, the
 * binding reads auth_expired, and the "Fix connector gcal-main" item exists, owned by the
 * user; when health returns to ok, the recovery is recorded as evidence on the item.
 */
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ConnectorHost } from '@cc/connector-host';
import { blobPath } from '@cc/store';
import { describe, expect, it } from 'vitest';

import { systemClock } from '../src/clock.js';
import { connectorHostPorts } from '../src/connectors.js';
import { StoreRecordStore } from '../src/store-records.js';
import { startTestCore } from './helpers.js';

const WRAPPER_PATH = fileURLToPath(
  new URL('../../connector-host/dist/run-child.js', import.meta.url),
);

const BINDING = 'bnd_gcal_main';

/** A fixture connector whose action calls the service and throws on a 401. */
const FIXTURE_MODULE = `
export const actions = {
  list_events: async (ctx, input) => {
    const res = await ctx.http.request({ method: 'GET', url: 'https://api.example.com/events' });
    ctx.log('info', 'listed events', { status: res.status });
    if (res.status === 401) throw new Error('service refused the credential');
    if (res.status >= 400) throw new Error('request failed: ' + res.status);
    ctx.emit({
      type: 'test.record@1',
      externalId: 'evt_1',
      occurredAt: ctx.clock.now(),
      data: { message: 'listed' },
    });
    return { events: 1, calendar: ctx.settings.calendarId };
  },
};
export const healthCheck = async (ctx) => {
  const res = await ctx.http.request({ method: 'GET', url: 'https://api.example.com/health' });
  return res.status === 200 ? { ok: true, detail: 'fine' } : { ok: false, detail: 'status ' + res.status };
};
`;

async function fixturePackage(dir: string): Promise<string> {
  await mkdir(path.join(dir, 'dist'), { recursive: true });
  await writeFile(
    path.join(dir, 'connector.json'),
    `${JSON.stringify(
      {
        manifestVersion: 1,
        id: 'test-cal',
        name: 'Fixture calendar',
        version: '1.0.0',
        kind: 'api',
        publisher: { id: 'test', name: 'Test' },
        description: 'The AC-05-06 fixture connector',
        categories: ['calendar'],
        engines: { foundation: '>=1.0.0 <2.0.0', connectorApi: '1' },
        auth: {
          method: 'oauth2',
          flow: 'authorization_code_pkce',
          authorizeUrl: 'https://accounts.example.com/auth',
          tokenUrl: 'https://oauth.example.com/token',
          scopes: [{ scope: 'events', reason: 'Read events', optional: false }],
          clientRegistration: 'byo',
          redirect: 'loopback',
        },
        permissions: {
          network: { hosts: ['api.example.com'] },
          records: { write: ['test.record@1'] },
          ccData: { read: [] },
          secrets: { custom: false },
        },
        actions: [
          {
            name: 'list_events',
            title: 'List events',
            risk: 'read',
            inputSchema: { type: 'object' },
            outputSchema: { type: 'object' },
            idempotent: true,
            confirmation: 'policy',
          },
        ],
        syncs: [],
        settingsSchema: {
          type: 'object',
          required: ['calendarId'],
          properties: { calendarId: { type: 'string' } },
          additionalProperties: false,
        },
        records: ['test.record@1'],
        limits: { timeoutSeconds: 30, maxMemoryMb: 128, minSyncIntervalMinutes: 5 },
        flags: [],
      },
      null,
      2,
    )}\n`,
  );
  await writeFile(path.join(dir, 'dist', 'index.js'), FIXTURE_MODULE);
  return dir;
}

describe('AC-05-06 connector health through the core', () => {
  it('AC-05-06 a revoked token marks the binding auth_expired and creates the Fix connector item; recovery records the evidence', async () => {
    const testCore = await startTestCore({ seed: true });
    const tmp = await mkdtemp(path.join(tmpdir(), 'cc-core-conn-'));
    try {
      // The binding under test (05 §9): gcal-main on the Alderwick workstream, healthy.
      testCore.core.store.command({ actor: { kind: 'user' } }, (tx) => {
        const at = '2026-12-15T09:00:00Z';
        tx.insert('connector_bindings', {
          id: BINDING,
          doc: {
            label: 'gcal-main',
            connectorId: 'test-cal',
            settings: { calendarId: 'primary' },
            workstreamIds: ['ws_ald'],
            health: { state: 'ok', checkedAt: at, detail: 'created' },
          },
          createdAt: at,
          createdBy: { kind: 'user' },
          updatedAt: at,
          updatedBy: { kind: 'user' },
          version: 1,
        });
        tx.event({
          type: 'connector_binding.created',
          entity: { kind: 'connector_binding', id: BINDING },
        });
      });

      const dir = await fixturePackage(path.join(tmp, 'pkg'));
      const base = connectorHostPorts({
        store: testCore.core.store,
        records: new StoreRecordStore(testCore.core.store),
        clock: systemClock,
      });
      const responses: { status: number; body: string }[] = [
        { status: 401, body: '{"error":"invalid_token"}' },
      ];
      const requests: string[] = [];
      const host = new ConnectorHost({
        ports: {
          ...base,
          secrets: {
            authFor: async () => ({ method: 'oauth2', accessToken: 'REVOKED' }),
          },
          recordSchemas: {
            get: (type) =>
              type === 'test.record@1'
                ? {
                    type: 'object',
                    required: ['message'],
                    properties: { message: { type: 'string' } },
                    additionalProperties: false,
                  }
                : undefined,
          },
          ingest: {
            async createDraftItem() {
              /* no ingest rules registered in this test */
            },
          },
        },
        runsDir: tmp,
        wrapperPath: WRAPPER_PATH,
        transport: async (req) => {
          requests.push(req.url);
          const next = responses.shift() ?? { status: 200, body: '{"ok":true}' };
          return { status: next.status, headers: {}, body: next.body };
        },
      });
      await host.loadPackage(dir);

      // The token has been revoked: the run fails and the binding is auth_expired.
      const failed = await host.invoke(BINDING, 'list_events', {});
      expect(failed.status).toBe('failed');
      const bindingRow = () =>
        testCore.core.store.read((tx) => tx.get('connector_bindings', BINDING));
      const health = () => bindingRow()?.doc['health'] as { state: string; detail: string };
      expect(health().state).toBe('auth_expired');

      // The Fix connector item: open, owned by the workspace's self person (the user),
      // with the health recovery as its evidence.
      const items = () => testCore.core.store.read((tx) => tx.list('action_items'));
      const fixItem = items().find((item) => item.title === 'Fix connector gcal-main');
      expect(fixItem).toBeDefined();
      expect(fixItem?.lifecycle).toBe('open');
      expect(fixItem?.source).toEqual({ kind: 'manual' });
      const workspace = testCore.core.store.read((tx) => tx.list('workspace', { limit: 1 })[0]);
      expect(fixItem?.ownerId).toBe(workspace?.selfPersonId);
      expect(fixItem?.evidenceRequirements).toEqual([
        {
          id: 'er1',
          description: 'The binding "gcal-main" health is ok',
          required: true,
          acceptedKinds: ['note'],
        },
      ]);

      // The run is recorded (03 §5.8), with the connector as its actor.
      const runs = testCore.core.store.read((tx) => tx.list('runs'));
      expect(runs.filter((run) => run.kind === 'connector_action')).toHaveLength(1);
      expect(runs[0]?.actor).toMatchObject({ kind: 'connector', bindingId: BINDING });
      // Its redacted log is a content-addressed blob the Run references (05 §10.2 rule 6).
      const logSha256 = runs[0]?.logSha256;
      expect(logSha256).toMatch(/^[0-9a-f]{64}$/);
      const logText = await readFile(
        blobPath(testCore.core.store.blobsDir, logSha256 ?? ''),
        'utf8',
      );
      expect(createHash('sha256').update(logText).digest('hex')).toBe(logSha256);
      expect(JSON.parse(logText.split('\n')[0] ?? '')).toMatchObject({
        level: 'info',
        msg: 'listed events',
        fields: { status: 401 },
      });

      // A renewed token: the next run succeeds, health returns to ok, and the recovery
      // lands as evidence on the fix item.
      const recovered = await host.invoke(BINDING, 'list_events', {});
      expect(recovered.status).toBe('ok');
      expect(health().state).toBe('ok');
      const evidence = testCore.core.store.read((tx) => tx.list('evidence'));
      expect(
        evidence.some(
          (entry) =>
            entry.actionItemId === fixItem?.id &&
            entry.kind === 'note' &&
            entry.summary.includes('Health returned to ok'),
        ),
      ).toBe(true);

      // The emitted record is stored, deduplicated by (binding, type, externalId), and the
      // auth never left the host.
      const stored = testCore.core.store.read((tx) => tx.list('connector_records'));
      expect(stored).toHaveLength(1);
      expect(stored[0]?.doc).toMatchObject({
        bindingId: BINDING,
        type: 'test.record@1',
        externalId: 'evt_1',
        firstSeenAt: stored[0]?.doc['lastSeenAt'],
      });
    } finally {
      await rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      await testCore.dispose();
    }
  }, 30_000);
});
