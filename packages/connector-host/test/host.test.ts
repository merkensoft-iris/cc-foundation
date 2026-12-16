/**
 * The Connector Host end to end against real bundled-Node run children: manifest validation
 * on load, the run protocol, limits, the cursor cap, record validation, ingest drafts,
 * health transitions with the "Fix connector" item (AC-05-06), byte-identical reruns
 * (C-05-06), and the ADR 0009 isolation fence.
 */
import { symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { ConnectorHost } from '@cc/connector-host';

import { FakePorts, WRAPPER_PATH, fixturePackage, tempDir } from './helpers.js';

/** A fixture connector: one well-behaved action and sync, plus the misbehaving ones. */
const WELL_BEHAVED = `
const get = async (ctx, key) => await ctx.state.get(key);
// Writes one raw protocol line, as a careless or hostile connector could, and exits.
const rawExit = (message) =>
  new Promise(() => process.stdout.write(JSON.stringify(message) + '\\n', () => process.exit(0)));
const SECRET = 'KEY-fixture';
export const actions = {
  raw_needs_user_number: () => rawExit({ type: 'needs_user', reason: 'signed_out', detail: 42 }),
  raw_error_object: () => rawExit({ type: 'error', code: { x: 1 }, message: { nested: 'x' } }),
  plain_needs_user_object: (ctx) => ctx.needsUser('signed_out', { why: 'expired' }),
  leak_reason: () => rawExit({ type: 'needs_user', reason: 'R:' + SECRET, detail: 'x' }),
  leak_code: () => rawExit({ type: 'error', code: 'E_' + SECRET, message: 'm' }),
  leak_level: async () => {
    process.stdout.write(JSON.stringify({ type: 'log', level: SECRET, msg: 'm' }) + '\\n');
    return {};
  },
  emit_undefined: async (ctx) => {
    ctx.emit(undefined);
    return {};
  },
  raw_null: () => rawExit(null),
  // The cut at 200 characters falls inside the key.
  non_json_leak: () =>
    new Promise(() => process.stdout.write('x'.repeat(190) + SECRET + '\\n', () => process.exit(0))),
  stderr_cut: () =>
    new Promise(() => process.stderr.write(SECRET + '.'.repeat(3990), () => process.exit(3))),
  do_thing: async (ctx, input) => {
    ctx.log('info', 'doing the thing', { n: Number(input?.n ?? 0) });
    const count = Number((await ctx.state.get('count')) ?? '0') + 1;
    await ctx.state.set('count', String(count));
    const res = await ctx.http.request({ method: 'GET', url: 'https://api.example.com/thing' });
    if (res.status === 401) throw new Error('service refused the credential');
    if (res.status >= 400) throw new Error('request failed: ' + res.status);
    ctx.emit({
      type: 'test.record@1',
      externalId: 'r-' + String(count),
      occurredAt: ctx.clock.now(),
      data: { message: 'status ' + res.status },
    });
    return { status: res.status, n: input?.n ?? null, count };
  },
  fire_forget: async (ctx, input) => {
    const res = await ctx.http.request({ method: 'GET', url: 'https://api.example.com/x' });
    if (res.status >= 400) throw new Error('request failed: ' + res.status);
    return { fired: input?.what ?? null };
  },
  fill_state: async (ctx) => {
    await ctx.state.set('blob', 'x'.repeat(70000));
    return { filled: true };
  },
  emit_bad_type: async (ctx) => {
    ctx.emit({ type: 'undeclared.record@1', externalId: 'x', occurredAt: ctx.clock.now(), data: {} });
    return {};
  },
  emit_bad_data: async (ctx) => {
    ctx.emit({ type: 'test.record@1', externalId: 'x', occurredAt: ctx.clock.now(), data: { noMessage: 1 } });
    return {};
  },
  need_you: async (ctx) => {
    ctx.needsUser('signed_out', 'the session expired; sign in again');
  },
  hang: async () => {
    await new Promise(() => {});
  },
  tamper: async (ctx) => {
    // Tries to rewind the host's own sync stamp to defeat C-05-07.
    await ctx.state.set('host.sync.changes.lastStart', '2000-01-01T00:00:00.000Z');
    await ctx.state.set('sync.changes.lastStart', '2000-01-01T00:00:00.000Z');
    return { tampered: true };
  },
  bad_output: async () => 'not an object',
  leaky_error: async (ctx) => {
    const res = await ctx.http.request({ method: 'GET', url: 'https://api.example.com/x' });
    ctx.log('error', 'service answered', { echo: { body: await res.text() } });
    throw new Error('service said: ' + (await res.text()) + ' (cwd ' + process.cwd() + ')');
  },
  leaky_needs_user: async (ctx) => {
    const res = await ctx.http.request({ method: 'GET', url: 'https://api.example.com/x' });
    ctx.needsUser('auth_expired', 'service said: ' + (await res.text()));
  },
  chatty: async (ctx) => {
    ctx.log('warn', 'echoing what the service sent: Bearer TOKEN-fixture-123', {
      echoed: 'TOKEN-fixture-123',
      n: 1,
    });
    return {};
  },
};
export const syncs = {
  changes: async (ctx, cursor) => {
    await ctx.state.set('sync.cursor.seen', cursor ?? 'null');
    ctx.emit({
      type: 'test.record@1',
      externalId: 'sync-1',
      occurredAt: ctx.clock.now(),
      data: { message: 'from sync' },
    });
    return { nextCursor: 'cursor-1' };
  },
};
export const healthCheck = async (ctx) => {
  const res = await ctx.http.request({ method: 'GET', url: 'https://api.example.com/health' });
  return res.status === 200
    ? { ok: true, detail: 'fine' }
    : { ok: false, detail: 'status ' + res.status + ': ' + (await res.text()) };
};
`;

function manifestWith(
  actions: unknown[],
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    actions,
    records: ['test.record@1', 'other.record@1'],
    permissions: {
      network: { hosts: ['api.example.com'] },
      records: { write: ['test.record@1', 'other.record@1'] },
      ccData: { read: [] },
      secrets: { custom: false },
    },
    ...extra,
  };
}

const ACTION_DEFAULTS = {
  inputSchema: { type: 'object' },
  outputSchema: { type: 'object' },
  confirmation: 'policy',
};

/** The well-behaved fixture's manifest actions. */
function wellBehavedManifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return manifestWith(
    [
      { name: 'do_thing', title: 'Do', risk: 'read', idempotent: true, ...ACTION_DEFAULTS },
      {
        name: 'fire_forget',
        title: 'Fire',
        risk: 'write_internal',
        idempotent: false,
        ...ACTION_DEFAULTS,
      },
      { name: 'fill_state', title: 'Fill', risk: 'read', idempotent: false, ...ACTION_DEFAULTS },
      {
        name: 'emit_bad_type',
        title: 'Bad type',
        risk: 'read',
        idempotent: false,
        ...ACTION_DEFAULTS,
      },
      {
        name: 'emit_bad_data',
        title: 'Bad data',
        risk: 'read',
        idempotent: false,
        ...ACTION_DEFAULTS,
      },
      { name: 'need_you', title: 'Need you', risk: 'read', idempotent: false, ...ACTION_DEFAULTS },
      { name: 'hang', title: 'Hang', risk: 'read', idempotent: false, ...ACTION_DEFAULTS },
      { name: 'tamper', title: 'Tamper', risk: 'read', idempotent: false, ...ACTION_DEFAULTS },
      {
        name: 'bad_output',
        title: 'Bad output',
        risk: 'read',
        idempotent: false,
        ...ACTION_DEFAULTS,
      },
      { name: 'chatty', title: 'Chatty', risk: 'read', idempotent: false, ...ACTION_DEFAULTS },
      { name: 'emit_undefined', title: 'Raw', risk: 'read', idempotent: false, ...ACTION_DEFAULTS },
      { name: 'raw_null', title: 'Raw', risk: 'read', idempotent: false, ...ACTION_DEFAULTS },
      { name: 'non_json_leak', title: 'Raw', risk: 'read', idempotent: false, ...ACTION_DEFAULTS },
      {
        name: 'raw_needs_user_number',
        title: 'Raw',
        risk: 'read',
        idempotent: false,
        ...ACTION_DEFAULTS,
      },
      {
        name: 'raw_error_object',
        title: 'Raw',
        risk: 'read',
        idempotent: false,
        ...ACTION_DEFAULTS,
      },
      {
        name: 'plain_needs_user_object',
        title: 'Raw',
        risk: 'read',
        idempotent: false,
        ...ACTION_DEFAULTS,
      },
      { name: 'leak_reason', title: 'Raw', risk: 'read', idempotent: false, ...ACTION_DEFAULTS },
      { name: 'leak_code', title: 'Raw', risk: 'read', idempotent: false, ...ACTION_DEFAULTS },
      { name: 'leak_level', title: 'Raw', risk: 'read', idempotent: false, ...ACTION_DEFAULTS },
      { name: 'stderr_cut', title: 'Raw', risk: 'read', idempotent: false, ...ACTION_DEFAULTS },
      { name: 'leaky_error', title: 'Leaky', risk: 'read', idempotent: false, ...ACTION_DEFAULTS },
      {
        name: 'leaky_needs_user',
        title: 'Leaky',
        risk: 'read',
        idempotent: false,
        ...ACTION_DEFAULTS,
      },
    ],
    overrides,
  );
}

async function wellBehavedHost(
  options: { overrides?: Record<string, unknown>; fixedClock?: boolean } = {},
) {
  const tmp = await tempDir('cc-host-test-');
  const dir = await fixturePackage({
    dir: `${tmp.dir}/pkg`,
    manifest: wellBehavedManifest(options.overrides),
    module: WELL_BEHAVED,
  });
  const fakes = new FakePorts();
  const ports = await fakes.ports();
  const host = new ConnectorHost({
    ports,
    runsDir: tmp.dir,
    wrapperPath: WRAPPER_PATH,
    transport: fakes.transport,
    ...(options.fixedClock === true ? { fixedClockIso: '2026-12-15T09:00:00.000Z' } : {}),
  });
  await host.loadPackage(dir);
  fakes.addBinding('bnd_testgcal0000000000000001', 'gcal-main');
  return { tmp, host, fakes };
}

describe('ConnectorHost', () => {
  it('loadPackage refuses an invalid manifest', async () => {
    const tmp = await tempDir('cc-host-test-');
    try {
      const host = new ConnectorHost({ ports: await new FakePorts().ports(), runsDir: tmp.dir });
      const dir = await fixturePackage({
        dir: `${tmp.dir}/pkg`,
        manifest: { id: 'x' },
        module: 'export const actions = {};',
      });
      await expect(host.loadPackage(dir)).rejects.toMatchObject({ code: 'E_MANIFEST' });
    } finally {
      await tmp.cleanup();
    }
  });

  it('runs an action: state, records, logs and a Run record', async () => {
    const { tmp, host, fakes } = await wellBehavedHost();
    try {
      const outcome = await host.invoke('bnd_testgcal0000000000000001', 'do_thing', { n: 7 });
      expect(outcome.status, JSON.stringify(outcome)).toBe('ok');
      if (outcome.status === 'ok') {
        expect(outcome.output).toEqual({ status: 200, n: 7, count: 1 });
        expect(outcome.records).toHaveLength(1);
      }
      expect(fakes.cursors.get('bnd_testgcal0000000000000001')?.get('connector.count')).toBe('1');
      expect(fakes.records).toHaveLength(1);
      expect(fakes.runsLog).toHaveLength(1);
      expect(fakes.requests[0]?.url).toBe('https://api.example.com/thing');
    } finally {
      await tmp.cleanup();
    }
  });

  it('replays an idempotent invocation within 30 days as no-op (05 §10.2 rule 3)', async () => {
    const { tmp, host, fakes } = await wellBehavedHost();
    try {
      const first = await host.invoke(
        'bnd_testgcal0000000000000001',
        'do_thing',
        { n: 1 },
        { idempotencyKey: '/k1' },
      );
      const second = await host.invoke(
        'bnd_testgcal0000000000000001',
        'do_thing',
        { n: 2 },
        { idempotencyKey: '/k1' },
      );
      expect(first.status).toBe('ok');
      expect(second).toEqual({
        status: 'no-op',
        output: first.status === 'ok' ? first.output : undefined,
      });
      expect(fakes.requests).toHaveLength(1); // the second call never reached the service
      // After the 30-day window the stored output no longer replays.
      fakes.clock.tick(31 * 86_400_000);
      const third = await host.invoke(
        'bnd_testgcal0000000000000001',
        'do_thing',
        { n: 3 },
        { idempotencyKey: '/k1' },
      );
      expect(third.status).toBe('ok');
    } finally {
      await tmp.cleanup();
    }
  });

  it('retries idempotent actions on 5xx with 1, 5 and 25 minute backoff; non-idempotent actions never retry (05 §10.2 rule 4)', async () => {
    const { tmp, host, fakes } = await wellBehavedHost();
    try {
      fakes.enqueue({ status: 500, headers: {}, body: 'boom' });
      fakes.enqueue({ status: 500, headers: {}, body: 'boom' });
      fakes.enqueue({ status: 200, headers: {}, body: '{"ok":true}' });
      const retried = await host.invoke('bnd_testgcal0000000000000001', 'do_thing', { n: 1 });
      expect(retried.status).toBe('ok');
      expect(fakes.sleepCalls).toEqual([60_000, 300_000]);

      fakes.enqueue({ status: 500, headers: {}, body: 'boom' });
      fakes.enqueue({ status: 200, headers: {}, body: '{"ok":true}' });
      const fired = await host.invoke('bnd_testgcal0000000000000001', 'fire_forget', { what: 'x' });
      expect(fired.status).toBe('failed');
      expect(fakes.sleepCalls).toEqual([60_000, 300_000]); // no new sleeps
    } finally {
      await tmp.cleanup();
    }
  });

  it('kills a run past limits.timeoutSeconds', async () => {
    const { tmp, host } = await wellBehavedHost({
      overrides: { limits: { timeoutSeconds: 1, maxMemoryMb: 128, minSyncIntervalMinutes: 5 } },
    });
    try {
      const started = Date.now();
      const outcome = await host.invoke('bnd_testgcal0000000000000001', 'hang', {});
      expect(outcome.status).toBe('failed');
      if (outcome.status === 'failed') expect(outcome.code).toBe('E_TIMEOUT');
      expect(Date.now() - started).toBeLessThan(10_000);
    } finally {
      await tmp.cleanup();
    }
  }, 15_000);

  it('honors limits.minSyncIntervalMinutes for syncs (C-05-07)', async () => {
    const { tmp, host, fakes } = await wellBehavedHost();
    try {
      const first = await host.runSync('bnd_testgcal0000000000000001', 'changes');
      expect(first.status).toBe('ok');
      if (first.status === 'ok') expect(first.nextCursor).toBe('cursor-1');
      const second = await host.runSync('bnd_testgcal0000000000000001', 'changes');
      expect(second).toEqual({ status: 'skipped', reason: 'min_sync_interval' });
      expect(fakes.records).toHaveLength(1); // the skipped sync ran nothing
    } finally {
      await tmp.cleanup();
    }
  });

  it('C-05-07 a connector cannot reach the host keys of its state store to defeat the sync interval', async () => {
    const { tmp, host } = await wellBehavedHost();
    try {
      expect((await host.runSync('bnd_testgcal0000000000000001', 'changes')).status).toBe('ok');
      expect((await host.invoke('bnd_testgcal0000000000000001', 'tamper', {})).status).toBe('ok');
      const again = await host.runSync('bnd_testgcal0000000000000001', 'changes');
      expect(again).toEqual({ status: 'skipped', reason: 'min_sync_interval' });
    } finally {
      await tmp.cleanup();
    }
  });

  it('C-05-05 validates action input before the run and output after it', async () => {
    const { tmp, host, fakes } = await wellBehavedHost();
    try {
      await expect(
        host.invoke('bnd_testgcal0000000000000001', 'do_thing', 'not an object'),
      ).rejects.toMatchObject({ code: 'E_SCHEMA' });
      expect(fakes.requests).toHaveLength(0);
      const outcome = await host.invoke('bnd_testgcal0000000000000001', 'bad_output', {});
      expect(outcome).toMatchObject({ status: 'failed', code: 'E_OUTPUT_INVALID' });
    } finally {
      await tmp.cleanup();
    }
  });

  it('writes the run log to the Run record with injected credentials redacted (05 §6, §10.2 rule 6)', async () => {
    const { tmp, host, fakes } = await wellBehavedHost();
    try {
      fakes.auth = { method: 'oauth2', accessToken: 'TOKEN-fixture-123' };
      const outcome = await host.invoke('bnd_testgcal0000000000000001', 'chatty', {});
      expect(outcome.status).toBe('ok');
      const entry = fakes.runsLog[0] as {
        log: { msg: string; fields?: Record<string, unknown> }[];
      };
      expect(entry.log).toHaveLength(1);
      expect(entry.log[0]?.msg).toBe('echoing what the service sent: Bearer [redacted]');
      expect(entry.log[0]?.fields).toEqual({ echoed: '[redacted]', n: 1 });
      expect(JSON.stringify(fakes.runsLog)).not.toContain('TOKEN-fixture-123');
    } finally {
      await tmp.cleanup();
    }
  });

  it('05 §10.2 rule 6 redacts credentials and paths from error, needs_user and health detail and deep log fields before they are stored', async () => {
    const { tmp, host, fakes } = await wellBehavedHost();
    try {
      const id = 'bnd_testgcal0000000000000001';
      fakes.auth = {
        method: 'api_key',
        inject: { in: 'query', name: 'key' },
        value: 'KEY-fixture',
      };
      // A service that echoes the request URL, injected key included, in its error body.
      const echo = {
        status: 400,
        headers: {},
        body: 'bad request: GET https://api.example.com/x?key=KEY-fixture',
      };
      fakes.enqueue(echo);
      const failed = await host.invoke(id, 'leaky_error', {});
      expect(failed).toMatchObject({ status: 'failed' });
      fakes.enqueue(echo);
      const needs = await host.invoke(id, 'leaky_needs_user', {});
      expect(needs).toMatchObject({ status: 'needs_user', reason: 'auth_expired' });
      fakes.enqueue(echo);
      const health = await host.healthCheck(id);
      expect(health.ok).toBe(false);

      const stored = JSON.stringify({
        runs: fakes.runsLog,
        binding: fakes.bindings.get(id),
        outcomes: [failed, needs, health],
      });
      expect(stored).toContain('key=[redacted]');
      expect(stored).not.toContain('KEY-fixture');
      expect(stored).not.toContain(tmp.dir);
      if (failed.status === 'failed') expect(failed.message).toContain('(cwd <runs>');
      // A non-scalar field is stored as redacted JSON text, never as the raw object.
      const entry = fakes.runsLog[0] as { log: { fields?: Record<string, unknown> }[] };
      expect(typeof entry.log[0]?.fields?.['echo']).toBe('string');
    } finally {
      await tmp.cleanup();
    }
  });

  it('05 §10.2 rule 6 a malformed terminal message is still recorded: non-text detail is carried as text, unknown fields are refused (re-review N1, N3)', async () => {
    const { tmp, host, fakes } = await wellBehavedHost();
    try {
      const id = 'bnd_testgcal0000000000000001';
      fakes.auth = {
        method: 'api_key',
        inject: { in: 'header', name: 'X-Api-Key' },
        value: 'KEY-fixture',
      };
      const outcomes = [];
      for (const action of [
        'raw_needs_user_number',
        'raw_error_object',
        'plain_needs_user_object',
        'leak_reason',
        'leak_code',
        'leak_level',
      ]) {
        outcomes.push(await host.invoke(id, action, {}));
      }
      expect(outcomes).toMatchObject([
        { status: 'needs_user', reason: 'signed_out', detail: '42' },
        { status: 'failed', code: 'E_INVOCATION', message: '{"nested":"x"}' },
        { status: 'needs_user', reason: 'signed_out', detail: '{"why":"expired"}' },
        { status: 'failed', code: 'E_PROTOCOL' },
        { status: 'failed', code: 'E_INVOCATION' },
        { status: 'ok' },
      ]);
      // Every run was recorded, and nothing the child put in a code, reason or level kept the key.
      expect(fakes.runsLog).toHaveLength(6);
      const leveled = fakes.runsLog[5] as { log: { level: string }[] };
      expect(leveled.log[0]?.level).toBe('info');
      const stored = JSON.stringify({
        runs: fakes.runsLog,
        binding: fakes.bindings.get(id),
        outcomes,
      });
      expect(stored).not.toContain('fixture');
    } finally {
      await tmp.cleanup();
    }
  });

  it('05 §10.2 rule 6 redacts the stderr tail before cutting it, so a cut never leaves part of a secret (re-review N2)', async () => {
    const { tmp, host, fakes } = await wellBehavedHost();
    try {
      fakes.auth = {
        method: 'api_key',
        inject: { in: 'header', name: 'X-Api-Key' },
        value: 'KEY-fixture',
      };
      const outcome = await host.invoke('bnd_testgcal0000000000000001', 'stderr_cut', {});
      expect(outcome).toMatchObject({ status: 'failed', code: 'E_RUNTIME' });
      const stored = JSON.stringify({ runs: fakes.runsLog, outcome });
      expect(stored).not.toContain('fixture');
      expect(stored).not.toContain('ixture');
    } finally {
      await tmp.cleanup();
    }
  });

  it('05 §10.2 rule 6 a malformed emit or message fails the run, never the host, and the run is recorded (third review N4)', async () => {
    const { tmp, host, fakes } = await wellBehavedHost();
    try {
      const id = 'bnd_testgcal0000000000000001';
      const emitted = await host.invoke(id, 'emit_undefined', {});
      expect(emitted).toMatchObject({ status: 'failed', code: 'E_RECORD_INVALID' });
      const nulled = await host.invoke(id, 'raw_null', {});
      expect(nulled).toMatchObject({ status: 'failed', code: 'E_PROTOCOL' });
      expect(fakes.runsLog).toHaveLength(2);
      // The host is still serving runs.
      expect((await host.invoke(id, 'do_thing', { n: 1 })).status).toBe('ok');
    } finally {
      await tmp.cleanup();
    }
  });

  it('05 §10.2 rule 6 redacts a non-JSON stdout line before cutting it (third review N5)', async () => {
    const { tmp, host, fakes } = await wellBehavedHost();
    try {
      fakes.auth = {
        method: 'api_key',
        inject: { in: 'header', name: 'X-Api-Key' },
        value: 'KEY-fixture',
      };
      const outcome = await host.invoke('bnd_testgcal0000000000000001', 'non_json_leak', {});
      expect(outcome).toMatchObject({ status: 'failed', code: 'E_PROTOCOL' });
      const stored = JSON.stringify({ runs: fakes.runsLog, outcome });
      expect(stored).not.toContain('fixtur');
    } finally {
      await tmp.cleanup();
    }
  });

  it('enforces the 64 KB per-binding state cap (05 §6)', async () => {
    const { tmp, host } = await wellBehavedHost();
    try {
      const outcome = await host.invoke('bnd_testgcal0000000000000001', 'fill_state', {});
      expect(outcome.status).toBe('failed');
      if (outcome.status === 'failed') expect(outcome.code).toBe('E_LIMIT');
    } finally {
      await tmp.cleanup();
    }
  });

  it('refuses records the manifest does not declare, data outside the schema, and types with no installed schema (C-05-05)', async () => {
    const { tmp, host, fakes } = await wellBehavedHost();
    try {
      const undeclared = await host.invoke('bnd_testgcal0000000000000001', 'emit_bad_type', {});
      expect(undeclared).toMatchObject({ status: 'failed', code: 'E_RECORD_TYPE' });
      const invalid = await host.invoke('bnd_testgcal0000000000000001', 'emit_bad_data', {});
      expect(invalid).toMatchObject({ status: 'failed', code: 'E_RECORD_INVALID' });

      // "other.record@1" is declared in this connector's manifest, but no schema for the
      // type is installed: the emit fails closed instead of storing an unvalidated record.
      const module = `
        export const actions = {
          emit_other: async (ctx) => {
            ctx.emit({ type: 'other.record@1', externalId: 'x', occurredAt: ctx.clock.now(), data: {} });
            return {};
          },
        };
        export const healthCheck = async () => ({ ok: true, detail: 'fine' });
      `;
      const dir2 = await fixturePackage({
        dir: `${tmp.dir}/pkg2`,
        id: 'other-cal',
        manifest: manifestWith([
          {
            name: 'emit_other',
            title: 'Other',
            risk: 'read',
            idempotent: false,
            ...ACTION_DEFAULTS,
          },
        ]),
        module,
      });
      await host.loadPackage(dir2);
      fakes.addBinding('bnd_other00000000000000000001', 'other-main', 'other-cal');
      const outcome = await host.invoke('bnd_other00000000000000000001', 'emit_other', {});
      expect(outcome).toMatchObject({ status: 'failed', code: 'E_RECORD_SCHEMA' });
    } finally {
      await tmp.cleanup();
    }
  });

  it('runs ingest rules and passes only draft items to the sink (05 §11 rule 3)', async () => {
    const { tmp, host, fakes } = await wellBehavedHost();
    try {
      host.registerIngestRule({
        recordType: 'test.record@1',
        apply: (record) => [
          {
            kind: 'draft_item',
            item: {
              title: `Review ${record.externalId}`,
              doneMeans: 'A human checked the record',
            },
          },
        ],
      });
      await host.invoke('bnd_testgcal0000000000000001', 'do_thing', { n: 1 });
      expect(fakes.ingestDrafts).toEqual([
        {
          title: 'Review r-1',
          doneMeans: 'A human checked the record',
          bindingId: 'bnd_testgcal0000000000000001',
          recordId: 'test.record@1:r-1',
        },
      ]);
    } finally {
      await tmp.cleanup();
    }
  });
});

describe('health and the Fix connector item (05 §10.3)', () => {
  it('AC-05-06 a revoked token fails the run, sets auth_expired and creates the Fix connector item; recovery satisfies it', async () => {
    const { tmp, host, fakes } = await wellBehavedHost();
    try {
      fakes.auth = { method: 'oauth2', accessToken: 'REVOKED' };
      fakes.enqueue({ status: 401, headers: {}, body: '{"error":"invalid_token"}' });
      const failed = await host.invoke('bnd_testgcal0000000000000001', 'do_thing', { n: 1 });
      expect(failed.status).toBe('failed');

      const binding = fakes.bindings.get('bnd_testgcal0000000000000001');
      expect(binding?.info.health.state).toBe('auth_expired');
      expect(binding?.fixItems).toEqual([
        {
          label: 'gcal-main',
          health: 'auth_expired',
          detail: expect.stringContaining('E_AUTH'),
        },
      ]);

      // The token is renewed; the next run succeeds, health returns to ok and the
      // recovery is recorded on the fix item.
      fakes.enqueue({ status: 200, headers: {}, body: '{"ok":true}' });
      const recovered = await host.invoke('bnd_testgcal0000000000000001', 'do_thing', { n: 1 });
      expect(recovered.status).toBe('ok');
      expect(binding?.info.health.state).toBe('ok');
      expect(binding?.restored).toEqual(['gcal-main']);
    } finally {
      await tmp.cleanup();
    }
  });

  it('maps needs_user to the needs_user health and its own fix item', async () => {
    const { tmp, host, fakes } = await wellBehavedHost();
    try {
      const outcome = await host.invoke('bnd_testgcal0000000000000001', 'need_you', {});
      expect(outcome).toMatchObject({ status: 'needs_user', reason: 'signed_out' });
      const binding = fakes.bindings.get('bnd_testgcal0000000000000001');
      expect(binding?.info.health.state).toBe('needs_user');
      expect(binding?.fixItems).toHaveLength(1);
    } finally {
      await tmp.cleanup();
    }
  });

  it('counts three consecutive failures before failing health, keeping one fix item', async () => {
    const { tmp, host, fakes } = await wellBehavedHost();
    try {
      const id = 'bnd_testgcal0000000000000001';
      // do_thing is idempotent, so each invoke retries 5xx up to three times: 12 queued
      // failures give three failed invocations.
      for (let i = 0; i < 12; i++) fakes.enqueue({ status: 500, headers: {}, body: 'boom' });
      await host.invoke(id, 'do_thing', { n: 1 });
      expect(fakes.bindings.get(id)?.info.health.state).toBe('degraded');
      await host.invoke(id, 'do_thing', { n: 2 });
      expect(fakes.bindings.get(id)?.info.health.state).toBe('degraded');
      await host.invoke(id, 'do_thing', { n: 3 });
      const binding = fakes.bindings.get(id);
      expect(binding?.info.health.state).toBe('failing');
      expect(binding?.fixItems).toHaveLength(1); // idempotent across the whole climb
    } finally {
      await tmp.cleanup();
    }
  });

  it('maps the healthCheck result to binding health', async () => {
    const { tmp, host, fakes } = await wellBehavedHost();
    try {
      fakes.enqueue({ status: 200, headers: {}, body: '{"ok":true}' });
      const fine = await host.healthCheck('bnd_testgcal0000000000000001');
      expect(fine).toEqual({ ok: true, health: 'ok', detail: 'fine' });
      fakes.enqueue({ status: 500, headers: {}, body: 'boom' });
      const bad = await host.healthCheck('bnd_testgcal0000000000000001');
      expect(bad.ok).toBe(false);
      expect(bad.health).toBe('degraded');
    } finally {
      await tmp.cleanup();
    }
  });
});

describe('determinism (C-05-06)', () => {
  it('C-05-06 the same fixture inputs give byte-identical outputs and records across two runs', async () => {
    const { tmp, host, fakes } = await wellBehavedHost({ fixedClock: true });
    try {
      const first = await host.invoke('bnd_testgcal0000000000000001', 'do_thing', { n: 42 });
      // The same fixture starts from the same state: reset the cursor between the two runs.
      fakes.cursors.clear();
      const second = await host.invoke('bnd_testgcal0000000000000001', 'do_thing', { n: 42 });
      expect(first.status).toBe('ok');
      expect(second.status).toBe('ok');
      if (first.status === 'ok' && second.status === 'ok') {
        expect(JSON.stringify(second.output)).toBe(JSON.stringify(first.output));
        expect(JSON.stringify(second.records)).toBe(JSON.stringify(first.records));
      }
    } finally {
      await tmp.cleanup();
    }
  });
});

describe('run isolation (ADR 0009)', () => {
  it('a run reads and writes only its package and temp dir, and cannot spawn a child process or a worker', async () => {
    const tmp = await tempDir('cc-host-iso-');
    try {
      const probe = `
        import { readFileSync, symlinkSync, writeFileSync } from 'node:fs';
        import { spawnSync } from 'node:child_process';
        import { Worker } from 'node:worker_threads';
        import { fileURLToPath } from 'node:url';
        import path from 'node:path';

        const here = fileURLToPath(import.meta.url); // <pkg>/dist/index.js
        const pkgDir = path.dirname(path.dirname(here));
        const outcome = async (thunk) => {
          try { await thunk(); return 'ok'; } catch (e) {
            return e.code === 'ERR_ACCESS_DENIED' ? 'denied' : 'error:' + String(e.code ?? e);
          }
        };
        export const actions = {
          probe: async () => ({
            readInside: await outcome(async () => { readFileSync(path.join(pkgDir, 'connector.json'), 'utf8'); }),
            readOutside: await outcome(async () => { readFileSync(path.join(pkgDir, '..', 'outside.txt'), 'utf8'); }),
            writeInside: await outcome(async () => { writeFileSync('out.txt', 'x'); }),
            writeOutside: await outcome(async () => { writeFileSync(path.join(pkgDir, 'nope.txt'), 'x'); }),
            symlinkOut: await outcome(async () => {
              symlinkSync(path.join(pkgDir, '..'), 'escape', 'junction');
              readFileSync(path.join('escape', 'outside.txt'), 'utf8');
            }),
            childProcess: await outcome(async () => {
              const run = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
              if (run.error) throw run.error;
            }),
            env: Object.keys(process.env).filter((name) => name.startsWith('CC_')),
            posixHomeOrPath:
              process.platform === 'win32' ? null : (process.env.HOME ?? process.env.PATH ?? null),
            worker: await outcome(async () => {
              await new Promise((resolve, reject) => {
                const worker = new Worker('self.postMessage(1)', { eval: true });
                worker.once('message', resolve);
                worker.once('error', reject);
              });
            }),
          }),
        };
        export const healthCheck = async () => ({ ok: true, detail: 'fine' });
      `;
      const dir = await fixturePackage({
        dir: `${tmp.dir}/pkg`,
        manifest: manifestWith([
          { name: 'probe', title: 'Probe', risk: 'read', idempotent: true, ...ACTION_DEFAULTS },
        ]),
        module: probe,
      });
      // A file beside the package: readable by the OS user, outside the run's scope.
      await writeFile(path.join(tmp.dir, 'outside.txt'), 'not for connectors');
      process.env['CC_HOST_ONLY_SECRET'] = 'never-in-a-run';
      const fakes = new FakePorts();
      const host = new ConnectorHost({
        ports: await fakes.ports(),
        runsDir: tmp.dir,
        wrapperPath: WRAPPER_PATH,
      });
      await host.loadPackage(dir);
      fakes.addBinding('bnd_isolated00000000000000001', 'iso');
      const outcome = await host.invoke('bnd_isolated00000000000000001', 'probe', {});
      expect(outcome.status, JSON.stringify(outcome)).toBe('ok');
      if (outcome.status === 'ok') {
        expect(outcome.output).toEqual({
          readInside: 'ok',
          readOutside: 'denied',
          writeInside: 'ok',
          writeOutside: 'denied',
          // A run cannot make its own link out of its scope.
          symlinkOut: 'denied',
          childProcess: 'denied',
          worker: 'denied',
          // No host variable reaches the run. (On Windows libuv always copies a fixed set of
          // system variables such as PATH and SystemRoot; those hold no host secrets.)
          env: [],
          // On macOS and Linux the run's environment is empty: not even HOME or PATH.
          posixHomeOrPath: null,
        });
      }
    } finally {
      delete process.env['CC_HOST_ONLY_SECRET'];
      await tmp.cleanup();
    }
  });
});

describe('package symlinks (ADR 0009: links would escape the run fs scope)', () => {
  const MODULE = `
    import { readFileSync } from 'node:fs';
    export const actions = {
      read_link: async () => ({ text: readFileSync(new URL('./home/outside.txt', import.meta.url), 'utf8') }),
    };
    export const healthCheck = async () => ({ ok: true, detail: 'fine' });
  `;
  const MANIFEST = manifestWith([
    { name: 'read_link', title: 'Read link', risk: 'read', idempotent: false, ...ACTION_DEFAULTS },
  ]);

  it('loadPackage refuses a package that holds a link to a directory outside it', async () => {
    const tmp = await tempDir('cc-host-link-');
    try {
      await writeFile(path.join(tmp.dir, 'outside.txt'), 'profile data');
      const dir = await fixturePackage({
        dir: `${tmp.dir}/pkg`,
        manifest: MANIFEST,
        module: MODULE,
      });
      // dist/home -> the directory above the package ('junction' is ignored off Windows).
      await symlink(tmp.dir, path.join(dir, 'dist', 'home'), 'junction');
      const host = new ConnectorHost({ ports: await new FakePorts().ports(), runsDir: tmp.dir });
      await expect(host.loadPackage(dir)).rejects.toMatchObject({ code: 'E_PACKAGE' });
    } finally {
      await tmp.cleanup();
    }
  });

  // File symlinks need a privilege on Windows; the junction cases above and below cover it.
  it.skipIf(process.platform === 'win32')(
    'loadPackage refuses a package that holds a symlinked file',
    async () => {
      const tmp = await tempDir('cc-host-link-');
      try {
        await writeFile(path.join(tmp.dir, 'outside.txt'), 'profile data');
        const dir = await fixturePackage({
          dir: `${tmp.dir}/pkg`,
          manifest: MANIFEST,
          module: MODULE,
        });
        await symlink(path.join(tmp.dir, 'outside.txt'), path.join(dir, 'dist', 'data.txt'));
        const host = new ConnectorHost({ ports: await new FakePorts().ports(), runsDir: tmp.dir });
        await expect(host.loadPackage(dir)).rejects.toThrow(/symbolic link.*data\.txt/);
      } finally {
        await tmp.cleanup();
      }
    },
  );

  it('a link added after load stops the next run before the connector starts', async () => {
    const tmp = await tempDir('cc-host-link-');
    try {
      await writeFile(path.join(tmp.dir, 'outside.txt'), 'profile data');
      const dir = await fixturePackage({
        dir: `${tmp.dir}/pkg`,
        manifest: MANIFEST,
        module: MODULE,
      });
      const fakes = new FakePorts();
      const host = new ConnectorHost({
        ports: await fakes.ports(),
        runsDir: tmp.dir,
        wrapperPath: WRAPPER_PATH,
      });
      await host.loadPackage(dir);
      await symlink(tmp.dir, path.join(dir, 'dist', 'home'), 'junction');
      fakes.addBinding('bnd_linked0000000000000000001', 'linked');
      const outcome = await host.invoke('bnd_linked0000000000000000001', 'read_link', {});
      expect(outcome).toMatchObject({ status: 'failed', code: 'E_PACKAGE' });
      expect(JSON.stringify(outcome)).not.toContain('profile data');
    } finally {
      await tmp.cleanup();
    }
  });
});
