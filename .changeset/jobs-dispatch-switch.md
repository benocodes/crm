---
'@vibase/server-d1': minor
---

Account purges and erasures now run as instances of the `vb-jobs-<env>` Workflow instead of on the per-minute tick or inside the request that queued them. The request (`connections.purge` or `erasures.create`) and the tick only start the job; the Workflow does the work in short steps and hands over to a new instance when a long job needs one, so a large mailbox no longer holds up the other work of the tick. A Worker deployed without the `JOBS` binding runs no job and the tick says so in its log; `vibase-server upgrade` adds the binding (it was added by the previous release). A job an earlier version left part-way, a purge or an erasure, is picked up and finished with no action from you. A job whose earlier run is still holding it waits for that run to lapse first.
