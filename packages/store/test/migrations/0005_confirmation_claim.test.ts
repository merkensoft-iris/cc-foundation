/**
 * Migration 0005_confirmation_claim: upgrading a snapshot of the schema as it stood after
 * 0004 (03 §12 point 5). The snapshot is
 * packages/store/test/migrations/snapshots/0005_previous.sql. 0005 adds the single-use run
 * claim of 04 §7.3 rule 6 (`claimed_at`, `claimed_by`) to confirmations; existing rows keep
 * every value and start unclaimed.
 */
import type { Database } from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

import { tableSpec } from '@cc/store';

import { openSnapshotDatabase } from '../support/migrations.js';

const AT = '2026-11-13T03:00:00Z';
const ACTOR = JSON.stringify({ kind: 'agent', principalId: 'agt_cli' });

function seedApproved(db: Database): void {
  db.prepare(
    'INSERT INTO confirmations (id, expires_at, requested_by, subject, payload_preview, ' +
      'payload_hash, status, created_at, created_by, updated_at, updated_by, version) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(
    'cfm_01KA0000000000000000000000',
    '2026-11-14T03:00:00Z',
    ACTOR,
    JSON.stringify({
      kind: 'connector_action',
      bindingId: 'bnd_gmail_ald',
      action: 'send_draft',
      risk: 'send_publish',
    }),
    'To: lead@example.invalid',
    'a'.repeat(64),
    'approved',
    AT,
    ACTOR,
    AT,
    ACTOR,
    3,
  );
}

describe('migration 0005_confirmation_claim', () => {
  it('upgrades a snapshot of the 0004 schema and keeps approved rows unclaimed', () => {
    const snapshot = openSnapshotDatabase(5, undefined, seedApproved);
    try {
      expect(snapshot.schemaVersion()).toBe(5);
      expect(snapshot.columns('confirmations')).toEqual(
        tableSpec('confirmations').columns.map((column) => column.column),
      );
      expect(
        snapshot.db
          .prepare<[string], Record<string, unknown>>('SELECT * FROM confirmations WHERE id = ?')
          .get('cfm_01KA0000000000000000000000'),
      ).toMatchObject({ status: 'approved', version: 3, claimed_at: null, claimed_by: null });
      expect(() =>
        snapshot.db
          .prepare("UPDATE confirmations SET claimed_by = 'not json' WHERE id = ?")
          .run('cfm_01KA0000000000000000000000'),
      ).toThrow();
      expect(snapshot.db.pragma('integrity_check', { simple: true })).toBe('ok');
    } finally {
      snapshot.cleanup();
    }
  });
});
