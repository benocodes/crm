---
'@vibase/server-d1': minor
---

New command `vibase-server change-host --env <name> --api-host <host>`: moves a deployed instance to another custom domain, redeploying only the live build with the live custom schema. `vibase-server setup` no longer takes `--change-host` and refuses a host that differs from the record, naming `change-host`.
