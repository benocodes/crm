---
'@vibase/server-d1': patch
---

On `/app/accounts` the owner's Gmail setup is now a **Channels** card: one row per channel that is set up, with Edit and Remove, and **Add** for the rest. The Gmail form has its own view (`/app/accounts?channel=gmail`). A Gmail set by the deployment's variables shows as a read-only row.
