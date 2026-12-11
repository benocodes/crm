---
'@vibase/server-d1': minor
'@vibase/sdk': minor
---

Calendar events (part 2): agents read meetings with `calendar_events.list` and `calendar_events.get` (REST `/api/v1/calendar-events`, MCP, CLI, SDK) under the new scope `calendar_events:read`; filter by `contact_id` and `booked_at` to ask whether someone has booked since a time. Meetings can be linked to deals, companies and notes. A mailbox purge and a person's erasure now handle meetings: purge records count `calendar_events_removed` and `calendar_events_detached`, and the erasure preview counts `calendar_events`. A source's `external_id` may be 1,024 characters.
