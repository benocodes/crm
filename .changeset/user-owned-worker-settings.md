---
'@vibase/server-d1': minor
---

Every deploy now turns Workers Logs on (`observability` enabled) and merges a user-owned `wrangler.overrides.jsonc` over the generated Worker config. The overridable keys are `observability`, `logpush`, `tail_consumers` and `limits`; any other key is refused (exit 2). The Deploy to Cloudflare button's template gains the file, and `vibase-server button-install` reads and honours it.
