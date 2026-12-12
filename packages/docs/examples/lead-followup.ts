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
