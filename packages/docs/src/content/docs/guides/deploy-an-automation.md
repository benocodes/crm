---
title: Deploy an automation
description: Deploy an automation file to your own Cloudflare account with one command, see what it creates, turn it off, and take it down.
---

An automation is one file in your instance folder's `automations/` folder, written as [Write an automation](/guides/write-an-automation/) shows. `vibase-server automations deploy` puts it live: it creates the automation's agent, its key, its Worker and Workflow, and its webhook subscription, and records their ids in `automations/deployed.json`. Run it from the instance folder, the one `vibase-server init` made.

## What you need

- `@vibase/automation` installed in the folder: `npm install @vibase/automation @vibase/sdk`. Without it the command refuses and names that command.
- The Cloudflare credentials of your instance, found the way every `vibase-server` command finds them.
- `vibase` installed (`npm i -g @vibase/cli`) and signed in to this instance from the folder (`vibase login`). The login must hold `agents:read`, `agents:write`, `webhooks:read` and `webhooks:write`: an owner today. Creating an agent is a person's act, so the deploy runs under your own login, and the command refuses before it changes anything if the login lacks one.
- An instance new enough to publish its event catalog: run `npx vibase-server upgrade` first if the deploy says the instance lists no events.

## Deploy

```bash
npx vibase-server automations deploy --dry-run
npx vibase-server automations deploy
npx vibase-server automations deploy lead-followup --yes
```

With no name the command deploys every `*.ts` file directly in `automations/` (subfolders hold shared code). With names it reads only those files, so a half-written file next to them does not stop the deploy. The command loads each file in Node to learn its `on` and `scopes`: top-level code runs, no step does, so keep input and output out of the top level.

For each file the name is the file's base name (lower-case letters, digits and dashes, at most 40). The deploy creates:

- an **agent** named after the file, holding exactly the scopes the file declares (the file must declare `events:read`: see below),
- one **key** for it, put on the Worker as `VIBASE_API_KEY` and shown nowhere,
- a **Worker and Workflow** named `vb-auto-<name>-<env>` on your workers.dev address,
- a **subscription** to the file's `on` event types, whose signing secret is put on the Worker as `WEBHOOK_SECRET`.

Before any change it prints the plan: the agent with the scopes it will gain and lose and the full list it will hold (`write` includes `request_approval`), the key, the Worker and its address, the two secret names (never their values), the subscription, and anything it will leave alone. `--dry-run` prints the plan and stops; otherwise it asks `proceed? [Y/n]` once for all, and prints what changed. A refusal (exit 2) happens before the first change; a failure after one (exit 3) leaves what it made recorded, and running the command again resumes.

## The scopes the file must declare

Vibase delivers an event to an agent only when the agent holds `events:read`, so an automation without it would never run. The deploy refuses a file whose `scopes` lack it (exit 2, before any change) and never adds it for you. The agent also needs the read scope of each event type in `on`, and the scopes of what the run calls: [Write an automation](/guides/write-an-automation/) lists the three sources.

## The state file

`automations/deployed.json` holds one entry per automation: the agent, key and subscription ids, the Worker name and its address. It holds no secret and no time. **Commit it.** Running the command again changes only what differs from the file: new scopes or event types are applied, the Worker is uploaded again, and a deploy that changes nothing leaves `deployed.json` byte for byte the same.

If the file is lost, or an agent of that name already exists but has no entry, the command refuses and lists the matching agent ids. Take the agent over with `npx vibase-server automations deploy lead-followup --adopt <agent-id>`: it reuses the agent and its subscription to this Worker, issues a new key and rotates the subscription's secret.

## Turn it off, and what a deploy repairs

Turn an automation off from Vibase by disabling its agent or pausing its subscription. A deploy never turns either back on: it leaves them, says how to turn them on, and still brings the agent's name and scopes and the subscription's event types and address to what the file says. A subscription Vibase disabled after repeated failures stays disabled until you fix the Worker and run `vibase webhooks update <id> --status active`.

A deploy does repair what went missing: a Worker that was deleted or lost a secret, a key that was revoked (a new one is made), a subscription that was deleted (a new one is made).

## Take it down

```bash
npx vibase-server automations remove lead-followup
```

`remove` deletes the subscription, revokes the key, **disables the agent (it never deletes it, so its history stays)**, deletes the Workflow and the Worker, and then the entry in `deployed.json`. A step whose target is already gone counts as done, so a stopped run is resumed by running it again. A deploy never removes anything.

The file stays in `automations/`. A plain `deploy` then refuses, because the file has no entry and an agent of its name exists: delete the file, or deploy it again with `--adopt <agent-id>`.

## Example: follow up a lead who does not book

A lead fills in your form. Wait a few minutes, and if they have not booked a call, send them the booking link from your connected mailbox. The automation sleeps until the submission's time plus five minutes plus a two-minute margin: Google Calendar capture lands a booking within about two minutes, so a check at five minutes would email someone who had just booked. It wakes from the submission's time, not from the delivery's, so the webhook's own minute is already inside the wait. An email therefore arrives about seven to eight minutes after a submission without a booking.

The `when` keeps everything but form submissions from starting a run. The scopes are `events:read`, the read scope of `interaction.created`, and what the run calls: identities are read with `contacts:read`, and `messages:write` sends directly. Choose `messages:request_approval` and `messages.send.propose` instead to have a person approve each email.

The example sends only when exactly one mailbox is connected and active. With more than one it sends nothing and the run ends with `skipped` (`no_single_mailbox`). To send from a particular mailbox, replace the `find the mailbox` step with that mailbox's connection id (the `id` that `connections.list` returns) and pass it as `connection_id` to `messages.send`.

```ts title="automations/lead-followup.ts"
// A lead fills in your form and does not book a call: follow up by email, from your connected mailbox, once the booking has had time to land.
import { Automation, type AutomationEvent, defineAutomation, type WorkflowStep } from '@vibase/automation'

/** Replace with your own booking page. */
const BOOKING_LINK = 'https://cal.com/your-team/intro'
/** Give the lead five minutes to book. */
const GRACE_MS = 5 * 60_000
/** Calendar capture lands a booking within about two minutes, so a check at five minutes would miss one made just before it. */
const CAPTURE_MARGIN_MS = 2 * 60_000

const automation = defineAutomation({
  on: ['interaction.created'],
  // `events:read` lets Vibase deliver to this agent; `interactions:read` is also the read scope of `interaction.created`. The rest is what `run` calls: the lead's identity (read with `contacts:read`), their bookings, the mailbox to send from, and the send itself.
  scopes: [
    'events:read',
    'interactions:read',
    'contacts:read',
    'calendar_events:read',
    'connections:read',
    'messages:write',
  ],
  // Runs in the receiver, so an email or a call starts no Workflow run at all: only a form submission does.
  when: (event) => event.after.channel === 'form',
})
export default automation

/** Every step talks to Vibase, so each retries on a transport or 5xx error. */
const VIBASE_STEP = {
  retries: { limit: 4, delay: '10 seconds', backoff: 'exponential' },
  timeout: '1 minute',
} as const

export class LeadFollowup extends Automation<typeof automation> {
  async run(event: AutomationEvent<typeof automation>, step: WorkflowStep) {
    const vibase = automation.client(this.env)
    const interactionId = event.payload.resource_id
    // The submission's own time, not the delivery's: the webhook's minute is already inside the wait.
    const submittedAt = event.payload.after.created_at

    const lead = await step.do('read the lead', VIBASE_STEP, async () => {
      const interaction = await vibase.interactions.get({ id: interactionId })
      const from = interaction.participants.find((p) => p.role === 'from')
      if (!from) return null
      const identity = await vibase.identities.get({ id: from.identity_id })
      return identity.kind === 'email' && identity.contact_id
        ? { email: identity.value, contact_id: identity.contact_id }
        : null
    })
    if (lead === null) return { outcome: 'skipped', reason: 'no_email_contact' }

    await step.sleepUntil('wait for a booking', new Date(Date.parse(submittedAt) + GRACE_MS + CAPTURE_MARGIN_MS))

    const booked = await step.do('look for a booking', VIBASE_STEP, async () => {
      const bookings = await vibase.calendarEvents.list({
        contact_id: lead.contact_id,
        booked_at: { gte: submittedAt },
        status: { neq: 'cancelled' },
        limit: 1,
      })
      return bookings.data.length > 0
    })
    if (booked) return { outcome: 'booked' }

    const connectionId = await step.do('find the mailbox', VIBASE_STEP, async () => {
      const active = (await vibase.connections.list({ limit: 200 })).data.filter((c) => c.status === 'active')
      return active.length === 1 ? (active[0]?.id ?? null) : null
    })
    if (connectionId === null) return { outcome: 'skipped', reason: 'no_single_mailbox' }

    return step.do('send the follow-up', VIBASE_STEP, async () => {
      await vibase.messages.send({
        connection_id: connectionId,
        mode: 'new',
        to: [lead.email],
        subject: 'Can we find a time to talk?',
        body: `Thanks for getting in touch. Pick a time that suits you here: ${BOOKING_LINK}`,
        // One email per submission, even if this step is retried.
        idempotency_key: `lead-followup-${interactionId}`,
      })
      return { outcome: 'sent' }
    })
  }
}
```
