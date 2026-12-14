---
'@vibase/server-d1': minor
---

`vibase-server automations deploy [<name>...]` and `automations remove <name>`: deploy the automation files of the instance folder's `automations/` (written on `@vibase/automation`) to your Cloudflare account, each with its own agent holding exactly its declared scopes, key, Worker and Workflow, and webhook subscription, all found by the automation's name (its agent's `automation_name`), so nothing is recorded in the folder. New instance folders' `AGENTS.md` names the commands. Needs `@vibase/automation` installed in the folder and `vibase login` in it.
