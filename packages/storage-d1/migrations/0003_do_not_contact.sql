-- [[CORE842]] ([[CORE135]] D12, D13a, D20): contacts gain the do-not-contact flag and the message categories become a reference table.
-- Genesis is frozen and contacts is referenced by other tables, so the column is added in place, after any columns a schema file added.
-- A row written by a Worker that predates this migration takes the default 0, which is right for a writer that cannot set the flag.

ALTER TABLE contacts ADD COLUMN do_not_contact INTEGER NOT NULL DEFAULT 0 CONSTRAINT contacts_do_not_contact CHECK (do_not_contact IN (0, 1));

CREATE TABLE message_categories (
  category TEXT PRIMARY KEY NOT NULL
) STRICT;

INSERT INTO message_categories (category) VALUES
  ('outreach'), ('service');
