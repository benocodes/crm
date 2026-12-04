---
'@vibase/server-d1': minor
---

Adds the read-only resource `connection_purges` (`connections:read`): `GET /meta/v1/connection-purges` and `/{id}`, the MCP tools `connection_purges_list` and `connection_purges_get`, and `vibase connection-purges list|get`. A record says which mailbox is being removed, who asked, its status and, once done, counts. `schema.get` lists the table. Nothing can ask for a purge yet, so the list is empty. No migration.
