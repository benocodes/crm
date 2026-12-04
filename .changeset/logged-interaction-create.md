---
'@vibase/server-d1': minor
---

Agents and people can log touches that happened outside the connected channels: `interactions.create` (REST, MCP, CLI and SDK) records a call, meeting, DM, follow, connection request or comment as a `logged` interaction and emits `interaction.created`. It needs the new `interactions:write` scope, which owners and members hold and agents can be granted (an existing agent gains it only when an owner adds it). A repeat of the same `external_ref` on a channel is refused with `409 interaction_exists`. No new migration.
