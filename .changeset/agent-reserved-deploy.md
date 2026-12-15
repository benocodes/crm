---
'@vibase/server-d1': minor
'@vibase/sdk': minor
---

An instance can hold one reserved deploy agent. Migration `0011_agent_reserved` adds the nullable `agents.reserved` (`'deploy'` marks the deploy agent, unique among agents); it is on the agent record (read-only: `agents.create` refuses it, `agents.update` has no such field), in `agent.created` and `agent.updated`, and `agents.update` of the reserved agent is `409 agent_reserved` for every caller. Its API-key principal holds exactly `agents:read`, `agents:write`, `webhooks:read` and `webhooks:write` from a constant in code, whatever its stored scopes say (no other agent can hold or be granted `agents:*`), and reaches only automation agents (those with an `automation_name`), their keys and their subscriptions: elsewhere it gets not found on reads and the unknown-agent refusal on writes, and `agents.create` without `automation_name` is `403 out_of_reach`. Nothing creates the agent yet.
