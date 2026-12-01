---
'@vibase/server-d1': minor
---

A signed-in owner can now read, set and remove Gmail's connector settings with `GET`, `PUT` and `DELETE /connector-settings/gmail`. The endpoint takes a session token only: API keys, agents and tokens issued to OAuth clients, the `vibase` CLI included, are refused. Secrets are never returned. A change takes effect within a minute, with no redeploy, and a Worker that sets Gmail with its own variables still wins. Changing the OAuth client or removing Gmail while mailboxes are connected has to be confirmed. After a client change, each mailbox moves to `reauth_required` and has to be reconnected: a refresh that Google refuses with `unauthorized_client` is now treated like `invalid_grant`.
