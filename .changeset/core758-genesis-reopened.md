---
'@vibase/server-d1': minor
---

**Reinstall, do not upgrade.** The database schema changed in genesis: `0001_genesis.sql` (CRM and control) was edited in place, and each database has that one migration again. An install made before this version must be reinstalled, not upgraded. An upgrade reports nothing to apply, because the file name is already recorded, and then runs the new code on the old schema.
