-- [[DX1015]] D2: the automation an agent belongs to. `automation_name` is the base name of the automation file whose deploy made the agent (the rule of [[DX992]] D4,
-- `^[a-z][a-z0-9-]{0,39}$`, in GLOB because D1 has no regex); NULL for every agent that is not an automation's. At most one agent holds a name.

ALTER TABLE agents ADD COLUMN automation_name TEXT CONSTRAINT agents_automation_name CHECK (automation_name IS NULL OR (length(automation_name) BETWEEN 1 AND 40 AND automation_name GLOB '[a-z]*' AND automation_name NOT GLOB '*[^a-z0-9-]*'));

CREATE UNIQUE INDEX idx_agents_automation_name_unique ON agents (automation_name) WHERE automation_name IS NOT NULL;
