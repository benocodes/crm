---
'@vibase/server-d1': minor
---

The Google Calendar run: for one connection it reads what changed on the primary calendar, captures it, keeps its place between runs and records why a
run failed. Nothing starts it yet, and no connection is asked for the calendar permission: both come with the next release step.
