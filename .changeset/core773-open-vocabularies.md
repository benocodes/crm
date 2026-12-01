---
'@vibase/server-d1': minor
---

**Reinstall, do not upgrade.** The database schema changed in genesis: the CRM database's `0001_genesis.sql`, edited in place, holds the open vocabularies as four reference tables, `channels`, `message_kinds`, `interaction_kinds` and `connection_providers`, with a foreign key from each column that held one of their values, in place of its CHECK constraint, so a new value is a row and not a table rebuild. `events` also gains an index by type. `schema.get` lists the four tables. The REST, MCP and SDK surfaces accept the same values as before. An install made before this version must be reinstalled, not upgraded. An upgrade reports nothing to apply, because the file name is already recorded, and keeps the old schema.
