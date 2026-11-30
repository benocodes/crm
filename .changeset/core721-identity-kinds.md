---
'@vibase/server-d1': minor
---

Migration `0002_identity_kinds.sql`: the identity kinds are now rows of a new `identity_kinds` table (`email`, `phone`, `linkedin`, `x`, `github`, `instagram`, `facebook` and `tiktok`) that `identities.kind` references, and `identities` gains a database CHECK that a phone is in E.164 form (the email CHECK is unchanged). `schema.get` lists the new table. Run the migration before deploying, as for any upgrade (`vibase-server upgrade` does).

**If the upgrade is refused with `unit_assertion_holds`.** The migration first checks every stored phone identity, deleted ones included. Vibase has only ever written E.164 phones, so this means a row was changed by hand. Nothing has been changed: the migration is not recorded, no row is rewritten or removed, and a Worker built for this release answers `503 migrations_pending` until the migration applies. To find the rows, run this against the CRM database (`wrangler d1 execute <database> --remote --command "..."`):

```sql
SELECT id, value, deleted_at FROM identities WHERE kind = 'phone' AND NOT (value GLOB '+[1-9]*' AND substr(value, 2) NOT GLOB '*[^0-9]*' AND length(value) BETWEEN 8 AND 16)
```

What to do with them is your decision. For a live row, deleting it and creating it again with the correct number through the API keeps the history; but the API's delete keeps the old row, marked deleted, and the check covers it too, so a listed row stays listed until its `value` is corrected (or the row removed) directly in the database, which records no event.
