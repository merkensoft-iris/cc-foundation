/**
 * Security regressions for the P2-01 Policy Engine review (04 §7, 07 §5, C-02-01, C-03-03):
 * - H1: calendar ownership comes from the core's meeting records + workspace hash, never the caller;
 * - H2: caller-named workstreams are checked together with (never instead of) the binding's;
 * - H3: sensitive workstreams and items require `sensitiveAccess`, without an existence oracle;
 * - M1: `confirmations.list/get/wait` and `approvals.list` filter by `Visibility`;
 * - M2: unnamed invokes match approvals by exact payload hash and requester, never burning others;
 * - M3: `input` is validated against `inputSchema` and constraint keys have one canonical form;
 * - M4/L2: single-use approvals are consumed once after a successful run, never lost on failure;
 * - L1/L3/L4 and nits: step `confirmation: 'always'`, confirmed sends in rate limits, risk changes,
 *   key-order-independent grant dedup and `waitSeconds`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { MessageChannel } from 'node:worker_threads';

import { payloadHashOf } from '@cc/policy';
import type {
  AgentPrincipal,
  ConfirmationRequest,
  MeetingInstance,
  MeetingSeries,
  StandingApproval,
} from '@cc/schemas';
import { FakeTimerClock } from '@cc/test-kit';
import type { Store } from '@cc/store';
import { afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';

import { approveConfirmation } from '../src/confirmations.js';
import type { ConfirmationIntent } from '../src/confirm-intents.js';
import type { ConnectorInvocation, PolicyEngineOptions } from '../src/policy.js';
import type { UiResponse } from '../src/ui-port.js';
import { rejection, repoRoot, startTestCore, type TestCore } from './helpers.js';

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

const CATALOG: NonNullable<PolicyEngineOptions['catalog']> = (binding) => {
  if (binding.connectorId === 'gmail') {
    return {
      bindingId: binding.id as never,
      label: binding.label,
      connectorId: 'gmail',
      grantedScopes: ['calendar.events'],
      workstreamIds: ['ws_ald' as never],
      confirmationOverrides: {},
      actions: [
        { name: 'search_messages', risk: 'read' as const, confirmation: 'policy' as const },
        {
          name: 'send_draft',
          risk: 'send_publish' as const,
          confirmation: 'policy' as const,
          inputSchema: {
            type: 'object',
            required: ['to', 'body'],
            properties: { to: { type: 'string' }, body: { type: 'string' } },
            additionalProperties: false,
          },
        },
        { name: 'upsert_event', risk: 'write_external' as const, confirmation: 'policy' as const },
        { name: 'delete_event', risk: 'destructive' as const, confirmation: 'policy' as const },
      ],
    };
  }
  if (binding.connectorId === 'google-calendar') {
    return {
      bindingId: binding.id as never,
      label: binding.label,
      connectorId: 'google-calendar',
      grantedScopes: ['calendar.events'],
      workstreamIds: ['ws_private' as never],
      confirmationOverrides: {},
      actions: [
        { name: 'list_events', risk: 'read' as const, confirmation: 'policy' as const },
        { name: 'upsert_event', risk: 'write_external' as const, confirmation: 'policy' as const },
      ],
    };
  }
  if (binding.connectorId === 'github') {
    return {
      bindingId: binding.id as never,
      label: binding.label,
      connectorId: 'github',
      grantedScopes: [],
      workstreamIds: ['ws_qlm' as never],
      confirmationOverrides: {},
      actions: [
        {
          name: 'create_issue',
          risk: 'send_publish' as const,
          confirmation: 'policy' as const,
          inputSchema: {
            type: 'object',
            required: ['repo', 'title', 'labels', 'issueTemplate'],
            properties: {
              repo: { type: 'string' },
              title: { type: 'string' },
              labels: { type: 'array', items: { type: 'string' } },
              issueTemplate: { type: 'string' },
            },
            additionalProperties: false,
          },
        },
      ],
    };
  }
  return undefined;
};

const open: TestCore[] = [];
const channels: MessageChannel[] = [];
afterEach(async () => {
  for (const channel of channels.splice(0)) {
    channel.port1.close();
    channel.port2.close();
  }
  for (const test of open.splice(0)) await test.dispose();
});

async function started(
  options: {
    readonly withExecutor?: boolean;
    readonly clock?: FakeTimerClock;
    readonly failRuns?: { count: number };
    readonly mutateRisk?: { action: string; risk: 'read' | 'write_internal' | 'send_publish' };
    /** Holds every connector run open until it resolves, like a slow real send. */
    readonly hold?: () => Promise<void>;
  } = {},
) {
  const sent: ConnectorInvocation[] = [];
  const test = await startTestCore({
    seed: true,
    ...(options.clock === undefined ? {} : { clock: options.clock }),
    connectorCatalog: (binding) => {
      const info = CATALOG(binding);
      if (info === undefined || options.mutateRisk === undefined) return info;
      return {
        ...info,
        actions: info.actions.map((action) =>
          action.name === options.mutateRisk!.action
            ? { ...action, risk: options.mutateRisk!.risk }
            : action,
        ),
      };
    },
    ...(options.withExecutor === false
      ? {}
      : {
          executeConnectorAction: async (invocation: ConnectorInvocation) => {
            if (options.hold !== undefined) await options.hold();
            if (options.failRuns !== undefined && options.failRuns.count > 0) {
              options.failRuns.count -= 1;
              throw new Error('fixture connector network failure');
            }
            sent.push(invocation);
            return { status: 'ok' as const };
          },
        }),
  });
  open.push(test);
  const nowIso = test.core.clock.now().toISOString();
  test.core.store.command({ actor: { kind: 'user' } }, (tx) => {
    for (const row of [
      { id: 'bnd_gcal_priv', label: 'gcal-private', connectorId: 'google-calendar' },
      { id: 'bnd_github_main', label: 'github-main', connectorId: 'github' },
    ]) {
      tx.insert('connector_bindings', {
        ...row,
        doc: { label: row.label, connectorId: row.connectorId },
        createdAt: nowIso,
        createdBy: { kind: 'user' },
        updatedAt: nowIso,
        updatedBy: { kind: 'user' },
        version: 1,
      });
      tx.event({
        type: 'connector_binding.created',
        entity: { kind: 'connector_binding', id: row.id },
      });
    }
  });
  await test.core.principals.update({ kind: 'user' }, 'cli-default', {
    scopes: ['read', 'connectors:read', 'connectors:invoke'],
  });

  const channel = new MessageChannel();
  channels.push(channel);
  test.core.serveUi({
    postMessage: (message) => channel.port1.postMessage(message),
    onMessage: (listener) => channel.port1.on('message', listener),
  });
  let next = 0;
  const waiting = new Map<number, (response: UiResponse) => void>();
  channel.port2.on('message', (response: UiResponse) => {
    if (typeof response.id === 'number') waiting.get(response.id)?.(response);
  });
  const ui = async (method: string, params?: unknown): Promise<unknown> => {
    const id = ++next;
    const response = await new Promise<UiResponse>((resolve) => {
      waiting.set(id, resolve);
      channel.port2.postMessage({ id, method, ...(params === undefined ? {} : { params }) });
    });
    if ('error' in response) throw Object.assign(new Error(response.error.message), response.error);
    return response.result;
  };
  const approve = async (id: ConfirmationRequest['id'], extra: Record<string, unknown> = {}) => {
    const answer = (await ui('confirmations.approve', { id, ...extra })) as {
      status: string;
      intent: ConfirmationIntent;
    };
    expect(answer.status).toBe('needs_confirmation');
    return test.core.approveIntent(answer.intent.id, answer.intent.payloadHash);
  };
  const addPrincipal = async (
    name: string,
    workstreamFilter: AgentPrincipal['workstreamFilter'],
    sensitiveAccess = false,
  ): Promise<AgentPrincipal> => {
    const principal = await test.core.principals.create(
      { kind: 'user' },
      {
        name,
        kind: 'mcp_client',
        scopes: ['read', 'connectors:read', 'connectors:invoke'],
        workstreamFilter,
        sensitiveAccess,
      },
    );
    return principal;
  };
  return { test, sent, ui, approve, addPrincipal };
}

function workspaceIdOf(store: Store): string {
  return store.read((tx) => tx.list('workspace', { limit: 1 })[0]!.id);
}

function seedCalendar(test: TestCore): void {
  const nowIso = test.core.clock.now().toISOString();
  const fixture = JSON.parse(
    fs.readFileSync(
      path.join(repoRoot(), 'fixtures/records/meeting_series@1/ceo-weekly.json'),
      'utf8',
    ),
  ) as MeetingSeries;
  const series: MeetingSeries = {
    ...fixture,
    workstreamIds: ['ws_ald' as never],
    calendars: [
      {
        bindingId: 'bnd_gmail_ald' as never,
        calendarId: 'primary',
        role: 'primary',
        titleTemplate: '[CC] {{series.name}}',
        inviteAttendees: false,
      },
    ],
  };
  const instance: MeetingInstance = {
    id: 'mtg_m0042' as never,
    ref: 'M-0042',
    seriesId: series.id,
    occurrenceStart: '2026-12-18T09:30:00Z',
    scheduledStart: '2026-12-18T09:30:00Z',
    scheduledEnd: '2026-12-18T10:30:00Z',
    state: 'scheduled',
    agenda: [],
    outputs: {
      decisionIds: [],
      actionItemIds: [],
      issueIds: [],
      riskIds: [],
      measureValueIds: [],
      goalIds: [],
      statusUpdates: [],
      verifications: [],
    },
    calendarEvents: [
      {
        bindingId: 'bnd_gmail_ald' as never,
        calendarId: 'primary',
        eventId: 'gcal_evt_42',
        etag: 'etag-1',
        lastSyncedAt: nowIso,
      },
    ],
    carriedFrom: [],
    absorbedInstanceIds: [],
    notes: '',
    createdAt: nowIso,
    createdBy: { kind: 'user' },
    updatedAt: nowIso,
    updatedBy: { kind: 'user' },
    version: 1,
  };
  test.core.store.command({ actor: { kind: 'user' } }, (tx) => {
    tx.insert('meeting_series', series);
    tx.event({ type: 'meeting_series.created', entity: { kind: 'meeting_series', id: series.id } });
    tx.insert('meeting_instances', instance);
    tx.event({
      type: 'meeting_instance.created',
      entity: { kind: 'meeting_instance', id: instance.id },
    });
  });
}

async function statusOf(
  client: { call<T = unknown>(method: string, params?: unknown): Promise<T> },
  params: Record<string, unknown>,
): Promise<{ status: string; confirmation?: ConfirmationRequest['id'] }> {
  return client.call('connectors.invoke', params);
}

describe('Policy Engine security boundaries (04 §7, 07 §5)', () => {
  it('H1 C-02-01 a destructive delete or calendar write cannot assert its own CC ownership; only server-known CC events match', async () => {
    const { test, sent } = await started();
    seedCalendar(test);
    const workspaceHash = sha256(workspaceIdOf(test.core.store));
    const expiresAt = new Date(test.core.clock.now().getTime() + 86_400_000).toISOString();
    for (const grant of [
      {
        binding: 'gmail-alderwick',
        action: 'delete_event',
        risk: 'destructive',
        constraints: { ccOwnedOnly: true, calendarId: 'primary' },
        expiresAt,
      },
      {
        binding: 'gmail-alderwick',
        action: 'upsert_event',
        risk: 'write_external',
        constraints: { ccOwnedOnly: true, calendarId: 'primary', noAttendees: true },
        expiresAt,
      },
    ]) {
      await test.core.callAsUser('approvals.grant', grant);
    }
    const agent = await test.connect();

    // The review's probe: caller-asserted ccOwned on a user's own event is never enough.
    expect(
      await statusOf(agent, {
        binding: 'gmail-alderwick',
        action: 'delete_event',
        input: { calendarId: 'primary', eventId: 'users-dentist-appointment', ccOwned: true },
      }),
    ).toMatchObject({ status: 'pending_confirmation' });
    expect(
      await statusOf(agent, {
        binding: 'gmail-alderwick',
        action: 'upsert_event',
        input: { calendarId: 'primary', ccOwned: true, summary: 'Client call' },
      }),
    ).toMatchObject({ status: 'pending_confirmation' });
    // A raw workspace ID or caller-written private cc_ws without a CC instance never matches.
    expect(
      await statusOf(agent, {
        binding: 'gmail-alderwick',
        action: 'upsert_event',
        input: { calendarId: 'primary', cc_ws: workspaceIdOf(test.core.store), summary: 'Raw ID' },
      }),
    ).toMatchObject({ status: 'pending_confirmation' });
    expect(
      await statusOf(agent, {
        binding: 'gmail-alderwick',
        action: 'upsert_event',
        input: {
          calendarId: 'primary',
          extendedProperties: { private: { cc_ws: workspaceHash } },
          summary: 'Marker only',
        },
      }),
    ).toMatchObject({ status: 'pending_confirmation' });
    // N3: under ccOwnedOnly only the CalendarProvider keys count; an alias such as `id` or a
    // nested `event` naming the user's event never matches, even beside a real CC instance.
    for (const input of [
      { calendarId: 'primary', ccInstanceId: 'mtg_m0042', id: 'users-dentist-appointment' },
      {
        calendarId: 'primary',
        ccInstanceId: 'mtg_m0042',
        event: { id: 'users-dentist-appointment' },
      },
    ]) {
      expect(
        await statusOf(agent, { binding: 'gmail-alderwick', action: 'delete_event', input }),
      ).toMatchObject({ status: 'pending_confirmation' });
    }
    // A real CC instance ID never vouches for a user's event named alongside it.
    expect(
      await statusOf(agent, {
        binding: 'gmail-alderwick',
        action: 'delete_event',
        input: {
          calendarId: 'primary',
          ccInstanceId: 'mtg_m0042',
          eventId: 'users-dentist-appointment',
        },
      }),
    ).toMatchObject({ status: 'pending_confirmation' });
    expect(
      await statusOf(agent, {
        binding: 'gmail-alderwick',
        action: 'upsert_event',
        input: {
          calendarId: 'primary',
          ccInstanceId: 'mtg_m0042',
          ccSeriesId: 'ser_ceo_weekly',
          ccWorkspaceHash: workspaceHash,
          eventId: 'users-dentist-appointment',
          summary: 'Overwrite attempt',
        },
      }),
    ).toMatchObject({ status: 'pending_confirmation' });
    expect(sent).toEqual([]);

    // Server-known CC instance and its recorded external event ID run under the approvals.
    expect(
      await statusOf(agent, {
        binding: 'gmail-alderwick',
        action: 'upsert_event',
        input: {
          calendarId: 'primary',
          ccInstanceId: 'mtg_m0042',
          ccSeriesId: 'ser_ceo_weekly',
          ccWorkspaceHash: workspaceHash,
          summary: '[CC] Weekly CEO review',
        },
      }),
    ).toMatchObject({ status: 'ok' });
    expect(
      await statusOf(agent, {
        binding: 'gmail-alderwick',
        action: 'delete_event',
        input: { calendarId: 'primary', eventId: 'gcal_evt_42' },
      }),
    ).toMatchObject({ status: 'ok' });
    expect(sent).toHaveLength(2);
    agent.close();
  });

  it('H2 a caller-named workstream or action item is checked together with the binding workstreams, never instead of them', async () => {
    const { test, addPrincipal } = await started();
    await addPrincipal('qlm-only', ['ws_qlm']);
    await addPrincipal('all-ws', 'all');
    const qlm = await test.connect('qlm-only');
    const all = await test.connect('all-ws');
    const draft = { to: 'lead@example.invalid', body: 'Hello' };

    for (const extra of [{}, { workstream: 'quillmarsh' }, { actionItemId: 'act_a0144' }]) {
      const refused = await rejection(
        qlm.call('connectors.invoke', {
          binding: 'gmail-alderwick',
          action: 'send_draft',
          input: draft,
          ...extra,
        }),
      );
      expect(refused.code).toBe('E_FORBIDDEN');
    }
    const unserved = await rejection(
      all.call('connectors.invoke', {
        binding: 'gmail-alderwick',
        action: 'send_draft',
        input: draft,
        workstream: 'quillmarsh',
      }),
    );
    expect(unserved.code).toBe('E_FORBIDDEN');
    expect(
      await statusOf(all, {
        binding: 'gmail-alderwick',
        action: 'send_draft',
        input: draft,
        workstream: 'alderwick',
      }),
    ).toMatchObject({ status: 'pending_confirmation' });
    qlm.close();
    all.close();
  });

  it('H3 sensitive workstreams need sensitiveAccess even on read actions, and sensitive action items do not leak existence', async () => {
    const { test, addPrincipal } = await started();
    const principal = await addPrincipal('all-non-sensitive', 'all', false);
    const agent = await test.connect('all-non-sensitive');

    for (const action of ['list_events', 'upsert_event']) {
      const refused = await rejection(
        agent.call('connectors.invoke', {
          binding: 'gcal-private',
          action,
          input: {},
        }),
      );
      expect(refused.code).toBe('E_FORBIDDEN');
    }
    // A-0152 lives in ws_private (seedWorkspace) and is marked sensitive: act_a0152 and an
    // unknown act_ ID must fail identically with E_NOT_FOUND, never E_FORBIDDEN or ok.
    const sensitiveItem = await rejection(
      agent.call('connectors.invoke', {
        binding: 'gmail-alderwick',
        action: 'send_draft',
        input: { to: 'lead@example.invalid', body: 'Hi' },
        actionItemId: 'act_a0152',
      }),
    );
    const unknownItem = await rejection(
      agent.call('connectors.invoke', {
        binding: 'gmail-alderwick',
        action: 'send_draft',
        input: { to: 'lead@example.invalid', body: 'Hi' },
        actionItemId: 'act_01KA9999999999999999999999',
      }),
    );
    expect(sensitiveItem.code).toBe('E_NOT_FOUND');
    expect(unknownItem.code).toBe('E_NOT_FOUND');
    expect(sensitiveItem.message.replace('act_a0152', '<id>')).toBe(
      unknownItem.message.replace('act_01KA9999999999999999999999', '<id>'),
    );

    await test.core.principals.update({ kind: 'user' }, principal.name, { sensitiveAccess: true });
    expect(
      await statusOf(agent, { binding: 'gcal-private', action: 'list_events', input: {} }),
    ).toMatchObject({ status: 'ok' });
    agent.close();
  });

  it('M1 confirmations.list/get/wait and approvals.list never expose another workstream or sensitive requests', async () => {
    const { test, addPrincipal } = await started({ withExecutor: false });
    await addPrincipal('qlm-reader', ['ws_qlm']);
    const qlm = await test.connect('qlm-reader');
    const cli = await test.connect();

    const aldPending = (await qlmAndCliInvoke(test)) as ConfirmationRequest;
    // Only the user (or a principal with sensitiveAccess) can create a confirmation on ws_private.
    const privPending = (await test.core.callAsUser('connectors.invoke', {
      binding: 'gcal-private',
      action: 'upsert_event',
      input: { calendarId: 'primary', summary: 'Private board meeting' },
    })) as { confirmation: ConfirmationRequest['id'] };
    const privRow = test.core.store.read((tx) =>
      tx.get('confirmations', privPending.confirmation),
    )!;
    // A sensitive item in the normal ws_ald workstream: its request is hidden from a principal
    // without sensitiveAccess even though the binding's workstream is visible to it.
    test.core.store.command({ actor: { kind: 'user' } }, (tx) => {
      const item = tx.require('action_items', 'act_a0142');
      tx.update('action_items', { ...item, privacy: 'sensitive' }, item.version);
      tx.event({ type: 'action_item.updated', entity: { kind: 'action_item', id: item.id } });
    });
    const sensitiveItem = (await test.core.callAsUser('connectors.invoke', {
      binding: 'gmail-alderwick',
      action: 'send_draft',
      input: { to: 'lead@example.invalid', body: 'Sensitive follow-up' },
      actionItemId: 'act_a0142',
    })) as { confirmation: ConfirmationRequest['id'] };

    const expiresAt = new Date(test.core.clock.now().getTime() + 86_400_000).toISOString();
    for (const binding of ['gmail-alderwick', 'gcal-private']) {
      await test.core.callAsUser('approvals.grant', {
        binding,
        action: binding === 'gmail-alderwick' ? 'upsert_event' : 'upsert_event',
        risk: 'write_external',
        constraints: { calendarId: 'primary' },
        expiresAt,
      });
    }

    // cli-default sees all non-sensitive workstreams: Alderwick yes, ws_private no.
    const cliList = (await cli.call('confirmations.list', {})) as {
      confirmations: ConfirmationRequest[];
      total: number;
    };
    expect(cliList.confirmations.map((row) => row.id)).toEqual([aldPending.id]);
    expect(cliList.total).toBe(1);
    const cliApprovals = (await cli.call('approvals.list', {})) as {
      approvals: StandingApproval[];
    };
    expect(cliApprovals.approvals.map((row) => row.bindingId)).toEqual(['bnd_gmail_ald']);
    await expect(cli.call('confirmations.get', { id: privRow.id })).rejects.toMatchObject({
      code: 'E_NOT_FOUND',
    });
    await expect(
      cli.call('confirmations.get', { id: sensitiveItem.confirmation }),
    ).rejects.toMatchObject({ code: 'E_NOT_FOUND' });

    // A principal restricted to ws_qlm sees neither Alderwick nor ws_private payloads.
    const qlmList = (await qlm.call('confirmations.list', {})) as {
      confirmations: ConfirmationRequest[];
      total: number;
    };
    expect(qlmList).toEqual({ confirmations: [], total: 0 });
    await expect(qlm.call('confirmations.get', { id: aldPending.id })).rejects.toMatchObject({
      code: 'E_NOT_FOUND',
    });
    await expect(
      qlm.call('confirmations.wait', { id: aldPending.id, timeoutSeconds: 30 }),
    ).rejects.toMatchObject({ code: 'E_NOT_FOUND' });
    expect(await qlm.call('approvals.list', {})).toEqual({ approvals: [], total: 0 });
    expect(await qlm.call('approvals.list', { binding: 'gmail-alderwick' })).toEqual({
      approvals: [],
      total: 0,
    });
    await expect(qlm.call('approvals.list', { binding: 'no-such-binding' })).rejects.toMatchObject({
      code: 'E_NOT_FOUND',
    });
    qlm.close();
    cli.close();
  });

  it('M2 an unnamed invoke matches only an approval for the same payload hash and requester, never consuming another payload', async () => {
    const { test, sent, addPrincipal } = await started();
    await addPrincipal('other-sender', 'all');
    const sender = await test.connect();
    const other = await test.connect('other-sender');

    const x = { to: 'lead@example.invalid', body: 'Draft X' };
    const y = { to: 'lead@example.invalid', body: 'Draft Y' };
    const reqX = (await statusOf(sender, {
      binding: 'gmail-alderwick',
      action: 'send_draft',
      input: x,
    })) as { confirmation: ConfirmationRequest['id'] };
    const reqY = (await statusOf(sender, {
      binding: 'gmail-alderwick',
      action: 'send_draft',
      input: y,
    })) as { confirmation: ConfirmationRequest['id'] };

    // Both approvals fail to run in the UI (executor throws), so both stay approved.
    approveConfirmation(test.core.store, test.core.clock, { id: reqX.confirmation });
    approveConfirmation(test.core.store, test.core.clock, { id: reqY.confirmation });

    // Another principal cannot silently spend sender's approval for X.
    expect(
      await statusOf(other, { binding: 'gmail-alderwick', action: 'send_draft', input: x }),
    ).toMatchObject({ status: 'pending_confirmation' });

    // Sender invoking X without an ID runs X and consumes only X; Y stays approved.
    expect(
      await statusOf(sender, { binding: 'gmail-alderwick', action: 'send_draft', input: x }),
    ).toMatchObject({ status: 'ok' });
    expect(sent.map((entry) => entry.input)).toEqual([x]);
    expect(test.core.store.read((tx) => tx.get('confirmations', reqX.confirmation))?.status).toBe(
      'consumed',
    );
    expect(test.core.store.read((tx) => tx.get('confirmations', reqY.confirmation))?.status).toBe(
      'approved',
    );

    // Sender invoking unapproved Z gets a pending request and still leaves Y approved.
    const z = { to: 'lead@example.invalid', body: 'Draft Z' };
    expect(
      await statusOf(sender, { binding: 'gmail-alderwick', action: 'send_draft', input: z }),
    ).toMatchObject({ status: 'pending_confirmation' });
    expect(test.core.store.read((tx) => tx.get('confirmations', reqY.confirmation))?.status).toBe(
      'approved',
    );
    sender.close();
    other.close();
  });

  it('M3 validates input against the manifest inputSchema and refuses ambiguous constraint keys', async () => {
    const { test, sent } = await started();
    await test.core.callAsUser('approvals.grant', {
      binding: 'github-main',
      action: 'create_issue',
      risk: 'send_publish',
      constraints: {
        repo: 'example/engine',
        labels: ['cc:request'],
        issueTemplate: 'connector-request',
        maxPerDay: 3,
      },
      expiresAt: new Date(test.core.clock.now().getTime() + 86_400_000).toISOString(),
    });
    const agent = await test.connect();

    for (const bad of [
      {
        repo: 'example/engine',
        repository: 'someone/else',
        title: 'Add HubSpot',
        labels: ['cc:request'],
        template: 'connector-request',
      },
      {
        repo: 'example/engine',
        title: 'Add HubSpot',
        labels: ['cc:request'],
        template: 'connector-request',
      },
      { repo: 'example/engine', title: 'Add HubSpot', labels: ['cc:request'] },
    ]) {
      const refused = await rejection(
        agent.call('connectors.invoke', {
          binding: 'github-main',
          action: 'create_issue',
          input: bad,
        }),
      );
      expect(refused.code).toBe('E_USAGE');
      expect(refused.message).toContain('inputSchema');
    }
    expect(sent).toEqual([]);

    expect(
      await statusOf(agent, {
        binding: 'github-main',
        action: 'create_issue',
        input: {
          repo: 'example/engine',
          title: 'Add HubSpot',
          labels: ['cc:request'],
          issueTemplate: 'connector-request',
        },
      }),
    ).toMatchObject({ status: 'ok' });
    expect(sent).toHaveLength(1);
    agent.close();
  });

  it('M4/L2 an approval is consumed once after a successful run, and a failed or host-less run keeps it approved', async () => {
    const failRuns = { count: 1 };
    const { test, sent } = await started({ failRuns });
    const agent = await test.connect();
    const input = { to: 'lead@example.invalid', body: 'Send once' };

    const first = (await statusOf(agent, {
      binding: 'gmail-alderwick',
      action: 'send_draft',
      input,
    })) as { confirmation: ConfirmationRequest['id'] };
    // Approving in the UI runs immediately, but the executor throws: the approval survives.
    await expect(
      test.core.callAsUser('confirmations.approve', { id: first.confirmation }),
    ).rejects.toThrow();
    expect(test.core.store.read((tx) => tx.get('confirmations', first.confirmation))?.status).toBe(
      'approved',
    );

    // Invoking with the matching confirmation ID runs and consumes it (mutation target).
    expect(
      await statusOf(agent, {
        binding: 'gmail-alderwick',
        action: 'send_draft',
        input,
        confirmationId: first.confirmation,
      }),
    ).toMatchObject({ status: 'ok' });
    expect(test.core.store.read((tx) => tx.get('confirmations', first.confirmation))?.status).toBe(
      'consumed',
    );
    const reuse = await rejection(
      agent.call('connectors.invoke', {
        binding: 'gmail-alderwick',
        action: 'send_draft',
        input,
        confirmationId: first.confirmation,
      }),
    );
    expect(reuse.code).toBe('E_CONFLICT');
    expect(sent).toHaveLength(1);
    agent.close();

    // Without a Connector Host, invoking an approved confirmation fails E_NOT_FOUND and keeps it approved.
    const hostless = await started({ withExecutor: false });
    const hostlessAgent = await hostless.test.connect();
    const pending = (await statusOf(hostlessAgent, {
      binding: 'gmail-alderwick',
      action: 'send_draft',
      input,
    })) as { confirmation: ConfirmationRequest['id'] };
    approveConfirmation(hostless.test.core.store, hostless.test.core.clock, {
      id: pending.confirmation,
    });
    const noHost = await rejection(
      hostlessAgent.call('connectors.invoke', {
        binding: 'gmail-alderwick',
        action: 'send_draft',
        input,
        confirmationId: pending.confirmation,
      }),
    );
    expect(noHost.code).toBe('E_NOT_FOUND');
    expect(
      hostless.test.core.store.read((tx) => tx.get('confirmations', pending.confirmation))?.status,
    ).toBe('approved');
    hostlessAgent.close();
  });

  it('L1 a step with confirmation: always forces a confirmation even when the payload hash is pre-approved', async () => {
    const { test, sent } = await started();
    const input = { to: 'lead@example.invalid', body: 'Phase one is $4,000.' };
    await test.core.callAsUser('approvals.grant', {
      binding: 'gmail-alderwick',
      action: 'send_draft',
      risk: 'send_publish',
      constraints: {},
      payloadHashes: [payloadHashOf(input, sha256)],
      expiresAt: new Date(test.core.clock.now().getTime() + 86_400_000).toISOString(),
    });
    const agent = await test.connect();
    // Without the step, the pre-approved hash sends at once.
    expect(
      await statusOf(agent, { binding: 'gmail-alderwick', action: 'send_draft', input }),
    ).toMatchObject({ status: 'ok' });
    // A-0142 step s2 invokes bnd_gmail_ald.send_draft with confirmation: 'always' (03 §5.8).
    expect(
      await statusOf(agent, {
        binding: 'gmail-alderwick',
        action: 'send_draft',
        input,
        actionItemId: 'act_a0142',
      }),
    ).toMatchObject({ status: 'pending_confirmation' });
    expect(sent).toHaveLength(1);
    agent.close();
  });

  it('L3/L4 confirmed sends count toward rate limits, and a changed manifest risk invalidates an earlier approval', async () => {
    const rateLimited = await started();
    const agent = await rateLimited.test.connect();
    const input = { to: 'lead@example.invalid', body: 'Limited send' };
    const pending = (await statusOf(agent, {
      binding: 'gmail-alderwick',
      action: 'send_draft',
      input,
    })) as { confirmation: ConfirmationRequest['id'] };
    // Approve directly in the store so the send runs through connectors.invoke.
    approveConfirmation(rateLimited.test.core.store, rateLimited.test.core.clock, {
      id: pending.confirmation,
    });
    expect(
      await statusOf(agent, {
        binding: 'gmail-alderwick',
        action: 'send_draft',
        input,
        confirmationId: pending.confirmation,
      }),
    ).toMatchObject({ status: 'ok' });
    agent.close();
    await rateLimited.test.dispose();

    // Tight per-minute limit on send_draft: the confirmed run above must count.
    const tight = await startTestCore({
      seed: true,
      connectorCatalog: (binding) => {
        const info = CATALOG(binding);
        if (info?.connectorId !== 'gmail') return info;
        return {
          ...info,
          actions: info.actions.map((action) =>
            action.name === 'send_draft' ? { ...action, rateLimit: { perMinute: 1 } } : action,
          ),
        };
      },
      executeConnectorAction: () => ({ status: 'ok' as const }),
    });
    open.push(tight);
    await tight.core.principals.update({ kind: 'user' }, 'cli-default', {
      scopes: ['read', 'connectors:read', 'connectors:invoke'],
    });
    const tightAgent = await tight.connect();
    const first = (await statusOf(tightAgent, {
      binding: 'gmail-alderwick',
      action: 'send_draft',
      input,
    })) as { confirmation: ConfirmationRequest['id'] };
    approveConfirmation(tight.core.store, tight.core.clock, { id: first.confirmation });
    await statusOf(tightAgent, {
      binding: 'gmail-alderwick',
      action: 'send_draft',
      input,
      confirmationId: first.confirmation,
    });
    const limited = await rejection(
      tightAgent.call('connectors.invoke', {
        binding: 'gmail-alderwick',
        action: 'send_draft',
        input: { ...input, body: 'Second send in the same minute' },
      }),
    );
    expect(limited.code).toBe('E_RATE_LIMIT');
    tightAgent.close();

    // L4: an approval made while the manifest said write_external cannot run after risk changes.
    let currentRisk: 'write_external' | 'send_publish' = 'write_external';
    const shifting = await startTestCore({
      seed: true,
      connectorCatalog: (binding) => {
        const info = CATALOG(binding);
        if (info?.connectorId !== 'gmail') return info;
        return {
          ...info,
          actions: info.actions.map((action) =>
            action.name === 'upsert_event' ? { ...action, risk: currentRisk } : action,
          ),
        };
      },
      executeConnectorAction: () => ({ status: 'ok' as const }),
    });
    open.push(shifting);
    await shifting.core.principals.update({ kind: 'user' }, 'cli-default', {
      scopes: ['read', 'connectors:read', 'connectors:invoke'],
    });
    const shiftingAgent = await shifting.connect();
    const calInput = { calendarId: 'primary', summary: 'Board review' };
    const calPending = (await statusOf(shiftingAgent, {
      binding: 'gmail-alderwick',
      action: 'upsert_event',
      input: calInput,
    })) as { confirmation: ConfirmationRequest['id'] };
    approveConfirmation(shifting.core.store, shifting.core.clock, { id: calPending.confirmation });
    currentRisk = 'send_publish';
    const shifted = await rejection(
      shiftingAgent.call('connectors.invoke', {
        binding: 'gmail-alderwick',
        action: 'upsert_event',
        input: calInput,
        confirmationId: calPending.confirmation,
      }),
    );
    expect(shifted.code).toBe('E_CONFLICT');
    expect(
      shifting.core.store.read((tx) => tx.get('confirmations', calPending.confirmation))?.status,
    ).toBe('approved');
    shiftingAgent.close();
  });

  it('N1 AC-04-05 C-04-07 an approval the app is running cannot run again through invoke by confirmationId', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { test, sent } = await started({ hold: () => held });
    const agent = await test.connect();
    const input = { to: 'lead@example.invalid', body: 'Send exactly once' };
    const pending = (await statusOf(agent, {
      binding: 'gmail-alderwick',
      action: 'send_draft',
      input,
    })) as { confirmation: ConfirmationRequest['id'] };

    // The user approves in the app; the send starts and is held open (a slow real send).
    const approving = test.core.callAsUser('confirmations.approve', { id: pending.confirmation });
    for (let i = 0; i < 100; i += 1) {
      const row = test.core.store.read((tx) => tx.get('confirmations', pending.confirmation));
      if (row?.claimedAt !== undefined) break;
      await new Promise((resolve) => setImmediate(resolve));
    }
    const claimed = test.core.store.read((tx) => tx.get('confirmations', pending.confirmation))!;
    expect(claimed).toMatchObject({ status: 'approved', claimedBy: { kind: 'user' } });

    // R1: the agent invokes with the same confirmationId during the send: refused, not run.
    const second = await rejection(
      agent.call('connectors.invoke', {
        binding: 'gmail-alderwick',
        action: 'send_draft',
        input,
        confirmationId: pending.confirmation,
      }),
    );
    expect(second.code).toBe('E_CONFLICT');
    // Named and unnamed invokes racing each other: still only the app's claim runs.
    const racing = await Promise.allSettled([
      agent.call('connectors.invoke', {
        binding: 'gmail-alderwick',
        action: 'send_draft',
        input,
        confirmationId: pending.confirmation,
      }),
      agent.call('connectors.invoke', { binding: 'gmail-alderwick', action: 'send_draft', input }),
    ]);
    expect(racing.map((entry) => entry.status)).toEqual(['rejected', 'rejected']);

    release();
    await approving;
    expect(sent).toHaveLength(1);
    expect(sent[0]?.confirmationId).toBe(pending.confirmation);
    const after = test.core.store.read((tx) => tx.get('confirmations', pending.confirmation))!;
    expect(after.status).toBe('consumed');
    expect(after.claimedAt).toBeUndefined();
    agent.close();
  });

  it('N1 R1b AC-04-05 an agent waiting with waitSeconds while the app runs the approval sends once', async () => {
    const clock = new FakeTimerClock('2026-12-14T09:00:00.000Z');
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { test, sent } = await started({ clock, hold: () => held });
    const agent = await test.connect();
    const input = { to: 'lead@example.invalid', body: 'Wait, then send once' };
    const pending = (await statusOf(agent, {
      binding: 'gmail-alderwick',
      action: 'send_draft',
      input,
    })) as { confirmation: ConfirmationRequest['id'] };

    const startupTimers = clock.pending;
    const waiting = agent
      .call('connectors.invoke', {
        binding: 'gmail-alderwick',
        action: 'send_draft',
        input,
        confirmationId: pending.confirmation,
        waitSeconds: 30,
      })
      .then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      );
    for (let i = 0; i < 100 && clock.pending <= startupTimers; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(clock.pending).toBeGreaterThan(startupTimers);

    // The user approves in the app; its send is held past several of the agent's polls.
    const approving = test.core.callAsUser('confirmations.approve', { id: pending.confirmation });
    for (let tick = 0; tick < 3; tick += 1) {
      await clock.advance(1000);
      for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
    }
    expect(sent).toHaveLength(0);
    release();
    await approving;
    await clock.advance(1000);
    const outcome = await waiting;
    // The agent never sends a second time: the app's run consumed the approval.
    expect(outcome.ok).toBe(false);
    expect(outcome.ok === false && (outcome.error as { code: string }).code).toBe('E_CONFLICT');
    expect(sent).toHaveLength(1);
    agent.close();
  });

  it('N2 another principal can neither run nor burn an approval by naming its confirmationId', async () => {
    const { test, sent, addPrincipal } = await started({ withExecutor: false });
    await addPrincipal('ald-agent', ['ws_ald']);
    const owner = await test.connect();
    const other = await test.connect('ald-agent');
    const input = { to: 'lead@example.invalid', body: 'Owner draft' };
    const pending = (await statusOf(owner, {
      binding: 'gmail-alderwick',
      action: 'send_draft',
      input,
    })) as { confirmation: ConfirmationRequest['id'] };
    approveConfirmation(test.core.store, test.core.clock, { id: pending.confirmation });

    // The other principal can see the request (same workstream) but not use it.
    const seen = (await other.call('confirmations.get', { id: pending.confirmation })) as {
      confirmation: ConfirmationRequest;
    };
    expect(seen.confirmation.status).toBe('approved');
    for (const attempt of [input, { ...input, body: 'Changed by another agent' }]) {
      const refused = await rejection(
        other.call('connectors.invoke', {
          binding: 'gmail-alderwick',
          action: 'send_draft',
          input: attempt,
          confirmationId: pending.confirmation,
        }),
      );
      expect(refused.code).toBe('E_FORBIDDEN');
    }
    // The owner's own mismatched payload is refused without destroying the approval either.
    const mismatch = await rejection(
      owner.call('connectors.invoke', {
        binding: 'gmail-alderwick',
        action: 'send_draft',
        input: { ...input, body: 'Owner edit' },
        confirmationId: pending.confirmation,
      }),
    );
    expect(mismatch.code).toBe('E_PAYLOAD_CHANGED');
    expect(
      test.core.store.read((tx) => tx.get('confirmations', pending.confirmation))?.status,
    ).toBe('approved');
    expect(sent).toEqual([]);
    owner.close();
    other.close();
  });

  it('low: grant refuses an action outside the manifest or a wrong risk, invoke refuses a blank reason, and a refused principal learns no schema', async () => {
    const { test, addPrincipal } = await started();
    const expiresAt = new Date(test.core.clock.now().getTime() + 86_400_000).toISOString();
    await expect(
      test.core.callAsUser('approvals.grant', {
        binding: 'gmail-alderwick',
        action: 'no_such_action',
        risk: 'write_external',
        constraints: {},
        expiresAt,
      }),
    ).rejects.toMatchObject({ code: 'E_PERMISSION' });
    await expect(
      test.core.callAsUser('approvals.grant', {
        binding: 'gmail-alderwick',
        action: 'delete_event',
        risk: 'write_external',
        constraints: {},
        expiresAt,
      }),
    ).rejects.toMatchObject({ code: 'E_USAGE' });

    const agent = await test.connect();
    const blank = await rejection(
      agent.call('connectors.invoke', {
        binding: 'gmail-alderwick',
        action: 'delete_event',
        input: { calendarId: 'primary', ccInstanceId: 'mtg_m0042' },
        reason: '   ',
      }),
    );
    expect(blank.code).toBe('E_USAGE');

    // A principal refused by rule 3 gets E_FORBIDDEN for invalid input, never the schema's
    // E_USAGE, and the refusal names no workstream it may not see.
    await addPrincipal('qlm-schema-probe', ['ws_qlm']);
    const probe = await test.connect('qlm-schema-probe');
    const refused = await rejection(
      probe.call('connectors.invoke', {
        binding: 'gcal-private',
        action: 'upsert_event',
        input: { not: 'valid' },
      }),
    );
    expect(refused.code).toBe('E_FORBIDDEN');
    expect(refused.message).not.toContain('ws_private');
    const invalid = await rejection(
      probe.call('connectors.invoke', {
        binding: 'gmail-alderwick',
        action: 'send_draft',
        input: { wrong: true },
      }),
    );
    expect(invalid.code).toBe('E_FORBIDDEN');
    probe.close();
    agent.close();
  });

  it('low L4: an unnamed invoke never runs an approval made at an older manifest risk', async () => {
    let currentRisk: 'write_external' | 'send_publish' = 'write_external';
    const sent: ConnectorInvocation[] = [];
    const shifting = await startTestCore({
      seed: true,
      connectorCatalog: (binding) => {
        const info = CATALOG(binding);
        if (info?.connectorId !== 'gmail') return info;
        return {
          ...info,
          actions: info.actions.map((action) =>
            action.name === 'upsert_event' ? { ...action, risk: currentRisk } : action,
          ),
        };
      },
      executeConnectorAction: (invocation) => {
        sent.push(invocation);
        return { status: 'ok' as const };
      },
    });
    open.push(shifting);
    await shifting.core.principals.update({ kind: 'user' }, 'cli-default', {
      scopes: ['read', 'connectors:read', 'connectors:invoke'],
    });
    const agent = await shifting.connect();
    const input = { calendarId: 'primary', summary: 'Board review' };
    const pending = (await statusOf(agent, {
      binding: 'gmail-alderwick',
      action: 'upsert_event',
      input,
    })) as { confirmation: ConfirmationRequest['id'] };
    approveConfirmation(shifting.core.store, shifting.core.clock, { id: pending.confirmation });
    currentRisk = 'send_publish';
    const again = await statusOf(agent, {
      binding: 'gmail-alderwick',
      action: 'upsert_event',
      input,
    });
    expect(again.status).toBe('pending_confirmation');
    expect(again.confirmation).not.toBe(pending.confirmation);
    expect(sent).toEqual([]);
    agent.close();
  });

  it('nits: grant dedup ignores constraint key order, and waitSeconds waits for the decision', async () => {
    const clock = new FakeTimerClock('2026-12-14T09:00:00.000Z');
    const { test } = await started({ withExecutor: false, clock });
    const expiresAt = new Date(clock.now().getTime() + 86_400_000).toISOString();
    const first = (await test.core.callAsUser('approvals.grant', {
      binding: 'gmail-alderwick',
      action: 'upsert_event',
      risk: 'write_external',
      constraints: { calendarId: 'primary', ccOwnedOnly: true },
      expiresAt,
    })) as { status: string; approval: StandingApproval };
    const second = (await test.core.callAsUser('approvals.grant', {
      binding: 'gmail-alderwick',
      action: 'upsert_event',
      risk: 'write_external',
      constraints: { ccOwnedOnly: true, calendarId: 'primary' },
      expiresAt,
    })) as { status: string; approval: StandingApproval };
    expect(second).toEqual({ status: 'no-op', approval: first.approval });

    const agent = await test.connect();
    const input = { to: 'lead@example.invalid', body: 'Wait for me' };
    const waiting = agent
      .call('connectors.invoke', {
        binding: 'gmail-alderwick',
        action: 'send_draft',
        input,
        waitSeconds: 5,
      })
      .then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      );
    // Let the socket call reach the core, write the request and register its poll timer.
    const startupTimers = clock.pending;
    let id: ConfirmationRequest['id'] | undefined;
    for (let i = 0; i < 100 && (id === undefined || clock.pending <= startupTimers); i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
      id = test.core.store.read((tx) => tx.list('confirmations')[0]?.id);
    }
    expect(id).toBeDefined();
    expect(clock.pending).toBeGreaterThan(startupTimers);
    approveConfirmation(test.core.store, clock, { id: id! });
    await clock.advance(1000);
    // No Connector Host in this core: once approved, waitSeconds attempts the run and reports
    // E_NOT_FOUND rather than ignoring waitSeconds and returning pending_confirmation at once.
    const outcome = await waiting;
    expect(outcome.ok).toBe(false);
    expect(outcome.ok === false && (outcome.error as { code: string }).code).toBe('E_NOT_FOUND');
    agent.close();
  });
});

async function qlmAndCliInvoke(test: TestCore): Promise<ConfirmationRequest> {
  const cli = await test.connect();
  const pending = (await cli.call('connectors.invoke', {
    binding: 'gmail-alderwick',
    action: 'send_draft',
    input: { to: 'lead@example.invalid', body: 'Alderwick quarterly numbers' },
  })) as { confirmation: ConfirmationRequest['id'] };
  cli.close();
  return test.core.store.read((tx) =>
    tx.get('confirmations', pending.confirmation),
  ) as unknown as ConfirmationRequest;
}
