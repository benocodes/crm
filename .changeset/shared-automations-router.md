---
'@vibase/automation': minor
---

Breaking: `@vibase/automation` is the runtime of the shared automations Worker (one Worker for every automation of a folder). It gains `createRouter` and `register`: the router starts the Workflow of `POST /<name>`, and `automation.client(env)` reads the agent key from the secret `VIBASE_API_KEY_<NAME>` named after the automation's file, and throws a `NonRetryableError` naming the secret when it is absent or the declaration is not registered. A declaration no longer has `fetch`, and `AutomationEnv` and `ClientEnv` hold `VIBASE_URL` only: `WEBHOOK_SECRET`, `VIBASE_API_KEY` and the single `AUTOMATION` binding are gone, with no fallback.
