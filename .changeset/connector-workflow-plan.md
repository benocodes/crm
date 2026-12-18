---
'@vibase/server-d1': minor
---

The plan of `upgrade`, `redeploy` and `deploy` lists the connector Workflows the deploy binds (`connector workflow: vb-<id>-<key>-<env> (connector <id>), bound` or `new: this deploy binds it`) and names a Workflow a removed connector left in the account, which the deploy never deletes. A connector Workflow that fails logs one line, `[connector] <id>: workflow <key> failed (<error name>)`, and still fails the instance as before.
