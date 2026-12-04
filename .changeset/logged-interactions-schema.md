---
'@vibase/server-d1': minor
---

Adds database migration `0002_logged_interactions`. Upgrade an existing instance with `vibase-server upgrade`; do not reinstall it.

Interactions gain `origin` (`captured` or `logged`), `summary`, `external_ref` and `updated_at`, and `interactions.list` filters by `origin`. Seven interaction kinds (`meeting`, `call`, `dm`, `follow`, `connection_request`, `connection_accepted`, `comment`) and seven channels (`linkedin`, `x`, `github`, `discord`, `phone`, `video`, `in_person`) are added, and association relations are now a reference table. Nothing records a logged interaction yet.
