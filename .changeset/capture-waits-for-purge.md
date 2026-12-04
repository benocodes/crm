---
'@vibase/server-d1': patch
---

Capture no longer commits a message or file that refers to a stored object a mailbox purge is deleting; it retries later. Nothing purges yet, so nothing changes in use. No migration.
