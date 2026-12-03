---
'@vibase/server-d1': minor
'@vibase/sdk': minor
---

A connection record has a new read-only `syncing` boolean (`connections.list` and `connections.get`, on REST, MCP, the CLI and the SDK): true while a sync of an active mailbox holds the sync lease, or a sync requested in the last 5 minutes is still waiting for one. A run that stopped without finishing can leave it true for up to 5 minutes. No schema change and no reinstall.
