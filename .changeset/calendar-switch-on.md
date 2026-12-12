---
'@vibase/server-d1': minor
'@vibase/sdk': minor
---

Google Calendar capture is on. Connecting or reconnecting a Google account now also asks for read-only calendar access, and each account that grants it has its primary calendar read about every minute. Connected accounts gain three Calendar settings, all off, and a Reconnect button for accounts without the permission. A mailbox purge also removes the calendar sync's own record. To turn it on: enable the Google Calendar API in your Google Cloud project, add the `calendar.events.readonly` scope to the OAuth consent screen, then reconnect accounts that are already connected.
