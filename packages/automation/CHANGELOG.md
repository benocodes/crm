# @vibase/automation

## 0.7.1

### Patch Changes

- @vibase/sdk@0.7.1

## 0.7.0

### Minor Changes

- 3e3d09f: `@vibase/automation`, new: write a Vibase automation as one file. `defineAutomation({ on, scopes, when? })` is the declaration and the Worker's request handler (it checks the webhook signature and starts one Cloudflare Workflow run per event), `Automation` is the base class of the Workflow that holds the steps, and `automation.client(env)` is the typed `@vibase/sdk` client with the automation's agent key. It is released with the CLI, the server and the SDK at the same version and depends on `@vibase/sdk` at that version.
- cf3c80b: The compiler checks an automation's scopes. `defineAutomation`'s `scopes` must be literals from the map's vocabulary and must include `events:read`, and `automation.client(env)` is narrowed by them: a call outside the declared scopes (closed under `write` => `request_approval` and `read` => `read_metadata`) is not callable and names the missing scope, and `.propose` needs the target's `request_approval`. Types only; nothing changes at run time. A map written before this release checks nothing until `vibase gen types` is rerun.

### Patch Changes

- Updated dependencies [0404d33]
- Updated dependencies [e38ae67]
- Updated dependencies [f3c2fc6]
- Updated dependencies [f9fe820]
- Updated dependencies [1a09c0f]
- Updated dependencies [cf3c80b]
- Updated dependencies [ac56133]
  - @vibase/sdk@0.7.0
