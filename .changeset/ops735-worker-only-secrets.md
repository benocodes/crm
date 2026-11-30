---
'@vibase/server-d1': minor
---

`owner-reset` (`vibase-server owner-reset`, and `bootstrap -- --remote --owner-reset` from source) no longer needs the instance's `AUTH_SECRET`: it needs only the Cloudflare credentials, and an `AUTH_SECRET` left in a secrets file is ignored.

`setup` now treats an `AUTH_SECRET` that is on the Worker but not in the secrets file as fine: the step is ok and the secret is kept (`--rotate-secrets` included), where it used to report a manual step.
