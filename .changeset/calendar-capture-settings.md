---
'@vibase/server-d1': minor
'@vibase/sdk': minor
---

Google Calendar capture (part 1): migration `0008_calendar_capture.sql` adds three settings to connections, all off, and the calendar sync's own table. A connection's owner sets `capture_private_events`, `capture_internal_events` and `capture_events_without_contact` with `connections.update`, and the connection record gains `calendar_last_synced_at` and `calendar_last_error_code`. The SDK types now carry the three calendar settings and the two calendar sync fields. Nothing reads Google Calendar yet. Upgrade instances to apply the migration.
