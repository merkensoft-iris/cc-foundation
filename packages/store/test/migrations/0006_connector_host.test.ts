/**
 * Migration 0006_connector_host: upgrading a snapshot of the schema as it stood after
 * 0005 (03 §12 point 5). The snapshot is
 * packages/store/test/migrations/snapshots/0006_previous.sql.
 */
import { describe, expect, it } from 'vitest';

import { openSnapshotDatabase } from '../support/migrations.js';

describe('migration 0006_connector_host', () => {
  it('upgrades a snapshot of the 0005 schema', () => {
    const snapshot = openSnapshotDatabase(6);
    try {
      expect(snapshot.schemaVersion()).toBe(6);
      // The three Connector Host tables exist with the storage envelope (05 §11 rule 2,
      // 05 §6, 05 §10.2 rule 3); their docs are well-formed JSON and nothing more.
      for (const table of ['connector_records', 'connector_cursors', 'connector_idempotency']) {
        expect(snapshot.tables()).toContain(table);
        expect(snapshot.columns(table)).toEqual([
          'id',
          'doc',
          'created_at',
          'created_by',
          'updated_at',
          'updated_by',
          'version',
        ]);
      }
      snapshot.db
        .prepare(
          `INSERT INTO connector_records (id, doc, created_at, created_by, updated_at, updated_by, version)
           VALUES ('r1', '{"bindingId":"bnd_1","type":"calendar.event@1","externalId":"evt_1"}',
                   '2026-12-15T00:00:00Z', '{"kind":"system","component":"ingest"}',
                   '2026-12-15T00:00:00Z', '{"kind":"system","component":"ingest"}', 1)`,
        )
        .run();
      const row = snapshot.db
        .prepare<[string], { doc: string }>('SELECT doc FROM connector_records WHERE id = ?')
        .get('r1');
      expect(JSON.parse(row?.doc ?? '')).toMatchObject({ externalId: 'evt_1' });
    } finally {
      snapshot.cleanup();
    }
  });
});
