---
'@vibase/server-d1': minor
---

`vibase-server button-install` installs a new instance from the Deploy to Cloudflare button's clone: it migrates both databases, bootstraps with no owner, deploys the package's Worker, puts the secrets the Worker lacks and verifies it, each step resumable, then prints the claim URL. It refuses once the instance has an owner or a custom schema.
