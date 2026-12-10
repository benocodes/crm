---
'@vibase/server-d1': patch
---

`vibase-server init` no longer fails its install when `CI` is set: the instance folder's `prepare` script runs `skills sync` with `--no-frozen-lockfile`, since a new folder has no `skills-lock.json` yet.
