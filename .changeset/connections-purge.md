---
'@vibase/server-d1': minor
---

`connections.purge` removes a mailbox from the workspace with the mail only it brought: `POST` on the connection, with `confirm` set to the mailbox's address. Only a person signed in to a session may call it (the mailbox's owner or a workspace owner); agents, MCP connectors and the `vibase` CLI are refused, and it cannot be proposed. A connected mailbox is disconnected first, a `connection_purges` record is queued, and a run of it starts right after the response; the minute cron finishes it. It is irreversible. Contacts, notes, deals, tasks and mail another mailbox or a form also holds stay.
