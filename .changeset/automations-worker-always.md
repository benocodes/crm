---
'@vibase/server-d1': minor
---

Every instance Worker is bound to the automations Worker (`AUTOMATIONS` -> `vb-automations-<env>`) and every `upgrade`, `redeploy`, `deploy` and `automations deploy` puts that Worker first, even with no automation file: an empty Worker that imports nothing, needs no `@vibase/automation` in the folder, declares no Workflow and answers every request `404 not_found`. The Worker is uploaded after the migrations and before the instance Worker, so a failed upload stops the run before the instance Worker changes. The committed `wrangler.jsonc` gains the `services` entry on the next deploying command (it is judged a regeneration, not an edit).
