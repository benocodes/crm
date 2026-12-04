---
'@vibase/server-d1': minor
---

Logged touches can be corrected and deleted: `interactions.update` and `interactions.delete` (REST, MCP, CLI and SDK) need `interactions:write`, are not proposable, and answer `409 interaction_captured` for a captured interaction. An update changes any field of create but `external_ref` and replaces the participant list when given. A delete is soft and takes the interaction's associations with it; the deleted touch leaves every read, a contact's `last_contacted_at` and `last_interacted_at` included, and its `external_ref` can be used again. No new migration.
