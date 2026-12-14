-- [[CHN983]] D4, D13: the three calendar capture settings of a connection, off for every connection (an older Worker's insert takes the default, which is
-- right for a writer that cannot set them), and the machinery row of a connection's calendar sync. The row is written by the calendar run ([[CHN985]])
-- and emits no event.

ALTER TABLE connections ADD COLUMN capture_private_events INTEGER NOT NULL DEFAULT 0 CONSTRAINT connections_capture_private_events CHECK (capture_private_events IN (0, 1));
ALTER TABLE connections ADD COLUMN capture_internal_events INTEGER NOT NULL DEFAULT 0 CONSTRAINT connections_capture_internal_events CHECK (capture_internal_events IN (0, 1));
ALTER TABLE connections ADD COLUMN capture_events_without_contact INTEGER NOT NULL DEFAULT 0 CONSTRAINT connections_capture_events_without_contact CHECK (capture_events_without_contact IN (0, 1));

CREATE TABLE calendar_sync_state (
  connection_id TEXT PRIMARY KEY NOT NULL,
  sync_token TEXT,
  page_token TEXT,
  full_sync_at TEXT CONSTRAINT calendar_sync_state_full_sync_at_timestamp CHECK (full_sync_at IS NULL OR (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', full_sync_at) = full_sync_at, 0))),
  settings_digest TEXT,
  lease_until TEXT CONSTRAINT calendar_sync_state_lease_until_timestamp CHECK (lease_until IS NULL OR (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', lease_until) = lease_until, 0))),
  run_id TEXT,
  last_started_at TEXT CONSTRAINT calendar_sync_state_last_started_at_timestamp CHECK (last_started_at IS NULL OR (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', last_started_at) = last_started_at, 0))),
  last_success_at TEXT CONSTRAINT calendar_sync_state_last_success_at_timestamp CHECK (last_success_at IS NULL OR (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', last_success_at) = last_success_at, 0))),
  last_error_code TEXT,
  last_error_at TEXT CONSTRAINT calendar_sync_state_last_error_at_timestamp CHECK (last_error_at IS NULL OR (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', last_error_at) = last_error_at, 0))),
  created_by TEXT NOT NULL REFERENCES principals (id),
  created_at TEXT NOT NULL CONSTRAINT calendar_sync_state_created_at_timestamp CHECK (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', created_at) = created_at, 0)),
  CONSTRAINT calendar_sync_state_connection_fk FOREIGN KEY (connection_id) REFERENCES connections (id)
) STRICT;
