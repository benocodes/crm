---
'@vibase/server-d1': minor
---

An owner can set up, change and remove Gmail on `/app/accounts`: the OAuth client ID and secret, the optional push settings and the redirect URI to add at Google. The page shows when Gmail is set by the deployment's own variables (read-only) and when the instance is missing its keys, and asks before a change that touches connected mailboxes. A saved secret is never shown again. The owner's Connect Gmail button appears once Gmail is configured. The `DELETE /connector-settings/gmail` refusal `409 connections_exist` now says the mailboxes stop syncing and resume when the same client is set again.
