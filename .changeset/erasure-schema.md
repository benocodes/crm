---
'@vibase/server-d1': minor
---

Adds database migration `0005_erasure_schema`. Upgrade an existing instance with `vibase-server upgrade`; do not reinstall it. `upgrade` applies the migration before it deploys the new Worker.

It prepares the database for erasing a person's data, which nothing does yet: three tables for the record of an erasure, its stored objects and the addresses it blocks; contacts and identities can now be hard-deleted only for ids staged in the same write (deleting a contact or identity through the API stays a soft delete); and the search indexes now remove a deleted row's words from their pages, including those of rows deleted before this migration. No existing data changes. A search index update or delete writes slightly more than before.
