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
  // The subscription holds these, so Vibase delivers no outbound message and no reaction: they start no Workflow run at all. The fields are the filters of \`interactions.list\`.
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
