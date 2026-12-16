---
'@vibase/server-d1': minor
---

`vibase-server automations deploy`, `upgrade`, `redeploy` and `deploy` put the folder's automations on one Worker, `vb-automations-<env>`, instead of one Worker per automation: one build, one upload (only when its digest changed), a Workflow per automation (`vb-auto-<name>-<env>`), and each automation's key as its own secret `VIBASE_API_KEY_<NAME>`. Subscriptions are addressed `automation:<name>` (an `https://` one is moved to it on the next run), so no webhook secret is read or put and no `workers.dev` route is made. `automations deploy` takes no name (a name is refused, exit 2), at most 60 automation files are accepted, and two files exporting one class are refused before any change. `remove` and `--prune` no longer look for a per-automation Worker. Delete any old `vb-auto-<name>-<env>` Worker by hand: the tooling never looks for one.
