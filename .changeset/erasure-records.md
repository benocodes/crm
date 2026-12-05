---
'@vibase/server-d1': minor
'@vibase/sdk': minor
---

Adds `erasures.list` and `erasures.get` (`GET /meta/v1/erasures`, `vibase erasures list`): the records of erasures, ids only, under `contacts:read`. `schema.get` lists the `erasures` table, and the event feed and webhooks show `erasure.*` events to readers of contacts. Nothing creates an erasure yet.
