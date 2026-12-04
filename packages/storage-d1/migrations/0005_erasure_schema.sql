-- [[CORE875]] D17: the record of an erasure, its pending R2 keys and the suppression table; the delete guards on `contacts` and `identities`;
-- FTS5 `secure-delete` on the five search indexes. Nothing writes the new tables or hard-deletes a contact yet (#877 to #879).
-- Genesis and 0002 to 0004 are frozen.

-- One erasure of one person. `contact_id` has no foreign key: the engine hard-deletes the contact and the record stays. The shapes of `kept`,
-- `erased_from_review` and `counts` entries are the operations' to check. The lease, `progress` and the last error are the engine's machinery.

CREATE TABLE erasures (
  id TEXT PRIMARY KEY NOT NULL
    CONSTRAINT erasures_id_uuid CHECK (length(id) = 36 AND id NOT GLOB '*[^0-9a-f-]*' AND substr(id, 9, 1) = '-' AND substr(id, 14, 1) = '-' AND substr(id, 19, 1) = '-' AND substr(id, 24, 1) = '-'),
  contact_id TEXT NOT NULL
    CONSTRAINT erasures_contact_id_uuid CHECK (length(contact_id) = 36 AND contact_id NOT GLOB '*[^0-9a-f-]*' AND substr(contact_id, 9, 1) = '-' AND substr(contact_id, 14, 1) = '-' AND substr(contact_id, 19, 1) = '-' AND substr(contact_id, 24, 1) = '-'),
  contact_ids TEXT NOT NULL CONSTRAINT erasures_contact_ids CHECK (json_valid(contact_ids) AND json_type(contact_ids) = 'array' AND json_array_length(contact_ids) > 0),
  identity_ids TEXT NOT NULL CONSTRAINT erasures_identity_ids CHECK (json_valid(identity_ids) AND json_type(identity_ids) = 'array'),
  status TEXT NOT NULL CONSTRAINT erasures_status CHECK (status IN ('queued', 'running', 'done')),
  kept TEXT NOT NULL DEFAULT '[]' CONSTRAINT erasures_kept CHECK (json_valid(kept) AND json_type(kept) = 'array'),
  erased_from_review TEXT NOT NULL DEFAULT '[]' CONSTRAINT erasures_erased_from_review CHECK (json_valid(erased_from_review) AND json_type(erased_from_review) = 'array'),
  counts TEXT CONSTRAINT erasures_counts CHECK (counts IS NULL OR (json_valid(counts) AND json_type(counts) = 'object')),
  progress TEXT NOT NULL DEFAULT '{}' CONSTRAINT erasures_progress CHECK (json_valid(progress) AND json_type(progress) = 'object'),
  lease_until TEXT CONSTRAINT erasures_lease_until_timestamp CHECK (lease_until IS NULL OR (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', lease_until) = lease_until, 0))),
  lease_token TEXT,
  last_error_code TEXT,
  last_error_at TEXT CONSTRAINT erasures_last_error_at_timestamp CHECK (last_error_at IS NULL OR (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', last_error_at) = last_error_at, 0))),
  finished_at TEXT CONSTRAINT erasures_finished_at_timestamp CHECK (finished_at IS NULL OR (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', finished_at) = finished_at, 0))),
  created_by TEXT NOT NULL REFERENCES principals (id),
  created_at TEXT NOT NULL CONSTRAINT erasures_created_at_timestamp CHECK (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', created_at) = created_at, 0)),
  updated_at TEXT NOT NULL CONSTRAINT erasures_updated_at_timestamp CHECK (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', updated_at) = updated_at, 0)),
  CONSTRAINT erasures_contact_ids_first CHECK (coalesce(json_extract(contact_ids, '$[0]') = contact_id, 0)),
  CONSTRAINT erasures_counts_when_done CHECK ((status = 'done') = (counts IS NOT NULL)),
  CONSTRAINT erasures_finished_when_done CHECK ((status = 'done') = (finished_at IS NOT NULL))
) STRICT;

-- One unfinished erasure per contact ([[CORE875]] D12).
CREATE UNIQUE INDEX idx_erasures_unfinished_unique ON erasures (contact_id) WHERE status <> 'done';

-- The R2 keys an erasure still has to delete, as `connection_purge_objects`. A row goes only once R2 confirms.
CREATE TABLE erasure_objects (
  erasure_id TEXT NOT NULL,
  "key" TEXT NOT NULL CONSTRAINT erasure_objects_key_length CHECK (length("key") BETWEEN 1 AND 1024),
  kind TEXT NOT NULL CONSTRAINT erasure_objects_kind CHECK (kind IN ('message_prefix', 'blob')),
  PRIMARY KEY (erasure_id, "key"),
  CONSTRAINT erasure_objects_erasure_fk FOREIGN KEY (erasure_id) REFERENCES erasures (id)
) STRICT;

-- Suppression ([[CORE875]] D20): a hash of an erased address, never the address.
CREATE TABLE erased_addresses (
  hash TEXT PRIMARY KEY NOT NULL CONSTRAINT erased_addresses_hash CHECK (length(hash) = 64 AND hash NOT GLOB '*[^0-9a-f]*'),
  erasure_id TEXT NOT NULL,
  created_at TEXT NOT NULL CONSTRAINT erased_addresses_created_at_timestamp CHECK (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', created_at) = created_at, 0)),
  CONSTRAINT erased_addresses_erasure_fk FOREIGN KEY (erasure_id) REFERENCES erasures (id)
) STRICT;

-- A contact or an identity is hard-deleted only for an id staged in the same unit, as captured rows are (0004). Soft deletes, updates and merges are untouched.
CREATE TRIGGER contacts_no_delete BEFORE DELETE ON contacts
WHEN NOT EXISTS (SELECT 1 FROM purge_staged WHERE id = old.id)
BEGIN
  SELECT RAISE(ABORT, 'append_only');
END;

CREATE TRIGGER identities_no_delete BEFORE DELETE ON identities
WHEN NOT EXISTS (SELECT 1 FROM purge_staged WHERE id = old.id)
BEGIN
  SELECT RAISE(ABORT, 'append_only');
END;

-- The terms of a removed row leave the search indexes' pages: `secure-delete` from now on, and one `optimize` for the rows removed before this migration.
INSERT INTO contacts_search (contacts_search, rank) VALUES ('secure-delete', 1);
INSERT INTO contacts_search (contacts_search) VALUES ('optimize');
INSERT INTO companies_search (companies_search, rank) VALUES ('secure-delete', 1);
INSERT INTO companies_search (companies_search) VALUES ('optimize');
INSERT INTO deals_search (deals_search, rank) VALUES ('secure-delete', 1);
INSERT INTO deals_search (deals_search) VALUES ('optimize');
INSERT INTO tasks_search (tasks_search, rank) VALUES ('secure-delete', 1);
INSERT INTO tasks_search (tasks_search) VALUES ('optimize');
INSERT INTO notes_search (notes_search, rank) VALUES ('secure-delete', 1);
INSERT INTO notes_search (notes_search) VALUES ('optimize');
