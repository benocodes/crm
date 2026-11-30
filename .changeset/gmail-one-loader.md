---
'@vibase/server-d1': patch
---

Every Gmail path now asks one loader for its configuration each time it is used, instead of holding a copy taken when the Worker started. The configuration still comes from the Worker's variables, and Gmail behaves as before. The Gmail startup notices are logged once per Worker instance. An instance with no Google client or Gmail push variable no longer logs a Gmail notice, even when `CREDENTIALS_KEY` or `OAUTH_STATE_SECRET` is set.
