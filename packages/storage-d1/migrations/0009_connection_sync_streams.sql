-- [[CHN1013]] D1-D4: one machinery table for the sync state of every stream of a connection, keyed by (connection_id, stream). It replaces
-- connection_sync_state and connection_sync_cursors (released) and calendar_sync_state (never released: only a database that applied an
-- earlier 0008 holds it). A new stream is a new `stream` value, never a new table. Machinery: its writes emit no event.

CREATE TABLE connection_sync_streams (
  connection_id TEXT NOT NULL,
  stream TEXT NOT NULL CONSTRAINT connection_sync_streams_stream CHECK (length(stream) BETWEEN 1 AND 200 AND stream = trim(stream)),
  cursor TEXT CONSTRAINT connection_sync_streams_cursor CHECK (cursor IS NULL OR length(cursor) > 0),
  page_token TEXT,
  last_synced_at TEXT CONSTRAINT connection_sync_streams_last_synced_at_timestamp CHECK (last_synced_at IS NULL OR (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', last_synced_at) = last_synced_at, 0))),
  full_sync_at TEXT CONSTRAINT connection_sync_streams_full_sync_at_timestamp CHECK (full_sync_at IS NULL OR (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', full_sync_at) = full_sync_at, 0))),
  settings_digest TEXT,
  sync_requested_at TEXT CONSTRAINT connection_sync_streams_sync_requested_at_timestamp CHECK (sync_requested_at IS NULL OR (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', sync_requested_at) = sync_requested_at, 0))),
  lease_until TEXT CONSTRAINT connection_sync_streams_lease_until_timestamp CHECK (lease_until IS NULL OR (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', lease_until) = lease_until, 0))),
  run_id TEXT,
  last_started_at TEXT CONSTRAINT connection_sync_streams_last_started_at_timestamp CHECK (last_started_at IS NULL OR (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', last_started_at) = last_started_at, 0))),
  last_success_at TEXT CONSTRAINT connection_sync_streams_last_success_at_timestamp CHECK (last_success_at IS NULL OR (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', last_success_at) = last_success_at, 0))),
  last_error_code TEXT,
  last_error_at TEXT CONSTRAINT connection_sync_streams_last_error_at_timestamp CHECK (last_error_at IS NULL OR (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', last_error_at) = last_error_at, 0))),
  created_by TEXT NOT NULL REFERENCES principals (id),
  created_at TEXT NOT NULL CONSTRAINT connection_sync_streams_created_at_timestamp CHECK (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', created_at) = created_at, 0)),
  CONSTRAINT connection_sync_streams_pk PRIMARY KEY (connection_id, stream),
  CONSTRAINT connection_sync_streams_connection_fk FOREIGN KEY (connection_id) REFERENCES connections (id)
) STRICT;

-- Mail: one row for every connection that has a row in either old table (the union of ids). The state columns come from the state row, the cursor
-- columns from the cursor row, created_by and created_at from the state row, else the cursor row.
INSERT INTO connection_sync_streams (connection_id, stream, cursor, page_token, last_synced_at, sync_requested_at, lease_until, run_id, last_success_at, last_error_code, last_error_at, created_by, created_at)
SELECT ids.connection_id, 'mail', k.cursor, k.page_token, k.last_synced_at, s.sync_requested_at, s.lease_until, s.run_id, s.last_success_at, s.last_error_code, s.last_error_at,
  coalesce(s.created_by, k.created_by), coalesce(s.created_at, k.created_at)
FROM (SELECT connection_id FROM connection_sync_state UNION SELECT connection_id FROM connection_sync_cursors) AS ids
LEFT JOIN connection_sync_state s ON s.connection_id = ids.connection_id
LEFT JOIN connection_sync_cursors k ON k.connection_id = ids.connection_id;

DROP TABLE connection_sync_state;
DROP TABLE connection_sync_cursors;
-- Only a database that applied an earlier, unreleased 0008 has this one.
DROP TABLE IF EXISTS calendar_sync_state;
