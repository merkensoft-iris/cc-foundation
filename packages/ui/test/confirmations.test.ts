/**
 * The Confirmations screen (04 §7.3, 09 P2-01, owner decision Q3), its deep link, and
 * Settings → Approvals (04 §7.4 rule 4). Tier H approvals wait for the app shell's confirm
 * window (C-04-12): the screen says "Confirm in the window" and never confirms in the page.
 */
import { describe, expect, it } from 'vitest';

import type { ConfirmationRow, StandingApprovalRow } from '../src/app/api.js';
import { routeOfLink } from '../src/app/routes.js';
import { allByTest, buttons, byTest, queryByTest, textOf } from '../src/ui/vnode.js';
import { apiError, click, startApp, type } from './harness.js';

const DRAFT: ConfirmationRow = {
  id: 'cfm_01KA0000000000000000000000',
  createdAt: '2026-12-14T08:00:00Z',
  expiresAt: '2026-12-15T08:00:00Z',
  requestedBy: { kind: 'user' },
  subject: {
    kind: 'connector_action',
    bindingId: 'bnd_gmail_ald',
    action: 'send_draft',
    risk: 'send_publish',
  },
  payloadPreview:
    'Action: send_draft on gmail-alderwick (risk: send_publish)\n\nbody:\nOriginal text',
  payloadHash: 'a'.repeat(64),
  payload: { draftId: 'd-1', body: 'Original text' },
  status: 'pending',
};

const APPROVAL: StandingApprovalRow = {
  id: 'sap_01KA0000000000000000000000',
  bindingId: 'bnd_gcal_main',
  action: 'upsert_event',
  risk: 'write_external',
  constraints: { ccOwnedOnly: true, calendarId: 'primary', noAttendees: true, maxPerDay: 20 },
  createdAt: '2026-12-01T00:00:00Z',
  expiresAt: '2027-01-01T00:00:00Z',
  createdBy: { kind: 'user' },
};

describe('Confirmations screen (04 §7.3, 09 P2-01)', () => {
  it('04 §4.3 rule 3 opens commandcenter://confirmations/<id> on the Confirmations screen with the exact preview', async () => {
    const route = routeOfLink({ kind: 'confirmations', target: DRAFT.id });
    expect(route).toEqual({ screen: 'confirmations', id: DRAFT.id });
    const app = await startApp(
      {
        'confirmations.list': () => ({ confirmations: [DRAFT], total: 1 }),
        'confirmations.get': () => ({ confirmation: DRAFT }),
      },
      route,
    );
    expect(textOf(byTest(app.tree(), 'payload-preview'))).toContain('Original text');
    expect(byTest(app.tree(), 'nav-confirmations').props['aria-current']).toBe('page');
  });

  it('04 §7.3 rule 1 editing the text sends editedPayload for approval and says "Confirm in the window" while Tier H waits', async () => {
    let release: (value: unknown) => void = () => undefined;
    let rejectFirst: (error: unknown) => void = () => undefined;
    let attempt = 0;
    const sent: Record<string, unknown>[] = [];
    const app = await startApp(
      {
        'confirmations.list': () => ({ confirmations: [DRAFT], total: 1 }),
        'confirmations.get': () => ({ confirmation: DRAFT }),
        'confirmations.approve': (params) => {
          sent.push(params);
          attempt += 1;
          if (attempt === 1) {
            return new Promise((_, reject) => {
              rejectFirst = reject;
            });
          }
          return new Promise((resolve) => {
            release = resolve;
          });
        },
      },
      { screen: 'confirmations', id: DRAFT.id },
    );

    type(byTest(app.tree(), 'edit-body'), 'Edited text');
    expect(textOf(byTest(app.tree(), 'edited-note'))).toContain('payload hash');
    const first = click(app, byTest(app.tree(), 'approve'));
    await app.settle();
    expect(textOf(byTest(app.tree(), 'confirm-in-window'))).toBe('Confirm in the window');
    rejectFirst(apiError('E_HUMAN_REQUIRED', 'was not confirmed, so nothing changed'));
    await first;
    await app.settle();
    // Cancelling in the shell window keeps the edit on screen for another try.
    expect(textOf(byTest(app.tree(), 'flash'))).toContain('was not confirmed');

    const second = click(app, byTest(app.tree(), 'approve'));
    await app.settle();
    expect(sent).toEqual([
      { id: DRAFT.id, editedPayload: { draftId: 'd-1', body: 'Edited text' } },
      { id: DRAFT.id, editedPayload: { draftId: 'd-1', body: 'Edited text' } },
    ]);
    release({ status: 'ok', confirmation: { ...DRAFT, status: 'consumed' } });
    await second;
    await app.settle();
    expect(textOf(byTest(app.tree(), 'flash'))).toContain('only the edited payload can run');
    expect(queryByTest(app.tree(), 'confirm-in-window')).toBeUndefined();
  });

  it('04 §7.2 rule 6 a destructive confirmation requires a typed reason before calling the API', async () => {
    const destructive: ConfirmationRow = {
      ...DRAFT,
      id: 'cfm_01KA0000000000000000000001',
      subject: {
        kind: 'connector_action',
        bindingId: 'bnd_gmail_ald',
        action: 'delete_event',
        risk: 'destructive',
      },
      payloadPreview: 'Delete event evt_1',
      payload: { eventId: 'evt_1' },
    };
    const app = await startApp(
      {
        'confirmations.list': () => ({ confirmations: [destructive], total: 1 }),
        'confirmations.get': () => ({ confirmation: destructive }),
      },
      { screen: 'confirmations', id: destructive.id },
    );
    await click(app, byTest(app.tree(), 'approve'));
    expect(app.callsOf('confirmations.approve')).toEqual([]);
    expect(textOf(byTest(app.tree(), 'flash'))).toContain('typed reason');

    type(byTest(app.tree(), 'decision-note'), 'Series dropped in weekly review');
    await click(app, byTest(app.tree(), 'approve'));
    expect(app.callsOf('confirmations.approve')).toEqual([
      {
        id: destructive.id,
        payloadHash: destructive.payloadHash,
        decisionNote: 'Series dropped in weekly review',
      },
    ]);
  });

  it('04 §7.3 rule 1 Deny calls confirmations.deny as the user, and Home links to the screen', async () => {
    const app = await startApp(
      {
        'home.get': () => ({
          workspace: 'main',
          now: '2026-12-14T09:00:00+05:30',
          today: [],
          attention: {
            overdue: 0,
            atRisk: 0,
            awaitingReview: 0,
            confirmationsPending: 1,
            sessionsNeedingYou: 0,
          },
          items: [],
          counts: { dueSoon: 0, open: 0 },
          backup: { state: 'not_configured' },
        }),
        'confirmations.list': () => ({ confirmations: [DRAFT], total: 1 }),
        'confirmations.get': () => ({ confirmation: DRAFT }),
        'confirmations.deny': () => ({ status: 'ok', confirmation: DRAFT }),
      },
      { screen: 'home' },
    );
    const openConfirmations = buttons(
      byTest(app.tree(), 'attention-confirm'),
      'Confirmations pending',
    )[0];
    if (openConfirmations === undefined) throw new Error('no Confirmations pending link');
    await click(app, openConfirmations);
    expect(app.app.route).toEqual({ screen: 'confirmations' });

    await click(app, byTest(app.tree(), `open-${DRAFT.id}`));
    await click(app, byTest(app.tree(), 'deny'));
    expect(app.callsOf('confirmations.deny')).toEqual([{ id: DRAFT.id }]);
    expect(textOf(byTest(app.tree(), 'flash'))).toContain('denied');
  });
});

describe('Settings → Approvals (04 §7.4 rule 4)', () => {
  it('lists standing approvals with their constraints and revokes one as the user', async () => {
    let approvals = [APPROVAL];
    const app = await startApp(
      {
        'approvals.list': () => ({ approvals, total: approvals.length }),
        'approvals.revoke': () => {
          approvals = [];
          return { status: 'ok' };
        },
      },
      { screen: 'settings', tab: 'approvals' },
    );
    expect(textOf(byTest(app.tree(), `approval-${APPROVAL.id}`))).toContain('CC-owned events only');
    expect(textOf(byTest(app.tree(), `approval-${APPROVAL.id}`))).toContain('at most 20 per day');

    await click(app, byTest(app.tree(), `revoke-${APPROVAL.id}`));
    expect(app.callsOf('approvals.revoke')).toEqual([{ id: APPROVAL.id }]);
    expect(textOf(byTest(app.tree(), 'flash'))).toContain('Revoked upsert_event');
    expect(allByTest(app.tree(), 'approvals-card')).toHaveLength(1);
    expect(textOf(app.tree())).toContain('No standing approvals');
  });

  it('shows a load failure plainly when approvals cannot be read', async () => {
    const app = await startApp(
      { 'approvals.list': () => Promise.reject(apiError('E_INTERNAL', 'store unavailable')) },
      { screen: 'settings', tab: 'approvals' },
    );
    expect(textOf(byTest(app.tree(), 'load-error'))).toContain('store unavailable');
  });
});
