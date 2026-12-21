/**
 * Standing approvals and pre-approved payloads (04 §7.4, C-04-07, C-04-11, 02 §9.2 rule 5)
 * and typed reasons for destructive actions (04 §7.2 rule 6).
 */
import fs from 'node:fs';
import path from 'node:path';
import { MessageChannel } from 'node:worker_threads';

import { payloadHashOf } from '@cc/policy';
import type {
  ConfirmationRequest,
  MeetingInstance,
  MeetingSeries,
  StandingApproval,
} from '@cc/schemas';
import { afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';

import type { ConfirmationIntent } from '../src/confirm-intents.js';
import type { ConnectorInvocation } from '../src/policy.js';
import type { UiResponse } from '../src/ui-port.js';
import { rejection, repoRoot, startTestCore, type TestCore } from './helpers.js';

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

const CATALOG = (binding: { id: string; label: string; connectorId: string }) => ({
  bindingId: binding.id as never,
  label: binding.label,
  connectorId: binding.connectorId,
  grantedScopes: ['calendar.events'],
  workstreamIds: ['ws_ald' as never],
  confirmationOverrides: {},
  actions: [
    {
      name: 'upsert_event',
      risk: 'write_external' as const,
      confirmation: 'policy' as const,
      requiredOAuthScopes: ['calendar.events'],
    },
    { name: 'delete_event', risk: 'destructive' as const, confirmation: 'policy' as const },
    { name: 'send_draft', risk: 'send_publish' as const, confirmation: 'policy' as const },
  ],
});

const open: TestCore[] = [];
const channels: MessageChannel[] = [];
afterEach(async () => {
  for (const channel of channels.splice(0)) {
    channel.port1.close();
    channel.port2.close();
  }
  for (const test of open.splice(0)) await test.dispose();
});

async function started() {
  const sent: ConnectorInvocation[] = [];
  const test = await startTestCore({
    seed: true,
    connectorCatalog: CATALOG,
    executeConnectorAction: (invocation) => {
      sent.push(invocation);
      return { status: 'ok' as const };
    },
  });
  open.push(test);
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
  const uiIntent = async (method: string, params?: unknown): Promise<ConfirmationIntent> => {
    const answer = (await ui(method, params)) as {
      status: string;
      intent: ConfirmationIntent;
    };
    expect(answer.status).toBe('needs_confirmation');
    return answer.intent;
  };
  return { test, sent, ui, uiIntent };
}

/**
 * Materialises a CC meeting series and instance routed to `(bnd_gmail_ald, primary)`, as the
 * rhythm engine does (02 §9). Ownership comes from these server records, never the caller.
 */
function seedCcCalendarEvent(test: TestCore) {
  const nowIso = test.core.clock.now().toISOString();
  // A week ahead of the clock: the standing approval a batch grants expires a day after the
  // batch's last instance ends, so a fixed date would expire it once that date passed.
  const start = new Date(test.core.clock.now().getTime() + 7 * 86_400_000);
  const startIso = start.toISOString();
  const endIso = new Date(start.getTime() + 60 * 60_000).toISOString();
  const workspaceId = test.core.store.read((tx) => tx.list('workspace', { limit: 1 })[0]!.id);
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
    occurrenceStart: startIso,
    scheduledStart: startIso,
    scheduledEnd: endIso,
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
  return {
    series,
    instance,
    upsertInput: {
      calendarId: 'primary',
      ccInstanceId: instance.id,
      ccSeriesId: series.id,
      ccWorkspaceHash: sha256(workspaceId),
      summary: '[CC] Weekly CEO review',
    },
  };
}

describe('04 §7.4 standing approvals and pre-approved payloads', () => {
  it('C-04-12 approvals.grant is Tier H from the UI; a granted write_external approval allows matching invokes up to maxPerDay until revoked', async () => {
    const { test, sent, ui, uiIntent } = await started();
    const agent = await test.connect();
    const expiresAt = new Date(test.core.clock.now().getTime() + 7 * 86_400_000).toISOString();
    const grant = {
      binding: 'gmail-alderwick',
      action: 'upsert_event',
      risk: 'write_external',
      constraints: { calendarId: 'primary', ccOwnedOnly: true, maxPerDay: 2 },
      expiresAt,
    };

    const intent = await uiIntent('approvals.grant', grant);
    expect(((await ui('approvals.list', {})) as { total: number }).total).toBe(0);
    const granted = (await test.core.approveIntent(intent.id, intent.payloadHash)) as {
      approval: StandingApproval;
    };
    expect(granted.approval.id).toMatch(/^sap_/);

    const { upsertInput: event } = seedCcCalendarEvent(test);
    for (let i = 0; i < 2; i += 1) {
      const result = (await agent.call('connectors.invoke', {
        binding: 'gmail-alderwick',
        action: 'upsert_event',
        input: event,
      })) as { status: string };
      expect(result.status).toBe('ok');
    }
    // The third write today exceeds maxPerDay and asks for confirmation instead.
    const third = (await agent.call('connectors.invoke', {
      binding: 'gmail-alderwick',
      action: 'upsert_event',
      input: event,
    })) as { status: string };
    expect(third.status).toBe('pending_confirmation');
    expect(sent).toHaveLength(2);

    const revoked = await ui('approvals.revoke', { id: granted.approval.id });
    expect(revoked).toEqual({ status: 'ok' });
    expect(((await ui('approvals.list', {})) as { total: number }).total).toBe(0);
    agent.close();
  });

  it('04 §7.4 rules 2 and 3 refuse scope-based send_publish and non-calendar destructive grants in the handler itself, not only the Tier H preview', async () => {
    const { test, ui, uiIntent } = await started();
    const expiresAt = new Date(test.core.clock.now().getTime() + 86_400_000).toISOString();
    // callAsUser bypasses the UI port's Tier H intent and hits the approvals.grant handler.
    for (const viaUi of [false, true]) {
      const call = (params: unknown): Promise<unknown> =>
        viaUi ? ui('approvals.grant', params) : test.core.callAsUser('approvals.grant', params);
      const send = await rejection(
        call({
          binding: 'gmail-alderwick',
          action: 'send_draft',
          risk: 'send_publish',
          constraints: {},
          expiresAt,
        }),
      );
      expect(send.code).toBe('E_FORBIDDEN');
      const destructive = await rejection(
        call({
          binding: 'gmail-alderwick',
          action: 'delete_event',
          risk: 'destructive',
          constraints: {},
          expiresAt,
        }),
      );
      expect(destructive.code).toBe('E_FORBIDDEN');
      const unscopedDelete = await rejection(
        call({
          binding: 'gmail-alderwick',
          action: 'delete_event',
          risk: 'destructive',
          constraints: { calendarId: 'primary' },
          expiresAt,
        }),
      );
      expect(unscopedDelete.code).toBe('E_FORBIDDEN');
      const wrongRiskParams = {
        binding: 'gmail-alderwick',
        action: 'send_draft',
        risk: 'write_external',
        constraints: {},
        expiresAt,
      };
      if (viaUi) {
        const intent = await uiIntent('approvals.grant', wrongRiskParams);
        const wrongRisk = await rejection(test.core.approveIntent(intent.id, intent.payloadHash));
        expect(wrongRisk.code).toBe('E_USAGE');
      } else {
        const wrongRisk = await rejection(call(wrongRiskParams));
        expect(wrongRisk.code).toBe('E_USAGE');
      }
    }
  });

  it('C-04-07 a pre-approved payload hash sends that exact draft without a prompt, and edited text still prompts', async () => {
    const { test, sent } = await started();
    const agent = await test.connect();
    const draft = { to: 'lead@example.invalid', body: 'Approved announcement' };
    await test.core.callAsUser('approvals.grant', {
      binding: 'gmail-alderwick',
      action: 'send_draft',
      risk: 'send_publish',
      constraints: {},
      payloadHashes: [payloadHashOf(draft, sha256)],
      expiresAt: new Date(test.core.clock.now().getTime() + 86_400_000).toISOString(),
    });

    const sentResult = (await agent.call('connectors.invoke', {
      binding: 'gmail-alderwick',
      action: 'send_draft',
      input: draft,
    })) as { status: string };
    expect(sentResult.status).toBe('ok');
    expect(sent).toHaveLength(1);

    const edited = (await agent.call('connectors.invoke', {
      binding: 'gmail-alderwick',
      action: 'send_draft',
      input: { ...draft, body: 'Changed announcement' },
    })) as { status: string };
    expect(edited.status).toBe('pending_confirmation');
    expect(sent).toHaveLength(1);
    agent.close();
  });

  it('04 §7.2 rule 6 a destructive confirmation needs a typed reason, then runs once', async () => {
    const { test, sent, uiIntent } = await started();
    const agent = await test.connect();
    const pending = (await agent.call('connectors.invoke', {
      binding: 'gmail-alderwick',
      action: 'delete_event',
      input: { calendarId: 'primary', eventId: 'evt_1', ccOwned: true },
    })) as { status: string; confirmation: ConfirmationRequest['id'] };
    expect(pending.status).toBe('pending_confirmation');

    const intent = await uiIntent('confirmations.approve', { id: pending.confirmation });
    await expect(test.core.approveIntent(intent.id, intent.payloadHash)).rejects.toMatchObject({
      code: 'E_USAGE',
    });
    const blank = await uiIntent('confirmations.approve', {
      id: pending.confirmation,
      decisionNote: '   ',
    });
    await expect(test.core.approveIntent(blank.id, blank.payloadHash)).rejects.toMatchObject({
      code: 'E_USAGE',
    });
    expect(sent).toHaveLength(0);

    const confirmed = await uiIntent('confirmations.approve', {
      id: pending.confirmation,
      decisionNote: 'Series was dropped in the weekly review',
    });
    await test.core.approveIntent(confirmed.id, confirmed.payloadHash);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.confirmationId).toBe(pending.confirmation);
    agent.close();
  });

  it('02 §9.2 rule 5 approving a calendar batch creates a CC-owned, no-attendee standing approval on that calendar', async () => {
    const { test, sent } = await started();
    const { series, upsertInput } = seedCcCalendarEvent(test);
    const nowIso = test.core.clock.now().toISOString();
    const tomorrowIso = new Date(test.core.clock.now().getTime() + 86_400_000).toISOString();
    test.core.store.command({ actor: { kind: 'user' } }, (tx) => {
      tx.insert('confirmations', {
        id: 'cfm_01KA0000000000000000000001',
        createdAt: nowIso,
        expiresAt: tomorrowIso,
        requestedBy: { kind: 'user' },
        subject: {
          kind: 'calendar_batch',
          seriesIds: [series.id],
          eventCount: 12,
          calendarId: 'primary',
        },
        payloadPreview: '12 calendar events on primary',
        payloadHash: 'b'.repeat(64),
        payload: {},
        status: 'pending',
        createdBy: { kind: 'user' },
        updatedAt: nowIso,
        updatedBy: { kind: 'user' },
        version: 1,
      });
      tx.event({
        type: 'confirmation.requested',
        entity: { kind: 'confirmation', id: 'cfm_01KA0000000000000000000001' },
      });
    });

    await test.core.callAsUser('confirmations.approve', {
      id: 'cfm_01KA0000000000000000000001',
    });
    const approvals = (await test.core.callAsUser('approvals.list', {})) as {
      approvals: StandingApproval[];
    };
    expect(approvals.approvals).toHaveLength(1);
    expect(approvals.approvals[0]).toMatchObject({
      bindingId: 'bnd_gmail_ald',
      action: 'upsert_event',
      risk: 'write_external',
      constraints: { ccOwnedOnly: true, calendarId: 'primary', noAttendees: true },
    });

    // Later reconciliation of a CC-owned event on primary runs without a prompt; an event
    // with attendees (or not owned by CC) still needs its own confirmation.
    const agent = await test.connect();
    const owned = (await agent.call('connectors.invoke', {
      binding: 'gmail-alderwick',
      action: 'upsert_event',
      input: upsertInput,
    })) as { status: string };
    expect(owned.status).toBe('ok');
    const external = (await agent.call('connectors.invoke', {
      binding: 'gmail-alderwick',
      action: 'upsert_event',
      input: { calendarId: 'primary', ccOwned: true, summary: 'Client call' },
    })) as { status: string };
    expect(external.status).toBe('pending_confirmation');
    expect(sent).toHaveLength(1);
    agent.close();
  });
});
