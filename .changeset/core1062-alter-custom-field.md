---
'@vibase/server-d1': minor
---

A schema file can now change a custom field in place: make it optional or required, add, change or remove its default, remove its `unique`, and drop a reference field. `redeploy` rebuilds the table where SQLite needs it, shows each rebuild and the rows it fills in the plan, and finishes an interrupted rebuild on the next run.
