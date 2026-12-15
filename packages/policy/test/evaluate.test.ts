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
  sensitiveAccess: false,
};

const WORKSPACE_HASH = sha256('wsp_main');
const CC_EVENTS = [
  {
    instanceId: 'mtg_m0042',
    seriesId: 'ser_ceo_weekly',
    bindingId: 'bnd_gcal_main',
    calendarId: 'primary',
    eventIds: ['gcal_evt_42'],
  },
];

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
    workstreamPrivacy: { ws_ald: 'normal', ws_qlm: 'normal', ws_private: 'sensitive' },
    workspaceHash: WORKSPACE_HASH,
    ccCalendarEvents: CC_EVENTS,
    ...overrides,
  };
}

const OWNED_UPSERT = {
  calendarId: 'primary',
  ccInstanceId: 'mtg_m0042',
  ccSeriesId: 'ser_ceo_weekly',
  ccWorkspaceHash: WORKSPACE_HASH,
  attendees: [],
};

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

    // Naming an allowed workstream never overrides the binding's own workstreams (04 §7.2 rule 3).
    const overridden = evaluatePolicy(
      op({
        actor: { ...AGENT, workstreamFilter: ['ws_qlm'] },
        workstreamId: 'ws_qlm',
        action: 'send_draft',
      }),
      [],
      sha256,
    );
    expect(overridden).toMatchObject({ kind: 'deny', code: 'E_FORBIDDEN' });

    // On a binding serving ws_ald and ws_qlm, naming ws_qlm still checks ws_ald too (H2).
    const shared: BindingPolicyInfo = { ...GCAL, workstreamIds: ['ws_ald', 'ws_qlm'] };
    expect(
      evaluatePolicy(
        op({
          actor: { ...AGENT, workstreamFilter: ['ws_qlm'] },
          binding: shared,
          workstreamId: 'ws_qlm',
          action: 'send_draft',
        }),
        [],
        sha256,
      ),
    ).toMatchObject({ kind: 'deny', code: 'E_FORBIDDEN' });
    expect(
      evaluatePolicy(
        op({
          actor: { ...AGENT, workstreamFilter: ['ws_ald', 'ws_qlm'] },
          binding: shared,
          workstreamId: 'ws_qlm',
          action: 'send_draft',
        }),
        [],
        sha256,
      ),
    ).toMatchObject({ kind: 'confirm', risk: 'send_publish' });

    // A named workstream the binding does not serve is refused even for workstreamFilter 'all'.
    const unserved = evaluatePolicy(
      op({ workstreamId: 'ws_qlm', action: 'send_draft' }),
      [],
      sha256,
    );
    expect(unserved).toMatchObject({ kind: 'deny', code: 'E_FORBIDDEN' });

    // Sensitive workstreams (and sensitive items) need sensitiveAccess even when filter is 'all'.
    const sensitiveBinding: BindingPolicyInfo = { ...GCAL, workstreamIds: ['ws_private'] };
    expect(
      evaluatePolicy(op({ binding: sensitiveBinding, action: 'send_draft' }), [], sha256),
    ).toMatchObject({ kind: 'deny', code: 'E_FORBIDDEN' });
    expect(
      evaluatePolicy(
        op({
          actor: { ...AGENT, sensitiveAccess: true },
          binding: sensitiveBinding,
          action: 'send_draft',
        }),
        [],
        sha256,
      ),
    ).toMatchObject({ kind: 'confirm', risk: 'send_publish' });
    expect(
      evaluatePolicy(
        op({
          action: 'send_draft',
          actionItemWorkstreamId: 'ws_private',
          actionItemSensitive: true,
        }),
        [],
        sha256,
      ),
    ).toMatchObject({ kind: 'deny', code: 'E_FORBIDDEN' });
    expect(
      evaluatePolicy(op({ action: 'send_draft', workstreamId: 'ws_unknown' }), [], sha256),
    ).toMatchObject({ kind: 'deny', code: 'E_FORBIDDEN' });
    // A sensitive item in a normal workstream still needs sensitiveAccess (03 §5.7).
    const sensitiveItem = op({
      action: 'send_draft',
      actionItemWorkstreamId: 'ws_ald',
      actionItemSensitive: true,
    });
    expect(evaluatePolicy(sensitiveItem, [], sha256)).toMatchObject({
      kind: 'deny',
      code: 'E_FORBIDDEN',
    });
    expect(
      evaluatePolicy({ ...sensitiveItem, actor: { ...AGENT, sensitiveAccess: true } }, [], sha256),
    ).toMatchObject({ kind: 'confirm' });
    // A binding workstream whose privacy the core did not supply counts as not visible.
    const unknownPrivacy = evaluatePolicy(
      op({ binding: { ...GCAL, workstreamIds: ['ws_unlisted'] }, action: 'send_draft' }),
      [],
      sha256,
    );
    expect(unknownPrivacy).toMatchObject({ kind: 'deny', code: 'E_FORBIDDEN' });
    // The refusal never names the workstreams the principal may not see (07 §5).
    expect(unknownPrivacy.kind === 'deny' && unknownPrivacy.message).not.toContain('ws_unlisted');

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
    const payload = OWNED_UPSERT;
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
    const payload = OWNED_UPSERT;
    const standing = approval({
      constraints: { calendarId: 'primary', ccOwnedOnly: true, noAttendees: true, maxPerDay: 2 },
    });
    expect(evaluatePolicy(op({ action: 'upsert_event', payload }), [], sha256)).toMatchObject({
      kind: 'confirm',
    });
    expect(
      evaluatePolicy(op({ action: 'upsert_event', payload }), [standing], sha256),
    ).toMatchObject({ kind: 'allow', approvalId: standing.id });
    // Attendees, another calendar, an unknown instance, caller-asserted ownership, another
    // workspace's hash, a spent daily quota or an expired approval never match.
    for (const changed of [
      { ...payload, attendees: [{ email: 'guest@example.invalid' }] },
      { ...payload, calendarId: 'other' },
      { ...payload, ccInstanceId: 'mtg_unknown' },
      { ...payload, ccSeriesId: 'ser_other' },
      { ...payload, ccWorkspaceHash: sha256('wsp_other') },
      { calendarId: 'primary', ccOwned: true, attendees: [] },
      { calendarId: 'primary', cc_ws: 'wsp_main', attendees: [] },
      {
        calendarId: 'primary',
        extendedProperties: { private: { cc_ws: WORKSPACE_HASH } },
        attendees: [],
      },
      { ...payload, event: { attendees: [{ email: 'guest@example.invalid' }] } },
      { ...payload, event: { calendarId: 'primary' } },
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
      // Alias keys or a second conflicting key never pass (04 §7.4 rule 5).
      { ...valid, repository: 'someone/else' },
      { ...valid, template: 'connector-request' },
      {
        repo: 'example/engine',
        repository: 'someone/else',
        labels: ['cc:request'],
        template: 'connector-request',
      },
      { repository: 'example/engine', labels: ['cc:request'], template: 'connector-request' },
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
    // By CC instance, or by an event ID CC recorded on that instance (02 §9.1, ADR 0010).
    expect(
      evaluatePolicy(
        op({
          action: 'delete_event',
          payload: { calendarId: 'primary', ccInstanceId: 'mtg_m0042' },
        }),
        [calendarDelete],
        sha256,
      ),
    ).toMatchObject({ kind: 'allow' });
    expect(
      evaluatePolicy(
        op({
          action: 'delete_event',
          payload: { calendarId: 'primary', eventId: 'gcal_evt_42' },
        }),
        [calendarDelete],
        sha256,
      ),
    ).toMatchObject({ kind: 'allow' });
    for (const payload of [
      { calendarId: 'primary', eventId: 'users-dentist-appointment', ccOwned: true },
      { calendarId: 'primary', ccInstanceId: 'mtg_unknown' },
      { calendarId: 'primary', eventId: 'gcal_evt_42', event: { calendarId: 'primary' } },
      {
        calendarId: 'primary',
        eventId: 'gcal_evt_42',
        extendedProperties: { private: { cc_ws: sha256('wsp_other') } },
      },
      {
        calendarId: 'primary',
        extendedProperties: { private: { cc_ws: WORKSPACE_HASH } },
      },
    ]) {
      expect(
        evaluatePolicy(op({ action: 'delete_event', payload }), [calendarDelete], sha256),
      ).toMatchObject({ kind: 'confirm', risk: 'destructive' });
    }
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

  it('canonicalJson keeps an own __proto__ member so distinct payloads never share a hash', () => {
    const withProto = JSON.parse('{"__proto__":{"role":"admin"},"b":2}') as Record<string, unknown>;
    const without = { b: 2 };
    expect(canonicalJson(withProto)).toBe('{"__proto__":{"role":"admin"},"b":2}');
    expect(payloadHashOf(withProto, sha256)).not.toBe(payloadHashOf(without, sha256));
  });
});
