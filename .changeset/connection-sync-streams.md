---
'@vibase/server-d1': minor
---

One sync-state table per connection stream: migration `0009_connection_sync_streams.sql` folds `connection_sync_state` and `connection_sync_cursors` (mail) into `connection_sync_streams`, keyed by connection and stream, keeping every row, and drops them; a database that applied an earlier build's `calendar_sync_state` loses it too. A new stream on a connection is a new `stream` value, with its own lease, cursor and errors, and needs no migration. Nothing the API shows changes. Upgrade instances to apply the migration.
