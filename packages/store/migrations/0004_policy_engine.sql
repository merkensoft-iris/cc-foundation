-- 0004_policy_engine: the columns of confirmations and standing_approvals, whose record
-- types P2-01 specified (ConfirmationRequest and StandingApproval, 04 §7.3 and §7.4, in
-- @cc/schemas). 0001 created both tables with the storage envelope only (`doc` holding the
-- whole record); this migration replaces the envelope with the record's own columns, as
-- 0001's header says the build step that specifies a record does.
--
-- Scalar fields are columns and nested structures JSON columns (03 §12 point 3). Rows
-- already in the envelope are carried over field by field from `doc`, keeping their audit
-- columns and version; a row whose `doc` lacks a required field fails the migration rather
-- than being dropped. `confirmations.payload` holds the canonical JSON payload behind
-- `payload_hash` so an approval runs exactly what was hashed (04 §7.3 rule 2).
--
-- Forward-only (03 §12 point 5): this file never changes once merged. Add another
-- migration instead. Every table keeps its `version` column for optimistic concurrency,
-- and nested structures stay JSON columns validated by their schema in @cc/schemas.

CREATE TABLE confirmations_0004 (
  id               TEXT PRIMARY KEY,
  expires_at       TEXT NOT NULL,
  requested_by     TEXT NOT NULL CHECK (json_valid(requested_by)),
  subject          TEXT NOT NULL CHECK (json_valid(subject)),
  action_item_id   TEXT,
  payload_preview  TEXT NOT NULL,
  payload          TEXT CHECK (payload IS NULL OR json_valid(payload)),
  payload_hash     TEXT NOT NULL CHECK (length(payload_hash) = 64),
  status           TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'denied', 'expired', 'consumed')),
  decided_at       TEXT,
  decision_note    TEXT,
  created_at       TEXT NOT NULL,
  created_by       TEXT NOT NULL CHECK (json_valid(created_by)),
  updated_at       TEXT NOT NULL,
  updated_by       TEXT NOT NULL CHECK (json_valid(updated_by)),
  version          INTEGER NOT NULL CHECK (version >= 1)
) STRICT;

INSERT INTO confirmations_0004
SELECT
  id,
  json_extract(doc, '$.expiresAt'),
  json_extract(doc, '$.requestedBy'),
  json_extract(doc, '$.subject'),
  json_extract(doc, '$.actionItemId'),
  json_extract(doc, '$.payloadPreview'),
  json_extract(doc, '$.payload'),
  json_extract(doc, '$.payloadHash'),
  json_extract(doc, '$.status'),
  json_extract(doc, '$.decidedAt'),
  json_extract(doc, '$.decisionNote'),
  created_at,
  created_by,
  updated_at,
  updated_by,
  version
FROM confirmations;

DROP TABLE confirmations;
ALTER TABLE confirmations_0004 RENAME TO confirmations;

CREATE INDEX confirmations_status ON confirmations (status, expires_at);
CREATE INDEX confirmations_action_item ON confirmations (action_item_id);
CREATE INDEX confirmations_hash ON confirmations (payload_hash);

CREATE TABLE standing_approvals_0004 (
  id              TEXT PRIMARY KEY,
  binding_id      TEXT NOT NULL,
  action          TEXT NOT NULL,
  risk            TEXT NOT NULL CHECK (risk IN ('write_external', 'send_publish', 'destructive')),
  constraints     TEXT NOT NULL CHECK (json_valid(constraints)),
  payload_hashes  TEXT CHECK (payload_hashes IS NULL OR json_valid(payload_hashes)),
  expires_at      TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  created_by      TEXT NOT NULL CHECK (json_valid(created_by)),
  updated_at      TEXT NOT NULL,
  updated_by      TEXT NOT NULL CHECK (json_valid(updated_by)),
  version         INTEGER NOT NULL CHECK (version >= 1)
) STRICT;

INSERT INTO standing_approvals_0004
SELECT
  id,
  json_extract(doc, '$.bindingId'),
  json_extract(doc, '$.action'),
  json_extract(doc, '$.risk'),
  json_extract(doc, '$.constraints'),
  json_extract(doc, '$.payloadHashes'),
  json_extract(doc, '$.expiresAt'),
  created_at,
  COALESCE(json_extract(doc, '$.createdBy'), created_by),
  updated_at,
  updated_by,
  version
FROM standing_approvals;

DROP TABLE standing_approvals;
ALTER TABLE standing_approvals_0004 RENAME TO standing_approvals;

CREATE INDEX standing_approvals_binding ON standing_approvals (binding_id, action);
