---
'@vibase/server-d1': patch
---

Webhook deliveries reach an automation Worker's workers.dev URL in your own Cloudflare account again: the instance Worker now carries the `global_fetch_strictly_public` compatibility flag (Cloudflare otherwise answers such a call with error 1042, shown as HTTP 404). Run `vibase-server redeploy` to apply it.
