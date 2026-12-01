---
'@vibase/server-d1': minor
---

The identity kinds are now rows of a new `identity_kinds` table (`email`, `phone`, `linkedin`, `x`, `github`, `instagram`, `facebook` and `tiktok`) that `identities.kind` references, and `identities` gains a database CHECK that a phone is in E.164 form (the email CHECK is unchanged). `schema.get` lists the new table.
