---
'@vibase/server-d1': minor
---

Breaking: an instance is now a folder. `vibase-server` finds it from `vibase.json` in the current folder or the nearest parent, and `status`, `upgrade`, `redeploy`, `setup`, `change-host` and `owner-reset` no longer take `--env` or `--settings` (they refuse them). Nothing reads `~/.config/vibase/instances/<env>.json` any more; a command run outside an instance folder says so and names each old instance file it finds.

`vibase.json` is the old settings record without its `version` and `schema` keys (both are refused), and the commands that rewrite it end with `vibase.json changed: commit it`. The schema is `vibase.schema.json` in the instance folder, read by `redeploy`, `upgrade`, `status`, `change-host` and `setup`; a missing file is refused by `upgrade` and `redeploy` while the live Worker carries a schema, and a present file with an empty `define` drops it. `redeploy --schema <path>` applies that file for one run only, records nothing, and says when the folder's file differs.

Secrets come from `--secrets-file`, else the folder's `.env` when it exists, else the machine's `instances/<env>.env`: one file, never merged, mode 600 for either. `init` now writes `vibase.json` and an empty `vibase.schema.json` into the current folder (and takes `--workers-dev`), and `link` writes them there too; the folder's `package.json`, install and `init --from <env>` to move an existing instance arrive in the next release.
