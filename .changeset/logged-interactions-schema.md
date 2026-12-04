---
'@vibase/server-d1': minor
---

Adds database migration `0002_logged_interactions`. Upgrade an existing instance with `vibase-server upgrade`; do not reinstall it.

Interactions gain `origin` (`captured` or `logged`), `summary`, `external_ref` and `updated_at`, and `interactions.list` filters by `origin`. Seven interaction kinds (`meeting`, `call`, `dm`, `follow`, `connection_request`, `connection_accepted`, `comment`) and seven channels (`linkedin`, `x`, `github`, `discord`, `phone`, `video`, `in_person`) are added, and association relations are now a reference table. Nothing records a logged interaction yet.

`vibase-server upgrade` applies the migration before it deploys the new Worker. An email or form submission the old Worker captures in that short window keeps `updated_at` at `1970-01-01T00:00:00.000Z`, and captured interactions cannot be changed afterwards. Upgrade while no mail is expected if you can; afterwards, `SELECT count(*) FROM interactions WHERE origin = 'captured' AND updated_at <> created_at` on the CRM database should be `0`. Nothing else is affected.
