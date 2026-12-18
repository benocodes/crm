import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { uuidv7 } from '@vibase/storage'
import { memoryObjectStore, type ObjectStore } from '../objects/store.js'
import { openD1Engine, type Engine } from '../test/engines.js'
import { nodeStreams } from '../test/streams.js'
import { ConnectorHostError, createConnectorHost, type ConnectorHostPorts } from './host.js'

// [[CHN1070]] D15, D16 (1070.3-1070.5), groups 3, 4 and 5: the host a connector writes through, on a local D1 binding with the real pipeline. The ports are in-memory fakes here; the real credentials port is
// group 6 (`server-d1/src/connector-ports.test.ts`).
let e: Engine
let objects: ObjectStore & { list(prefix: string): Promise<string[]> }
let ports: ConnectorHostPorts & { stored: Array<[string, string, unknown]> }
beforeAll(async () => {
  e = await openD1Engine()
})
afterAll(async () => {
  await e.close()
})
beforeEach(async () => {
  await e.reset()
  await e.d1!.prepare("insert or ignore into connection_providers (provider) values ('sandbox'), ('other')").run()
  objects = memoryObjectStore()
  ports = {
    stored: [],
    settings: async (provider): Promise<Record<string, string>> => (provider === 'sandbox' ? { key: 'k' } : {}),
    credential: async () => null,
    storeCredential: async (id, by, credential) => void ports.stored.push([id, by, credential]),
  }
})
afterEach(async () => {
  await e.reset()
  await e.d1!.prepare("delete from connection_providers where provider <> 'google'").run()
})

const NOW = new Date('2026-12-01T10:00:00.000Z')
const sandbox = { id: 'sandbox', provider: { id: 'sandbox' } }
const other = { id: 'other', provider: { id: 'other' } }
const deps = () => ({
  binding: e.binding,
  organizationId: e.organizationId,
  objects,
  streams: nodeStreams(),
  clock: () => NOW,
  newId: () => uuidv7(NOW),
  randomBytes: (n: number) => crypto.getRandomValues(new Uint8Array(n)),
  ports,
})
const hostFor = (c = sandbox) => createConnectorHost(deps(), c)

let seq = 0
async function seed(
  over: Record<string, unknown> & { address?: string; connector?: string | null; provider?: string } = {},
) {
  const { address, ...rest } = over
  const identity = await e.insert('identities', {
    kind: 'email',
    value: address ?? `own${seq++}@sandbox.test`,
    contact_id: null,
    own: true,
  })
  const connector = 'connector' in over ? over.connector : 'sandbox'
  return e.insert('connections', {
    provider: connector === null ? 'google' : 'sandbox',
    connector,
    capabilities: connector === null ? null : ['capture', 'send'],
    account_id: `acct-${seq++}`,
    identity_id: identity.id,
    owner_id: e.userId,
    status: 'active',
    granted_scopes: [],
    connected_at: '2026-10-22T08:00:00.000Z',
    ...rest,
  })
}

const bytes = (text: string) => new TextEncoder().encode(text)
function msg(id: string, over: Record<string, unknown> = {}) {
  return {
    provider_message_id: id,
    provider_thread_id: `thread-${id}`,
    external_id: `<${id}@sandbox.test>`,
    in_reply_to: null,
    thread_hints: [],
    occurred_at: '2026-12-01T09:00:00.000Z',
    subject: `Subject ${id}`,
    participants: [
      { kind: 'email', value: 'ann@example.test', name: 'Ann', role: 'from' },
      { kind: 'email', value: 'own@sandbox.test', role: 'to' },
    ],
    sent_by_connection: false,
    text: `Body of ${id}`,
    attachments: [],
    original: { bytes: bytes(`raw ${id}`), ext: 'eml', content_type: 'message/rfc822' },
    ...over,
  }
}

const TABLES = [
  'messages',
  'threads',
  'message_sources',
  'thread_sources',
  'identities',
  'contacts',
  'events',
  'files',
  'connections',
] as const
const snapshot = async () => ({
  ...Object.fromEntries(await Promise.all(TABLES.map(async (t) => [t, (await e.rows(t)).length]))),
  objects: (await objects.list('')).length,
})

describe('CHN1070 group 3: the host is scoped to its connector (1070.3, 1070.4)', () => {
  const calls: Array<[string, (h: ReturnType<typeof hostFor>, id: string) => Promise<unknown>]> = [
    ['setStatus', (h, id) => h.setStatus(id, 'suspended', 'why')],
    ['capture', (h, id) => h.capture(id, [msg('m1')])],
    ['credentials', (h, id) => h.credentials(id)],
    ['storeCredential', (h, id) => h.storeCredential(id, { token: 't' })],
  ]
  const kinds: Array<[string, () => Promise<string>]> = [
    [
      'another connector’s connection',
      async () => (await seed({ connector: 'other', provider: 'other' })).id as string,
    ],
    ['a built-in google connection', async () => (await seed({ connector: null })).id as string],
    ['a deleted connection', async () => (await seed({ deleted_at: '2026-11-01T00:00:00.000Z' })).id as string],
    ['an unknown id', async () => uuidv7(NOW)],
  ]
  for (const [method, call] of calls) {
    for (const [label, make] of kinds) {
      it(`${method} on ${label} is refused by name with no write and no event`, async () => {
        const id = await make()
        const before = await snapshot()
        await expect(call(hostFor(), id)).rejects.toBeInstanceOf(ConnectorHostError)
        await expect(call(hostFor(), id)).rejects.toMatchObject({ code: expect.stringMatching(/^connection_/) })
        expect(await snapshot()).toEqual(before)
        expect(ports.stored).toEqual([])
      })
    }
  }

  it('connections() lists only this connector’s live connections: id, capabilities and address; none gives []', async () => {
    expect(await hostFor().connections()).toEqual([])
    const mine = await seed({ address: 'mine@sandbox.test' })
    await seed({ connector: 'other', provider: 'other' })
    await seed({ connector: null })
    await seed({ deleted_at: '2026-11-01T00:00:00.000Z' })
    expect(await hostFor().connections()).toEqual([
      { id: mine.id, capabilities: ['capture', 'send'], address: 'mine@sandbox.test' },
    ])
  })

  it('setStatus on its own connection writes the status and exactly one connection.updated attributed to the owner', async () => {
    const c = await seed()
    const before = (await e.events()).length
    await hostFor().setStatus(c.id as string, 'reauth_required', 'token revoked')
    expect((await e.rows('connections')).find((r) => r.id === c.id)).toMatchObject({ status: 'reauth_required' })
    const events = (await e.events()).slice(before)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ type: 'connection.updated', resource_id: c.id, actor_id: e.userId })
    // The same status again is no change: nothing is written.
    await hostFor().setStatus(c.id as string, 'reauth_required')
    expect((await e.events()).length).toBe(before + 1)
  })

  it('an invalid status is refused by name with no write', async () => {
    const c = await seed()
    const before = await snapshot()
    await expect(hostFor().setStatus(c.id as string, 'closed' as never)).rejects.toMatchObject({
      code: 'invalid_status',
    })
    expect(await snapshot()).toEqual(before)
  })

  it('workflow() of a connector that declares none is refused with its named error (CHN1072 answers a declared one)', () => {
    expect(() => hostFor().workflow('anything')).toThrow(ConnectorHostError)
    expect(() => hostFor().workflow('anything')).toThrow(/declares no Workflow named anything/)
  })

  it('credentials and storeCredential reach the ports for its own connection, attributed to the owner', async () => {
    const c = await seed()
    expect(await hostFor().credentials(c.id as string)).toBeNull()
    await hostFor().storeCredential(c.id as string, { token: 't' })
    expect(ports.stored).toEqual([[c.id, e.userId, { token: 't' }]])
  })

  it('settings() asks the port by the connector’s provider id', async () => {
    expect(await hostFor().settings()).toEqual({ key: 'k' })
    expect(await hostFor(other).settings()).toEqual({})
  })
})

describe('CHN1070 group 4: host.capture writes through the pipeline (D16)', () => {
  it('a new mail from a new sender creates the identity under contact_creation, the thread, message, sources, R2 objects and the pipeline’s events, attributed to the owner', async () => {
    const c = await seed({ address: 'own@sandbox.test', contact_creation: 'sent_and_received' })
    const before = (await e.events()).length
    const res = await hostFor().capture(c.id as string, [
      msg('m1', {
        attachments: [{ name: 'a.txt', mime_type: 'text/plain', bytes: bytes('attached') }],
        html: '<p>Hello <b>there</b></p>',
      }),
    ])
    expect(res).toEqual({ captured: 1, existing: 0, skipped: 0 })
    expect(
      (await e.rows('identities')).some((i) => i.kind === 'email' && i.value === 'ann@example.test' && !i.own),
    ).toBe(true)
    expect(await e.rows('contacts')).toHaveLength(1)
    expect(await e.rows('threads')).toHaveLength(1)
    const messages = await e.rows('messages')
    expect(messages).toHaveLength(1)
    expect(await e.rows('message_sources')).toMatchObject([{ connection_id: c.id, provider_message_id: 'm1' }])
    expect(await e.rows('thread_sources')).toHaveLength(1)
    const keys = await objects.list('')
    expect(keys.some((k) => /body/.test(k))).toBe(true)
    expect(keys.some((k) => /original/.test(k) || /\.eml$/.test(k))).toBe(true)
    expect(keys.length).toBeGreaterThanOrEqual(3)
    // No body in the database (invariant 6): the message row holds a key and a short preview, never the html.
    expect(messages[0]).toMatchObject({ content_key: expect.stringContaining('/messages/') })
    expect(JSON.stringify(messages)).not.toContain('<b>')
    const events = (await e.events()).slice(before)
    const types = events.map((r) => r.type)
    for (const t of ['thread.created', 'message.created', 'file.created', 'interaction.created'])
      expect(types, t).toContain(t)
    expect(new Set(events.map((r) => r.actor_id))).toEqual(new Set([e.userId]))
  })

  it('under the default contact policy (sent) a received mail creates the identity and no contact', async () => {
    const c = await seed({ address: 'own@sandbox.test' })
    await hostFor().capture(c.id as string, [msg('m1')])
    expect((await e.rows('identities')).some((i) => i.value === 'ann@example.test')).toBe(true)
    expect(await e.rows('contacts')).toHaveLength(0)
  })

  it('the sender filter skips an excluded sender', async () => {
    const c = await seed({ address: 'own@sandbox.test' })
    await e.d1!.prepare('update connections set exclude_group_addresses = 1 where id = ?').bind(c.id).run()
    const res = await hostFor().capture(c.id as string, [
      msg('m1', {
        participants: [
          { kind: 'email', value: 'noreply@example.test', role: 'from' },
          { kind: 'email', value: 'own@sandbox.test', role: 'to' },
        ],
      }),
    ])
    expect(res).toEqual({ captured: 0, existing: 0, skipped: 1 })
    expect(await e.rows('messages')).toHaveLength(0)
  })

  it('a second capture of the same provider ids answers existing and writes nothing', async () => {
    const c = await seed({ address: 'own@sandbox.test' })
    await hostFor().capture(c.id as string, [msg('m1'), msg('m2')])
    const before = await snapshot()
    const res = await hostFor().capture(c.id as string, [msg('m1'), msg('m2'), msg('m3')])
    expect(res).toEqual({ captured: 1, existing: 2, skipped: 0 })
    const after = await snapshot()
    expect(after.messages).toBe((before.messages as number) + 1)
    const again = await hostFor().capture(c.id as string, [msg('m1'), msg('m3')])
    expect(again).toEqual({ captured: 0, existing: 2, skipped: 0 })
    expect(await snapshot()).toEqual(after)
  })

  it('a redelivery of a provider id with a different external id and content answers existing and writes nothing (the host’s own already-captured filter, 1070.22)', async () => {
    const c = await seed({ address: 'own@sandbox.test' })
    await hostFor().capture(c.id as string, [msg('m1')])
    const before = await snapshot()
    const eventsBefore = (await e.events()).length
    const res = await hostFor().capture(c.id as string, [
      msg('m1', {
        external_id: '<changed-m1@sandbox.test>',
        text: 'Entirely different text',
        attachments: [{ name: 'new.txt', mime_type: 'text/plain', bytes: bytes('new attachment') }],
        original: { bytes: bytes('different raw'), ext: 'eml', content_type: 'message/rfc822' },
      }),
    ])
    expect(res).toEqual({ captured: 0, existing: 1, skipped: 0 })
    expect(await snapshot()).toEqual(before)
    expect((await e.events()).length).toBe(eventsBefore)
  })

  it('a reply’s in_reply_to threads it with the mail it answers', async () => {
    const c = await seed({ address: 'own@sandbox.test' })
    await hostFor().capture(c.id as string, [msg('m1', { provider_thread_id: 'pt-a' })])
    await hostFor().capture(c.id as string, [
      msg('m2', { provider_thread_id: 'pt-b', in_reply_to: '<m1@sandbox.test>', thread_hints: ['<m1@sandbox.test>'] }),
    ])
    const messages = await e.rows('messages')
    expect(messages).toHaveLength(2)
    expect(new Set(messages.map((m) => m.thread_id)).size).toBe(1)
    expect(await e.rows('threads')).toHaveLength(1)
  })
})

describe('CHN1070 group 5: host.capture refusals are made before any write (1070.5)', () => {
  const refuse = async (id: string, messages: unknown[], code: string) => {
    const before = await snapshot()
    await expect(hostFor().capture(id, messages as never)).rejects.toMatchObject({
      name: 'ConnectorHostError',
      code,
    })
    expect(await snapshot()).toEqual(before)
  }

  it('a connection without capture is refused', async () => {
    const c = await seed({ capabilities: ['send'] })
    await refuse(c.id as string, [msg('m1')], 'capability_missing')
  })
  it.each(['reauth_required', 'suspended'])('a %s connection is refused', async (status) => {
    const c = await seed({ status })
    await refuse(c.id as string, [msg('m1')], 'connection_not_active')
  })
  it('26 messages are refused and none is written; 25 are accepted', async () => {
    const c = await seed({ address: 'own@sandbox.test' })
    await refuse(
      c.id as string,
      Array.from({ length: 26 }, (_, i) => msg(`m${i}`)),
      'too_many_messages',
    )
    const ok = await hostFor().capture(
      c.id as string,
      Array.from({ length: 25 }, (_, i) => msg(`n${i}`)),
    )
    expect(ok.captured).toBe(25)
  })
  const malformed: Array<[string, Record<string, unknown>]> = [
    ['no provider message id', { provider_message_id: undefined }],
    ['bytes as a string', { original: { bytes: 'raw', ext: 'eml', content_type: 'message/rfc822' } }],
    ['an attachment with string bytes', { attachments: [{ mime_type: 'text/plain', bytes: 'abc' }] }],
    ['a date that is not an instant', { occurred_at: 'yesterday' }],
    ['no from participant', { participants: [{ kind: 'email', value: 'a@x.test', role: 'to' }] }],
    ['an unknown original ext', { original: { bytes: bytes('x'), ext: 'pdf', content_type: 'application/pdf' } }],
    ['text that is not a string', { text: 5 }],
  ]
  it.each(malformed)('a message with %s is refused', async (_label, over) => {
    const c = await seed({ address: 'own@sandbox.test' })
    // The valid message first: the refusal is of the call, so it is not captured either.
    await refuse(c.id as string, [msg('ok'), msg('bad', over)], 'invalid_message')
  })
})
