-- [[CORE980]] D1 to D10: meetings on a calendar. One row per meeting for its whole life, its attendees as identities, and one source row per provider
-- that reports it. Written by `syncCalendarEvent` alone; nothing calls it yet ([[CHN981]]). Rows leave only through a connection purge or an erasure
-- ([[CORE982]]), so there is no `deleted_at`. No description or notes column: a provider body stays out of the database.

CREATE TABLE calendar_events (
  id TEXT PRIMARY KEY NOT NULL
    CONSTRAINT calendar_events_id_uuid CHECK (length(id) = 36 AND id NOT GLOB '*[^0-9a-f-]*' AND substr(id, 9, 1) = '-' AND substr(id, 14, 1) = '-' AND substr(id, 19, 1) = '-' AND substr(id, 24, 1) = '-'),
  title TEXT CONSTRAINT calendar_events_title_length CHECK (title IS NULL OR (length(title) BETWEEN 1 AND 500)),
  start_at TEXT NOT NULL CONSTRAINT calendar_events_start_at_timestamp CHECK (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', start_at) = start_at, 0)),
  end_at TEXT NOT NULL CONSTRAINT calendar_events_end_at_timestamp CHECK (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', end_at) = end_at, 0)),
  all_day INTEGER NOT NULL DEFAULT 0 CONSTRAINT calendar_events_all_day CHECK (all_day IN (0, 1)),
  status TEXT NOT NULL CONSTRAINT calendar_events_status CHECK (status IN ('confirmed', 'tentative', 'cancelled')),
  location TEXT CONSTRAINT calendar_events_location_length CHECK (location IS NULL OR (length(location) BETWEEN 1 AND 1000)),
  ical_uid TEXT CONSTRAINT calendar_events_ical_uid_length CHECK (ical_uid IS NULL OR (length(ical_uid) BETWEEN 1 AND 1000)),
  booked_at TEXT NOT NULL CONSTRAINT calendar_events_booked_at_timestamp CHECK (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', booked_at) = booked_at, 0)),
  created_by TEXT NOT NULL REFERENCES principals (id),
  created_at TEXT NOT NULL CONSTRAINT calendar_events_created_at_timestamp CHECK (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', created_at) = created_at, 0)),
  updated_at TEXT NOT NULL CONSTRAINT calendar_events_updated_at_timestamp CHECK (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', updated_at) = updated_at, 0)),
  CONSTRAINT calendar_events_end_after_start CHECK (end_at >= start_at)
) STRICT;

-- The same meeting reported by two providers is one event, found by its iCalendar UID (D9).
CREATE UNIQUE INDEX idx_calendar_events_ical_uid_unique ON calendar_events (ical_uid) WHERE ical_uid IS NOT NULL;

CREATE INDEX idx_calendar_events_start ON calendar_events (start_at, id);

CREATE INDEX idx_calendar_events_booked ON calendar_events (booked_at, id);

CREATE TABLE calendar_event_attendees (
  id TEXT PRIMARY KEY NOT NULL
    CONSTRAINT calendar_event_attendees_id_uuid CHECK (length(id) = 36 AND id NOT GLOB '*[^0-9a-f-]*' AND substr(id, 9, 1) = '-' AND substr(id, 14, 1) = '-' AND substr(id, 19, 1) = '-' AND substr(id, 24, 1) = '-'),
  event_id TEXT NOT NULL,
  identity_id TEXT NOT NULL,
  role TEXT NOT NULL CONSTRAINT calendar_event_attendees_role CHECK (role IN ('organizer', 'attendee')),
  response TEXT NOT NULL CONSTRAINT calendar_event_attendees_response CHECK (response IN ('needs_action', 'accepted', 'declined', 'tentative')),
  name TEXT CONSTRAINT calendar_event_attendees_name_length CHECK (name IS NULL OR (length(name) BETWEEN 1 AND 500)),
  created_by TEXT NOT NULL REFERENCES principals (id),
  created_at TEXT NOT NULL CONSTRAINT calendar_event_attendees_created_at_timestamp CHECK (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', created_at) = created_at, 0)),
  CONSTRAINT calendar_event_attendees_event_fk FOREIGN KEY (event_id) REFERENCES calendar_events (id),
  CONSTRAINT calendar_event_attendees_identity_fk FOREIGN KEY (identity_id) REFERENCES identities (id)
) STRICT;

CREATE UNIQUE INDEX idx_calendar_event_attendees_unique ON calendar_event_attendees (event_id, identity_id);

CREATE UNIQUE INDEX idx_calendar_event_attendees_organizer_unique ON calendar_event_attendees (event_id) WHERE role = 'organizer';

CREATE INDEX idx_calendar_event_attendees_identity ON calendar_event_attendees (identity_id, event_id);

-- The `thread_sources` mechanism for calendars (D8): the connection that reports the meeting and the provider's own id for it.
CREATE TABLE calendar_event_sources (
  id TEXT PRIMARY KEY NOT NULL
    CONSTRAINT calendar_event_sources_id_uuid CHECK (length(id) = 36 AND id NOT GLOB '*[^0-9a-f-]*' AND substr(id, 9, 1) = '-' AND substr(id, 14, 1) = '-' AND substr(id, 19, 1) = '-' AND substr(id, 24, 1) = '-'),
  event_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  external_id TEXT NOT NULL CONSTRAINT calendar_event_sources_external_id_length CHECK (length(external_id) BETWEEN 1 AND 500),
  created_by TEXT NOT NULL REFERENCES principals (id),
  created_at TEXT NOT NULL CONSTRAINT calendar_event_sources_created_at_timestamp CHECK (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', created_at) = created_at, 0)),
  CONSTRAINT calendar_event_sources_event_fk FOREIGN KEY (event_id) REFERENCES calendar_events (id),
  CONSTRAINT calendar_event_sources_connection_fk FOREIGN KEY (connection_id) REFERENCES connections (id)
) STRICT;

CREATE UNIQUE INDEX idx_calendar_event_sources_external_unique ON calendar_event_sources (connection_id, external_id);

CREATE INDEX idx_calendar_event_sources_event ON calendar_event_sources (event_id);
