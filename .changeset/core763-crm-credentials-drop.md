---
'@vibase/server-d1': minor
---

**Reinstall, do not upgrade.** The database schema changed in genesis: the CRM database's `0001_genesis.sql` loses the `connection_credentials` table and its index, edited in place. A connected mailbox's credential lives only in the control database. An install made before this version must be reinstalled, not upgraded. An upgrade reports nothing to apply, because the file name is already recorded, and keeps the old schema.
