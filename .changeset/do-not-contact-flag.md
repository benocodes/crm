---
'@vibase/server-d1': minor
---

Adds database migration `0003_do_not_contact`. Upgrade an existing instance with `vibase-server upgrade`; do not reinstall it.

Contacts gain `do_not_contact` (`false` by default): `contacts.create` and `contacts.update` take it, the record carries it and `contacts.list` filters on it. Anyone with `contacts:write` sets and clears it, and `contacts.merge` keeps it if either contact had it. A `message_categories` reference table (`outreach`, `service`) is added. Nothing reads the flag when a message is sent yet.

`vibase-server upgrade` applies the migration before it deploys the new Worker. A contact the old Worker writes in that short window takes the default `0`, which is right: it cannot set the flag. Nothing needs checking afterwards.
