---
'@vibase/automation': minor
---

`@vibase/automation`, new: write a Vibase automation as one file. `defineAutomation({ on, scopes, when? })` is the declaration and the Worker's request handler (it checks the webhook signature and starts one Cloudflare Workflow run per event), `Automation` is the base class of the Workflow that holds the steps, and `automation.client(env)` is the typed `@vibase/sdk` client with the automation's agent key. It is released with the CLI, the server and the SDK at the same version and depends on `@vibase/sdk` at that version.
