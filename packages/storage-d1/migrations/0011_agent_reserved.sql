-- [[AGT1043]] D1: the marker of an agent Vibase itself owns. `reserved` is NULL for every agent an owner made; `'deploy'` marks the one deploy agent (`vibase-deploy`), found by this column and never by its name. At most one agent holds a value.

ALTER TABLE agents ADD COLUMN reserved TEXT CONSTRAINT agents_reserved CHECK (reserved IS NULL OR reserved = 'deploy');

CREATE UNIQUE INDEX idx_agents_reserved_unique ON agents (reserved) WHERE reserved IS NOT NULL;
