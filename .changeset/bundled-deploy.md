---
'@vibase/server-d1': minor
---

Every command that uploads the instance Worker (`setup`, `upgrade`, `redeploy`, `deploy`, `change-host`, the Deploy button's install) now builds it from the folder: the package's `worker/core.js` (replacing `worker/worker.js`; the package export `./worker` is now `./core`) and the installed `connectors/` bundled together with the package's wrangler, then uploaded as that one bundle, with its digest stamped as the `BUNDLE` var. The connectors folder is read before any remote read or change and a bad one refuses with exit 2, also under `--dry-run`; the plan prints the bundle's size, digest and connectors. A folder with no connector bundles the core alone. The template's and a deployed folder's committed `wrangler.jsonc` name `worker/core.js`; `release:check` composes the installed core with a fixture connector and runs the composed bundle in workerd.
