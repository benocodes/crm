---
'@vibase/automation': minor
---

The compiler checks an automation's scopes. `defineAutomation`'s `scopes` must be literals from the map's vocabulary and must include `events:read`, and `automation.client(env)` is narrowed by them: a call outside the declared scopes (closed under `write` => `request_approval` and `read` => `read_metadata`) is not callable and names the missing scope, and `.propose` needs the target's `request_approval`. Types only; nothing changes at run time. A map written before this release checks nothing until `vibase gen types` is rerun.
