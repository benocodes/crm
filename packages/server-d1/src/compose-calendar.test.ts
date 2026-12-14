import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { uuidv7 } from '@vibase/storage'
import {
  CALENDAR_MAX_PAGE_STEPS,
  CALENDAR_RUN_STEPS,
  CALENDAR_STEP,
  ScopeSet,
  TickBudget,
  countFetch,
} from '@vibase/api'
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

// [[CHN985]] (985.2): the composition's `runCalendarSyncWorkflow` on a composed D1 Worker, Google faked at the `fetch` seam. What keeps a step inside
// Workers Free's 50 calls is measured here: every real call on the two databases and every outbound request inside one `step.do`, the resolve included.
const KEY = new Uint8Array(32).fill(7)
const GMAIL_ENV = {
  GOOGLE_CLIENT_ID: 'fake-client-id.apps.test',
  GOOGLE_CLIENT_SECRET: 'fake-client-secret',
  OAUTH_STATE_SECRET: 'state-secret',
  CREDENTIALS_KEY: Buffer.from(KEY).toString('base64'),
}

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
let connectionId: string
beforeEach(async () => {
  await w.reset()
  await w.d1.prepare('drop table if exists d1_migrations').run()
  calendar = new FakeCalendar(google)
  connectionId = await seed()
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => {})
})
afterEach(() => vi.restoreAllMocks())

/** A deployment with one Google connection that granted the calendar, and one contact (`LEAD`). */
async function seed(): Promise<string> {
  await bootstrapD1(
    w.d1,
    { organizationName: 'Acme', agentName: 'bot', authOrgId: 'org_acme' },
    { now: NOW, newId: () => uuidv7(NOW) },
  )
  const link = (await readDeployment(w.d1))!
  const owner = uuidv7(NOW)
  const at = NOW.toISOString()
  await w.d1.batch([
    w.d1.prepare('insert into principals (id, kind, created_at) values (?, ?, ?)').bind(owner, 'user', at),
    w.d1
      .prepare('insert into users (id, created_at, updated_at, email, email_verified) values (?, ?, ?, ?, 0)')
      .bind(owner, at, at, 'owner@w.test'),
  ])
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
    { key: KEY, refreshToken: google.issueRefreshToken(), mailbox: OWNER },
  )
  const contact = uuidv7(NOW)
  await w.d1.batch([
    w.d1
      .prepare('update connections set granted_scopes = ? where id = ?')
      .bind(JSON.stringify(['openid', 'https://www.googleapis.com/auth/calendar.events.readonly']), id),
    w.d1
      .prepare('insert into contacts (id, name, created_by, created_at, updated_at) values (?, ?, ?, ?, ?)')
      .bind(contact, 'Lee Lead', owner, at, at),
    w.d1
      .prepare(
        'insert into identities (id, kind, value, contact_id, own, created_by, created_at, updated_at) values (?, ?, ?, ?, 0, ?, ?, ?)',
      )
      .bind(uuidv7(NOW), 'email', LEAD, contact, owner, at, at),
  ])
  return id
}

const count = async (sql: string) => ((await w.d1.prepare(sql).first()) as { n: number }).n

/** One run of the composed Worker, with the real calls each `step.do` made. */
async function countedRun() {
  const real = new TickBudget(Number.MAX_SAFE_INTEGER)
  const worker = composeD1Worker(
    {
      DB: countD1(w.d1, real),
      CONTROL_DB: countD1(w.control, real),
      AUTH_PROVIDER: '',
      ...GMAIL_ENV,
      GMAIL_SYNC: { create: async () => {} },
    } as D1WorkerEnv,
    { fetch: countFetch(calendar.fetch, real), clock: () => NOW, newId: () => uuidv7(NOW) },
  )
  const shim = makeWorkerdStepShim()
  const perStep: Array<{ name: string; calls: number }> = []
  const counted = {
    ...shim.step,
    do: ((name: string, a: unknown, b?: () => Promise<unknown>) => {
      const body = (typeof a === 'function' ? a : b) as () => Promise<unknown>
      const wrapped = async () => {
        const before = real.used
        try {
          return await body()
        } finally {
          perStep.push({ name, calls: real.used - before })
        }
      }
      return shim.step.do(name, a as never, wrapped as never)
    }) as typeof shim.step.do,
  }
  const summary = await worker.runCalendarSyncWorkflow({ payload: { connection_id: connectionId } }, counted)
  return { summary, perStep, shim }
}

describe('the composed calendar run', () => {
  it('captures a calendar for the connection and leaves the cursor', async () => {
    calendar.put(timed)
    const { summary } = await countedRun()
    expect(summary).toMatchObject({ end: 'complete', pages: 1, taken: 1 })
    expect(await count('select count(*) as n from calendar_events')).toBe(1)
    expect(
      await count(
        "select count(*) as n from connection_sync_streams where stream = 'calendar' and cursor = 's.1.1' and run_id is null",
      ),
    ).toBe(1)
    expect(calendar.violations).toEqual([])
  })

  it('takes a page of 250 events, one of them with 200 participants, across steps of at most 50 calls each', async () => {
    const events = Array.from({ length: 250 }, (_, i) => ({
      ...timed,
      id: `meeting${String(i).padStart(3, '0')}`,
      iCalUID: `meeting${i}@google.com`,
      attendees: [
        { email: OWNER, organizer: true },
        { email: LEAD },
        // The one crowd is the first event, so it runs in a step that has also paid for the token and the page.
        ...Array.from({ length: i === 0 ? 198 : 1 }, (_, p) => ({ email: `p${p}.${i}@prospect.test` })),
      ],
    }))
    calendar.put(...events)

    const { summary, perStep, shim } = await countedRun()

    expect(summary).toMatchObject({ end: 'complete', pages: 1, taken: 250, failed: 0 })
    expect(Math.max(...perStep.map((s) => s.calls))).toBeLessThanOrEqual(50)
    const pageSteps = shim.returns.filter((r) => r.name.startsWith('page-'))
    expect(pageSteps.length).toBeGreaterThan(5)
    // The cursor is stored once, by the step that finishes the page's last event.
    expect(pageSteps.map((r) => (r.value as { outcome: string }).outcome)).toEqual([
      ...Array.from({ length: pageSteps.length - 1 }, () => 'partial'),
      'page',
    ])
    expect(await count('select count(*) as n from calendar_events')).toBe(250)
    expect(await count('select count(*) as n from calendar_event_sources')).toBe(250)
    expect(await count("select count(*) as n from events where type = 'calendar_event.created'")).toBe(250)
    expect(await count("select count(*) as n from events where type = 'calendar_event.updated'")).toBe(0)
    expect(
      await count(
        "select count(*) as n from connection_sync_streams where stream = 'calendar' and cursor is not null and page_token is null",
      ),
    ).toBe(1)

    // Steps per instance at the 10-page cap: a run starts no page once it has `CALENDAR_RUN_STEPS` page steps, so its most is one page like this on top,
    // plus `seed`, `claim`, one sleep and the terminal step, each retried at most its limit.
    const most = CALENDAR_RUN_STEPS - 1 + pageSteps.length
    expect(most).toBeLessThanOrEqual(CALENDAR_MAX_PAGE_STEPS)
    expect((CALENDAR_MAX_PAGE_STEPS + 4) * (CALENDAR_STEP.retries.limit + 1)).toBeLessThan(1024)
  }, 240_000)
})
