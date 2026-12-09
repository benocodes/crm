---
'@vibase/server-d1': minor
---

Adds database migration `0006_job_back_off`. Upgrade an existing instance with `vibase-server upgrade`; do not reinstall it. `upgrade` applies the migration before it deploys the new Worker.

A mailbox purge or an erasure that keeps failing no longer holds the other jobs back. Each failure makes it wait longer before it is tried again (1 minute, doubling, at most 60 minutes), and younger jobs of either kind run meanwhile. A run that died without recording anything is now noticed and counted as a failure. Nothing is dropped: a failing job is retried for ever. The migration adds two internal columns, `failures` and `retry_at`, to the purge and erasure tables; no existing row changes.
