-- 0006_connector_host: the tables of the Connector Host (P2-02, 05 §10-11): the records a
-- connector run emits (deduplicated by (binding, type, externalId), 05 §11 rule 2), the
-- per-binding cursor and scratch space (64 KB per binding, capped by the host, 05 §6), and
-- the 30-day idempotent-invocation table (05 §10.2 rule 3).
--
-- As in 0001, these tables get the storage envelope only (id/doc/audit): their rows are not
-- records of @cc/schemas. A connector record's `data` is validated against its own type's
-- JSON Schema by the host before it is stored (C-05-05), cursor values are opaque strings,
-- and idempotent outputs are validated against the action's output schema — the store
-- holds well-formed JSON and nothing more, and the host owns those rules. `id` is a sha256
-- of the row's natural key, computed by the host, so an upsert is a read by primary key
-- and a versioned write.
--
-- Forward-only (03 §12 point 5): this file never changes once merged. Add another
-- migration instead. Every table keeps its `version` column for optimistic concurrency,
-- and nested structures stay JSON columns validated by their schema in @cc/schemas.

CREATE TABLE connector_records (
  id         TEXT PRIMARY KEY,
  doc        TEXT NOT NULL CHECK (json_valid(doc)),
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL CHECK (json_valid(created_by)),
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL CHECK (json_valid(updated_by)),
  version    INTEGER NOT NULL CHECK (version >= 1)
) STRICT;

CREATE TABLE connector_cursors (
  id         TEXT PRIMARY KEY,
  doc        TEXT NOT NULL CHECK (json_valid(doc)),
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL CHECK (json_valid(created_by)),
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL CHECK (json_valid(updated_by)),
  version    INTEGER NOT NULL CHECK (version >= 1)
) STRICT;

CREATE TABLE connector_idempotency (
  id         TEXT PRIMARY KEY,
  doc        TEXT NOT NULL CHECK (json_valid(doc)),
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL CHECK (json_valid(created_by)),
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL CHECK (json_valid(updated_by)),
  version    INTEGER NOT NULL CHECK (version >= 1)
) STRICT;
