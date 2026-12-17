---
'@vibase/server-d1': patch
---

A failed Worker upload (`setup`, `upgrade`, `redeploy`, `deploy`, `change-host`, the Deploy button's install) now prints the cause wrangler reports (the `[ERROR]` line, the `Uncaught ...` line and the `[code: N]` line) instead of the last 400 characters of its output, which dropped it when Cloudflare refused a Worker that throws at load.
