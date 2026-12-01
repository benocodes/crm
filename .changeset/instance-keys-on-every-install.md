---
'@vibase/server-d1': minor
---

Every instance now gets `CREDENTIALS_KEY` and `OAUTH_STATE_SECRET`, with or without Gmail, so an owner can set Gmail up on `/app/accounts` (and webhooks work on an install without Gmail).

- `vibase-server init` generates both on every new instance.
- `setup` puts both on every install; a key the secrets file lacks is generated into it when the Worker lacks it. `CREDENTIALS_KEY` is never replaced.
- `upgrade` and `redeploy` add either key the Worker lacks, from the secrets file or generated into it. Back the file up: losing `CREDENTIALS_KEY` makes stored credentials unreadable. `upgrade` on a current build with a missing key puts the key instead of saying there is nothing to do.
- The app's Sync notice, and setup's `gmail: off` line on Better Auth and Clerk, now point to Connected accounts.
