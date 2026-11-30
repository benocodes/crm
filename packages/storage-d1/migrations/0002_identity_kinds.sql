-- CORE721 D5-D7, D13, D15: the identity kinds become rows of `identity_kinds`, which `identities.kind` references, and
-- `identities` gains the E.164 phone CHECK beside its email CHECK. A new kind is then rows in a new numbered migration,
-- shipped with the code that normalises it, never a rebuild. Profile values get no CHECK (D6).
--
-- The guard is the first statement: an existing phone row that fails the new CHECK refuses the whole migration here, with
-- `unit_assertion_holds`, before any change. No row is ever rewritten to make it fit; fixing it is the operator's call.
INSERT INTO unit_assertion (ok)
SELECT 0 WHERE EXISTS (
  SELECT 1 FROM identities WHERE kind = 'phone' AND NOT (value GLOB '+[1-9]*' AND substr(value, 2) NOT GLOB '*[^0-9]*' AND length(value) BETWEEN 8 AND 16)
);

-- Instance-wide reference data (D13): no organisation or attribution columns; only numbered migrations write rows.
CREATE TABLE identity_kinds (
  kind TEXT PRIMARY KEY NOT NULL
) STRICT;

INSERT INTO identity_kinds (kind) VALUES
  ('email'), ('phone'), ('linkedin'), ('x'), ('github'), ('instagram'), ('facebook'), ('tiktok');

-- D1 cannot add a key or a CHECK in place, so `identities` is rebuilt. It is a parent (interaction_participants,
-- connections): a rebuild by create-new, copy, drop, rename leaves the deferred foreign-key counter raised by the drop,
-- so the rows go to a side table first and back into a re-created `identities`, whose inserts clear the counter.
PRAGMA defer_foreign_keys = on;

CREATE TABLE identities_backup AS SELECT * FROM identities;

DROP TABLE identities;

CREATE TABLE identities (
  id TEXT PRIMARY KEY NOT NULL
    CONSTRAINT identities_id_uuid CHECK (length(id) = 36 AND id NOT GLOB '*[^0-9a-f-]*' AND substr(id, 9, 1) = '-' AND substr(id, 14, 1) = '-' AND substr(id, 19, 1) = '-' AND substr(id, 24, 1) = '-'),
  created_at TEXT NOT NULL CONSTRAINT identities_created_at_timestamp CHECK (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', created_at) = created_at, 0)),
  updated_at TEXT NOT NULL CONSTRAINT identities_updated_at_timestamp CHECK (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', updated_at) = updated_at, 0)),
  organization_id TEXT NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  created_by TEXT NOT NULL REFERENCES principals (id),
  deleted_at TEXT CONSTRAINT identities_deleted_at_timestamp CHECK (deleted_at IS NULL OR (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', deleted_at) = deleted_at, 0))),
  kind TEXT NOT NULL,
  value TEXT NOT NULL,
  contact_id TEXT,
  own INTEGER NOT NULL DEFAULT 0 CONSTRAINT identities_own CHECK (own IN (0, 1)),
  CONSTRAINT identities_own_has_no_contact CHECK (own = 0 OR contact_id IS NULL),
  CONSTRAINT identities_email_ascii_lower CHECK (kind <> 'email' OR (value = lower(value) AND value NOT GLOB '*[^ -~]*')),
  CONSTRAINT identities_phone_e164 CHECK (kind <> 'phone' OR (value GLOB '+[1-9]*' AND substr(value, 2) NOT GLOB '*[^0-9]*' AND length(value) BETWEEN 8 AND 16)),
  CONSTRAINT identities_contact_fk FOREIGN KEY (organization_id, contact_id) REFERENCES contacts (organization_id, id),
  CONSTRAINT identities_kind_fk FOREIGN KEY (kind) REFERENCES identity_kinds (kind)
) STRICT;

-- The pair index first: the children's composite keys need it before any row is written back.
CREATE UNIQUE INDEX idx_identities_organization_id_id ON identities (organization_id, id);

INSERT INTO identities (id, created_at, updated_at, organization_id, created_by, deleted_at, kind, value, contact_id, own)
SELECT id, created_at, updated_at, organization_id, created_by, deleted_at, kind, value, contact_id, own FROM identities_backup;

DROP TABLE identities_backup;

CREATE UNIQUE INDEX idx_identities_address_unique ON identities (organization_id, kind, value) WHERE deleted_at IS NULL;

CREATE INDEX idx_identities_contact_id ON identities (contact_id);
