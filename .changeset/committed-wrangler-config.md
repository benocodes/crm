---
'@vibase/server-d1': minor
---

`setup`, `upgrade`, `redeploy` and `change-host` now read the instance folder's `wrangler.overrides.jsonc` (created as `{}` under a comment when missing, never rewritten) and, after a deploy succeeds, write a generated, checksummed `wrangler.jsonc` into the folder, saying to commit it. A hand-edited `wrangler.jsonc` is never overwritten: the command exits 2 before any network call, listing the differing keys to move into the overrides file or revert. `status` reports the file as current, stale, edited or missing. `vibase-server button-install` refuses a clone whose generated `wrangler.jsonc` was edited.
