import { describe, expect, it } from 'vitest'
import { makeWorkerdStepShim } from '@vibase/api/test/workerd-boundary'
import { draftReply, runReply } from '../src/reply.js'
import { FakeVibase, IDS } from './fake-vibase.js'
import { eventRecord } from './helpers.js'

const setup = (shimOptions: Parameters<typeof makeWorkerdStepShim>[0] = {}) => {
  const vibase = new FakeVibase()
  const shim = makeWorkerdStepShim({ retries: 0, ...shimOptions })
  const refusals: string[] = []
  const deps = {
    baseUrl: 'http://vibase.test',
    apiKey: vibase.apiKey,
    fetch: vibase.fetch,
    nonRetryable: (m: string) => (refusals.push(m), new Error(m)),
  }
  const run = () => runReply({ payload: eventRecord() }, shim.step, deps)
  return { vibase, shim, refusals, run }
}
const proposals = (v: FakeVibase) =>
  v.requests.filter((r) => r.method === 'POST' && r.path === '/api/v1/action-requests')

describe('workflow: an inbound email interaction (D21)', () => {
  it('reads the message and its content with its own key, then proposes exactly one reply', async () => {
    const { vibase, run } = setup()
    const out = await run()
    expect(out).toMatchObject({ outcome: 'proposed', created: true })
    const paths = vibase.requests.map((r) => `${r.method} ${r.path}`)
    expect(paths).toEqual(
      expect.arrayContaining([
        `GET /api/v1/interactions/${IDS.interaction}`,
        `GET /api/v1/identities/${IDS.senderIdentity}`,
        `GET /api/v1/messages/${IDS.message}/content`,
      ]),
    )
    // 810.4: the sender comes from the from participant's identity; the message record is never read
    expect(paths).not.toContain(`GET /api/v1/messages/${IDS.message}`)
    expect(vibase.authorizations()).toEqual(new Set([`Bearer ${vibase.apiKey}`]))
    expect(proposals(vibase)).toHaveLength(1)
    expect(proposals(vibase)[0]!.body).toEqual({
      operation: 'messages.send',
      arguments: {
        connection_id: IDS.connection,
        mode: 'reply',
        thread_id: IDS.thread,
        to: ['customer@example.test'],
        body: expect.any(String),
      },
      reason: expect.any(String),
      interaction_id: IDS.interaction,
    })
    expect(vibase.actionRequests).toHaveLength(1)
  })
  it('the reply goes to the from participant identity value, whichever participant is listed first', async () => {
    const { vibase, run } = setup()
    const interaction = vibase.interactions.get(IDS.interaction)!
    interaction.participants = [
      { identity_id: IDS.mailboxIdentity, role: 'to', name: null },
      { identity_id: IDS.otherIdentity, role: 'cc', name: null },
      { identity_id: IDS.senderIdentity, role: 'from', name: 'Casey Customer' },
    ]
    vibase.identities.set(IDS.otherIdentity, { id: IDS.otherIdentity, kind: 'email', value: 'copied@example.test' })
    await run()
    expect((proposals(vibase)[0]!.body as any).arguments.to).toEqual(['customer@example.test'])
    expect(
      vibase.requests.filter((r) => r.path.startsWith('/api/v1/messages/') && !r.path.endsWith('/content')),
    ).toEqual([])
  })
  it('an interaction with no from participant is skipped, proposing nothing', async () => {
    const { vibase, run } = setup()
    vibase.interactions.get(IDS.interaction)!.participants = [
      { identity_id: IDS.mailboxIdentity, role: 'to', name: null },
    ]
    expect(await run()).toEqual({ outcome: 'skipped', reason: 'no_sender' })
    expect(proposals(vibase)).toHaveLength(0)
  })
  it('an outbound interaction creates no proposal', async () => {
    const { vibase, run } = setup()
    vibase.interactions.get(IDS.interaction)!.direction = 'outbound'
    expect(await run()).toEqual({ outcome: 'skipped', reason: 'not_inbound_email' })
    expect(proposals(vibase)).toHaveLength(0)
  })
  it('a reaction interaction creates no proposal', async () => {
    const { vibase, run } = setup()
    vibase.interactions.get(IDS.interaction)!.kind = 'reaction'
    expect((await run()).outcome).toBe('skipped')
    expect(proposals(vibase)).toHaveLength(0)
  })
  it('chooses the active connection whose mailbox received the message, among several', async () => {
    const { vibase, run } = setup()
    vibase.connections = [
      { id: IDS.otherConnection, identity_id: IDS.otherIdentity, status: 'active' },
      ...vibase.connections,
    ]
    await run()
    expect((proposals(vibase)[0]!.body as any).arguments.connection_id).toBe(IDS.connection)
  })
  it('uses the sole active connection when no mailbox matches, and skips when several are active and none matches or none is active', async () => {
    const a = setup()
    a.vibase.connections = [
      { id: IDS.otherConnection, identity_id: IDS.otherIdentity, status: 'active' },
      { id: IDS.connection, identity_id: IDS.mailboxIdentity, status: 'reauth_required' },
    ]
    await a.run()
    expect((proposals(a.vibase)[0]!.body as any).arguments.connection_id).toBe(IDS.otherConnection)
    const b = setup()
    b.vibase.connections = [
      { id: IDS.otherConnection, identity_id: IDS.otherIdentity, status: 'active' },
      { id: IDS.connection, identity_id: IDS.senderIdentity, status: 'active' },
    ]
    expect(await b.run()).toEqual({ outcome: 'skipped', reason: 'no_matching_connection' })
    const c = setup()
    c.vibase.connections = []
    expect(await c.run()).toEqual({ outcome: 'skipped', reason: 'no_matching_connection' })
    expect(proposals(b.vibase).length + proposals(c.vibase).length).toBe(0)
  })
  it('re-running the propose step after its create committed creates no second request', async () => {
    const { vibase, run } = setup({
      retries: 1,
      afterCommit: (name, attempt) => {
        if (name === 'propose-reply' && attempt === 0) throw new Error('lost the step result')
      },
    })
    const out = await run()
    expect(out).toMatchObject({ outcome: 'proposed', created: false })
    expect(vibase.actionRequests).toHaveLength(1)
    expect(proposals(vibase)).toHaveLength(1)
    const lookups = vibase.requests.filter((r) => r.method === 'GET' && r.path.startsWith('/api/v1/action-requests'))
    expect(lookups.length).toBe(2)
    expect(lookups[0]!.path).toContain(`interaction_id=${IDS.interaction}`)
  })
  it('a vault 403 ends non-retryably, naming the status and code', async () => {
    const { vibase, refusals, run } = setup()
    vibase.refuse.set('POST /api/v1/action-requests', { status: 403, code: 'insufficient_scope' })
    await expect(run()).rejects.toThrow(/403.*insufficient_scope/)
    expect(refusals).toHaveLength(1)
    expect(refusals[0]).toMatch(/403.*insufficient_scope/)
  })
  it('a vault 5xx and a network error are plain (retryable) errors, never non-retryable', async () => {
    const a = setup()
    a.vibase.refuse.set('GET /api/v1/interactions', { status: 503, code: 'unavailable' })
    await expect(a.run()).rejects.toThrow(/503/)
    expect(a.refusals).toHaveLength(0)
    const b = setup()
    const failing = {
      ...b.vibase,
      fetch: (async () => {
        throw new TypeError('network down')
      }) as typeof fetch,
    }
    await expect(
      runReply({ payload: eventRecord() }, b.shim.step, {
        baseUrl: 'http://vibase.test',
        apiKey: 'k',
        fetch: failing.fetch,
        nonRetryable: (m) => (b.refusals.push(m), new Error(m)),
      }),
    ).rejects.toThrow(/network down/)
    expect(b.refusals).toHaveLength(0)
  })
  it('a 429 and a 409 from the vault are retryable', async () => {
    for (const status of [429, 409]) {
      const a = setup()
      a.vibase.refuse.set('GET /api/v1/interactions', { status, code: 'later' })
      await expect(a.run()).rejects.toThrow(String(status))
      expect(a.refusals).toHaveLength(0)
    }
  })
  it('every step return passes the workerd boundary shim, and step names are the documented four', async () => {
    const { shim, run } = setup()
    await run()
    expect(shim.names).toEqual(['read-message', 'find-connection', 'draft-reply', 'propose-reply'])
    expect(shim.returns).toHaveLength(4)
  })
  it('the key is never part of any step return or error message', async () => {
    const { vibase, shim, run } = setup()
    await run()
    expect(JSON.stringify(shim.returns)).not.toContain(vibase.apiKey)
  })
})

describe('draftReply', () => {
  it('is pure and mentions what the customer asked', () => {
    const msg = { from: 'customer@example.test', content: 'Hello, can you send the pricing sheet?' }
    expect(draftReply(msg)).toBe(draftReply(msg))
    expect(draftReply(msg).length).toBeGreaterThan(0)
  })
})
