---
'@vibase/server-d1': minor
---

The minute cron and the purge kick now run one queue of mailbox purges and erasures, oldest first, one job at a time. A job stopped by a foreign key records `foreign_key`. While the attached schema file is invalid no erasure is run. Nothing creates an erasure yet.
