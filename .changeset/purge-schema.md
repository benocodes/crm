---
'@vibase/server-d1': minor
---

Adds database migration `0004_purge_schema`. Upgrade an existing instance with `vibase-server upgrade`; do not reinstall it. `upgrade` applies the migration before it deploys the new Worker.

It prepares the database for removing a mailbox and the mail it brought, which nothing does yet: captured rows can now be deleted, and a stored event emptied, only for ids staged in the same write, and two tables for the record of a removal are added. Nothing else may delete captured mail or change an event. `events.list` skips an event that was emptied this way (an `after` naming it still works), `events.get` answers `404` for it, and no webhook delivers it. No existing data changes.
