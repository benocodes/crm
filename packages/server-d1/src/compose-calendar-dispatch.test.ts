import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { uuidv7 } from '@vibase/storage'
import { RAIL_CRON, ScopeSet, TickBudget, countFetch } from '@vibase/api'
import { FakeCalendar } from '@vibase/api/test/calendar'
import { LEAD, OWNER, timed } from '@vibase/api/test/calendar-events'
import { FakeGoogle } from '@vibase/api/test/google'
import { seedGmailConnection } from '@vibase/api/test/gmail-sync'
import { makeWorkerdStepShim } from '@vibase/api/test/workerd-boundary'
import { d1Binding } from '@vibase/storage-d1'
import { type D1WorkerEnv, credentialStoreFor } from './compose.js'
import { countD1 } from './count-d1.js'
import { readDeployment } from './init-deployment.js'
import { bootstrapD1, NOW, openWorkerD1, type WorkerD1, composeD1Worker } from './test/kit.js'

// [[CHN986]] ([[CHN983]] D11, D19): the calendar stage of the composed Worker's one-minute tick, which only dispatches.
const KEY = new Uint8Array(32).fill(7)
const GMAIL_ENV = {
  GOOGLE_CLIENT_ID: 'fake-client-id.apps.test',
  GOOGLE_CLIENT_SECRET: 'fake-client-secret',
  OAUTH_STATE_SECRET: 'state-secret',
  CREDENTIALS_KEY: Buffer.from(KEY).toString('base64'),
}
const SCOPES = ['openid', 'email', 'https://www.googleapis.com/auth/calendar.events.readonly']

let w: WorkerD1
let google: FakeGoogle
beforeAll(async () => {
  w = await openWorkerD1()
  google = await FakeGoogle.create({
    clientId: GMAIL_ENV.GOOGLE_CLIENT_ID,
    clientSecret: GMAIL_ENV.GOOGLE_CLIENT_SECRET,
  })
})
afterAll(() => w.dispose())

let calendar: FakeCalendar
let now: number
let created: Array<{ id: string; params: { connection_id: string; stream?: string } }>
let refused: Set<string>
let outbound: string[]
let lines: string[]
let owner: string
beforeEach(async () => {
  await w.reset()
  await w.d1.prepare('drop table if exists d1_migrations').run()
  calendar = new FakeCalendar(google)
  now = NOW.getTime()
  created = []
  refused = new Set()
  outbound = []
  lines = []
  for (const level of ['log', 'info', 'warn', 'error'] as const)
    vi.spyOn(console, level).mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(' ')))
  await boot()
})
afterEach(() => vi.restoreAllMocks())

async function boot() {
  await bootstrapD1(
    w.d1,
    { organizationName: 'Acme', agentName: 'bot', authOrgId: 'org_acme' },
    { now: NOW, newId: () => uuidv7(NOW) },
  )
  owner = uuidv7(NOW)
  const at = NOW.toISOString()
  await w.d1.batch([
    w.d1.prepare('insert into principals (id, kind, created_at) values (?, ?, ?)').bind(owner, 'user', at),
    w.d1
      .prepare('insert into users (id, created_at, updated_at, email, email_verified) values (?, ?, ?, ?, 0)')
      .bind(owner, at, at, 'owner@w.test'),
  ])
}

/** A Google connection that granted the calendar. */
async function connection(mailbox: string): Promise<string> {
  const link = (await readDeployment(w.d1))!
  const id = await seedGmailConnection(
    {
      env: () => ({
        actor: { id: owner, kind: 'user' as const },
        organizationId: link.organizationId,
        scopes: ScopeSet.parse([]),
        now: NOW,
        newId: () => uuidv7(NOW),
        randomBytes: (n: number) => crypto.getRandomValues(new Uint8Array(n)),
      }),
      binding: d1Binding(w.d1, link),
      credentials: credentialStoreFor({ CONTROL_DB: w.control }),
      d1: w.d1,
    } as never,
    { key: KEY, refreshToken: google.issueRefreshToken(), mailbox },
  )
  await w.d1.prepare('update connections set granted_scopes = ? where id = ?').bind(JSON.stringify(SCOPES), id).run()
  return id
}

const binding = {
  create: async (o: { id: string; params: { connection_id: string; stream?: string } }) => {
    if (refused.has(o.params.connection_id)) throw new RangeError('PLAIN_CANARY_create')
    created.push(o)
  },
}
const worker = (over: Partial<D1WorkerEnv> & { CRON_TICK_BUDGET?: string } = {}) =>
  composeD1Worker({ DB: w.d1, AUTH_PROVIDER: '', ...GMAIL_ENV, GMAIL_SYNC: binding, ...over } as D1WorkerEnv, {
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      outbound.push(String(input instanceof Request ? input.url : input))
      return calendar.fetch(input, init)
    }) as typeof fetch,
    clock: () => new Date(now),
    newId: () => uuidv7(new Date(now)),
  })
const tick = (over: Parameters<typeof worker>[0] = {}) => worker(over).scheduled({ cron: RAIL_CRON })
const calendarLines = () => lines.filter((l) => /calendar/i.test(l))
const states = async () =>
  (
    await w.d1
      .prepare(
        "select connection_id, last_started_at, created_by from connection_sync_streams where stream = 'calendar'",
      )
      .all()
  ).results
const count = async (sql: string) => ((await w.d1.prepare(sql).first()) as { n: number }).n
const dispatched = () => created.map((c) => c.params.connection_id).sort()

describe('the calendar stage of the rail tick (D11)', () => {
  it('creates one instance per due connection, with the calendar id prefix and stream, after stamping it', async () => {
    const a = await connection(OWNER)
    const b = await connection('second@vibase.test')

    await tick()

    expect(dispatched()).toEqual([a, b].sort())
    for (const c of created) {
      expect(c.id).toMatch(new RegExp(`^calendar-sync-${c.params.connection_id}-[0-9a-f-]{36}$`))
      expect(c.params.stream).toBe('calendar')
    }
    expect(await states()).toEqual(
      expect.arrayContaining(
        [a, b].map((id) => ({ connection_id: id, last_started_at: new Date(now).toISOString(), created_by: owner })),
      ),
    )
    expect(calendarLines()).toEqual([`[cron] ${RAIL_CRON}: calendar dispatched 2 run(s)`])
  })

  it('only dispatches: no request leaves the tick and nothing is captured', async () => {
    await connection(OWNER)
    calendar.put(timed)

    await tick()

    expect(created).toHaveLength(1)
    expect(outbound).toEqual([])
    expect(calendar.requests).toEqual([])
    expect(await count('select count(*) as n from calendar_events')).toBe(0)
  })

  it('dispatches nothing within 55 s even though the instance never ran, and again after', async () => {
    await connection(OWNER)
    await tick()
    now += 30_000
    lines = []
    await tick()
    expect(created).toHaveLength(1)
    // Silent when it dispatches nothing.
    expect(calendarLines()).toEqual([])
    now += 30_000
    await tick()
    expect(created).toHaveLength(2)
  })

  it('logs a create that throws by kind and still dispatches the next connection', async () => {
    const a = await connection(OWNER)
    const b = await connection('second@vibase.test')
    refused.add(a)

    await expect(tick()).resolves.toBeUndefined()

    expect(dispatched()).toEqual([b])
    expect(calendarLines()).toEqual([
      `[cron] ${RAIL_CRON}: calendar run for ${a} not started: RangeError`,
      `[cron] ${RAIL_CRON}: calendar dispatched 1 run(s), 1 not started`,
    ])
    expect(lines.join('\n')).not.toContain('PLAIN_CANARY')
  })

  it('counts its calls against the tick’s budget, stops when its share is out, and the next tick takes the rest', async () => {
    const all: string[] = []
    for (let i = 0; i < 30; i++) all.push(await connection(`box${i}@vibase.test`))
    const real = new TickBudget(Number.MAX_SAFE_INTEGER)
    const control = new TickBudget(Number.MAX_SAFE_INTEGER)
    const counted = composeD1Worker(
      {
        DB: countD1(w.d1, real),
        CONTROL_DB: countD1(w.control, control),
        AUTH_PROVIDER: '',
        ...GMAIL_ENV,
        GMAIL_SYNC: {
          create: async (o: Parameters<typeof binding.create>[0]) => {
            real.spend(1)
            await binding.create(o)
          },
        },
      } as D1WorkerEnv,
      {
        fetch: countFetch(calendar.fetch, real),
        clock: () => new Date(now),
        newId: () => uuidv7(new Date(now)),
      },
    )

    await counted.scheduled({ cron: RAIL_CRON })

    const first = created.length
    expect(first).toBeGreaterThan(0)
    expect(first).toBeLessThan(30)
    expect(real.used + control.used).toBeLessThanOrEqual(50)
    expect(await states()).toHaveLength(first)

    now += 60_000
    created = []
    await counted.scheduled({ cron: RAIL_CRON })
    // Never-started connections go first.
    const started = new Set(created.map((c) => c.params.connection_id))
    expect(started.size).toBe(created.length)
    expect(await states()).toHaveLength(Math.min(30, first + created.length))
  })

  it('is skipped without the GMAIL_SYNC binding: nothing stamped, nothing said', async () => {
    await connection(OWNER)
    await tick({ GMAIL_SYNC: undefined })
    expect(await states()).toEqual([])
    expect(calendarLines()).toEqual([])
  })

  it('dispatches nothing while Google is not configured: a run could not start', async () => {
    await connection(OWNER)
    await tick({ GOOGLE_CLIENT_ID: undefined, GOOGLE_CLIENT_SECRET: undefined })
    expect(created).toEqual([])
    expect(await states()).toEqual([])
  })

  it('dispatches nothing while the control plane is not usable: a run could not read its credential', async () => {
    await connection(OWNER)
    await tick({ CONTROL_DB: undefined })
    expect(created).toEqual([])
    expect(await states()).toEqual([])
  })
})

describe('what stops being dispatched keeps its meetings (D19)', () => {
  /** A connection whose calendar has been read once, with one meeting captured, two minutes ago. */
  async function captured(): Promise<string> {
    const id = await connection(OWNER)
    const contact = uuidv7(NOW)
    const at = NOW.toISOString()
    await w.d1.batch([
      w.d1
        .prepare('insert into contacts (id, name, created_by, created_at, updated_at) values (?, ?, ?, ?, ?)')
        .bind(contact, 'Lee Lead', owner, at, at),
      w.d1
        .prepare(
          'insert into identities (id, kind, value, contact_id, own, created_by, created_at, updated_at) values (?, ?, ?, ?, 0, ?, ?, ?)',
        )
        .bind(uuidv7(NOW), 'email', LEAD, contact, owner, at, at),
    ])
    calendar.put(timed)
    await worker().runCalendarSyncWorkflow({ payload: { connection_id: id } }, makeWorkerdStepShim().step)
    expect(await count('select count(*) as n from calendar_events')).toBe(1)
    now += 120_000
    return id
  }

  it('a connection that is still due is dispatched again (the control case)', async () => {
    const id = await captured()
    await tick()
    expect(dispatched()).toEqual([id])
  })

  it.each([
    ['disconnected', "update connections set deleted_at = '2026-01-01T00:00:00.000Z' where id = ?"],
    [
      'reconnected without the calendar permission',
      `update connections set granted_scopes = '["openid"]' where id = ?`,
    ],
  ])('a connection that is %s is not dispatched and keeps its meetings', async (_name, change) => {
    const id = await captured()
    await w.d1.prepare(change).bind(id).run()

    await tick()

    expect(created).toEqual([])
    expect(await count('select count(*) as n from calendar_events')).toBe(1)
    expect(await count('select count(*) as n from calendar_event_sources')).toBe(1)
    // Only a purge deletes the machinery row (986.5).
    expect(await count("select count(*) as n from connection_sync_streams where stream = 'calendar'")).toBe(1)
  })
})
