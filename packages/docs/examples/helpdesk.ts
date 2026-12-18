// A connector for a helpdesk that posts a webhook when a ticket is created: the ticket becomes an email message in Vibase. One file, `connectors/helpdesk.ts` in an instance folder. The guide "Write a connector" walks through it.
import { type CapturedMessage, type ConnectorHost, defineConnector, defineProvider } from '@vibase/connector'

interface Ticket {
  id: string
  subject?: string
  from: string
  body?: string
  /** The Vibase connection (a mailbox of yours at the helpdesk) the ticket belongs to. */
  connection?: string
}

/** The provider: its one secret setting and the webhook check. Several connectors of one provider share this object. */
const provider = defineProvider({
  id: 'helpdesk',
  settings: [{ name: 'webhook_secret', secret: true, required: true }],
  // The request reaches `/connectors/helpdesk/...` with no Vibase sign-in: this check is its credential.
  ingress: async (request, settings) => {
    if (request.headers.get('x-helpdesk-secret') !== settings.webhook_secret)
      return { refused: { status: 401, code: 'bad_signature', message: 'the secret does not match' } }
    return { events: ((await request.json()) as { events: Array<Record<string, unknown>> }).events }
  },
})

/** A ticket as the plain data core captures: the sender writes to the connection's address. */
function toMessage(ticket: Ticket, address: string): CapturedMessage {
  const text = ticket.body ?? ''
  return {
    provider_message_id: ticket.id,
    provider_thread_id: ticket.id,
    external_id: `<${ticket.id}@helpdesk.invalid>`,
    in_reply_to: null,
    thread_hints: [],
    occurred_at: new Date().toISOString(),
    subject: ticket.subject ?? null,
    participants: [
      { kind: 'email', value: ticket.from, role: 'from' },
      { kind: 'email', value: address, role: 'to' },
    ],
    sent_by_connection: false,
    text,
    attachments: [],
    original: {
      bytes: new TextEncoder().encode(JSON.stringify(ticket)),
      ext: 'json',
      content_type: 'application/json',
    },
  }
}

/** The addresses of this connector's connections, by id. */
async function addresses(host: ConnectorHost): Promise<Map<string, string>> {
  return new Map((await host.connections()).map((c) => [c.id, c.address ?? 'helpdesk']))
}

/** What a Workflow step does with the host: Cloudflare replays a Workflow from its last finished step, so the work goes in `step.do` and a step returns plain data. */
interface Step {
  do<T>(name: string, callback: () => Promise<T>): Promise<T>
}

/** A Workflow: a plain class with `run(event, step, host)`. Core constructs it with the Workflow's own `ctx` and `env` and hands `run` the host bound to this connector. */
class Backfill {
  async run(event: { payload: { connection: string; tickets?: Ticket[] } }, step: Step, host: ConnectorHost) {
    const { connection, tickets = [] } = event.payload
    // Fetch the connection's tickets from the helpdesk here, in a step too (`host.settings()` and `host.credentials(connection)` hold what you need); this example takes them in the parameters.
    const address = (await addresses(host)).get(connection) ?? 'helpdesk'
    for (let i = 0; i < tickets.length; i += 25) {
      // One step per capture call (at most 25 messages); it returns the plain `{ captured, existing, skipped }`.
      await step.do(`capture ${i / 25}`, () =>
        host.capture(
          connection,
          tickets.slice(i, i + 25).map((t) => toMessage(t, address)),
        ),
      )
    }
  }
}

export default defineConnector({
  id: 'helpdesk',
  provider,
  channels: ['email'],
  capabilities: ['capture'],
  // Only ticket.created events reach this connector; an event nobody claims is ignored.
  receives: { where: { kind: ['ticket.created'] } },
  connect: async ({ address, capabilities }) => ({ account_id: address, capabilities }),
  handle: async (event, host) => {
    const ticket = event as unknown as Ticket
    const connection = ticket.connection ?? ''
    await host.capture(connection, [toMessage(ticket, (await addresses(host)).get(connection) ?? 'helpdesk')])
  },
  workflows: { backfill: Backfill },
  // Every 15 minutes: the tick only dispatches. It starts one Workflow run per connection and returns; the work is the Workflow's.
  tick: {
    every_minutes: 15,
    run: async (host) => {
      const backfill = host.workflow('backfill')
      for (const connection of await host.connections())
        await backfill.create({ params: { connection: connection.id } })
    },
  },
})
