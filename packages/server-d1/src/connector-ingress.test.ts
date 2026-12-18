import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineConnector, defineProvider, type CapturedMessage, type ConnectorHost } from '@vibase/connector'
import { fakeR2Bucket } from '@vibase/api/test/objects'
import { nodeStreams } from '@vibase/api/test/streams'
import { MIGRATIONS } from '@vibase/storage-d1'
import { createMigrationTracker, recordMigrations } from '@vibase/storage-d1/test'
import { composeD1Worker, openWorkerPair, type WorkerPair } from './test/kit.js'
import { betterAuthOwner, type BetterAuthOwner } from './test/better-auth-owner.js'

// [[CHN1070]] D18, D10's ingress half (1070.8), groups 7 and 8: `ANY /connectors/<provider>/*` on the composed Worker with a real D1, real capture and fixture connectors.
let w: WorkerPair
let owner: BetterAuthOwner
const bucket = fakeR2Bucket()
beforeAll(async () => {
  w = await openWorkerPair()
})
afterAll(() => w.dispose())

type Mode = 'ok' | 'refuse' | 'throw' | 'nonresult' | 'refuse-200'
const handled: Array<[string, Record<string, unknown>]> = []
let failHandle: string | null = null

const acme = defineProvider({
  id: 'acme',
  ingress: async (req, settings) => {
    const mode = (req.headers.get('x-mode') ?? 'ok') as Mode
    if (mode === 'refuse') return { refused: { status: 401, code: 'bad_signature', message: 'the signature failed' } }
    if (mode === 'refuse-200') return { refused: { status: 200, code: 'fine', message: 'not a refusal' } }
    if (mode === 'throw') throw new Error('ingress exploded')
    if (mode === 'nonresult') return 'nope' as never
    void settings
    return { events: ((await req.json()) as { events: Array<Record<string, unknown>> }).events }
  },
})
const mail = (event: Record<string, unknown>): CapturedMessage => ({
  provider_message_id: String(event.id),
  provider_thread_id: `t-${String(event.id)}`,
  external_id: `<${String(event.id)}@acme.test>`,
  in_reply_to: null,
  thread_hints: [],
  occurred_at: '2026-12-01T09:00:00.000Z',
  subject: 'Hello',
  participants: [
    { kind: 'email', value: 'ann@example.test', role: 'from' },
    { kind: 'email', value: 'owner@acme.test', role: 'to' },
  ],
  sent_by_connection: false,
  text: 'hi',
  attachments: [],
  original: { bytes: new TextEncoder().encode('raw'), ext: 'eml', content_type: 'message/rfc822' },
})
const connector = (id: string, platforms: string[]) =>
  defineConnector({
    id,
    provider: acme,
    channels: ['email'],
    capabilities: ['capture'],
    receives: { where: { platform: platforms } },
    connect: async (input) => ({ account_id: input.address, capabilities: input.capabilities }),
    handle: async (event: Record<string, unknown>, host: ConnectorHost) => {
      handled.push([id, event])
      if (failHandle === id) throw new Error('handle exploded')
      const [mine] = await host.connections()
      await host.capture(mine!.id, [mail(event)])
    },
  })
const dms = connector('acme-dms', ['whatsapp', 'instagram'])
const tiktok = connector('acme-tiktok', ['tiktok'])
const quiet = defineConnector({
  id: 'quiet',
  provider: defineProvider({ id: 'quiet' }),
  channels: ['email'],
  capabilities: ['capture'],
  connect: async (input) => ({ account_id: input.address, capabilities: input.capabilities }),
})
const installed = [dms, tiktok, quiet]

const worker = () =>
  composeD1Worker(
    { DB: w.d1, BODIES: bucket, ...owner.env } as never,
    { connectors: installed, streams: nodeStreams() } as never,
  )
const hook = (path: string, body: unknown, headers: Record<string, string> = {}, method = 'POST') =>
  worker().fetch(
    new Request(`https://w.test${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...headers },
      ...(method === 'GET' || method === 'HEAD' ? {} : { body: JSON.stringify(body) }),
    }),
  )
const api = async (path: string, body?: unknown) =>
  worker().fetch(
    new Request(`https://w.test${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${await owner.token()}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  )
const rows = async (sql: string) => ((await w.d1.prepare(sql).all()).results ?? []) as Array<Record<string, unknown>>
const connectionOf = async (connector: string) =>
  (await rows(`select id from connections where connector = '${connector}'`))[0]!.id as string

beforeEach(async () => {
  await w.reset()
  await w.d1.prepare('drop table if exists d1_migrations').run()
  owner = await betterAuthOwner(w)
  await createMigrationTracker(w.d1)
  await recordMigrations(
    w.d1,
    MIGRATIONS.map((m) => m.name),
  )
  handled.length = 0
  failHandle = null
  for (const [c, address] of [
    ['acme-dms', 'dms@acme.test'],
    ['acme-tiktok', 'tiktok@acme.test'],
  ] as const) {
    const res = await api('/meta/v1/connections', { connector: c, address })
    expect(res.status, await res.clone().text()).toBe(201)
  }
})
afterEach(() => vi.restoreAllMocks())

const event = (platform: string, id: string) => ({ platform, id })
const sources = async () =>
  rows('select connection_id, provider_message_id from message_sources order by provider_message_id')

describe('CHN1070 group 7: ingress routing (D18)', () => {
  it('an unknown provider and a provider without an ingress are 404 not_found', async () => {
    for (const path of ['/connectors/nobody/hook', '/connectors/quiet/hook', '/connectors/', '/connectors']) {
      const res = await hook(path, { events: [] })
      expect(res.status, path).toBe(404)
      expect(await res.json(), path).toMatchObject({ error: { code: 'not_found' } })
    }
  })

  it('needs no Vibase credential, and a bogus Authorization header changes nothing', async () => {
    const plain = await hook('/connectors/acme/hook', { events: [event('x', 'e0')] })
    const bogus = await hook(
      '/connectors/acme/hook',
      { events: [event('x', 'e0')] },
      { authorization: 'Bearer nonsense' },
    )
    expect(plain.status).toBe(200)
    expect(bogus.status).toBe(200)
    expect(await bogus.json()).toEqual(await plain.json())
  })

  it('answers any method (a GET reaches the ingress too)', async () => {
    const res = await hook('/connectors/acme/verify?x=1', undefined, { 'x-mode': 'refuse' }, 'GET')
    expect(res.status).toBe(401)
  })

  it('two connectors of one provider with disjoint claims each receive only their events, in order, with a host bound to the claimer', async () => {
    const res = await hook('/connectors/acme/hook', {
      events: [event('whatsapp', 'e1'), event('tiktok', 'e2'), event('instagram', 'e3')],
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ handled: 3 })
    expect(handled.map(([id, e]) => [id, e.id])).toEqual([
      ['acme-dms', 'e1'],
      ['acme-tiktok', 'e2'],
      ['acme-dms', 'e3'],
    ])
    const dmsConnection = await connectionOf('acme-dms')
    const tiktokConnection = await connectionOf('acme-tiktok')
    expect(await sources()).toEqual([
      { connection_id: dmsConnection, provider_message_id: 'e1' },
      { connection_id: tiktokConnection, provider_message_id: 'e2' },
      { connection_id: dmsConnection, provider_message_id: 'e3' },
    ])
  })

  it('an unclaimed event answers 200 { ignored: true } and calls no handle; a mixed request handles what is claimed', async () => {
    const res = await hook('/connectors/acme/hook', { events: [event('telegram', 'u1')] })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ignored: true })
    expect(handled).toEqual([])
    const mixed = await hook('/connectors/acme/hook', { events: [event('telegram', 'u1'), event('tiktok', 'e5')] })
    expect(await mixed.json()).toEqual({ handled: 1 })
    expect(handled.map(([id]) => id)).toEqual(['acme-tiktok'])
    const empty = await hook('/connectors/acme/hook', { events: [] })
    expect(await empty.json()).toEqual({ ignored: true })
  })

  it('a database behind its migrations answers 503 migrations_pending, as every other route', async () => {
    await w.d1.prepare('delete from d1_migrations').run()
    const res = await hook('/connectors/acme/hook', { events: [event('tiktok', 'e1')] })
    expect(res.status).toBe(503)
    expect(await res.json()).toMatchObject({ error: { code: 'migrations_pending' } })
    expect(handled).toEqual([])
  })
})

describe('CHN1070 group 8: a connector that fails answers for that request only (D10, 1070.8)', () => {
  const cases: Array<[string, Record<string, string>, string | null, number, string, RegExp]> = [
    ['ingress refuses 4xx', { 'x-mode': 'refuse' }, null, 401, 'bad_signature', /acme/],
    ['ingress throws', { 'x-mode': 'throw' }, null, 500, 'connector_failed', /acme-dms.*acme-tiktok|acme.*ingress/],
    ['ingress answers a non-result', { 'x-mode': 'nonresult' }, null, 500, 'connector_failed', /acme/],
    ['ingress refuses with a non-4xx status', { 'x-mode': 'refuse-200' }, null, 500, 'connector_failed', /acme/],
    ['handle throws', {}, 'acme-dms', 500, 'connector_failed', /acme-dms/],
  ]
  it.each(cases)('%s', async (_label, headers, failing, status, code, logged) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    failHandle = failing
    const before = await rows('select count(*) as n from message_sources')
    const res = await hook('/connectors/acme/hook', { events: [event('whatsapp', 'f1')] }, headers)
    expect(res.status).toBe(status)
    expect(await res.json()).toMatchObject({ error: { code } })
    // No write by the failing call.
    expect(await rows('select count(*) as n from message_sources')).toEqual(before)
    if (status === 500) expect(log.mock.calls.map((c) => c.join(' ')).join('\n')).toMatch(logged)
    // The next request on the same isolate is served normally.
    failHandle = null
    const next = await hook('/connectors/acme/hook', { events: [event('whatsapp', 'f2')] })
    expect(next.status).toBe(200)
    expect(await next.json()).toEqual({ handled: 1 })
    expect((await sources()).map((s) => s.provider_message_id)).toEqual(['f2'])
  })

  it('a handle that throws on a later event leaves the earlier event captured, and the retried delivery is safe (capture dedupes)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    failHandle = 'acme-tiktok'
    const body = { events: [event('whatsapp', 'g1'), event('tiktok', 'g2')] }
    const first = await hook('/connectors/acme/hook', body)
    expect(first.status).toBe(500)
    failHandle = null
    const retry = await hook('/connectors/acme/hook', body)
    expect(retry.status).toBe(200)
    expect((await sources()).map((s) => s.provider_message_id)).toEqual(['g1', 'g2'])
  })
})
