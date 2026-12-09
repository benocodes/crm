---
'@vibase/server-d1': minor
---

Prepares the Worker for running account purges and erasures as Cloudflare Workflows. The next `vibase-server upgrade` (or `redeploy`) adds a second Workflow binding, `JOBS`, named `vb-jobs-<env>`, and the deploy creates it; the instance's settings file records its name as `jobs_workflow` (a name already recorded is kept, and a file without it keeps working). `vibase-server setup` and `link` write it as well. Nothing uses the new Workflow yet: purges and erasures keep running exactly as before until a later release switches them over.
