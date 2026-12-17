---
title: Write an automation
description: Write one file that says which Vibase events start it and holds the steps, on Cloudflare Workflows, with @vibase/automation.
---

An automation is your own code, running on Cloudflare Workflows in your own Cloudflare account. Vibase does not run it: when something happens it delivers the event to your instance's own automations Worker (an [automation address](/guides/webhooks/#automation-addresses), reached through a service binding, never over the internet), and your Workflow does the work with its own agent key. `@vibase/automation` is the package that turns that into one file: the declaration of which events start it and which scopes its agent holds, and a class that holds the steps. It does the one-run-per-event start and the client for you, and there is no signature to check.

```bash
npm install @vibase/automation @vibase/sdk
npm install -D @cloudflare/workers-types
```

## The shape of a file

```ts
import { Automation, defineAutomation } from '@vibase/automation'

// What starts a run, and what the automation's agent may do.
const automation = defineAutomation({
  on: ['interaction.created'],                              // the event types that start a run
  scopes: ['events:read', 'interactions:read', 'tasks:request_approval'],
  where: { direction: 'inbound' },                          // optional: the subscription sends only events whose record meets this
})
export default automation

// The steps: one run per event.
export class FollowUpInbound extends Automation<typeof automation> {
  async run(event, step) {
    const vibase = automation.client(this.env)              // signed with the agent's key
    const found = await step.do('read', async () => /* read from Vibase, return plain data */)
    if (/* nothing to do */) return
    await step.do('act', async () => /* propose or write */)
  }
}
```

The deploy builds one Worker from every automation in `automations/` (a file or a folder, see [Where it lives](#where-it-lives)), and its router sends each delivery to the right automation: it answers `200` without starting a run for an event outside that automation's `on`, and otherwise starts one Workflow run with the event's `webhook-id` as the instance id, so a re-delivery finds the run already started. `event.payload` is the Vibase event, typed by the types in `on`; `step` is Cloudflare's `WorkflowStep`.

**One Worker for all.** Your instance has one automations Worker, `vb-automations-<env>`, with no route and no workers.dev address, that holds every automation of the folder (with none, it is an empty Worker that answers `404`). Each automation has its own Workflow and its own agent, scopes and key. This is one trust domain: every automation's code runs in the same Worker and can read every automation's key from its environment. An agent's scopes are what that automation is allowed to do and what the owner reads and the server enforces; they are not a wall between automations' code, which already shares a repository and an author. Keep automations of different authors or trust levels in different instances.

The environment an automation sees has `VIBASE_URL`, one key secret per automation (`VIBASE_API_KEY_<NAME>`, the name upper-cased with dashes as underscores) and the Workflow binding of each automation. There is no `WEBHOOK_SECRET` and no signature check: only your instance, through its service binding, can reach the Worker. `automation.client(this.env)` picks the automation's own key for you. Secrets never go in the file.

## How to write an automation

Cloudflare draws a flow diagram of a Workflow from its `run` method, and a retried Workflow replays from the last finished step. These rules keep both working.

- **List at least one event type in `on`, none twice** (`<resource>.<action>`, such as `interaction.created`). Write `scopes` as the owner will read them: [Declare the right scopes](#declare-the-right-scopes) says which.
- **Use `where` and `becomes` for which events matter and `if` for what to do.** `where` is a condition on the record the event carries and `becomes` one on what the event changes it to, each by the filters of the list operation of the event's resource (`vibase schema get` shows them): `where: { amount_minor: { gte: 10_000_000 } }`, `becomes: { stage_id: { in: [wonStageId] } }`. A field must be a filter of every type in `on`, and a wrong field, operator or operand is a type error. The deploy writes them to the automation's subscription, so Vibase sends only the events that meet them and an event that does not costs no delivery and no Workflow run; the receiver does not check them again, and `automations deploy` counts a subscription that no longer holds what the file says as a change. They can only look at the event. A condition they cannot say (an `or`, a field the event does not hold, one that needs a read) is an `if` in `run`. The operators are the list filters' own ([receive only the events you need](/guides/webhooks/#receive-only-the-events-you-need)).
- **Write `step` calls directly in `run`.** The diagram is clearest that way. A step may also sit in a module-level function that `run` calls (it is drawn as a called function). A callback or a method of another class is untested: do not use them.
- **Give each side of a branch its own named step.** `if (...) await step.do('a', ...) else await step.do('b', ...)`, never one step name used on both sides.
- **Branch only on `event.payload` or on what a step returned.** State computed outside a step is not kept across retries.
- **A step returns plain data under 1 MiB.** Write anything larger to R2 and return a reference. A class instance or a function is not allowed, and neither is a client result with an `unknown` field: return the fields you need (`{ request_id: request.id }`), not the whole answer.
- **Let the client decide what retries.** A refusal that a retry cannot change (a `4xx` other than `408`, `409`, `425` and `429`) ends the step at once; a `5xx` or a network error retries.
- **A model call is an ordinary step.** Use any library; later steps use its stored result, so a retry does not call the model again.
- **No input or output at module load.** The deploy command reads the file in Node to learn its `on` and `scopes`, so the top level of the file only declares.
- **Try it with `request_approval` first.** Declare `request_approval` scopes, read the proposals the automation makes in your instance, and change a scope to `write` only when you trust what it does. `write` includes proposing, so a send or an update can still go for approval.

## Example: reply to an email by proposal

An inbound email becomes a proposed reply. The `where` keeps outbound mail and reactions from being delivered, so they start no run; the four steps read the message, find the mailbox it came to, draft the text with a plain function and propose a send in reply mode. The proposal waits for a person or an agent with `messages:write` to approve it. Asking for an earlier proposal on the interaction first means a retried step or a replayed event never proposes twice.

```ts
// An inbound email becomes a proposed reply: the declaration says which events start a run and which scopes the agent holds;
// the class holds the steps. Every step returns plain data, so a retry replays only the step that failed.
import { Automation, type AutomationEvent, defineAutomation, type WorkflowStep } from '@vibase/automation'

const automation = defineAutomation({
  on: ['interaction.created'],
  // `events:read` lets Vibase deliver to this agent; `interactions:read` is also the read scope of the subscribed type. The rest is what `run` calls: read the interaction, its sender (an identity is read with `contacts:read`) and its text, find the mailbox, look for an earlier proposal, propose the send.
  scopes: [
    'events:read',
    'interactions:read',
    'contacts:read',
    'messages:read',
    'connections:read',
    'action_requests:read',
    'messages:request_approval',
  ],
  // The subscription holds these, so Vibase delivers no outbound message and no reaction: they start no Workflow run at all. The fields are the filters of `interactions.list`.
  where: { kind: 'message', direction: 'inbound' },
})
export default automation

/** Every step talks to Vibase, so each retries on a transport or 5xx error; the client ends a step at once on a refusal that cannot change. */
const VIBASE_STEP = {
  retries: { limit: 4, delay: '10 seconds', backoff: 'exponential' },
  timeout: '1 minute',
} as const
/** The message text is capped so a step's result stays far below the platform's limit. */
const MAX_CONTENT_CHARS = 20_000

/** The reply text. Replace it with your own logic: a model call (the Vercel AI SDK, for example) belongs here. A pure function, so the example needs no key and runs offline. */
export function draftReply(message: { from: string; content: string }): string {
  const asked = message.content.trim().split('\n')[0]?.slice(0, 200) ?? ''
  return `Hello,\n\nThanks for your message ("${asked}"). We have received it and will reply in full shortly.\n\nBest regards`
}

export class ReplyToInbound extends Automation<typeof automation> {
  async run(event: AutomationEvent<typeof automation>, step: WorkflowStep) {
    const vibase = automation.client(this.env)
    const interactionId = event.payload.resource_id

    const read = await step.do('read-message', VIBASE_STEP, async () => {
      const interaction = await vibase.interactions.get({ id: interactionId })
      if (
        interaction.kind !== 'message' ||
        interaction.direction !== 'inbound' ||
        !interaction.message_id ||
        !interaction.thread_id
      )
        return { skip: 'not_inbound_email' }
      // The sender is the interaction's `from` participant: its identity's value is the address to answer.
      const from = interaction.participants.find((p) => p.role === 'from')
      if (!from) return { skip: 'no_sender' }
      const sender = await vibase.identities.get({ id: from.identity_id })
      const content = await vibase.messages.content({ id: interaction.message_id })
      return {
        skip: null,
        thread_id: interaction.thread_id,
        sender: sender.value,
        content: content.content.slice(0, MAX_CONTENT_CHARS),
        recipient_identities: interaction.participants
          .filter((p) => p.role === 'to' || p.role === 'cc')
          .map((p) => p.identity_id),
      }
    })
    if (read.skip !== null) return { outcome: 'skipped', reason: read.skip }

    // The mailbox that received the message is the one to answer from. If none matches (a forwarded or aliased mailbox), the only active connection is used; with several, the example does not guess.
    const connectionId = await step.do('find-connection', VIBASE_STEP, async () => {
      const active = (await vibase.connections.list({ limit: 200 })).data.filter((c) => c.status === 'active')
      const received = active.filter((c) => read.recipient_identities.includes(c.identity_id))
      if (received.length >= 1) return received[0]?.id ?? null
      return active.length === 1 ? (active[0]?.id ?? null) : null
    })
    if (connectionId === null) return { outcome: 'skipped', reason: 'no_matching_connection' }

    const body = await step.do('draft-reply', async () => draftReply({ from: read.sender, content: read.content }))

    return step.do('propose-reply', VIBASE_STEP, async () => {
      // A retried step (or a replayed event) must not propose twice: ask first, for any request about this interaction.
      const earlier = (
        await vibase.actionRequests.list({ interaction_id: interactionId, operation: 'messages.send', limit: 1 })
      ).data[0]
      if (earlier) return { outcome: 'proposed', request_id: earlier.id, created: false }
      const created = await vibase.messages.send.propose(
        {
          connection_id: connectionId,
          mode: 'reply',
          thread_id: read.thread_id,
          to: [read.sender],
          body,
          // The send's own idempotency key: one reply per interaction, even if a proposal is approved twice.
          idempotency_key: `reply-${interactionId}`,
        },
        {
          reason: 'Draft reply to an inbound email, proposed by the automation example.',
          interaction_id: interactionId,
        },
      )
      return { outcome: 'proposed', request_id: created.id, created: true }
    })
  }
}
```

`draftReply` is a pure function so the example needs no key. Put your model call there, as its own step.

## Example: a deal's stage changed

A workspace can add its own `__c` fields to deals. `vibase gen types --out <dir>` writes the typed map of your instance's operations, custom objects and `__c` fields (name the `<dir>` with a leading `_`, such as `automations/_generated`: a `_` folder is shared code, never an automation), and `defineAutomation` takes it as `events` and `operations`. Then `event.payload.after.renewal_tier__c` is a typed field, a misspelling is a compile error, and an event type that is not in `on` cannot be compared against.

```ts
// A deal moves stage in a workspace that has its own field on deals: the types come from `vibase gen types` for the workspace's schema file
// (`vibase gen types --out automations/_generated`), so `renewal_tier__c` is a typed field of the event, not an `unknown`.
import { Automation, type AutomationEvent, defineAutomation, type WorkflowStep } from '@vibase/automation'
import { workspaceEvents, workspaceOperations } from './_generated/operations.js'

const automation = defineAutomation({
  on: ['deal.stage_changed'],
  // `events:read` lets Vibase deliver to this agent, `deals:read` is the read scope of the `deal.stage_changed` type it subscribes to, and `tasks:request_approval` is what `run` calls.
  scopes: ['events:read', 'deals:read', 'tasks:request_approval'],
  events: workspaceEvents,
  operations: workspaceOperations,
  // The subscription holds this: Vibase delivers a stage change of a strategic renewal only. A field of the workspace is a filter of `deals.list` like any other.
  where: { renewal_tier__c: 'strategic' },
})
export default automation

export class FollowUpStrategicDeal extends Automation<typeof automation> {
  async run(event: AutomationEvent<typeof automation>, step: WorkflowStep) {
    const vibase = automation.client(this.env)
    const { before, after } = event.payload
    const moved = { from: before?.stage_id ?? null, to: after.stage_id }

    return step.do('propose-follow-up', async () => {
      const request = await vibase.tasks.create.propose(
        {
          title: `Follow up on ${after.name}`,
          description: `The deal ${after.id} (owner ${after.account_owner__c ?? 'unassigned'}) moved from stage ${moved.from ?? 'none'} to ${moved.to}.`,
        },
        {
          reason: 'A strategic renewal changed stage, proposed by the automation example.',
          dedup_key: event.payload.id,
        },
      )
      return { request_id: request.id }
    })
  }
}
```

The file's `where` makes a strategic renewal the only event delivered, so the only one worth a run. The run reads `before?.stage_id` and `after.stage_id` off the event and proposes one follow-up task, with the event id as its `dedup_key`.

The example package keeps its generated fixture in `workspace/` beside a checked-in schema file, so its tests can regenerate and compare it.

## Declare the right scopes

`scopes` has three sources, and the deploy command refuses a file that lacks the first.

- **`events:read`.** Vibase delivers an event only to an agent that holds it, so an automation without it is never run. `vibase-server automations deploy` refuses the file, and never adds the scope for you.
- **The read scope of each type in `on`.** A subscription delivers exactly what its agent could read from the event feed: `interaction.created` needs `interactions:read`, `deal.stage_changed` needs `deals:read`. Vibase refuses the subscription when the agent cannot read a type.
- **What `run` calls.** A read of a resource is `<resource>:read`, and a proposal of an operation is `<resource>:request_approval` for the resource that operation writes. An automation that calls something it did not declare is refused with `403 insufficient_scope`, which ends the step at once.

The example package checks its declarations against the operation registry and its event-type map, not against a list typed twice.

### The compiler checks the list

TypeScript checks `scopes` and the calls in `run` against the types `vibase gen types` writes (the built-in ones ship with `@vibase/sdk`), so you find a missing scope before you deploy instead of as a `403` inside a step.

- **An unknown scope is a type error on that entry.** `scopes: ['events:read', 'deal:read']` says `'"deal:read"' is not assignable ...` and suggests `"deals:read"`. The list must be literals in the file or an `as const` constant, because the owner reads it there; a `string[]` variable is refused. Your workspace's custom objects (`projects__c:read`) are in the list when you pass the map `vibase gen types` wrote.
- **A list without `events:read` is a type error**, with the message `scopes must include events:read: without it no event is delivered`. The read scope of each type in `on` is not checked by the compiler: Vibase checks it when the deploy creates the subscription.
- **A call outside the list is not callable.** With `scopes: ['events:read', 'deals:read']`, `vibase.tasks.create(...)` fails with `This expression is not callable. Type 'MissingScope<"tasks:write">' has no call signatures`: the scope to add is in the message. The compiler counts the same implications the server does: `write` includes `request_approval`, and `read` includes `read_metadata`. `.propose` is there when the list holds `<resource>:request_approval` (or `write`), whatever the direct call allows, so an automation that only holds `tasks:request_approval` can call `vibase.tasks.create.propose(...)` and not `vibase.tasks.create(...)`.
- **What the compiler does not check** is what depends on the arguments or the row (an association needs read on both ends, a send needs the connection) and operations only a person may run. Vibase still answers those with `403` and the step ends.

Rerun `vibase gen types --out <dir>` after you update `@vibase/sdk` or change your schema file: a map written by an older version carries no scopes, and then any string is accepted and no call is checked.

## Where it lives

An automation is a file or a folder in `automations/`; shared code lives in folders whose name starts with `_`.

| In `automations/` | Is |
|---|---|
| `lead-followup.ts` | the automation `lead-followup`: the declaration and the class in one file |
| `renewals/index.ts` | the automation `renewals`: `index.ts` holds the declaration and the class, and the folder's other files are its own modules |
| `_shared/` (any folder starting with `_`) | shared code, whatever it holds: never an automation |
| `*.test.ts`, `*.d.ts`, names starting with `.` | skipped |

Three layouts are refused before anything is built or changed: a folder with neither an `index.ts` nor a leading `_` (add the `index.ts`, or rename it `_<name>`), `<name>.ts` beside `<name>/`, and a `_x.ts` file directly in `automations/` (move it into a `_` folder).

An automation imports its own file or folder, the `_` folders, packages, and files outside `automations/`. It never imports another automation: the deploy refuses it, naming the importing file and the file it reached, because each automation has to stay movable on its own.

The log of the shared Worker mixes every automation. The lines the router and `@vibase/automation` write start with `[automation:<name>]`; the lines your own code writes with `console` are not tagged (one Worker serves several automations at once), and each Workflow's runs show under `vb-auto-<name>-<env>`.

## Deploy it

Save the automation as `automations/<name>.ts` (or `automations/<name>/index.ts`) in your repository or instance folder (the name is the automation's name: lower-case letters, digits and dashes, starting with a letter) and deploy it like any other change to the instance.

If your instance is connected to a git repository (one installed with the [Deploy to Cloudflare button](/deployment/deploy-button/)), commit and push: the build deploys it. The first time, add the packages to `package.json` and commit the lockfile too, since the build installs from it:

```bash
git add automations package.json package-lock.json && git commit -m "automation: lead-followup"
git push
```

Otherwise deploy it from the instance folder with the CLI (`deploy` does the same when only the automations changed):

```bash
npx vibase-server redeploy --dry-run
npx vibase-server redeploy
```

A push and `deploy`, `redeploy` and `upgrade` all upload the one automations Worker before the instance Worker (which is bound to it), then, after the server, deploy each automation in `automations/`: the agent with those scopes, its key (the Worker's secret `VIBASE_API_KEY_<NAME>`), and the webhook subscription at `automation:<name>`. The Worker is uploaded only when its build changed, and an automation that did not change prints `<name>: no change`. To turn one off, run `npx vibase-server automations remove <name>` (and delete its file or folder, or the next run deploys it again) or delete it and run with `--prune`: the Worker is uploaded without it, and its key secret and Workflow are deleted; the other automations keep running. You need no `vibase login`: the deploy mints a short-lived key for the instance's deploy agent and revokes it at the end of the run. How the step works, what `--prune` removes and how to adopt an agent by hand are in [upgrade, redeploy and roll back](/deployment/upgrade/#automations).
