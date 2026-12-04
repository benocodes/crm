---
'@vibase/server-d1': minor
---

The minute cron now runs the mailbox purge as a stage of its own, within a share of the tick's call budget, and logs each outcome with the purge id and code. Connecting a Google account whose purge is not finished is refused with `409 purge_in_progress`. `schema.get` says that a purge empties the content of a removed record's events. Nothing can request a purge yet, so the stage idles.
