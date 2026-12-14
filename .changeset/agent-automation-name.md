---
'@vibase/server-d1': minor
'@vibase/sdk': minor
---

An agent can carry an automation name. Migration `0010_agent_automation_name` adds the nullable, unique `agents.automation_name` (the base name of the automation file whose deploy made the agent); it is on the agent record, writable with `agents.create` and `agents.update` (`null` clears it, `409 automation_name_exists` when another agent holds the name), filterable, and carried by `agent.created` and `agent.updated`. `vibase-server automations deploy` and `remove` now find an automation's agent, key and subscription by that name: a deploy keeps one live key and one subscription and repairs the rest, it lists every agent whose name has no file as an orphan, and `deploy --prune` removes the orphans after everything else.
