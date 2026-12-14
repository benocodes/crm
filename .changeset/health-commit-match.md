---
'@vibase/server-d1': patch
---

`vibase-server upgrade`'s health check also accepts the expected build when it equals `/health`'s `commit`, so a release build (whose `version` is the package version) verifies.
