import { afterEach, describe, expect, it, vi } from 'vitest'
import { FakeWorkflow } from '../../automation/test/helpers.js'
import automation, { draftReply, ReplyToInbound } from '../src/reply-to-inbound.js'
import router from '../src/worker.js'
import { API_KEY, FakeVibase, IDS, interactionEvent, proposals, setup } from './kit.js'

afterEach(() => vi.unstubAllGlobals())

const reply = (shimOptions: Parameters<typeof setup>[2] = {}) => setup(ReplyToInbound, interactionEvent(), shimOptions)

describe('the reply automation does what the webhook example did (DX997 D12)', () => {
  it('reads the message and its content with its own key, then proposes exactly one reply in reply mode', async () => {
    const { vibase, run } = reply()
    expect(await run()).toMatchObject({ outcome: 'proposed', created: true })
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
    expect(vibase.authorizations()).toEqual(new Set([`Bearer ${API_KEY}`]))
    expect(proposals(vibase)).toHaveLength(1)
    expect(proposals(vibase)[0]!.body).toMatchObject({
      operation: 'messages.send',
      arguments: {
        connection_id: IDS.connection,
        mode: 'reply',
        thread_id: IDS.thread,
        to: ['customer@example.test'],
        body: expect.any(String),
        idempotency_key: `reply-${IDS.interaction}`,
      },
      reason: expect.any(String),
      interaction_id: IDS.interaction,
    })
    expect(vibase.actionRequests).toHaveLength(1)
  })
  it('the reply goes to the from participant identity value, whichever participant is listed first', async () => {
    const { vibase, run } = reply()
    vibase.interactions.get(IDS.interaction)!.participants = [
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
    const { vibase, run } = reply()
    vibase.interactions.get(IDS.interaction)!.participants = [
      { identity_id: IDS.mailboxIdentity, role: 'to', name: null },
    ]
    expect(await run()).toEqual({ outcome: 'skipped', reason: 'no_sender' })
    expect(proposals(vibase)).toHaveLength(0)
  })
  it('an outbound or a reaction interaction (read at run time) creates no proposal', async () => {
    const a = reply()
    a.vibase.interactions.get(IDS.interaction)!.direction = 'outbound'
    expect(await a.run()).toEqual({ outcome: 'skipped', reason: 'not_inbound_email' })
    const b = reply()
    b.vibase.interactions.get(IDS.interaction)!.kind = 'reaction'
    expect((await b.run()).outcome).toBe('skipped')
    expect(proposals(a.vibase).length + proposals(b.vibase).length).toBe(0)
  })
  it('chooses the active connection whose mailbox received the message, among several', async () => {
    const { vibase, run } = reply()
    vibase.connections = [
      { id: IDS.otherConnection, identity_id: IDS.otherIdentity, status: 'active' },
      ...vibase.connections,
    ]
    await run()
    expect((proposals(vibase)[0]!.body as any).arguments.connection_id).toBe(IDS.connection)
  })
  it('uses the sole active connection when no mailbox matches, and skips when several are active and none matches or none is active', async () => {
    const a = reply()
    a.vibase.connections = [
      { id: IDS.otherConnection, identity_id: IDS.otherIdentity, status: 'active' },
      { id: IDS.connection, identity_id: IDS.mailboxIdentity, status: 'reauth_required' },
    ]
    await a.run()
    expect((proposals(a.vibase)[0]!.body as any).arguments.connection_id).toBe(IDS.otherConnection)
    const b = reply()
    b.vibase.connections = [
      { id: IDS.otherConnection, identity_id: IDS.otherIdentity, status: 'active' },
      { id: IDS.connection, identity_id: IDS.senderIdentity, status: 'active' },
    ]
    expect(await b.run()).toEqual({ outcome: 'skipped', reason: 'no_matching_connection' })
    const c = reply()
    c.vibase.connections = []
    expect(await c.run()).toEqual({ outcome: 'skipped', reason: 'no_matching_connection' })
    expect(proposals(b.vibase).length + proposals(c.vibase).length).toBe(0)
  })
  it('re-running the propose step after its create committed creates no second request', async () => {
    const { vibase, run } = reply({
      retries: 1,
      afterCommit: (name, attempt) => {
        if (name === 'propose-reply' && attempt === 0) throw new Error('lost the step result')
      },
    })
    expect(await run()).toMatchObject({ outcome: 'proposed', created: false })
    expect(vibase.actionRequests).toHaveLength(1)
    expect(proposals(vibase)).toHaveLength(1)
    const lookups = vibase.requests.filter((r) => r.method === 'GET' && r.path.startsWith('/api/v1/action-requests'))
    expect(lookups.length).toBe(2)
    expect(lookups[0]!.path).toContain(`interaction_id=eq.${IDS.interaction}`)
  })
  it('a 4xx refusal ends the run non-retryably, naming status and code; a 5xx is a plain error', async () => {
    const a = reply()
    a.vibase.refuse.set('POST /api/v1/action-requests', { status: 403, code: 'insufficient_scope' })
    await expect(a.run()).rejects.toThrow(/403.*insufficient_scope/)
    const b = reply()
    b.vibase.refuse.set('GET /api/v1/interactions', { status: 503, code: 'unavailable' })
    // not refined: the error is the client's own, with no `vibase <status>` prefix (a retry may succeed)
    const error = await b.run().catch((e: Error) => e)
    expect((error as Error).message).toBe('refused GET /api/v1/interactions')
  })
  it('every step return passes the workerd boundary shim, the step names are the documented four, and the key is in none of them', async () => {
    const { shim, run } = reply()
    await run()
    expect(shim.names).toEqual(['read-message', 'find-connection', 'draft-reply', 'propose-reply'])
    expect(shim.returns).toHaveLength(4)
    expect(JSON.stringify(shim.returns)).not.toContain(API_KEY)
  })
})

describe('draftReply', () => {
  it('is pure and mentions what the customer asked', () => {
    const msg = { from: 'customer@example.test', content: 'Hello, can you send the pricing sheet?' }
    expect(draftReply(msg)).toBe(draftReply(msg))
    expect(draftReply(msg)).toContain('pricing sheet')
  })
})

describe("where is the subscription's filter, and the router starts a run for every event of `on` (DX1035)", () => {
  const deliver = async (event: Record<string, unknown>) => {
    const workflow = new FakeWorkflow()
    const response = await router.fetch(
      new Request('http://worker.test/reply-to-inbound', {
        method: 'POST',
        headers: { 'webhook-id': 'evt-1' },
        body: JSON.stringify(event),
      }),
      { WORKFLOW_REPLY_TO_INBOUND: workflow },
    )
    return { response, workflow }
  }
  it('declares inbound messages in the wire form the subscription stores, and no becomes', () => {
    expect(automation.where).toEqual({ kind: ['eq.message'], direction: ['eq.inbound'] })
    expect(automation.becomes).toBeUndefined()
    expect('when' in automation).toBe(false)
  })
  it('an inbound message starts one run keyed by the webhook id', async () => {
    const { response, workflow } = await deliver(interactionEvent())
    expect(response.status).toBe(200)
    expect(workflow.creates).toHaveLength(1)
  })
  it('an event of on starts a run whatever it holds (Vibase sent it because it met where), and another event type starts none', async () => {
    const outbound = await deliver(
      interactionEvent({ after: { id: IDS.interaction, kind: 'message', direction: 'outbound' } }),
    )
    expect(outbound.workflow.creates).toHaveLength(1)
    const other = await deliver(interactionEvent({ type: 'contact.created' }))
    expect(other.response.status).toBe(200)
    expect(other.workflow.creates).toHaveLength(0)
  })
  it('the declaration lists the one type it listens to and has no handler of its own', () => {
    expect(automation.on).toEqual(['interaction.created'])
    expect('fetch' in automation).toBe(false)
  })
})
