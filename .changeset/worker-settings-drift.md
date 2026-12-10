---
'@vibase/server-d1': minor
---

`setup`, `upgrade`, `redeploy` and `change-host` compare the live Worker's settings with the last deploy before they deploy over an existing Worker. A change made in the Cloudflare dashboard to `observability`, `logpush`, `tail_consumers` or `limits` exits 2 before anything is changed (also under `--dry-run`), listing each key with its live and next value; `--adopt-drift` keeps the live value and writes it into `wrangler.overrides.jsonc` after the deploy (a key edit that keeps comments), `--discard-drift` deploys over it. A change to a Vibase-owned setting is reported and restored. A folder with no `wrangler.overrides.jsonc` over an existing Worker keeps the live values on its first deploy and writes them into the new file. `status` reports the same comparison, read-only.
