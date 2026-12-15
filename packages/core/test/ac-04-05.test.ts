/**
 * AC-04-05 (04 §7.3 rules 1 to 3, C-04-07):
 * "Editing an approved draft's text before sending fails the send with E_PAYLOAD_CHANGED,
 * and creates a new confirmation request."
 *
 * These tests run against a real core with a fixture `gmail` manifest (`send_draft` is
 * `send_publish` with `confirmation: 'always'`, 09 P2-08) and a recording executor. Calls
 * arrive over the real socket as an agent principal and over the UI port as the user; Tier H
 * approvals complete only through `approveIntent`, as the app shell does.
 */
import { MessageChannel } from 'node:worker_threads';

import { payloadHashOf } from '@cc/policy';
import type { ConfirmationRequest } from '@cc/schemas';
import { afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';

import type { ConfirmationIntent } from '../src/confirm-intents.js';
import type { ConnectorInvocation } from '../src/policy.js';
import type { UiResponse } from '../src/ui-port.js';
import { rejection, startTestCore, type TestCore } from './helpers.js';

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

const GMAIL_CATALOG = (binding: { id: string; label: string; connectorId: string }) =>
  binding.connectorId === 'gmail'
    ? {
        bindingId: binding.id as never,
        label: binding.label,
        connectorId: 'gmail',
        grantedScopes: [],
        workstreamIds: ['ws_ald' as never],
        confirmationOverrides: {},
        actions: [
          { name: 'search_messages', risk: 'read' as const, confirmation: 'policy' as const },
          {
            name: 'create_draft',
            risk: 'write_external_draft' as const,
            confirmation: 'policy' as const,
          },
          {
            name: 'send_draft',
            risk: 'send_publish' as const,
            confirmation: 'always' as const,
          },
        ],
      }
    : undefined;

const ORIGINAL = {
  draftId: 'd-1',
  to: 'lead@example.invalid',
  subject: 'Revised proposal',
  body: 'Phase one is $4,000.',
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
  withExecutor: boolean,
): Promise<{ test: TestCore; sent: ConnectorInvocation[] }> {
  const sent: ConnectorInvocation[] = [];
  const test = await startTestCore({
    seed: true,
    connectorCatalog: GMAIL_CATALOG,
    ...(withExecutor
      ? {
          executeConnectorAction: (invocation: ConnectorInvocation) => {
            sent.push(invocation);
            return { status: 'ok' as const, runId: 'run_01KA0000000000000000000000' as never };
          },
        }
      : {}),
  });
  open.push(test);
  await test.core.principals.create(
    { kind: 'user' },
    {
      name: 'sender',
      kind: 'mcp_client',
      scopes: ['read', 'connectors:read', 'connectors:invoke'],
    },
  );
  return { test, sent };
}

function uiClient(test: TestCore) {
  const channel = new MessageChannel();
  test.core.serveUi({
    postMessage: (message) => channel.port1.postMessage(message),
    onMessage: (listener) => channel.port1.on('message', listener),
  });
  let next = 0;
  const waiting = new Map<number, (response: UiResponse) => void>();
  channel.port2.on('message', (response: UiResponse) => {
    if (response.id !== null && typeof response.id === 'number')
      waiting.get(response.id)?.(response);
  });
  channels.push(channel);
  const call = async (method: string, params?: unknown): Promise<unknown> => {
    const id = ++next;
    const response = await new Promise<UiResponse>((resolve) => {
      waiting.set(id, resolve);
      channel.port2.postMessage({ id, method, ...(params === undefined ? {} : { params }) });
    });
    if ('error' in response) throw Object.assign(new Error(response.error.message), response.error);
    return response.result;
  };
  return {
    call,
    async approve(id: ConfirmationRequest['id'], extra: Record<string, unknown> = {}) {
      const answer = (await call('confirmations.approve', { id, ...extra })) as {
        status: string;
        intent: ConfirmationIntent;
      };
      expect(answer.status).toBe('needs_confirmation');
      return test.core.approveIntent(answer.intent.id, answer.intent.payloadHash);
    },
  };
}

async function getConfirmation(test: TestCore, id: string): Promise<ConfirmationRequest> {
  const client = await test.connect('sender');
  try {
    const result = (await client.call('confirmations.get', { id })) as {
      confirmation: ConfirmationRequest;
    };
    return result.confirmation;
  } finally {
    client.close();
  }
}

describe('AC-04-05 payload-bound confirmations (04 §7.3, C-04-07)', () => {
  it('AC-04-05 C-04-07 a send_publish invoke waits for confirmation; approving and shell-confirming sends the exact payload once', async () => {
    const { test, sent } = await started(true);
    const agent = await test.connect('sender');
    const input = { ...ORIGINAL };

    const first = (await agent.call('connectors.invoke', {
      binding: 'gmail-alderwick',
      action: 'send_draft',
      input,
    })) as { status: string; confirmation: ConfirmationRequest['id']; expires: string };
    expect(first.status).toBe('pending_confirmation');
    expect(first.confirmation).toMatch(/^cfm_/);
    expect(sent).toEqual([]);

    // 04 §7.3 rule 3: repeating the same operation with the same payload returns the same request.
    const repeat = (await agent.call('connectors.invoke', {
      binding: 'gmail-alderwick',
      action: 'send_draft',
      input,
    })) as { confirmation: string };
    expect(repeat.confirmation).toBe(first.confirmation);

    const request = await getConfirmation(test, first.confirmation);
    expect(request.payloadPreview).toContain('Phase one is $4,000.');
    expect(request.payloadHash).toBe(payloadHashOf(input, sha256));

    // Approving from the UI port is Tier H: it issues an intent and sends nothing yet.
    const ui = uiClient(test);
    const intentAnswer = (await ui.call('confirmations.approve', {
      id: first.confirmation,
      payloadHash: request.payloadHash,
    })) as { status: string; intent: ConfirmationIntent };
    expect(intentAnswer.status).toBe('needs_confirmation');
    expect(intentAnswer.intent.preview).toContain('Phase one is $4,000.');
    expect(sent).toEqual([]);

    const approved = (await test.core.approveIntent(
      intentAnswer.intent.id,
      intentAnswer.intent.payloadHash,
    )) as { confirmation: ConfirmationRequest };
    expect(approved.confirmation.status).toBe('consumed');
    expect(sent).toHaveLength(1);
    expect(sent[0]?.input).toEqual(input);
    agent.close();
  });

  it('AC-04-05 editing an approved draft before sending fails with E_PAYLOAD_CHANGED and creates a new confirmation request', async () => {
    // No executor yet (the Connector Host arrives in P2-02): approval stores the single-use
    // approval, and the send happens later through `connectors.invoke`.
    const { test, sent } = await started(false);
    const agent = await test.connect('sender');
    const ui = uiClient(test);

    const pending = (await agent.call('connectors.invoke', {
      binding: 'gmail-alderwick',
      action: 'send_draft',
      input: ORIGINAL,
    })) as { confirmation: ConfirmationRequest['id'] };
    const reviewed = await getConfirmation(test, pending.confirmation);
    await ui.approve(pending.confirmation, { payloadHash: reviewed.payloadHash });
    expect((await getConfirmation(test, pending.confirmation)).status).toBe('approved');

    // The draft's text is edited before sending: the approved hash no longer matches.
    const edited = { ...ORIGINAL, body: 'Phase one is $3,000.' };
    const failure = await rejection(
      agent.call('connectors.invoke', {
        binding: 'gmail-alderwick',
        action: 'send_draft',
        input: edited,
        confirmationId: pending.confirmation,
      }),
    );
    expect(failure.code).toBe('E_PAYLOAD_CHANGED');

    // The old approval is consumed and cannot be used again, even with its original text.
    expect((await getConfirmation(test, pending.confirmation)).status).toBe('consumed');
    const reuse = await rejection(
      agent.call('connectors.invoke', {
        binding: 'gmail-alderwick',
        action: 'send_draft',
        input: ORIGINAL,
        confirmationId: pending.confirmation,
      }),
    );
    expect(reuse.code).toBe('E_CONFLICT');
    expect(sent).toEqual([]);

    // A new confirmation request was created for the edited text, named in the error help.
    const listed = (await agent.call('confirmations.list', { status: 'pending' })) as {
      confirmations: ConfirmationRequest[];
      total: number;
    };
    expect(listed.total).toBe(1);
    const next = listed.confirmations[0]!;
    expect(next.id).not.toBe(pending.confirmation);
    expect(next.payload?.['body']).toBe('Phase one is $3,000.');
    expect(next.payloadHash).toBe(payloadHashOf(edited, sha256));
    expect(failure.help.join('\n')).toContain(next.id);
    expect(failure.help.join('\n')).toContain(`commandcenter://confirmations/${next.id}`);

    // Without a confirmation ID, invoking different text never burns the approved $3,000
    // request: it gets its own pending request, and $3,000 still sends when its hash matches.
    await ui.approve(next.id, { payloadHash: next.payloadHash });
    const other = (await agent.call('connectors.invoke', {
      binding: 'gmail-alderwick',
      action: 'send_draft',
      input: { ...edited, body: 'Phase one is $2,000.' },
    })) as { status: string; confirmation: ConfirmationRequest['id'] };
    expect(other.status).toBe('pending_confirmation');
    expect(other.confirmation).not.toBe(next.id);
    expect((await getConfirmation(test, next.id)).status).toBe('approved');
    expect(sent).toEqual([]);
    agent.close();
  });

  it('AC-04-05 04 §7.3 rule 1 editing the payload in the app binds and sends only the edited text', async () => {
    const { test, sent } = await started(true);
    const agent = await test.connect('sender');
    const ui = uiClient(test);

    const pending = (await agent.call('connectors.invoke', {
      binding: 'gmail-alderwick',
      action: 'send_draft',
      input: ORIGINAL,
    })) as { confirmation: ConfirmationRequest['id'] };

    const edited = { ...ORIGINAL, body: 'Phase one is $4,000, paid in two parts.' };
    const result = (await ui.approve(pending.confirmation, { editedPayload: edited })) as {
      confirmation: ConfirmationRequest;
    };
    expect(result.confirmation.status).toBe('consumed');
    expect(sent).toHaveLength(1);
    expect(sent[0]?.input).toEqual(edited);

    // A mismatched reviewed hash is refused with E_PAYLOAD_CHANGED and sends nothing.
    const second = (await agent.call('connectors.invoke', {
      binding: 'gmail-alderwick',
      action: 'send_draft',
      input: ORIGINAL,
    })) as { confirmation: ConfirmationRequest['id'] };
    const stale = await rejection(
      ui.call('confirmations.approve', {
        id: second.confirmation,
        payloadHash: payloadHashOf(edited, sha256),
      }),
    );
    expect(stale.code).toBe('E_PAYLOAD_CHANGED');
    expect(sent).toHaveLength(1);
    agent.close();
  });

  it('AC-04-05 every non-read evaluation is recorded as a policy.evaluated event with its result (04 §7.2)', async () => {
    const { test } = await started(true);
    const agent = await test.connect('sender');
    await agent.call('connectors.invoke', {
      binding: 'gmail-alderwick',
      action: 'search_messages',
      input: { query: 'in:inbox' },
    });
    await agent.call('connectors.invoke', {
      binding: 'gmail-alderwick',
      action: 'send_draft',
      input: ORIGINAL,
    });
    const evaluated = test.core.store
      .read((tx) => tx.events())
      .filter((event) => event.type === 'policy.evaluated');
    // The read evaluation writes no event; the send_publish confirmation writes one.
    expect(evaluated).toHaveLength(1);
    expect(evaluated[0]).toMatchObject({
      actor: { kind: 'agent' },
      after: { action: 'send_draft', risk: 'send_publish', result: 'confirm' },
    });
    agent.close();
  });
});
