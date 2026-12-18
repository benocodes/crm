import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineConnector, defineProvider, type SendInput, type SendOutcome } from '@vibase/connector'
import sandbox from '@vibase/connector-sandbox'
import { uuidv7 } from '@vibase/storage'
import { connectMailbox } from '../connections/connect-mailbox.js'
import { ScopeSet } from '../scopes.js'
import { FakeTransport } from '../test/rail-kit.js'
import { openConnectorKit, type ConnectorKit } from '../test/connector-kit.js'
import type { Actor } from '../test/action-kit.js'

// [[CHN1071]] D21, D14, D10's send half (groups 4, 5, 6): `messages.send` through a connector, authorised and pinned (with `connector`), routed by the rail, and landed by capture for the sandbox.
let k: ConnectorKit
let writer: Actor
let proposer: Actor
const gmail = new FakeTransport()
const send = vi.fn<(input: SendInput) => Promise<SendOutcome>>()
const reconcile = vi.fn<(input: SendInput) => Promise<any>>()
const fixture = defineConnector({
  id: 'fixture',
  provider: defineProvider({ id: 'fixture' }),
  channels: ['email'],
  capabilities: ['capture', 'send'],
  connect: ({ address, capabilities }) => ({ account_id: address, capabilities }),
  send: ((input: SendInput) => send(input)) as never,
  reconcile: ((input: SendInput) => reconcile(input)) as never,
})
const noReconcile = defineConnector({
  id: 'norecon',
  provider: defineProvider({ id: 'norecon' }),
  channels: ['email'],
  capabilities: ['capture', 'send'],
  connect: ({ address, capabilities }) => ({ account_id: address, capabilities }),
  send: (async () => ({ kind: 'unknown' })) as never,
})
const SEND = '/api/v1/messages/send'
const AR = '/api/v1/action-requests'
const connectors = [fixture, noReconcile, sandbox]

beforeAll(async () => {
  k = await openConnectorKit({ connectors, extraTransports: { gmail } })
})
afterAll(() => k.close())
beforeEach(async () => {
  await k.reset()
  await k.d1.prepare("delete from connection_providers where provider <> 'google'").run()
  gmail.reset()
  send.mockReset()
  reconcile.mockReset()
  send.mockResolvedValue({ kind: 'sent', result: { provider_message_id: 'p1' } })
  writer = await k.actor('writer', 'agent', [
    'messages:write',
    'messages:read',
    'action_requests:read',
    'interactions:read',
  ])
  proposer = await k.actor('proposer', 'agent', ['messages:request_approval', 'messages:read', 'action_requests:read'])
})
afterEach(() => vi.restoreAllMocks())

const args = (connection: string, over: Record<string, unknown> = {}) => ({
  connection_id: connection,
  mode: 'new',
  subject: 'Hello',
  to: ['recipient@example.test'],
  body: 'the body',
  ...over,
})
let key = 0
const direct = (connection: string, over: Record<string, unknown> = {}, actor = writer) =>
  k.call(actor, 'POST', SEND, { ...args(connection, over), idempotency_key: `k${key++}` })
const propose = (connection: string, over: Record<string, unknown> = {}) =>
  k.call(proposer, 'POST', AR, { operation: 'messages.send', arguments: args(connection, over), reason: 'review' })
const execution = async (id: string) => (await k.rows('action_executions', 'id = ?', id))[0]!
const googleConnection = async () => {
  const env = {
    actor: { id: k.owner.id, kind: 'user' as const },
    organizationId: k.organizationId,
    scopes: ScopeSet.parse(k.owner.scopes),
    now: k.now(),
    newId: () => uuidv7(),
    randomBytes: (n: number) => crypto.getRandomValues(new Uint8Array(n)),
  }
  return (
    await connectMailbox({ binding: k.binding, credentials: k.credentials }, env, {
      google_sub: 'send-owner',
      mailbox: 'owner@example.test',
      own_addresses: ['owner@example.test'],
      granted_scopes: ['https://www.googleapis.com/auth/gmail.readonly', 'https://www.googleapis.com/auth/gmail.send'],
      sealed: 'fake-encrypted-token',
      key_version: 1,
      cursor: '1000',
    })
  ).connection_id
}

describe('group 4: authorise', () => {
  it('a google connection with both send grants is accepted unchanged, its resolution carries connector null', async () => {
    const connection = await googleConnection()
    const out = await direct(connection)
    expect(out.status).toBe(202)
    expect((await execution(out.body.id)).resolution).toMatchObject({ connection_id: connection, connector: null })
  })
  it('a google connection with one grant is refused', async () => {
    const connection = await googleConnection()
    await k.d1
      .prepare('update connections set granted_scopes = ? where id = ?')
      .bind(JSON.stringify(['https://www.googleapis.com/auth/gmail.readonly']), connection)
      .run()
    const out = await direct(connection)
    expect([out.status, out.body.error.code]).toEqual([409, 'connection_cannot_send'])
  })
  it('a connector connection holding send is accepted and the resolution pins its connector', async () => {
    const connection = await k.connect(fixture, 'own@fixture.test')
    const out = await direct(connection)
    expect(out.status).toBe(202)
    expect((await execution(out.body.id)).resolution).toMatchObject({ connection_id: connection, connector: 'fixture' })
  })
  const REFUSED: Array<[string, () => Promise<string>]> = [
    ['without send', async () => k.connect(fixture, 'own@fixture.test', ['capture'])],
    [
      'uninstalled',
      async () => {
        const id = await k.connect(fixture, 'own@fixture.test')
        await k.d1.prepare("update connections set connector = 'gone' where id = ?").bind(id).run()
        return id
      },
    ],
    [
      'deleted',
      async () => {
        const id = await k.connect(fixture, 'own@fixture.test')
        await k.d1.prepare('update connections set deleted_at = ? where id = ?').bind(k.now().toISOString(), id).run()
        return id
      },
    ],
    [
      'not active',
      async () => {
        const id = await k.connect(fixture, 'own@fixture.test')
        await k.d1.prepare("update connections set status = 'suspended' where id = ?").bind(id).run()
        return id
      },
    ],
  ]
  it.each(REFUSED)(
    'a connector connection %s is refused with the code of an unusable connection',
    async (_name, setup) => {
      const connection = await setup()
      const out = await direct(connection)
      expect([out.status, out.body.error.code]).toEqual([409, 'connection_cannot_send'])
      expect(await k.rows('action_executions')).toEqual([])
    },
  )
  it('a connector that does not carry email is refused', async () => {
    const connection = await k.connect(fixture, 'own@fixture.test')
    const at = k.connectors.indexOf(fixture)
    k.connectors.splice(at, 1, { ...fixture, channels: ['dm'] } as never)
    try {
      const out = await direct(connection)
      expect([out.status, out.body.error.code]).toEqual([409, 'connection_cannot_send'])
    } finally {
      k.connectors.splice(at, 1, fixture)
    }
  })
  it('a proposal approved after the connection lost send is refused at approval, never at dispatch (invariant 9)', async () => {
    const connection = await k.connect(fixture, 'own@fixture.test')
    const p = await propose(connection)
    expect(p.status).toBe(201)
    await k.d1.prepare('update connections set capabilities = \'["capture"]\' where id = ?').bind(connection).run()
    const approved = await k.call(writer, 'POST', `${AR}/${p.body.id}/approve`, {})
    expect([approved.status, approved.body.error.code]).toEqual([409, 'connection_cannot_send'])
    expect(await k.rows('action_executions')).toEqual([])
    expect(send).not.toHaveBeenCalled()
  })
})

describe('group 5: the routing transport', () => {
  it('a google send reaches the gmail transport with today arguments and never a connector', async () => {
    const connection = await googleConnection()
    const out = await direct(connection)
    await k.runDue()
    expect(gmail.dispatches).toHaveLength(1)
    expect(gmail.dispatches[0]!.resolution).toMatchObject({ connection_id: connection, mailbox: 'owner@example.test' })
    expect(gmail.dispatches[0]!.arguments).toMatchObject({ to: ['recipient@example.test'], mode: 'new' })
    expect(send).not.toHaveBeenCalled()
    expect((await execution(out.body.id)).status).toBe('done')
  })
  it('a connector send reaches that connector send with the pinned connection id, the post and the client_ref', async () => {
    const connection = await k.connect(fixture, 'own@fixture.test')
    const out = await direct(connection, { cc: ['cc@example.test'] })
    await k.runDue()
    expect(gmail.dispatches).toHaveLength(0)
    expect(send).toHaveBeenCalledTimes(1)
    const call = send.mock.calls[0]![0]
    const row = await execution(out.body.id)
    expect(call).toMatchObject({
      connection_id: connection,
      client_ref: row.client_ref,
      post: {
        from: 'own@fixture.test',
        to: ['recipient@example.test'],
        cc: ['cc@example.test'],
        bcc: [],
        subject: 'Hello',
        text: 'the body',
        client_ref: row.client_ref,
        provider_thread_id: null,
        provider_anchor_id: null,
      },
    })
    expect(row.status).toBe('done')
    expect(row.result).toMatchObject({ provider_message_id: 'p1' })
  })
  it('a permanent not_sent is the execution outcome', async () => {
    send.mockResolvedValue({ kind: 'not_sent', code: 'permission_missing' })
    const out = await direct(await k.connect(fixture, 'own@fixture.test'))
    await k.runDue()
    expect(await execution(out.body.id)).toMatchObject({ status: 'failed', error_code: 'permission_missing' })
  })
  it('unknown calls reconcile, and a found answer finishes the execution', async () => {
    send.mockResolvedValue({ kind: 'unknown' })
    reconcile.mockResolvedValue({ kind: 'found', result: { provider_message_id: 'r1' } })
    const out = await direct(await k.connect(fixture, 'own@fixture.test'))
    await k.runDue()
    k.setNow(new Date(k.now().getTime() + 3_600_000))
    await k.runDue()
    expect(reconcile).toHaveBeenCalledTimes(1)
    expect(reconcile.mock.calls[0]![0]).toMatchObject({ client_ref: (await execution(out.body.id)).client_ref })
    expect((await execution(out.body.id)).status).toBe('done')
  })
  it('a connector with no reconcile and an unknown outcome ends outcome_unknown', async () => {
    const out = await direct(await k.connect(noReconcile, 'own@norecon.test'))
    await k.runDue()
    k.setNow(new Date(k.now().getTime() + 3_600_000))
    await k.runDue()
    expect(await execution(out.body.id)).toMatchObject({ status: 'failed', error_code: 'outcome_unknown' })
  })
  it('a throwing send is not_sent retryable, logged by connector name, and the next attempt runs', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    send.mockRejectedValueOnce(new Error('boom with a secret'))
    const out = await direct(await k.connect(fixture, 'own@fixture.test'))
    await k.runDue()
    const first = await execution(out.body.id)
    expect(first).toMatchObject({ status: 'queued', attempts: 1, last_error_code: 'retryable', dispatched_at: null })
    const lines = log.mock.calls.map((c) => c.join(' ')).join('\n')
    expect(lines).toContain('fixture')
    expect(lines).not.toContain('secret')
    k.setNow(new Date(k.now().getTime() + 5 * 60_000))
    await k.runDue()
    expect(send).toHaveBeenCalledTimes(2)
    expect((await execution(out.body.id)).status).toBe('done')
  })
  it('a connector uninstalled at dispatch ends the execution provider_rejected', async () => {
    const connection = await k.connect(fixture, 'own@fixture.test')
    const out = await direct(connection)
    const at = k.connectors.indexOf(fixture)
    k.connectors.splice(at, 1)
    try {
      await k.runDue()
    } finally {
      k.connectors.splice(at, 0, fixture)
    }
    expect(send).not.toHaveBeenCalled()
    expect(await execution(out.body.id)).toMatchObject({ status: 'failed', error_code: 'provider_rejected' })
  })
})

describe('group 6: a sandbox send lands by capture', () => {
  const OWN = 'own@sandbox.test'
  const inject = (connection: string, over: Record<string, unknown> = {}) =>
    k.call(writer, 'POST', '/api/v1/messages/inject', {
      connection_id: connection,
      from: { address: 'ann@example.test', name: 'Ann' },
      to: [OWN],
      subject: 'Question',
      text: 'a question',
      ...over,
    })
  const reply = (connection: string, thread: string, over: Record<string, unknown> = {}) =>
    direct(connection, {
      mode: 'reply',
      thread_id: thread,
      subject: undefined,
      to: ['ann@example.test'],
      body: 'an answer',
      ...over,
    })

  it('a direct reply runs to done; the thread gains one outbound message at the client_ref, the recipient is a contact under sent; an inject replying to it threads with it', async () => {
    const connection = await k.connect(sandbox, OWN)
    const first = await inject(connection)
    const sent = await reply(connection, first.body.thread_id)
    expect(sent.status).toBe(202)
    await k.runDue()
    const row = await execution(sent.body.id)
    expect(row.status).toBe('done')
    const messages = await k.rows('messages', 'thread_id = ?', first.body.thread_id)
    expect(messages).toHaveLength(2)
    const outbound = messages.find((m) => m.external_id === row.client_ref)!
    expect(outbound).toBeDefined()
    const interaction = (await k.rows('interactions', 'message_id = ?', outbound.id))[0]!
    expect(interaction.direction).toBe('outbound')
    expect((await k.rows('identities', 'value = ?', 'ann@example.test'))[0]!.contact_id).not.toBeNull()
    const answer = await inject(connection, { in_reply_to_message_id: outbound.id, text: 'thanks' })
    expect(answer.status).toBe(201)
    expect(answer.body.thread_id).toBe(first.body.thread_id)
    expect(await k.rows('messages', 'thread_id = ?', first.body.thread_id)).toHaveLength(3)
  })
  it('the same through an approved proposal', async () => {
    const connection = await k.connect(sandbox, OWN)
    const first = await inject(connection)
    const p = await k.call(proposer, 'POST', AR, {
      operation: 'messages.send',
      arguments: args(connection, {
        mode: 'reply',
        thread_id: first.body.thread_id,
        subject: undefined,
        to: ['ann@example.test'],
        body: 'approved answer',
      }),
      reason: 'review',
    })
    expect(p.status).toBe(201)
    const approved = await k.call(writer, 'POST', `${AR}/${p.body.id}/approve`, {})
    expect(approved.status).toBe(200)
    await k.runDue()
    expect((await k.rows('action_executions'))[0]).toMatchObject({ status: 'done' })
    expect(await k.rows('messages', 'thread_id = ?', first.body.thread_id)).toHaveLength(2)
  })
})
