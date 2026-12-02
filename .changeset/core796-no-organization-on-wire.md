---
'@vibase/server-d1': minor
'@vibase/sdk': minor
---

`organization_id` is gone from every CRM record, event and webhook payload: contacts, companies, deals, tasks, notes, tags, pipelines, forms, agents, connections, messages, custom objects and the rest no longer return it, `events.list` and `events.get` no longer carry it (nor the `before` and `after` snapshots), and the webhook body is the same event record. A database serves one organisation, so the field named nothing. `me.get` still names the organisation (`organization.id`, `memberships[].organization_id`). `schema.get` still lists the physical column, now with `exposed: false`. Events already stored are not rewritten. The generated SDK types drop the field from the record types.
