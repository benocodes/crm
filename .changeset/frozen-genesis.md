---
'@vibase/server-d1': patch
---

The genesis schema is frozen again: from now on a schema change ships as a numbered migration. An instance installed from `v0.4.0` or later upgrades to later versions with `vibase-server upgrade`, with no reinstall.
