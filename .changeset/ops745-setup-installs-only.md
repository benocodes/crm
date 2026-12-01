---
'@vibase/server-d1': minor
---

`vibase-server setup` now only installs, or resumes an unfinished install. It refuses, before any write (also on `--dry-run` and with any `--only`), an instance that has an owner or a custom schema (a custom object or `__c` field in the database, or a recorded `schema` path), and one whose database it cannot read. The refusal names the command for the job (`status`, `upgrade`, `redeploy --schema`, `change-host`, `owner-reset`, or the app's Connected accounts page for Gmail). A settings record without `control_d1` still resumes unless it has a custom schema. Exit 2.
