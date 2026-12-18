// CHN1072 group 7 (D25): the guide's example connector, tested on the kit's fake host as an author tests their own.
import { createFakeHost, ConnectorHostError } from '@vibase/connector'
import { describe, expect, it } from 'vitest'
import connector from './helpdesk.js'

const host = () =>
  createFakeHost({
    connections: [
      { id: 'c1', capabilities: ['capture'], address: 'support@acme.test' },
      { id: 'c2', capabilities: ['capture'], address: 'billing@acme.test' },
    ],
    settings: { api_key: 'k' },
    workflows: ['backfill'],
  })

describe('the helpdesk example connector', () => {
  it('declares an email connector that captures and claims ticket.created', () => {
    expect(connector).toMatchObject({ id: 'helpdesk', channels: ['email'], capabilities: ['capture'] })
    expect(connector.receives).toEqual({ where: { kind: ['ticket.created'] } })
    expect(connector.provider.ingress).toBeTypeOf('function')
  })
  it('handle captures the ticket as a message on the connection named by the event', async () => {
    const h = host()
    await connector.handle!(
      {
        kind: 'ticket.created',
        id: 'T-1',
        connection: 'c2',
        subject: 'Printer',
        from: 'ann@example.test',
        body: 'It is on fire',
      },
      h,
    )
    expect(h.recorded.captures).toHaveLength(1)
    const [call] = h.recorded.captures
    expect(call!.connection_id).toBe('c2')
    expect(call!.messages[0]).toMatchObject({ provider_message_id: 'T-1', subject: 'Printer', text: 'It is on fire' })
  })
  it('handle on a connection it does not have is refused with the host’s code', async () => {
    await expect(
      connector.handle!({ kind: 'ticket.created', id: 'T-2', connection: 'nope', from: 'a@b.test' }, host()),
    ).rejects.toBeInstanceOf(ConnectorHostError)
  })
  it('the tick only dispatches: it starts one backfill Workflow run per connection', async () => {
    const h = host()
    await connector.tick!.run(h)
    expect(h.recorded.workflowCreations.map((c) => c.name)).toEqual(['backfill', 'backfill'])
    expect(
      h.recorded.workflowCreations.map((c) => (c.options as { params: { connection: string } }).params.connection),
    ).toEqual(['c1', 'c2'])
    expect(h.recorded.captures).toEqual([])
  })
  it('the backfill Workflow captures what the provider has for its connection', async () => {
    const h = host()
    const steps: string[] = []
    const step = { do: async <T>(name: string, fn: () => Promise<T>) => (steps.push(name), fn()) }
    const Backfill = connector.workflows!.backfill!
    const run = new (Backfill as unknown as new () => { run(e: unknown, s: unknown, h: unknown): Promise<unknown> })()
    await run.run(
      { payload: { connection: 'c1', tickets: [{ id: 'T-9', subject: 's', from: 'x@y.test', body: 'b' }] } },
      step,
      h,
    )
    expect(h.recorded.captures.map((c) => c.connection_id)).toEqual(['c1'])
    expect(steps).toEqual(['capture 0'])
  })
})
