---
'@vibase/server-d1': minor
---

Gmail's connector settings can now live in the control database, with the client secret sealed under `CREDENTIALS_KEY`. When none of `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` or the three Gmail push variables is set on the Worker, Vibase reads Gmail from there and keeps what it read for 30 seconds. A Worker that sets any of them behaves as before and reads nothing new, and Google sign-in still comes from the Worker's variables only. If that read fails, a Gmail send is retried instead of failed, and `POST /inbound/gmail` answers `503` so that Pub/Sub retries. Nothing in this release writes the table yet. The release adds a control database migration, so apply it with `vibase-server upgrade`.
