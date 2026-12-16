# @vibase/automation

Write a Vibase automation as one file: which events start it, which scopes its agent holds, and the steps. It runs on Cloudflare Workflows in your own Cloudflare account; Vibase delivers each event to your instance's automations Worker and your Workflow does the work with its own agent key.

## Install

```bash
npm install @vibase/automation @vibase/sdk
npm install -D @cloudflare/workers-types
```

The package is ESM only and ships its own type declarations. It depends on `@vibase/sdk` at the same version, and `@cloudflare/workers-types` is an optional peer: your project provides it for the `cloudflare:*` types.

## One file

```ts
import { Automation, type AutomationEvent, defineAutomation, type WorkflowStep } from '@vibase/automation'

const automation = defineAutomation({
  on: ['contact.created'],
  scopes: ['events:read', 'contacts:read', 'tasks:request_approval'],
})
export default automation

export class WelcomeNewContact extends Automation<typeof automation> {
  async run(event: AutomationEvent<typeof automation>, step: WorkflowStep) {
    const vibase = automation.client(this.env)
    const contact = await step.do('read-contact', async () => vibase.contacts.get({ id: event.payload.resource_id }))
    return step.do('propose-task', async () => {
      const request = await vibase.tasks.create.propose(
        { title: `Say hello to ${contact.name}` },
        { reason: 'A new contact arrived.' },
      )
      return { request_id: request.id }
    })
  }
}
```

- The **default export** is the declaration (`kind`, `version`, `on`, `scopes`, `where`, `becomes`) and its `client(env)`. The request handler is the router `vibase-server` generates for the folder: `POST /<name>` starts one Workflow run per event (the event id is the instance id, so a re-delivery cannot run twice) and answers at once. `client(env)` reads the agent key from the secret `VIBASE_API_KEY_<NAME>`, named after the file.
- The **class** holds the steps. `event.payload` is the Vibase event, typed from the types in `on`.
- `automation.client(this.env)` is the typed `@vibase/sdk` client with the automation's agent key; a refusal that a retry cannot change ends the step at once.

How to write the steps, with two worked examples, and how to type your workspace's own `__c` fields: https://docs.vibase.ai/guides/write-an-automation/.
