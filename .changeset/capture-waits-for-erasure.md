---
'@vibase/server-d1': patch
---

Capture no longer commits a message or file that refers to a stored object an erasure is still deleting; it retries later. Nothing erases yet, so nothing changes in use.
