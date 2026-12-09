---
'@vibase/server-d1': minor
---

Account purges and erasures now remove stored files several times faster: each step deletes everything it listed in one request to the object store (up to 1,000 objects) instead of one request per key, and a step sends no delete unless it still holds the job's lease with at least 15 minutes left.
