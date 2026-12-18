import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineConnector, defineProvider, type ConnectorHost } from '@vibase/connector'
import { fakeR2Bucket } from '@vibase/api/test/objects'
import { nodeStreams } from '@vibase/api/test/streams'
import { MIGRATIONS } from '@vibase/storage-d1'
import { createMigrationTracker, recordMigrations } from '@vibase/storage-d1/test'
import { composeD1Worker, openWorkerPair, type WorkerPair } from './test/kit.js'
import { betterAuthOwner, type BetterAuthOwner } from './test/better-auth-owner.js'

// [[CHN1072]] groups 4 and 5 (1072.4, 1072.5, D9, D10's tick half): the connector stage of core's per-minute tick, on a real D1, with fixture connectors.
let w: WorkerPair
let owner: BetterAuthOwner
const bucket = fakeR2Bucket()
beforeAll(async () => {
  w = await openWorkerPair()
})
afterAll(() => w.dispose())

const KEY = Buffer.from(Uint8Array.from({ length: 32 }, (_, i) => i + 1)).toString('base64')
/** 10:00 UTC: an epoch minute that 1, 5 and 15 all divide. */
const MINUTE = Date.UTC(2026, 11, 18, 10, 0, 0) / 60_000
const at = (minuteOffset: number) => (MINUTE + minuteOffset) * 60_000

const ran: Array<{ id: string; host: ConnectorHost; seen: string[] }> = []
let behaviour: Record<string, 'ok' | 'throw' | 'reject' | 'hang'> = {}
let onRun: (id: string) => Promise<void> | void = () => undefined

const ticker = (id: string, every: number | null) =>
  defineConnector({
    id,
    provider: defineProvider({ id: `${id}-co` }),
    channels: ['email'],
    capabilities: ['capture'],
    connect: async (input) => ({ account_id: input.address, capabilities: input.capabilities }),
    ...(every === null
      ? {}
      : {
          tick: {
            every_minutes: every,
            run: async (host: ConnectorHost) => {
              const seen = (await host.connections()).map((c) => c.id)
              ran.push({ id, host, seen })
              await onRun(id)
              const mode = behaviour[id] ?? 'ok'
              if (mode === 'throw') throw new RangeError('secret payload that must not be logged')
              if (mode === 'reject') return Promise.reject(new TypeError('another secret'))
              if (mode === 'hang') await new Promise(() => undefined)
            },
          },
        }),
  })

const worker = (connectors: ReturnType<typeof ticker>[], minute = 0, over: Record<string, unknown> = {}) =>
  composeD1Worker(
    { DB: w.d1, BODIES: bucket, ...owner.env, CREDENTIALS_KEY: KEY } as never,
    {
      connectors,
      clock: () => new Date(at(minute)),
      fetch: async () => new Response(null, { status: 200 }),
      streams: nodeStreams(),
      connectorTickDeadlineMs: 200,
      ...over,
    } as never,
  )
const api = async (path: string, body: unknown) =>
  composeD1Worker(
    { DB: w.d1, BODIES: bucket, ...owner.env, CREDENTIALS_KEY: KEY } as never,
    {
      connectors: [ticker('every1', 1), ticker('every5', 5), ticker('every15', 15), ticker('no-tick', null)],
      streams: nodeStreams(),
    } as never,
  ).fetch(
    new Request(`https://w.test${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${await owner.token()}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  )
const rows = async (sql: string) => ((await w.d1.prepare(sql).all()).results ?? []) as Array<Record<string, unknown>>

let lines: string[]
const connectionIds: Record<string, string> = {}
beforeEach(async () => {
  await w.reset()
  await w.d1.prepare('drop table if exists d1_migrations').run()
  owner = await betterAuthOwner(w)
  await createMigrationTracker(w.d1)
  await recordMigrations(
    w.d1,
    MIGRATIONS.map((m) => m.name),
  )
  ran.length = 0
  behaviour = {}
  onRun = () => undefined
  lines = []
  for (const spy of ['log', 'warn', 'error'] as const)
    vi.spyOn(console, spy).mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(' ')))
  for (const id of ['every1', 'every5', 'every15']) {
    const res = await api('/meta/v1/connections', { connector: id, address: `${id}@acme.test` })
    expect(res.status, await res.clone().text()).toBe(201)
    connectionIds[id] = ((await res.json()) as { id: string }).id
  }
  lines = []
})
afterEach(() => vi.restoreAllMocks())

const all = () => [ticker('every1', 1), ticker('every5', 5), ticker('every15', 15), ticker('no-tick', null)]
const tick = (minute: number, connectors = all(), cron = '* * * * *') =>
  worker(connectors, minute).scheduled({ cron, scheduledTime: at(minute) })
const ranIds = () => ran.map((r) => r.id)

describe('CHN1072 group 4: the connector stage of the per-minute tick (1072.4)', () => {
  it.each([
    [0, ['every1', 'every5', 'every15']],
    [1, ['every1']],
    [5, ['every1', 'every5']],
    [7, ['every1']],
    [10, ['every1', 'every5']],
    [15, ['every1', 'every5', 'every15']],
    [30, ['every1', 'every5', 'every15']],
  ])('at minute +%i the due connectors run, in the installed order', async (minute, expected) => {
    await tick(minute)
    expect(ranIds()).toEqual(expected)
  })

  it('a database that is not initialised, and one behind its migrations, run none', async () => {
    await w.d1
      .prepare('delete from d1_migrations where name = ?')
      .bind(MIGRATIONS[MIGRATIONS.length - 1]!.name)
      .run()
    await tick(0)
    expect(ran, 'behind').toEqual([])
    await w.reset()
    await tick(0)
    expect(ran, 'not initialised').toEqual([])
  })

  it('no connector, or none with a tick: nothing runs and the stage writes no line', async () => {
    await tick(0, [])
    await tick(0, [ticker('no-tick', null)])
    expect(ran).toEqual([])
    expect(lines.filter((l) => /connector/i.test(l))).toEqual([])
  })

  it('runs after core’s stages: the webhook stage’s line comes before the first connector run, and the overdue request is already expired', async () => {
    const seen: string[] = []
    onRun = async (id) => {
      lines.push(`CONNECTOR RUN ${id}`)
      seen.push(String((await rows('select status from action_requests'))[0]?.status))
    }
    const early = composeD1Worker(
      { DB: w.d1, BODIES: bucket, ...owner.env, CREDENTIALS_KEY: KEY } as never,
      {
        connectors: all(),
        streams: nodeStreams(),
        // The requests are made two hours before the tick and expire one hour before it, whatever the wall clock says.
        clock: () => new Date(at(0) - 7_200_000),
      } as never,
    )
    const post = async (path: string, body: unknown) =>
      early.fetch(
        new Request(`https://w.test${path}`, {
          method: 'POST',
          headers: { authorization: `Bearer ${await owner.token()}`, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
      )
    const agent = await post('/meta/v1/agents', { name: 'hooked', scopes: ['events:read', 'tasks:read'] })
    expect(agent.status, await agent.clone().text()).toBe(201)
    const hook = await post('/meta/v1/webhooks', {
      url: 'https://example.com/hook',
      event_types: ['task.created'],
      agent_id: ((await agent.json()) as { id: string }).id,
    })
    expect(hook.status, await hook.clone().text()).toBe(201)
    const task = await post('/api/v1/tasks', { title: 'to deliver' })
    expect(task.status, await task.clone().text()).toBe(201)
    const res = await post('/api/v1/action-requests', {
      operation: 'tasks.create',
      arguments: { title: 't' },
      reason: 'r',
      expires_at: new Date(at(0) - 3_600_000).toISOString(),
    })
    expect(res.status, await res.clone().text()).toBe(201)
    lines.length = 0
    await tick(0)
    const run = lines.findIndex((l) => l.startsWith('CONNECTOR RUN'))
    const webhooks = lines.findIndex((l) => l.includes('* * * * *: webhooks'))
    expect(run, lines.join('\n')).toBeGreaterThan(-1)
    expect(webhooks, lines.join('\n')).toBeGreaterThan(-1)
    expect(webhooks).toBeLessThan(run)
    expect(new Set(seen)).toEqual(new Set(['expired']))
  })

  it('run receives a host bound to its own connector: each sees only its own connection', async () => {
    await tick(0)
    const seen = Object.fromEntries(ran.map((r) => [r.id, r.seen]))
    expect(seen).toEqual({
      every1: [connectionIds.every1],
      every5: [connectionIds.every5],
      every15: [connectionIds.every15],
    })
  })
})

describe('CHN1072 group 5: a failing connector run (D10 at the tick, 1072.5)', () => {
  it.each([
    ['throws', 'throw', 'RangeError'],
    ['rejects', 'reject', 'TypeError'],
    ['passes its deadline', 'hang', 'ConnectorTickDeadline'],
  ] as const)(
    'a run that %s is logged by connector name and error class only, and the next connector still runs',
    async (_what, mode, errorClass) => {
      behaviour = { every1: mode }
      await expect(tick(0)).resolves.toBeUndefined()
      expect(ranIds()).toEqual(['every1', 'every5', 'every15'])
      const failed = lines.filter((l) => l.includes('every1') && l.includes('failed'))
      expect(failed).toHaveLength(1)
      expect(failed[0]).toContain(errorClass)
      const text = lines.join('\n')
      expect(text).not.toMatch(/secret payload|another secret/)
      expect(text).not.toMatch(/\n\s+at |\.ts:\d+/)
    },
  )

  it('core’s stages are unaffected by a failing connector (the overdue request still expires)', async () => {
    behaviour = { every1: 'throw' }
    const res = await composeD1Worker(
      { DB: w.d1, BODIES: bucket, ...owner.env, CREDENTIALS_KEY: KEY } as never,
      {
        connectors: all(),
        streams: nodeStreams(),
        // The request is made two hours before the tick and expires one hour before it, whatever the wall clock says.
        clock: () => new Date(at(0) - 7_200_000),
      } as never,
    ).fetch(
      new Request('https://w.test/api/v1/action-requests', {
        method: 'POST',
        headers: { authorization: `Bearer ${await owner.token()}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          operation: 'tasks.create',
          arguments: { title: 't' },
          reason: 'r',
          expires_at: new Date(at(0) - 3_600_000).toISOString(),
        }),
      }),
    )
    expect(res.status).toBe(201)
    await tick(0)
    expect((await rows('select status from action_requests'))[0]!.status).toBe('expired')
  })

  it('the next due tick calls the failing connector again', async () => {
    behaviour = { every1: 'throw' }
    await tick(0)
    await tick(1)
    expect(ranIds().filter((id) => id === 'every1')).toHaveLength(2)
  })
})
