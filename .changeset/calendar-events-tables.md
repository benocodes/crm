---
'@vibase/server-d1': minor
---

Calendar events (part 1): migration `0007_calendar_events.sql` adds the `calendar_events`, `calendar_event_attendees` and `calendar_event_sources` tables, shown by schema discovery. Nothing writes them yet and no operation reads them. Upgrade instances to apply it.
