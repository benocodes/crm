import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { defineConnector, defineProvider } from '@vibase/connector'
import sandbox from '@vibase/connector-sandbox'
import { openConnectorKit, type ConnectorKit } from '../test/connector-kit.js'
import type { Actor } from '../test/action-kit.js'

// [[CHN1071]] D19 (groups 2 and 3): `messages.inject` captures through the real host, with the sandbox installed; every refusal leaves no row, no object and no event.
let k: ConnectorKit
let agent: Actor
const INJECT = '/api/v1/messages/inject'
const OWN = 'own@sandbox.test'
const bare = defineConnector({
  id: 'bare',
  provider: defineProvider({ id: 'bare' }),
  channels: ['email'],
  capabilities: ['capture', 'send'],
  connect: ({ address, capabilities }) => ({ account_id: address, capabilities }),
})
const connectors = [sandbox, bare]

beforeAll(async () => {
  k = await openConnectorKit({ connectors })
})
afterAll(() => k.close())
beforeEach(async () => {
  await k.reset()
  await k.d1.prepare("delete from connection_providers where provider <> 'google'").run()
  agent = await k.actor('injector', 'agent', ['messages:write'])
})

const body = (connection: string, over: Record<string, unknown> = {}) => ({
  connection_id: connection,
  from: { address: 'Sender@Example.test', name: 'The Sender' },
  to: [OWN],
  subject: 'Hello',
  text: 'hello there',
  ...over,
})
const inject = (connection: string, over: Record<string, unknown> = {}, actor = agent) =>
  k.call(actor, 'POST', INJECT, body(connection, over))
const TABLES = [
  'messages',
  'threads',
  'message_sources',
  'thread_sources',
  'identities',
  'contacts',
  'events',
  'interactions',
] as const
const snapshot = async () => ({
  ...Object.fromEntries(await Promise.all(TABLES.map(async (t) => [t, (await k.rows(t)).length]))),
  objects: await k.objects.list(''),
})

describe('group 2: inject captures through the host', () => {
  it('lands new mail from a new sender: thread, message, source, the .eml in R2, events as the owner, the identity under contact_creation sent', async () => {
    const connection = await k.connect(sandbox, OWN)
    const before = await snapshot()
    const TAIL = 'DISTINCTIVE-TAIL-PAST-THE-PREVIEW'
    const out = await inject(connection, { text: `${'word '.repeat(80)}${TAIL}` })
    expect(out.status).toBe(201)
    expect(out.body).toEqual({ message_id: expect.any(String), thread_id: expect.any(String) })
    const message = (await k.rows('messages', 'id = ?', out.body.message_id))[0]!
    expect(message.thread_id).toBe(out.body.thread_id)
    expect(message.external_id).toMatch(/@sandbox\.invalid$/)
    expect(message.created_by).toBe(k.owner.id)
    expect((await k.rows('threads')).length).toBe(before.threads + 1)
    const source = (await k.rows('message_sources', 'message_id = ?', out.body.message_id))[0]!
    expect(source.connection_id).toBe(connection)
    const objects = await k.objects.list('')
    expect(objects.some((o) => o.endsWith('.eml'))).toBe(true)
    // No body in the database: the preview (200 characters) is the only text there, so the tail past its cut is in no row, and the .eml in R2 holds it.
    for (const table of ['messages', 'threads', 'interactions', 'message_sources', 'events'])
      expect(JSON.stringify(await k.rows(table)), table).not.toContain(TAIL)
    const eml = objects.find((o) => o.endsWith('.eml'))!
    const stored = await k.objects.get(eml)
    expect(await new Response(stored!.body).text()).toContain(TAIL)
    // `contact_creation` is `sent`: the sender gets an identity and no contact.
    const sender = (await k.rows('identities', 'value = ?', 'sender@example.test'))[0]!
    expect(sender.contact_id).toBeNull()
    expect((await k.rows('contacts')).length).toBe(before.contacts)
    const events = await k.events('message.created')
    expect(events.length).toBeGreaterThan(0)
    expect(events.every((e) => e.actor_id === k.owner.id)).toBe(true)
    const interaction = (await k.rows('interactions', 'message_id = ?', out.body.message_id))[0]!
    expect(interaction.direction).toBe('inbound')
  })
  it('a reply naming the message lands in the same thread with In-Reply-To set', async () => {
    const connection = await k.connect(sandbox, OWN)
    const first = await inject(connection)
    const second = await inject(connection, { in_reply_to_message_id: first.body.message_id, subject: 'Re: Hello' })
    expect(second.status).toBe(201)
    expect(second.body.thread_id).toBe(first.body.thread_id)
    expect(second.body.message_id).not.toBe(first.body.message_id)
    const parent = (await k.rows('messages', 'id = ?', first.body.message_id))[0]!
    const reply = (await k.rows('messages', 'id = ?', second.body.message_id))[0]!
    expect(reply.in_reply_to).toBe(parent.external_id)
  })
  it('an agent with only messages:write may call it; messages:read is not needed', async () => {
    const connection = await k.connect(sandbox, OWN)
    expect((await inject(connection, {}, k.as(agent, ['messages:write']))).status).toBe(201)
  })
})

describe('group 3: refusals leave nothing behind', () => {
  const REFUSALS: Array<{
    name: string
    setup: () => Promise<{ connection: string; over?: Record<string, unknown>; actor?: Actor }>
    status: number
    code: string
  }> = [
    {
      name: 'an unknown connection',
      setup: async () => ({ connection: crypto.randomUUID() }),
      status: 404,
      code: 'not_found',
    },
    {
      name: 'a deleted connection',
      setup: async () => {
        const connection = await k.connect(sandbox, OWN)
        await k.d1
          .prepare('update connections set deleted_at = ? where id = ?')
          .bind(k.now().toISOString(), connection)
          .run()
        return { connection }
      },
      status: 409,
      code: 'inject_unsupported',
    },
    {
      name: 'a connection that needs a reconnect (reauth_required)',
      setup: async () => {
        const connection = await k.connect(sandbox, OWN)
        await k.d1.prepare("update connections set status = 'reauth_required' where id = ?").bind(connection).run()
        return { connection }
      },
      status: 409,
      code: 'inject_unsupported',
    },
    {
      name: 'a google connection',
      setup: async () => {
        await k.d1
          .prepare(
            "insert or ignore into identities (id, kind, value, own, created_by, created_at, updated_at) values (?, 'email', 'g@example.test', 1, ?, ?, ?)",
          )
          .bind(crypto.randomUUID(), k.owner.id, k.now().toISOString(), k.now().toISOString())
          .run()
        const identity = (await k.rows('identities', 'value = ?', 'g@example.test'))[0]!
        const id = crypto.randomUUID()
        await k.d1
          .prepare(
            "insert into connections (id, created_at, updated_at, created_by, provider, account_id, identity_id, owner_id, status, granted_scopes, connected_at) values (?, ?, ?, ?, 'google', 'g-sub', ?, ?, 'active', '[]', ?)",
          )
          .bind(
            id,
            k.now().toISOString(),
            k.now().toISOString(),
            k.owner.id,
            identity.id,
            k.owner.id,
            k.now().toISOString(),
          )
          .run()
        return { connection: id }
      },
      status: 409,
      code: 'inject_unsupported',
    },
    {
      name: 'a connector that is no longer installed',
      setup: async () => {
        const connection = await k.connect(sandbox, OWN)
        await k.d1.prepare("update connections set connector = 'gone' where id = ?").bind(connection).run()
        return { connection }
      },
      status: 409,
      code: 'inject_unsupported',
    },
    {
      name: 'a connector without inject',
      setup: async () => ({ connection: await k.connect(bare, 'own@bare.test') }),
      status: 409,
      code: 'inject_unsupported',
    },
    {
      name: 'a connection without capture',
      setup: async () => ({ connection: await k.connect(sandbox, OWN, ['send']) }),
      status: 409,
      code: 'inject_unsupported',
    },
    {
      name: 'an unknown in_reply_to_message_id',
      setup: async () => ({
        connection: await k.connect(sandbox, OWN),
        over: { in_reply_to_message_id: crypto.randomUUID() },
      }),
      status: 409,
      code: 'no_sendable_connection',
    },
    {
      name: 'an agent without messages:write',
      setup: async () => ({ connection: await k.connect(sandbox, OWN), actor: k.as(agent, ['messages:read']) }),
      status: 403,
      code: 'insufficient_scope',
    },
  ]
  it.each(REFUSALS)('$name is refused with its code, no row, no object, no event', async (c) => {
    const { connection, over, actor } = await c.setup()
    const before = await snapshot()
    const out = await inject(connection, over ?? {}, actor ?? agent)
    expect([out.status, out.body?.error?.code]).toEqual([c.status, c.code])
    expect(await snapshot()).toEqual(before)
  })
})
