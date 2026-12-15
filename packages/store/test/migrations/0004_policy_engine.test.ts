/**
 * Migration 0004_policy_engine: upgrading a snapshot of the schema as it stood after 0003
 * (03 §12 point 5). The snapshot is packages/store/test/migrations/snapshots/0004_previous.sql.
 * 0001 stored confirmations and standing_approvals in the `doc` envelope; 0004 gives them the
 * columns of ConfirmationRequest and StandingApproval (04 §7.3, §7.4) and carries envelope
 * rows over.
 */
import type { Database } from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

import { tableSpec } from '@cc/store';

import { openSnapshotDatabase } from '../support/migrations.js';

const AT = '2026-11-13T03:00:00Z';

const CONFIRMATION = {
  createdAt: AT,
  expiresAt: '2026-11-14T03:00:00Z',
  requestedBy: { kind: 'agent', principalId: 'agt_cli' },
  subject: {
    kind: 'connector_action',
    bindingId: 'bnd_gmail_ald',
    action: 'send_draft',
    risk: 'send_publish',
  },
  payloadPreview: 'To: lead@example.invalid\nSubject: Revised proposal',
  payload: { draftId: 'd-1', text: 'Revised proposal' },
  payloadHash: 'a'.repeat(64),
  status: 'pending',
};

const APPROVAL = {
  bindingId: 'bnd_gmail_ald',
  action: 'send_draft',
  risk: 'send_publish',
  constraints: {},
  payloadHashes: ['a'.repeat(64)],
  createdAt: AT,
  expiresAt: '2026-12-13T03:00:00Z',
  createdBy: { kind: 'user' },
};

function seedEnvelopes(db: Database): void {
  db.prepare(
    'INSERT INTO confirmations (id, doc, created_at, created_by, updated_at, updated_by, version) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(
    'cfm_01KA0000000000000000000000',
    JSON.stringify(CONFIRMATION),
    AT,
    JSON.stringify(CONFIRMATION.requestedBy),
    AT,
    JSON.stringify(CONFIRMATION.requestedBy),
    2,
  );
  db.prepare(
    'INSERT INTO standing_approvals (id, doc, created_at, created_by, updated_at, updated_by, version) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(
    'sap_01KA0000000000000000000000',
    JSON.stringify(APPROVAL),
    AT,
    JSON.stringify(APPROVAL.createdBy),
    AT,
    JSON.stringify(APPROVAL.createdBy),
    1,
  );
}

describe('migration 0004_policy_engine', () => {
  it('upgrades a snapshot of the 0003 schema', () => {
    const snapshot = openSnapshotDatabase(4);
    try {
      expect(snapshot.schemaVersion()).toBe(4);
      for (const table of ['confirmations', 'standing_approvals'] as const) {
        // 0005 appends the confirmation run claim; 0004 itself ends at `version`.
        expect(snapshot.columns(table), table).toEqual(
          tableSpec(table)
            .columns.map((column) => column.column)
            .filter((column) => column !== 'claimed_at' && column !== 'claimed_by'),
        );
      }
      expect(snapshot.db.pragma('integrity_check', { simple: true })).toBe('ok');
    } finally {
      snapshot.cleanup();
    }
  });

  it('carries envelope rows over field by field, with their audit columns and version', () => {
    const snapshot = openSnapshotDatabase(4, undefined, seedEnvelopes);
    try {
      const confirmation = snapshot.db
        .prepare<[string], Record<string, unknown>>('SELECT * FROM confirmations WHERE id = ?')
        .get('cfm_01KA0000000000000000000000');
      expect(confirmation).toMatchObject({
        expires_at: CONFIRMATION.expiresAt,
        payload_preview: CONFIRMATION.payloadPreview,
        payload_hash: CONFIRMATION.payloadHash,
        status: 'pending',
        decided_at: null,
        decision_note: null,
        created_at: AT,
        version: 2,
      });
      expect(JSON.parse(String(confirmation?.['subject']))).toEqual(CONFIRMATION.subject);
      expect(JSON.parse(String(confirmation?.['payload']))).toEqual(CONFIRMATION.payload);

      const approval = snapshot.db
        .prepare<[string], Record<string, unknown>>('SELECT * FROM standing_approvals WHERE id = ?')
        .get('sap_01KA0000000000000000000000');
      expect(approval).toMatchObject({
        binding_id: APPROVAL.bindingId,
        action: 'send_draft',
        risk: 'send_publish',
        expires_at: APPROVAL.expiresAt,
        version: 1,
      });
      expect(JSON.parse(String(approval?.['payload_hashes']))).toEqual(APPROVAL.payloadHashes);
      expect(JSON.parse(String(approval?.['created_by']))).toEqual({ kind: 'user' });
    } finally {
      snapshot.cleanup();
    }
  });

  it('fails rather than drops an envelope row whose doc lacks a required field', () => {
    expect(() =>
      openSnapshotDatabase(4, undefined, (db) => {
        db.prepare(
          'INSERT INTO confirmations (id, doc, created_at, created_by, updated_at, updated_by, ' +
            'version) VALUES (\'cfm_bad\', \'{}\', ?, \'{"kind":"user"}\', ?, \'{"kind":"user"}\', 1)',
        ).run(AT, AT);
      }),
    ).toThrow();
  });
});
