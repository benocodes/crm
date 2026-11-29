---
'@vibase/server-d1': patch
---

`vibase-server` no longer checks the installed files against checksums in `release.json`. That check refused every global install (`npm install -g @vibase/server-d1`), because it counted npm's own `node_modules` as extra files. `release.json` no longer has a `files` list.
