---
'@vibase/server-d1': minor
---

**Reinstall, do not upgrade.** The database schema changed in genesis: the control database's `0001_genesis.sql` gains a `connection_credentials` table, edited in place. An install made before this version must be reinstalled, not upgraded. An upgrade reports nothing to apply, because the file name is already recorded, and then runs the new code on the old schema. Nothing reads or writes the new table yet: connected mailboxes still keep their sealed tokens in the CRM database.
