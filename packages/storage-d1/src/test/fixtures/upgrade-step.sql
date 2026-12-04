-- Test-only fixture step for the populated-upgrade harness (`../upgrade.ts`, [[CORE135]] D22). It is NOT a migration: it never
-- enters `migrations/`, a manifest or an instance. It has the shape of the riskiest parts of a real one: columns added with
-- a constant default and a backfill to a table others reference, and a rebuild of a table.

DROP TRIGGER interactions_append_only;

ALTER TABLE interactions ADD COLUMN origin TEXT NOT NULL DEFAULT 'captured' CONSTRAINT interactions_origin CHECK (origin IN ('captured', 'logged'));

ALTER TABLE interactions ADD COLUMN updated_at TEXT NOT NULL DEFAULT '1970-01-01T00:00:00.000Z' CONSTRAINT interactions_updated_at_timestamp CHECK (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', updated_at) = updated_at, 0));

UPDATE interactions SET updated_at = created_at;

CREATE TRIGGER interactions_append_only BEFORE UPDATE ON interactions
BEGIN
  SELECT RAISE(ABORT, 'append_only');
END;

DROP VIEW record_links;

CREATE TABLE associations_new (
  id TEXT PRIMARY KEY NOT NULL
    CONSTRAINT associations_id_uuid CHECK (length(id) = 36 AND id NOT GLOB '*[^0-9a-f-]*' AND substr(id, 9, 1) = '-' AND substr(id, 14, 1) = '-' AND substr(id, 19, 1) = '-' AND substr(id, 24, 1) = '-'),
  a_type TEXT NOT NULL CONSTRAINT associations_a_type_identifier CHECK (length(a_type) > 0 AND a_type NOT GLOB '*[^a-z0-9_]*'),
  a_id TEXT NOT NULL CONSTRAINT associations_a_id_uuid CHECK (length(a_id) = 36 AND a_id NOT GLOB '*[^0-9a-f-]*' AND substr(a_id, 9, 1) = '-' AND substr(a_id, 14, 1) = '-' AND substr(a_id, 19, 1) = '-' AND substr(a_id, 24, 1) = '-'),
  b_type TEXT NOT NULL CONSTRAINT associations_b_type_identifier CHECK (length(b_type) > 0 AND b_type NOT GLOB '*[^a-z0-9_]*'),
  b_id TEXT NOT NULL CONSTRAINT associations_b_id_uuid CHECK (length(b_id) = 36 AND b_id NOT GLOB '*[^0-9a-f-]*' AND substr(b_id, 9, 1) = '-' AND substr(b_id, 14, 1) = '-' AND substr(b_id, 19, 1) = '-' AND substr(b_id, 24, 1) = '-'),
  relation TEXT NOT NULL DEFAULT 'related_to' CONSTRAINT associations_relation CHECK (relation IN ('related_to')),
  created_by TEXT NOT NULL REFERENCES principals (id),
  created_at TEXT NOT NULL CONSTRAINT associations_created_at_timestamp CHECK (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', created_at) = created_at, 0)),
  updated_at TEXT NOT NULL CONSTRAINT associations_updated_at_timestamp CHECK (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', updated_at) = updated_at, 0)),
  deleted_at TEXT CONSTRAINT associations_deleted_at_timestamp CHECK (deleted_at IS NULL OR (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', deleted_at) = deleted_at, 0))),
  CONSTRAINT associations_canonical_order CHECK (a_type < b_type OR (a_type = b_type AND a_id < b_id))
) STRICT;

INSERT INTO associations_new (id, a_type, a_id, b_type, b_id, relation, created_by, created_at, updated_at, deleted_at)
SELECT id, a_type, a_id, b_type, b_id, relation, created_by, created_at, updated_at, deleted_at FROM associations;

DROP TABLE associations;

ALTER TABLE associations_new RENAME TO associations;

CREATE UNIQUE INDEX idx_associations_live_unique ON associations (a_type, a_id, b_type, b_id, relation) WHERE deleted_at IS NULL;

CREATE INDEX idx_associations_a ON associations (a_type, a_id) WHERE deleted_at IS NULL;

CREATE INDEX idx_associations_b ON associations (b_type, b_id) WHERE deleted_at IS NULL;

CREATE VIEW record_links AS
SELECT id AS association_id, a_type AS type, a_id AS record_id, b_type AS linked_type, b_id AS linked_id, relation, created_by, created_at
FROM associations WHERE deleted_at IS NULL
UNION ALL
SELECT id, b_type, b_id, a_type, a_id, relation, created_by, created_at
FROM associations WHERE deleted_at IS NULL;
