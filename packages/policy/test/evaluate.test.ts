/**
 * The Policy Engine's evaluation order and risk classes (04 §7.1, §7.2, §7.4, C-05-02,
 * C-04-07, C-04-11). Pure tests: the clock and SHA-256 are passed in.
 */
import { createHash } from 'node:crypto';

import type { StandingApproval } from '@cc/schemas';
import { describe, expect, it } from 'vitest';

import {
  canonicalJson,
  evaluatePolicy,
  payloadHashOf,
  standingApprovalGrantProblem,
  type BindingPolicyInfo,
  type ConnectorActionInfo,
  type PolicyAgent,
  type PolicyOperation,
} from '../src/index.js';

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
const NOW = '2026-12-14T09:00:00.000Z';

const ACTIONS: readonly ConnectorActionInfo[] = [
  { name: 'list_events', risk: 'read', confirmation: 'policy' },
  { name: 'create_draft', risk: 'write_external_draft', confirmation: 'policy' },
  {
    name: 'upsert_event',
    risk: 'write_external',
    confirmation: 'policy',
    requiredOAuthScopes: ['calendar.events'],
  },
  { name: 'send_draft', risk: 'send_publish', confirmation: 'policy' },
  { name: 'create_issue', risk: 'send_publish', confirmation: 'policy' },
  { name: 'delete_event', risk: 'destructive', confirmation: 'policy' },
  { name: 'create_key', risk: 'credential', confirmation: 'policy' },
  { name: 'pay_invoice', risk: 'financial', confirmation: 'policy' },
];

const GCAL: BindingPolicyInfo = {
  bindingId: 'bnd_gcal_main',
  label: 'gcal-main',
  connectorId: 'google-calendar',
  grantedScopes: ['calendar.events'],
  workstreamIds: ['ws_ald'],
  confirmationOverrides: {},
  actions: ACTIONS,
};

const AGENT: PolicyAgent = {
  kind: 'agent',
  principalId: 'agt_claude',
  principalName: 'claude-code',
  scopes: ['read', 'connectors:read', 'connectors:invoke'],
  workstreamFilter: 'all',
};

function approval(overrides: Partial<StandingApproval>): StandingApproval {
  return {
    id: 'sap_01KA0000000000000000000000',
    bindingId: 'bnd_gcal_main',
    action: 'upsert_event',
    risk: 'write_external',
    constraints: {},
    createdAt: '2026-12-01T00:00:00Z',
    expiresAt: '2027-01-01T00:00:00Z',
    createdBy: { kind: 'user' },
    ...overrides,
  };
}

function op(overrides: Partial<PolicyOperation>): PolicyOperation {
  return {
    method: 'connectors.invoke',
    humanOnly: false,
    requiredScope: 'connectors:read',
    actor: AGENT,
    now: NOW,
    binding: GCAL,
    action: 'list_events',
    payload: {},
    ...overrides,
  };
}

describe('04 §7.2 evaluation order: the first rule that decides wins', () => {
  it('1. human-only beats missing scope; 2. missing scope beats workstream filter', () => {
    const noRead: PolicyAgent = { ...AGENT, scopes: ['read'], workstreamFilter: ['ws_qlm'] };
    const human = evaluatePolicy(
      op({ humanOnly: true, actor: noRead, action: 'missing' }),
      [],
      sha256,
    );
    expect(human).toMatchObject({ kind: 'deny', code: 'E_HUMAN_REQUIRED' });

    const methodScope = evaluatePolicy(op({ actor: noRead, action: 'list_events' }), [], sha256);
    expect(methodScope).toMatchObject({ kind: 'deny', code: 'E_FORBIDDEN' });
    expect(methodScope.kind === 'deny' && methodScope.message).toContain('connectors:read');

    const noInvoke: PolicyAgent = { ...AGENT, scopes: ['read', 'connectors:read'] };
    const scope = evaluatePolicy(
      op({ actor: noInvoke, action: 'send_draft', payload: {} }),
      [],
      sha256,
    );
    expect(scope).toMatchObject({ kind: 'deny', code: 'E_FORBIDDEN' });
    expect(scope.kind === 'deny' && scope.message).toContain('connectors:invoke');
  });

  it('3. workstream filter beats 4. missing manifest action; 4. missing OAuth scope beats 5. rate limit', () => {
    const filtered = evaluatePolicy(
      op({ actor: { ...AGENT, workstreamFilter: ['ws_qlm'] }, action: 'missing' }),
      [],
      sha256,
    );
    expect(filtered).toMatchObject({ kind: 'deny', code: 'E_FORBIDDEN' });

    const rateLimited = ACTIONS.map((action) =>
      action.name === 'upsert_event' ? { ...action, rateLimit: { perMinute: 1 } } : action,
    );
    const missingScope = evaluatePolicy(
      op({
        binding: { ...GCAL, grantedScopes: [], actions: rateLimited },
        action: 'upsert_event',
        recentInvocations: [NOW],
      }),
      [],
      sha256,
    );
    expect(missingScope).toMatchObject({ kind: 'deny', code: 'E_PERMISSION' });
  });

  it('5. rate limit denies with a retry time before 6. risk confirm', () => {
    const limited = ACTIONS.map((action) =>
      action.name === 'send_draft' ? { ...action, rateLimit: { perHour: 2 } } : action,
    );
    const decision = evaluatePolicy(
      op({
        binding: { ...GCAL, actions: limited },
        action: 'send_draft',
        recentInvocations: ['2026-12-14T08:30:00.000Z', '2026-12-14T08:45:00.000Z'],
      }),
      [],
      sha256,
    );
    expect(decision).toMatchObject({
      kind: 'deny',
      code: 'E_RATE_LIMIT',
      retryAt: '2026-12-14T09:30:00.000Z',
    });
  });

  it('7. confirmation: always (step, binding override or manifest) turns an allowed risk into confirm', () => {
    const payload = { calendarId: 'primary', ccOwned: true };
    const standing = approval({ constraints: { calendarId: 'primary', ccOwnedOnly: true } });
    expect(
      evaluatePolicy(op({ action: 'upsert_event', payload }), [standing], sha256),
    ).toMatchObject({
      kind: 'allow',
      via: 'standing_approval',
    });
    expect(
      evaluatePolicy(
        op({ action: 'upsert_event', payload, confirmation: 'always' }),
        [standing],
        sha256,
      ),
    ).toMatchObject({ kind: 'confirm', risk: 'write_external' });
    expect(
      evaluatePolicy(
        op({
          action: 'upsert_event',
          payload,
          binding: { ...GCAL, confirmationOverrides: { upsert_event: 'always' } },
        }),
        [standing],
        sha256,
      ),
    ).toMatchObject({ kind: 'confirm', risk: 'write_external' });
  });
});

describe('04 §7.1 and §7.4 risk classes and standing approvals', () => {
  it('allows read, write_internal and write_external_draft without a confirmation', () => {
    for (const action of ['list_events', 'create_draft']) {
      expect(evaluatePolicy(op({ action }), [], sha256)).toMatchObject({
        kind: 'allow',
        via: 'risk',
      });
    }
  });

  it('write_external requires a standing approval whose constraints all hold, within maxPerDay and expiry', () => {
    const payload = {
      calendarId: 'primary',
      ccOwned: true,
      attendees: [],
    };
    const standing = approval({
      constraints: { calendarId: 'primary', ccOwnedOnly: true, noAttendees: true, maxPerDay: 2 },
    });
    expect(evaluatePolicy(op({ action: 'upsert_event', payload }), [], sha256)).toMatchObject({
      kind: 'confirm',
    });
    expect(
      evaluatePolicy(op({ action: 'upsert_event', payload }), [standing], sha256),
    ).toMatchObject({ kind: 'allow', approvalId: standing.id });
    // Attendees, another calendar, a non-CC event, a spent daily quota or an expired approval do not match.
    for (const changed of [
      { ...payload, attendees: [{ email: 'guest@example.invalid' }] },
      { ...payload, calendarId: 'other' },
      { ...payload, ccOwned: false },
    ]) {
      expect(
        evaluatePolicy(op({ action: 'upsert_event', payload: changed }), [standing], sha256),
      ).toMatchObject({ kind: 'confirm' });
    }
    expect(
      evaluatePolicy(
        op({
          action: 'upsert_event',
          payload,
          approvalUsesToday: { [standing.id]: 2 },
        }),
        [standing],
        sha256,
      ),
    ).toMatchObject({ kind: 'confirm' });
    expect(
      evaluatePolicy(
        op({ action: 'upsert_event', payload, now: '2027-01-01T00:00:00Z' }),
        [standing],
        sha256,
      ),
    ).toMatchObject({ kind: 'confirm' });
  });

  it('C-04-07 send_publish allows only the exact pre-approved payload hash, never edited text', () => {
    const original = { to: 'lead@example.invalid', subject: 'Proposal', body: 'Phase one: $4,000' };
    const edited = { ...original, body: 'Phase one: $3,000' };
    const standing = approval({
      bindingId: 'bnd_gmail_ald',
      action: 'send_draft',
      risk: 'send_publish',
      constraints: {},
      payloadHashes: [payloadHashOf(original, sha256)],
    });
    const gmail: BindingPolicyInfo = { ...GCAL, bindingId: 'bnd_gmail_ald', connectorId: 'gmail' };
    expect(
      evaluatePolicy(
        op({ binding: gmail, action: 'send_draft', payload: original }),
        [standing],
        sha256,
      ),
    ).toMatchObject({ kind: 'allow', via: 'preapproved_payload' });
    expect(
      evaluatePolicy(
        op({ binding: gmail, action: 'send_draft', payload: edited }),
        [standing],
        sha256,
      ),
    ).toMatchObject({ kind: 'confirm', risk: 'send_publish' });
  });

  it('C-04-11 the ticket-run approval covers only create_issue on the engine repo with cc:request and the connector-request template', () => {
    const github: BindingPolicyInfo = {
      ...GCAL,
      bindingId: 'bnd_github_main',
      connectorId: 'github',
    };
    const standing = approval({
      bindingId: 'bnd_github_main',
      action: 'create_issue',
      risk: 'send_publish',
      constraints: {
        repo: 'example/engine',
        labels: ['cc:request'],
        issueTemplate: 'connector-request',
        maxPerDay: 3,
      },
    });
    const valid = {
      repo: 'example/engine',
      title: 'Add HubSpot connector',
      labels: ['cc:request'],
      issueTemplate: 'connector-request',
    };
    expect(
      evaluatePolicy(
        op({ binding: github, action: 'create_issue', payload: valid }),
        [standing],
        sha256,
      ),
    ).toMatchObject({ kind: 'allow', via: 'standing_approval' });

    for (const bad of [
      { ...valid, labels: ['cc:request', 'cc:approved'] },
      { ...valid, labels: ['cc:approved'] },
      { ...valid, repo: 'example/other' },
      { ...valid, issueTemplate: 'bug_report' },
    ]) {
      expect(
        evaluatePolicy(
          op({ binding: github, action: 'create_issue', payload: bad }),
          [standing],
          sha256,
        ),
      ).toMatchObject({ kind: 'confirm' });
    }
  });

  it('destructive confirms with a typed reason; standing approval is only for CC-owned calendar deletes', () => {
    expect(evaluatePolicy(op({ action: 'delete_event', payload: {} }), [], sha256)).toMatchObject({
      kind: 'confirm',
      risk: 'destructive',
      reasonRequired: true,
    });
    const calendarDelete = approval({
      action: 'delete_event',
      risk: 'destructive',
      constraints: { ccOwnedOnly: true, calendarId: 'primary' },
    });
    expect(
      evaluatePolicy(
        op({
          action: 'delete_event',
          payload: { calendarId: 'primary', extendedProperties: { cc_ws: 'wsp_main' } },
          workspaceId: 'wsp_main',
        }),
        [calendarDelete],
        sha256,
      ),
    ).toMatchObject({ kind: 'allow' });
    expect(
      evaluatePolicy(
        op({
          action: 'delete_event',
          payload: { calendarId: 'primary', extendedProperties: { cc_ws: 'wsp_other' } },
          workspaceId: 'wsp_main',
        }),
        [calendarDelete],
        sha256,
      ),
    ).toMatchObject({ kind: 'confirm' });
  });

  it('credential confirms only inside discovery; financial always denies', () => {
    expect(evaluatePolicy(op({ action: 'create_key' }), [], sha256)).toMatchObject({
      kind: 'deny',
      code: 'E_FORBIDDEN',
    });
    expect(
      evaluatePolicy(op({ action: 'create_key', inDiscoveryRun: true }), [], sha256),
    ).toMatchObject({ kind: 'confirm', risk: 'credential' });
    expect(evaluatePolicy(op({ action: 'pay_invoice' }), [], sha256)).toMatchObject({
      kind: 'deny',
      code: 'E_FORBIDDEN',
    });
  });

  it('standingApprovalGrantProblem refuses scope-based send_publish and non-calendar destructive grants', () => {
    expect(
      standingApprovalGrantProblem({
        connectorId: 'gmail',
        action: 'send_draft',
        risk: 'send_publish',
        constraints: {},
      }),
    ).toMatch(/exact payload hashes/);
    expect(
      standingApprovalGrantProblem({
        connectorId: 'github',
        action: 'create_issue',
        risk: 'send_publish',
        constraints: {
          repo: 'example/engine',
          labels: ['cc:request'],
          issueTemplate: 'connector-request',
          maxPerDay: 5,
        },
      }),
    ).toBeUndefined();
    expect(
      standingApprovalGrantProblem({
        connectorId: 'google-calendar',
        action: 'delete_event',
        risk: 'destructive',
        constraints: { calendarId: 'primary' },
      }),
    ).toMatch(/CC-owned calendar events/);
  });

  it('canonicalJson sorts keys at every level so key order never changes a payload hash', () => {
    const a = { b: 1, a: { d: [3, { f: 5, e: 4 }], c: 2 } };
    const b = { a: { c: 2, d: [3, { e: 4, f: 5 }] }, b: 1 };
    expect(canonicalJson(a)).toBe(canonicalJson(b));
    expect(payloadHashOf(a, sha256)).toBe(payloadHashOf(b, sha256));
  });
});
