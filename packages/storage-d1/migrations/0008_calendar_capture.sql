-- [[CHN983]] D4, D13: the three calendar capture settings of a connection, off for every connection (an older Worker's insert takes the default, which is
-- right for a writer that cannot set them).

ALTER TABLE connections ADD COLUMN capture_private_events INTEGER NOT NULL DEFAULT 0 CONSTRAINT connections_capture_private_events CHECK (capture_private_events IN (0, 1));
ALTER TABLE connections ADD COLUMN capture_internal_events INTEGER NOT NULL DEFAULT 0 CONSTRAINT connections_capture_internal_events CHECK (capture_internal_events IN (0, 1));
ALTER TABLE connections ADD COLUMN capture_events_without_contact INTEGER NOT NULL DEFAULT 0 CONSTRAINT connections_capture_events_without_contact CHECK (capture_events_without_contact IN (0, 1));
