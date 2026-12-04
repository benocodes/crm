-- [[CHN858]] ([[CHN857]] D10 to D12, D18, D19): the narrow, staged exception to append-only, the events scrub and the purge record's tables.
-- A purge chunk stages the ids it may remove or scrub, does so and unstages them, all in one batch; nothing else writes `purge_staged` (the source scan in
-- `@vibase/storage`, `purge-writers.test.ts`). Without a staged id every DELETE below is refused and no stored event changes.
-- Genesis is frozen and `events` is altered in place. A later column of `events` must be added to `events_no_update`, or the scrub could change it.

CREATE TABLE purge_staged (
  id TEXT PRIMARY KEY NOT NULL
    CONSTRAINT purge_staged_id_uuid CHECK (length(id) = 36 AND id NOT GLOB '*[^0-9a-f-]*' AND substr(id, 9, 1) = '-' AND substr(id, 14, 1) = '-' AND substr(id, 19, 1) = '-' AND substr(id, 24, 1) = '-')
) STRICT;

-- One purge of one mailbox (provider, account_id). `progress`, the lease and the last error are the engine's machinery.
CREATE TABLE connection_purges (
  id TEXT PRIMARY KEY NOT NULL
    CONSTRAINT connection_purges_id_uuid CHECK (length(id) = 36 AND id NOT GLOB '*[^0-9a-f-]*' AND substr(id, 9, 1) = '-' AND substr(id, 14, 1) = '-' AND substr(id, 19, 1) = '-' AND substr(id, 24, 1) = '-'),
  provider TEXT NOT NULL,
  account_id TEXT NOT NULL CONSTRAINT connection_purges_account_id CHECK (length(account_id) > 0),
  connection_id TEXT NOT NULL,
  mailbox TEXT NOT NULL,
  status TEXT NOT NULL CONSTRAINT connection_purges_status CHECK (status IN ('queued', 'running', 'done')),
  counts TEXT CONSTRAINT connection_purges_counts CHECK (counts IS NULL OR (json_valid(counts) AND json_type(counts) = 'object')),
  progress TEXT NOT NULL DEFAULT '{}' CONSTRAINT connection_purges_progress CHECK (json_valid(progress) AND json_type(progress) = 'object'),
  lease_until TEXT CONSTRAINT connection_purges_lease_until_timestamp CHECK (lease_until IS NULL OR (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', lease_until) = lease_until, 0))),
  lease_token TEXT,
  last_error_code TEXT,
  last_error_at TEXT CONSTRAINT connection_purges_last_error_at_timestamp CHECK (last_error_at IS NULL OR (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', last_error_at) = last_error_at, 0))),
  finished_at TEXT CONSTRAINT connection_purges_finished_at_timestamp CHECK (finished_at IS NULL OR (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', finished_at) = finished_at, 0))),
  created_by TEXT NOT NULL REFERENCES principals (id),
  created_at TEXT NOT NULL CONSTRAINT connection_purges_created_at_timestamp CHECK (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', created_at) = created_at, 0)),
  updated_at TEXT NOT NULL CONSTRAINT connection_purges_updated_at_timestamp CHECK (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', updated_at) = updated_at, 0)),
  CONSTRAINT connection_purges_counts_when_done CHECK ((status = 'done') = (counts IS NOT NULL)),
  CONSTRAINT connection_purges_finished_when_done CHECK ((status = 'done') = (finished_at IS NOT NULL)),
  CONSTRAINT connection_purges_provider_fk FOREIGN KEY (provider) REFERENCES connection_providers (provider),
  CONSTRAINT connection_purges_connection_fk FOREIGN KEY (connection_id) REFERENCES connections (id)
) STRICT;

CREATE UNIQUE INDEX idx_connection_purges_unfinished_unique ON connection_purges (provider, account_id) WHERE status <> 'done';

-- The R2 keys a purge still has to delete: a message's prefix or one attachment blob. A row goes only once R2 confirms.
CREATE TABLE connection_purge_objects (
  purge_id TEXT NOT NULL,
  "key" TEXT NOT NULL CONSTRAINT connection_purge_objects_key_length CHECK (length("key") BETWEEN 1 AND 1024),
  kind TEXT NOT NULL CONSTRAINT connection_purge_objects_kind CHECK (kind IN ('message_prefix', 'blob')),
  PRIMARY KEY (purge_id, "key"),
  CONSTRAINT connection_purge_objects_purge_fk FOREIGN KEY (purge_id) REFERENCES connection_purges (id)
) STRICT;

ALTER TABLE events ADD COLUMN scrubbed_at TEXT CONSTRAINT events_scrubbed_at_timestamp CHECK (scrubbed_at IS NULL OR (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', scrubbed_at) = scrubbed_at, 0)));

-- The one change a stored event admits: the scrub of a staged resource's event, once, emptying its content and changing nothing else.
DROP TRIGGER events_no_update;

CREATE TRIGGER events_no_update BEFORE UPDATE ON events
WHEN NOT (
  EXISTS (SELECT 1 FROM purge_staged WHERE id = old.resource_id)
  AND old.scrubbed_at IS NULL
  AND new.scrubbed_at IS NOT NULL
  AND new."before" IS NULL
  AND new."after" IS NULL
  AND new.seq IS old.seq
  AND new.id IS old.id
  AND new.actor_id IS old.actor_id
  AND new.type IS old.type
  AND new.resource_type IS old.resource_type
  AND new.resource_id IS old.resource_id
  AND new.created_at IS old.created_at
)
BEGIN
  SELECT RAISE(ABORT, 'append_only');
END;

-- A DELETE of a captured row is refused unless that row's own id is staged. A logged interaction's participants stay deletable ([[CORE848]]).
DROP TRIGGER interactions_no_delete;

CREATE TRIGGER interactions_no_delete BEFORE DELETE ON interactions
WHEN NOT EXISTS (SELECT 1 FROM purge_staged WHERE id = old.id)
BEGIN
  SELECT RAISE(ABORT, 'append_only');
END;

DROP TRIGGER interaction_participants_captured_kept;

CREATE TRIGGER interaction_participants_captured_kept BEFORE DELETE ON interaction_participants
WHEN (SELECT origin FROM interactions WHERE id = old.interaction_id) = 'captured'
  AND NOT EXISTS (SELECT 1 FROM purge_staged WHERE id = old.id)
BEGIN
  SELECT RAISE(ABORT, 'append_only');
END;

CREATE TRIGGER messages_no_delete BEFORE DELETE ON messages
WHEN NOT EXISTS (SELECT 1 FROM purge_staged WHERE id = old.id)
BEGIN
  SELECT RAISE(ABORT, 'append_only');
END;

CREATE TRIGGER threads_no_delete BEFORE DELETE ON threads
WHEN NOT EXISTS (SELECT 1 FROM purge_staged WHERE id = old.id)
BEGIN
  SELECT RAISE(ABORT, 'append_only');
END;

CREATE TRIGGER message_attachments_no_delete BEFORE DELETE ON message_attachments
WHEN NOT EXISTS (SELECT 1 FROM purge_staged WHERE id = old.id)
BEGIN
  SELECT RAISE(ABORT, 'append_only');
END;

CREATE TRIGGER message_sources_no_delete BEFORE DELETE ON message_sources
WHEN NOT EXISTS (SELECT 1 FROM purge_staged WHERE id = old.id)
BEGIN
  SELECT RAISE(ABORT, 'append_only');
END;

CREATE TRIGGER thread_sources_no_delete BEFORE DELETE ON thread_sources
WHEN NOT EXISTS (SELECT 1 FROM purge_staged WHERE id = old.id)
BEGIN
  SELECT RAISE(ABORT, 'append_only');
END;

CREATE TRIGGER files_no_delete BEFORE DELETE ON files
WHEN NOT EXISTS (SELECT 1 FROM purge_staged WHERE id = old.id)
BEGIN
  SELECT RAISE(ABORT, 'append_only');
END;
