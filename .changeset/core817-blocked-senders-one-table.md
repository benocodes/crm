---
'@vibase/server-d1': minor
---

Genesis edit: a blocked sender is one `blocked_senders` row, instance-wide or (with a `connection_id`) one mailbox's, and `connection_blocked_senders` is gone; `blocked_senders.create` and `delete` are authorised per row; `tasks` gets the `tasks_completed` check (done exactly when it has `completed_at`). Existing installs must be reinstalled, not upgraded.
