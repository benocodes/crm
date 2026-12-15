---
'@vibase/server-d1': patch
---

`vibase-server automations deploy` now repairs a Worker whose workers.dev route was never turned on: when a first deploy stopped at that step, the rerun kept the Worker and left the subscription pointing at a URL that answered 404. The run reads the route's state, turns it on when it is off (retrying Cloudflare's brief "this Worker does not exist" answer) and reports it in the plan.
