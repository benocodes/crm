-- [[CORE841]] ([[CORE135]] D1 to D3, D7, D9, D16, D20): interactions gain their provenance, correction and soft-delete columns and guards, the
-- interaction kinds and channels widen, and the association relation becomes a reference table.
-- Genesis is frozen, so interactions (which other tables reference) is altered in place and associations (which none does) is rebuilt.

INSERT INTO interaction_kinds (kind) VALUES
  ('meeting'), ('call'), ('dm'), ('follow'), ('connection_request'), ('connection_accepted'), ('comment');

INSERT INTO channels (channel) VALUES
  ('linkedin'), ('x'), ('github'), ('discord'), ('phone'), ('video'), ('in_person');

-- The old trigger refuses every UPDATE, the backfill below included. Its replacement is created after the backfill.
DROP TRIGGER interactions_append_only;

ALTER TABLE interactions ADD COLUMN summary TEXT CONSTRAINT interactions_summary_length CHECK (summary IS NULL OR (length(summary) BETWEEN 1 AND 2000));

ALTER TABLE interactions ADD COLUMN external_ref TEXT CONSTRAINT interactions_external_ref_length CHECK (external_ref IS NULL OR (length(external_ref) BETWEEN 1 AND 500));

ALTER TABLE interactions ADD COLUMN origin TEXT NOT NULL DEFAULT 'captured'
  CONSTRAINT interactions_origin CHECK (origin IN ('captured', 'logged'))
  CONSTRAINT interactions_logged_points_nowhere CHECK (origin = 'captured' OR (thread_id IS NULL AND message_id IS NULL AND kind NOT IN ('message', 'reaction')));

-- ADD COLUMN takes no expression as a default: every writer sets updated_at, and the earlier rows are backfilled here.
ALTER TABLE interactions ADD COLUMN updated_at TEXT NOT NULL DEFAULT '1970-01-01T00:00:00.000Z' CONSTRAINT interactions_updated_at_timestamp CHECK (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', updated_at) = updated_at, 0));

ALTER TABLE interactions ADD COLUMN deleted_at TEXT
  CONSTRAINT interactions_deleted_at_timestamp CHECK (deleted_at IS NULL OR (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', deleted_at) = deleted_at, 0)))
  CONSTRAINT interactions_captured_not_deleted CHECK (origin = 'logged' OR deleted_at IS NULL);

UPDATE interactions SET updated_at = created_at;

CREATE UNIQUE INDEX idx_interactions_external_ref_unique ON interactions (channel, external_ref) WHERE external_ref IS NOT NULL AND deleted_at IS NULL;

-- Capture's record of what a provider said stays fixed; a logged row can be corrected, but keeps its origin. Deletion is soft.
CREATE TRIGGER interactions_append_only BEFORE UPDATE ON interactions
WHEN old.origin = 'captured' OR new.origin <> old.origin
BEGIN
  SELECT RAISE(ABORT, 'append_only');
END;

CREATE TRIGGER interactions_no_delete BEFORE DELETE ON interactions
BEGIN
  SELECT RAISE(ABORT, 'append_only');
END;

-- interaction_participants_append_only (genesis) keeps refusing every UPDATE: a logged row's participants are replaced by delete and insert.
CREATE TRIGGER interaction_participants_captured_kept BEFORE DELETE ON interaction_participants
WHEN (SELECT origin FROM interactions WHERE id = old.interaction_id) = 'captured'
BEGIN
  SELECT RAISE(ABORT, 'append_only');
END;

CREATE TABLE association_relations (
  relation TEXT PRIMARY KEY NOT NULL
) STRICT;

INSERT INTO association_relations (relation) VALUES
  ('related_to');

-- The view reads associations, so it goes first and comes back last.
DROP VIEW record_links;

CREATE TABLE associations_new (
  id TEXT PRIMARY KEY NOT NULL
    CONSTRAINT associations_id_uuid CHECK (length(id) = 36 AND id NOT GLOB '*[^0-9a-f-]*' AND substr(id, 9, 1) = '-' AND substr(id, 14, 1) = '-' AND substr(id, 19, 1) = '-' AND substr(id, 24, 1) = '-'),
  a_type TEXT NOT NULL CONSTRAINT associations_a_type_identifier CHECK (length(a_type) > 0 AND a_type NOT GLOB '*[^a-z0-9_]*'),
  a_id TEXT NOT NULL CONSTRAINT associations_a_id_uuid CHECK (length(a_id) = 36 AND a_id NOT GLOB '*[^0-9a-f-]*' AND substr(a_id, 9, 1) = '-' AND substr(a_id, 14, 1) = '-' AND substr(a_id, 19, 1) = '-' AND substr(a_id, 24, 1) = '-'),
  b_type TEXT NOT NULL CONSTRAINT associations_b_type_identifier CHECK (length(b_type) > 0 AND b_type NOT GLOB '*[^a-z0-9_]*'),
  b_id TEXT NOT NULL CONSTRAINT associations_b_id_uuid CHECK (length(b_id) = 36 AND b_id NOT GLOB '*[^0-9a-f-]*' AND substr(b_id, 9, 1) = '-' AND substr(b_id, 14, 1) = '-' AND substr(b_id, 19, 1) = '-' AND substr(b_id, 24, 1) = '-'),
  relation TEXT NOT NULL DEFAULT 'related_to',
  created_by TEXT NOT NULL REFERENCES principals (id),
  created_at TEXT NOT NULL CONSTRAINT associations_created_at_timestamp CHECK (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', created_at) = created_at, 0)),
  updated_at TEXT NOT NULL CONSTRAINT associations_updated_at_timestamp CHECK (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', updated_at) = updated_at, 0)),
  deleted_at TEXT CONSTRAINT associations_deleted_at_timestamp CHECK (deleted_at IS NULL OR (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', deleted_at) = deleted_at, 0))),
  CONSTRAINT associations_canonical_order CHECK (a_type < b_type OR (a_type = b_type AND a_id < b_id)),
  CONSTRAINT associations_relation_fk FOREIGN KEY (relation) REFERENCES association_relations (relation)
) STRICT;

INSERT INTO associations_new (id, a_type, a_id, b_type, b_id, relation, created_by, created_at, updated_at, deleted_at)
SELECT id, a_type, a_id, b_type, b_id, relation, created_by, created_at, updated_at, deleted_at FROM associations;

DROP TABLE associations;

ALTER TABLE associations_new RENAME TO associations;

CREATE UNIQUE INDEX idx_associations_live_unique ON associations (a_type, a_id, b_type, b_id, relation) WHERE deleted_at IS NULL;

CREATE INDEX idx_associations_a ON associations (a_type, a_id) WHERE deleted_at IS NULL;

CREATE INDEX idx_associations_b ON associations (b_type, b_id) WHERE deleted_at IS NULL;

-- Any link of a record, read from either side: every live association as stored and swapped. No operation reads it; it is for SQL readers.
CREATE VIEW record_links AS
SELECT id AS association_id, a_type AS type, a_id AS record_id, b_type AS linked_type, b_id AS linked_id, relation, created_by, created_at
FROM associations WHERE deleted_at IS NULL
UNION ALL
SELECT id, b_type, b_id, a_type, a_id, relation, created_by, created_at
FROM associations WHERE deleted_at IS NULL;
