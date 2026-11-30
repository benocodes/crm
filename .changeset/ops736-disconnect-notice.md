---
'@vibase/server-d1': minor
---

`vibase-server link` now records `repo_notice` in the settings file it writes. The first `upgrade` or `redeploy` of that instance that passes its health check and smoke prints, once, a reminder to disconnect a Git repository that deploys the Worker and to deploy with `vibase-server` from then on. A dry run or a failed run keeps it.
