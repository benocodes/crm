---
'@vibase/server-d1': minor
---

On `/app/accounts` a mailbox whose sync is running or about to start now reads **Syncing…** when the page loads, in place of "Not synced yet" or above its last-synced time. **Sync now** stays on the row, and the page does not poll: reload to see the sync finish. No reinstall.
