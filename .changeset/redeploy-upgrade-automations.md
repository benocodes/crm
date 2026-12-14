---
'@vibase/server-d1': minor
---

`vibase-server redeploy` and `upgrade` now deploy the folder's `automations/` after the server (one plan, one question, `--prune` removes the automations that have no file), and an automation that has not changed is not uploaded again: its Worker carries a digest of its build, and an unchanged one prints `<name>: no change`. `upgrade` on a current instance still says "nothing to do" when every automation is unchanged. A folder with no automation files needs no `vibase` login. The first run onto an instance from before the `automation_name` field plans every automation as a first deploy.
