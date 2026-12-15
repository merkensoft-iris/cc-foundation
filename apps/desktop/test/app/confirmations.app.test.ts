/**
 * P2-01 Confirmations in the app (04 §7.3, §7.4; 09 P2-01; owner decision Q3):
 * `commandcenter://confirmations/<id>` opens the Confirmations screen; editing a draft before
 * approving shows the edited text in main's confirm window (C-04-12), Cancel changes nothing,
 * and Confirm there approves only the edited payload. Settings → Approvals lists and revokes a
 * standing approval (04 §7.4 rule 4).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { payloadHashOfInput } from '@cc/core';
import { startHeadless } from '@cc/core/headless';
import { createProfileDir, seedScenario, type ProfileDir } from '@cc/test-kit';

import { clickClosing, flashSays, launchApp, windowOpenedBy, type RunningApp } from './electron.ts';

const CONFIRMATION_ID = 'cfm_01KA0000000000000000000000';
const APPROVAL_ID = 'sap_01KA0000000000000000000000';
const EDITED_BODY = 'Phase one is $4,000, paid in two parts.';

let profile: ProfileDir;
let running: RunningApp;

beforeAll(async () => {
  profile = createProfileDir();
  const seeded = await seedScenario({ profileDir: profile.path });
  await seeded.stop();

  const core = await startHeadless({ profileDir: profile.path, env: {} });
  try {
    const now = core.clock.now();
    const nowIso = now.toISOString();
    const expiresAt = new Date(now.getTime() + 24 * 60 * 60_000).toISOString();
    const payload = {
      draftId: 'd-1',
      to: 'lead@example.invalid',
      subject: 'Revised proposal',
      body: 'Phase one is $4,000.',
    };
    core.store.command({ actor: { kind: 'user' } }, (tx) => {
      tx.insert('confirmations', {
        id: CONFIRMATION_ID,
        createdAt: nowIso,
        expiresAt,
        requestedBy: { kind: 'user' },
        subject: {
          kind: 'connector_action',
          bindingId: 'bnd_gmail_ald',
          action: 'send_draft',
          risk: 'send_publish',
        },
        payloadPreview: `Action: send_draft on gmail-alderwick (risk: send_publish)\n\nbody:\n${payload.body}`,
        payloadHash: payloadHashOfInput(payload),
        payload,
        status: 'pending',
        createdBy: { kind: 'user' },
        updatedAt: nowIso,
        updatedBy: { kind: 'user' },
        version: 1,
      });
      tx.event({
        type: 'confirmation.requested',
        entity: { kind: 'confirmation', id: CONFIRMATION_ID },
      });
      tx.insert('standing_approvals', {
        id: APPROVAL_ID,
        bindingId: 'bnd_gmail_ald',
        action: 'upsert_event',
        risk: 'write_external',
        constraints: { ccOwnedOnly: true, calendarId: 'primary', noAttendees: true },
        createdAt: nowIso,
        expiresAt,
        createdBy: { kind: 'user' },
        updatedAt: nowIso,
        updatedBy: { kind: 'user' },
        version: 1,
      });
      tx.event({
        type: 'standing_approval.granted',
        entity: { kind: 'standing_approval', id: APPROVAL_ID },
      });
    });
  } finally {
    await core.stop();
  }

  running = await launchApp(profile.path, `commandcenter://confirmations/${CONFIRMATION_ID}`);
}, 120_000);

afterAll(async () => {
  await running?.close();
  profile?.cleanup();
});

describe('P2-01 Confirmations screen and shell confirmation (04 §7.3, C-04-12)', () => {
  it('AC-04-05 04 §7.3 rule 1 editing a draft shows the edited text in the confirm window; Cancel keeps it pending and Confirm approves only the edited payload', async () => {
    await running.byTest('payload-preview').waitFor();
    await expect(running.byTest('payload-preview').textContent()).resolves.toContain(
      'Phase one is $4,000.',
    );

    await running.byTest('edit-body').fill(EDITED_BODY);
    let prompt = await windowOpenedBy(running, () => running.byTest('approve').click());
    await running.byTest('confirm-in-window').waitFor();
    await expect(prompt.locator('[data-test="confirm-preview"]').textContent()).resolves.toContain(
      EDITED_BODY,
    );
    await expect(prompt.locator('[data-test="confirm-preview"]').textContent()).resolves.toContain(
      'edited in the app',
    );
    await clickClosing(prompt, 'confirm-cancel');
    await flashSays(running, /was not confirmed, so nothing changed/);
    await expect(running.byTest('approve').count()).resolves.toBe(1);

    prompt = await windowOpenedBy(running, () => running.byTest('approve').click());
    await clickClosing(prompt, 'confirm-approve');
    await flashSays(running, /only the edited payload can run/);
    await running.byTest('decided-summary').waitFor();
    await expect(running.byTest('approve').count()).resolves.toBe(0);
  });

  it('04 §7.4 rule 4 Settings → Approvals lists and revokes a standing approval', async () => {
    await running.byTest('nav-settings').click();
    await running.byTest('overview').waitFor();
    await running.byTest('tab-approvals').click();
    await running.byTest(`approval-${APPROVAL_ID}`).waitFor();
    await expect(running.byTest(`approval-${APPROVAL_ID}`).textContent()).resolves.toContain(
      'CC-owned events only',
    );

    await running.byTest(`revoke-${APPROVAL_ID}`).click();
    await flashSays(running, 'Revoked upsert_event');
    await expect(running.byTest(`approval-${APPROVAL_ID}`).count()).resolves.toBe(0);
  });
});
