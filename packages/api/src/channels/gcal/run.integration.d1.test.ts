import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { uuidv7, type StorageBinding } from '@vibase/storage'
import { SCOPE_POLICY, type Role } from '../../auth/roles.js'
import { CALENDAR_EVENTS_READONLY, GMAIL_READONLY } from '../../connections/google.js'
import { openD1Engine, type Engine } from '../../test/engines.js'
import { FAKE_ENDPOINTS, FakeGoogle } from '../../test/google.js'
import { seedGmailConnection } from '../../test/gmail-sync.js'
import { makeWorkerdStepShim, type ShimOptions } from '../../test/workerd-boundary.js'
import { LEAD, OWNER, deletedStub, occurrence1, occurrence2, privateEvent, timed } from './test/events.js'
import { FakeCalendar, GOOGLE_TEXT, type FakeCalendarFailure } from './test/fake-calendar.js'
import type { GoogleEvent } from './types.js'
import {
  CALENDAR_MAX_PAGE_STEPS,
  CALENDAR_STEP,
  runCalendarSyncWorkflow,
  type CalendarSyncRuntime,
} from './workflow-run.js'

// [[CHN985]] ([[CHN983]] D6, D12, D14, D15): one connection's calendar run on a local D1, over the fake calendar, FakeGoogle's token endpoint and the
// workerd step shim. Every state is read back from the database; nothing reaches the network.
const KEY = new Uint8Array(32).fill(3)
const NOW = new Date('2026-12-11T10:00:00.000Z')
const MINUTE = 60_000
const DAY = 86_400_000

let e: Engine
let google: FakeGoogle
beforeAll(async () => {
  e = await openD1Engine()
  google = await FakeGoogle.create()
})
afterAll(() => e.close())

let now: Date
let calendar: FakeCalendar
let id: string
let refreshToken: string
let behind: boolean
let roles: Map<string, Role | null>
let lines: string[]
beforeEach(async () => {
  await e.reset()
  now = new Date(NOW)
  calendar = new FakeCalendar(google)
  behind = false
  roles = new Map([['user_engine_1', 'owner']])
  refreshToken = google.issueRefreshToken()
  id = await seedGmailConnection(e, { key: KEY, refreshToken, mailbox: OWNER })
  await e.update('connections', id, { granted_scopes: ['openid', 'email', GMAIL_READONLY, CALENDAR_EVENTS_READONLY] })
  const lead = await e.insert('contacts', { name: 'Lee Lead' })
  await e.insert('identities', { kind: 'email', value: LEAD, contact_id: lead.id, own: false })
  lines = []
  for (const level of ['log', 'info', 'warn', 'error'] as const)
    vi.spyOn(console, level).mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(' ')))
})
afterEach(() => vi.restoreAllMocks())

/** A budget under which a step captures `events` of a page and no more. A step always takes its first event without asking. */
const allowing = (events: number) => {
  let asked = 0
  return { remaining: () => (++asked < events ? 1000 : 0) }
}
interface RunOptions {
  shim?: ShimOptions
  perStep?: number
  runSteps?: number
  binding?: StorageBinding
  fetch?: typeof fetch
}
const runtime = (o: RunOptions = {}): CalendarSyncRuntime => ({
  sync: {
    binding: o.binding ?? e.binding,
    credentials: e.credentials!,
    organizationId: e.organizationId,
    clock: () => now,
    newId: () => uuidv7(now),
    randomBytes: (n) => crypto.getRandomValues(new Uint8Array(n)),
    config: { clientId: google.clientId, clientSecret: google.clientSecret, credentialsKey: KEY, keyVersion: 1 },
    endpoints: FAKE_ENDPOINTS,
    fetch: o.fetch ?? calendar.fetch,
  },
  gate: async () => {
    if (behind) throw new Error('migrations_pending: the database is behind this build')
  },
  roleOf: async (subject) => roles.get(subject) ?? null,
  policy: SCOPE_POLICY,
  declaredScopes: Object.keys(SCOPE_POLICY),
  ...(o.perStep === undefined ? {} : { budget: allowing(o.perStep) }),
})
const start = (o: RunOptions = {}) => {
  const shim = makeWorkerdStepShim(o.shim)
  const done = runCalendarSyncWorkflow(
    { payload: { connection_id: id } },
    shim.step,
    () => runtime(o),
    o.runSteps === undefined ? {} : { runSteps: o.runSteps },
  )
  return { shim, done }
}
const run = (o: RunOptions = {}) => start(o).done

const streamRows = async (stream: string) =>
  (await e.rows('connection_sync_streams')).filter((r) => r.stream === stream)
const calendarRows = () => streamRows('calendar')
const mailRows = () => streamRows('mail')
const state = async () => (await calendarRows())[0]
const captured = async () => (await e.rows('calendar_event_sources')).map((s) => s.external_id as string).sort()
const eventOf = async (externalId: string) => {
  const source = (await e.rows('calendar_event_sources')).find((s) => s.external_id === externalId)
  return (await e.rows('calendar_events')).find((c) => c.id === source?.event_id)
}
const created = async () => (await e.rows('events')).filter((x) => x.type === 'calendar_event.created')
const set = async (patch: Record<string, unknown>) => {
  const names = Object.keys(patch)
  await e
    .d1!.prepare(
      `update connection_sync_streams set ${names.map((n) => `${n} = ?`).join(', ')} where connection_id = ? and stream = 'calendar'`,
    )
    .bind(...Object.values(patch), id)
    .run()
}
const later = (ms: number) => {
  now = new Date(now.getTime() + ms)
}
const meeting = (n: number): GoogleEvent => ({
  ...timed,
  id: `meeting${String(n).padStart(2, '0')}`,
  iCalUID: `meeting${n}@google.com`,
})
const meetings = (n: number) => Array.from({ length: n }, (_, i) => meeting(i))
const ids = (events: GoogleEvent[]) => events.map((x) => x.id).sort()

const FULL = {
  singleEvents: 'true',
  showDeleted: 'true',
  timeMin: '2026-11-11T10:00:00.000Z',
  maxResults: '250',
}
const isFull = (q: Record<string, string>) => q.syncToken === undefined && q.timeMin !== undefined
const isIncremental = (q: Record<string, string>) =>
  q.syncToken !== undefined && q.timeMin === undefined && q.timeMax === undefined

describe('the lease and the cursor (D14)', () => {
  it('claims, runs and releases its own stream whatever the connection’s mail row holds: leased, failed and requested leaves it byte for byte (CHN1013 D12c)', async () => {
    calendar.put(timed)
    const T = new Date(NOW.getTime() + 60_000).toISOString()
    await e
      .d1!.prepare(
        "update connection_sync_streams set lease_until = ?, run_id = 'mail-run', last_error_code = 'invalid_grant', last_error_at = ?, sync_requested_at = ? where stream = 'mail'",
      )
      .bind(T, NOW.toISOString(), T)
      .run()
    const mail = await mailRows()
    expect(await run()).toMatchObject({ end: 'complete', taken: 1 })
    expect(await captured()).toEqual(ids([timed]))
    expect(await state()).toMatchObject({ run_id: null, lease_until: null, last_success_at: NOW.toISOString() })
    expect(await mailRows()).toEqual(mail)
  })

  it('a first run creates the state row, does a full sync and releases the lease', async () => {
    calendar.put(timed, occurrence1)
    expect(await calendarRows()).toEqual([])

    expect(await run()).toEqual({ end: 'complete', pages: 1, taken: 2, updated: 0, unchanged: 0, failed: 0 })

    expect(calendar.requests).toEqual([FULL])
    expect(await captured()).toEqual(ids([timed, occurrence1]))
    expect(await state()).toMatchObject({
      connection_id: id,
      cursor: 's.1.2',
      page_token: null,
      full_sync_at: NOW.toISOString(),
      settings_digest: expect.any(String),
      lease_until: null,
      run_id: null,
      last_started_at: NOW.toISOString(),
      last_success_at: NOW.toISOString(),
      last_error_code: null,
      last_error_at: null,
      created_by: e.userId,
    })
    expect(calendar.violations).toEqual([])
  })

  it('a second run is incremental from the stored token', async () => {
    calendar.put(timed)
    await run()
    later(MINUTE)
    calendar.put(occurrence1)

    expect(await run()).toMatchObject({ end: 'complete', taken: 1, unchanged: 0 })

    expect(calendar.requests[1]).toEqual({
      syncToken: 's.1.1',
      singleEvents: 'true',
      showDeleted: 'true',
      maxResults: '250',
    })
    expect(await state()).toMatchObject({
      cursor: 's.1.2',
      full_sync_at: NOW.toISOString(),
      last_started_at: now.toISOString(),
      last_success_at: now.toISOString(),
    })
    expect(calendar.violations).toEqual([])
  })

  it('does nothing while another run holds a live lease', async () => {
    calendar.put(timed)
    await run()
    await set({ lease_until: new Date(now.getTime() + MINUTE).toISOString(), run_id: 'other' })
    const before = await state()
    later(1000)

    expect(await run()).toMatchObject({ end: 'held', pages: 0 })

    expect(await state()).toEqual(before)
    expect(calendar.requests).toHaveLength(1)
  })

  it('takes an expired lease over', async () => {
    calendar.put(timed)
    await run()
    await set({ lease_until: new Date(now.getTime() - 1000).toISOString(), run_id: 'dead' })
    expect(await run()).toMatchObject({ end: 'complete' })
    expect(await state()).toMatchObject({ run_id: null, lease_until: null })
  })

  it.each(['claim', 'page-1'])('a %s step retried after its own commit takes back its own lease', async (name) => {
    calendar.put(timed, occurrence1)
    let thrown = false
    const { shim, done } = start({
      shim: {
        retries: 1,
        afterCommit: (step) => {
          if (step !== name || thrown) return
          thrown = true
          throw new Error('lost after commit')
        },
      },
    })
    expect(await done).toMatchObject({ end: 'complete' })
    expect(shim.names.filter((n) => n === name)).toHaveLength(2)
    expect(await captured()).toEqual(ids([timed, occurrence1]))
    expect(await created()).toHaveLength(2)
    expect(await state()).toMatchObject({ run_id: null, cursor: 's.1.2' })
  })

  it('a step whose lease was taken writes nothing and asks Google nothing', async () => {
    calendar.put(timed)
    const taken = new Date(NOW.getTime() + 10 * MINUTE).toISOString()
    const { done } = start({
      shim: {
        beforeStep: async (step) => {
          if (step === 'page-1') await set({ run_id: 'other', lease_until: taken })
        },
      },
    })
    expect(await done).toMatchObject({ end: 'lease_lost', pages: 0 })
    expect(calendar.requests).toEqual([])
    expect(await captured()).toEqual([])
    expect(await state()).toMatchObject({
      run_id: 'other',
      lease_until: taken,
      cursor: null,
      last_success_at: null,
    })
  })

  it('stores no cursor for a run that lost its lease while the page was captured', async () => {
    calendar.put(timed)
    // The lease is taken between the step's renewal and its cursor write: while Google answers.
    const taken: typeof fetch = async (input, init) => {
      const res = await calendar.fetch(input, init)
      if (String(input).includes('/events')) await set({ run_id: 'other' })
      return res
    }
    expect(await run({ fetch: taken })).toMatchObject({ end: 'lease_lost' })
    expect(await state()).toMatchObject({ run_id: 'other', cursor: null, page_token: null })
  })

  it('stops after 10 pages at a page boundary, and the next run resumes there and ends with the sync token', async () => {
    calendar.pageSize = 1
    calendar.put(...meetings(12))

    expect(await run()).toMatchObject({ end: 'capped', pages: 10, taken: 10 })

    expect(await captured()).toEqual(ids(meetings(10)))
    expect(await state()).toMatchObject({
      cursor: null,
      page_token: expect.any(String),
      full_sync_at: null,
      settings_digest: null,
      run_id: null,
      lease_until: null,
      last_success_at: NOW.toISOString(),
    })

    later(MINUTE)
    expect(await run()).toMatchObject({ end: 'complete', pages: 2, taken: 2 })
    // The resumed pages are the same full sync: its timeMin, not one taken from the new clock.
    expect(calendar.requests.slice(10)).toEqual([
      { ...FULL, pageToken: 'p.10.12' },
      { ...FULL, pageToken: 'p.11.12' },
    ])
    expect(await captured()).toEqual(ids(meetings(12)))
    expect(await state()).toMatchObject({ cursor: 's.1.12', page_token: null, full_sync_at: now.toISOString() })
  })

  it('resumes a capped incremental sync with its sync token and page token', async () => {
    await run()
    calendar.pageSize = 1
    calendar.put(...meetings(11))
    later(MINUTE)
    expect(await run()).toMatchObject({ end: 'capped', pages: 10 })
    expect(await state()).toMatchObject({ cursor: 's.1.0', page_token: expect.any(String) })
    later(MINUTE)
    expect(await run()).toMatchObject({ end: 'complete', pages: 1, taken: 1 })
    expect(calendar.requests.at(-1)).toMatchObject({ syncToken: 's.1.0', pageToken: 'p.10.11' })
    expect(calendar.requests.at(-1)).not.toHaveProperty('timeMin')
    expect(await state()).toMatchObject({ cursor: 's.1.11', page_token: null })
  })

  it('ends at a page boundary once it has taken its share of steps, whatever pages are left', async () => {
    calendar.pageSize = 2
    calendar.put(...meetings(6))
    expect(await run({ perStep: 1, runSteps: 3 })).toMatchObject({ end: 'capped', pages: 2 })
    expect(await captured()).toEqual(ids(meetings(4)))
    expect(await state()).toMatchObject({ page_token: expect.any(String), run_id: null })
  })

  it('continues a page that does not fit in the next step, which fetches it again, and moves the cursor once', async () => {
    calendar.put(...meetings(5))
    const { shim, done } = start({ perStep: 2 })
    expect(await done).toMatchObject({ end: 'complete', pages: 1, taken: 5 })
    expect(shim.names).toEqual(['seed', 'claim', 'page-1', 'page-2', 'page-3', 'finish'])
    expect(calendar.requests).toEqual([FULL, FULL, FULL])
    expect(await captured()).toEqual(ids(meetings(5)))
    expect(await created()).toHaveLength(5)
  })

  it('keeps the request of a page fixed across its steps, whatever the clock and settings say by then', async () => {
    calendar.put(...meetings(4))
    const { done } = start({
      perStep: 2,
      shim: {
        beforeStep: async (step) => {
          if (step !== 'page-2') return
          later(MINUTE)
          await e.update('connections', id, { capture_private_events: true })
        },
      },
    })
    expect(await done).toMatchObject({ end: 'complete', taken: 4 })
    expect(calendar.requests).toEqual([FULL, FULL])
  })

  it('a run killed between the steps of a page moves no cursor, and the next run captures the whole page', async () => {
    calendar.put(...meetings(5))
    const { done } = start({
      perStep: 2,
      shim: {
        beforeStep: (step) => {
          if (step === 'page-2') throw new Error('killed')
        },
      },
    })
    await expect(done).rejects.toThrow('killed')
    expect(await captured()).toEqual(ids(meetings(2)))
    expect(await state()).toMatchObject({ cursor: null, page_token: null, full_sync_at: null })

    later(6 * MINUTE)
    expect(await run()).toMatchObject({ end: 'complete', taken: 3, unchanged: 2 })
    expect(await captured()).toEqual(ids(meetings(5)))
  })

  it('starts a page over when the fetch of its continuation lists different events', async () => {
    calendar.put(...meetings(5))
    let fetches = 0
    calendar.intercept = (items) => (++fetches >= 2 ? [...items].reverse() : items)
    expect(await run({ perStep: 2 })).toMatchObject({ end: 'complete' })
    expect(await captured()).toEqual(ids(meetings(5)))
  })

  it('gives up on a page that differs on every fetch, and moves no cursor', async () => {
    calendar.put(...meetings(8))
    let fetches = 0
    calendar.intercept = (items) => {
      const by = ++fetches % items.length
      return [...items.slice(by), ...items.slice(0, by)]
    }
    expect(await run({ perStep: 1 })).toMatchObject({ end: 'failed', code: 'calendar_page_changed' })
    expect(await state()).toMatchObject({
      cursor: null,
      page_token: null,
      run_id: null,
      last_error_code: 'calendar_page_changed',
    })
  })

  it('writes nothing in a terminal step while the database is behind its migrations', async () => {
    calendar.put(timed)
    const { done } = start({
      shim: {
        beforeStep: (step) => {
          if (step === 'finish') behind = true
        },
      },
    })
    await expect(done).rejects.toThrow('migrations_pending')
    expect(await state()).toMatchObject({ run_id: expect.any(String), last_success_at: null })
  })

  it('writes nothing at all while the database is behind', async () => {
    behind = true
    await expect(run()).rejects.toThrow('migrations_pending')
    expect(await calendarRows()).toEqual([])
  })

  it.each([
    ['disconnected', { deleted_at: NOW.toISOString() }],
    ['waiting for a reconnect', { status: 'reauth_required' }],
    ['without the calendar permission', { granted_scopes: ['openid', 'email', GMAIL_READONLY] }],
  ])('does not run for a connection that is %s: no row, no request', async (_name, patch) => {
    await e.update('connections', id, patch)
    expect(await run()).toMatchObject({ end: 'inactive', pages: 0 })
    expect(await calendarRows()).toEqual([])
    expect(calendar.requests).toEqual([])
  })

  it('suspends the connection of an owner who is no longer admitted, and leaves mail’s sync state alone', async () => {
    roles.set('user_engine_1', null)
    const mail = await mailRows()
    expect(await run()).toMatchObject({ end: 'suspended' })
    expect((await e.rows('connections'))[0]).toMatchObject({ status: 'suspended' })
    expect(await mailRows()).toEqual(mail)
    expect(calendar.requests).toEqual([])
  })

  it('returns plain data only from its steps, and cannot take 1,024 of them', async () => {
    calendar.put(timed)
    const { shim, done } = start()
    await done
    for (const r of shim.returns) expect(JSON.stringify(r.value)).not.toContain(LEAD)
    // The page steps, then `seed`, `claim`, one sleep and the terminal step, each retried at most its limit.
    expect((CALENDAR_MAX_PAGE_STEPS + 4) * (CALENDAR_STEP.retries.limit + 1)).toBeLessThan(1024)
  })
})

describe('when a full sync runs (D6, D12)', () => {
  const triggers: Array<[string, () => Promise<void> | void]> = [
    ['no sync token', async () => set({ cursor: null })],
    ['24 hours since the last full sync', () => later(DAY)],
    ['capture_private_events changed', () => e.update('connections', id, { capture_private_events: true })],
    ['capture_internal_events changed', () => e.update('connections', id, { capture_internal_events: true })],
    [
      'capture_events_without_contact changed',
      () => e.update('connections', id, { capture_events_without_contact: true }),
    ],
  ]
  it.each(triggers)('%s', async (_name, change) => {
    calendar.put(timed)
    await run()
    later(MINUTE)
    await change()

    expect(await run()).toMatchObject({ end: 'complete' })

    expect(calendar.requests).toHaveLength(2)
    expect(isFull(calendar.requests[1]!)).toBe(true)
    expect(Date.parse(calendar.requests[1]!.timeMin!)).toBe(now.getTime() - 30 * DAY)
    expect(await state()).toMatchObject({ full_sync_at: now.toISOString(), cursor: 's.1.1' })
    // The new full sync is the settled state: the next run is incremental again.
    later(MINUTE)
    await run()
    expect(isIncremental(calendar.requests[2]!)).toBe(true)
  })

  it('no state row', async () => {
    await run()
    expect(isFull(calendar.requests[0]!)).toBe(true)
  })

  it.each([
    ['a minute later', MINUTE],
    ['a minute short of 24 hours later', DAY - MINUTE],
  ])('none of these, %s: incremental', async (_name, wait) => {
    calendar.put(timed)
    await run()
    later(wait)
    await run()
    expect(isIncremental(calendar.requests[1]!)).toBe(true)
    expect(await state()).toMatchObject({ full_sync_at: NOW.toISOString() })
  })

  it('410: drops the token, does a full sync and admits what it lists', async () => {
    calendar.put(timed)
    await run()
    later(MINUTE)
    calendar.put(occurrence1)
    calendar.expireSyncTokens()

    expect(await run()).toMatchObject({ end: 'complete', taken: 1, unchanged: 1 })

    expect(isIncremental(calendar.requests[1]!)).toBe(true)
    expect(isFull(calendar.requests[2]!)).toBe(true)
    expect(await captured()).toEqual(ids([timed, occurrence1]))
    expect(await state()).toMatchObject({ cursor: 's.2.2', full_sync_at: now.toISOString(), last_error_code: null })
  })

  it('410 again right after: records a code and ends, with no third request', async () => {
    calendar.put(timed)
    await run()
    calendar.fail('sync_expired', 2)
    expect(await run()).toMatchObject({ end: 'failed', code: 'calendar_sync_expired' })
    expect(calendar.requests).toHaveLength(3)
    expect(await state()).toMatchObject({ cursor: null, last_error_code: 'calendar_sync_expired', run_id: null })
  })

  it('a setting turned on captures what it refused; turned off it removes nothing', async () => {
    calendar.put(timed, privateEvent)
    await run()
    expect(await captured()).toEqual([timed.id])

    later(MINUTE)
    await e.update('connections', id, { capture_private_events: true })
    expect(await run()).toMatchObject({ taken: 1, unchanged: 1 })
    expect(await captured()).toEqual(ids([timed, privateEvent]))

    later(MINUTE)
    await e.update('connections', id, { capture_private_events: false })
    expect(await run()).toMatchObject({ unchanged: 2 })
    expect(isFull(calendar.requests.at(-1)!)).toBe(true)
    expect(await captured()).toEqual(ids([timed, privateEvent]))
    expect(await eventOf(privateEvent.id)).toMatchObject({ status: 'confirmed' })
  })

  it('a setting changed during a capped full sync starts it over', async () => {
    calendar.pageSize = 1
    calendar.put({ ...privateEvent, id: 'aaprivate' }, ...meetings(11))
    await run()
    later(MINUTE)
    await e.update('connections', id, { capture_private_events: true })
    await run()
    expect(calendar.requests[10]).not.toHaveProperty('pageToken')
    expect(await captured()).toContain('aaprivate')
  })
})

describe('what a page admits in the run (D6, D10, D12)', () => {
  const horizon = NOW.getTime() + 365 * DAY
  const startingAt = (name: string, at: number): GoogleEvent => ({
    ...timed,
    id: name,
    iCalUID: `${name}@google.com`,
    start: { dateTime: new Date(at).toISOString() },
    end: { dateTime: new Date(at + 30 * MINUTE).toISOString() },
  })

  it('admits an uncaptured event starting just inside 365 days, and none starting at or after it', async () => {
    calendar.put(
      startingAt('inside', horizon - 1000),
      startingAt('atit', horizon),
      startingAt('beyond', horizon + 30 * DAY),
    )
    expect(await run()).toMatchObject({ taken: 1 })
    expect(await captured()).toEqual(['inside'])
    expect((await e.rows('identities')).filter((i) => i.deleted_at === null)).toHaveLength(2)
  })

  it('a captured occurrence moved beyond the horizon still follows', async () => {
    calendar.put(occurrence1)
    await run()
    later(MINUTE)
    calendar.put({
      ...occurrence1,
      start: { dateTime: new Date(horizon + 30 * DAY).toISOString() },
      end: { dateTime: new Date(horizon + 30 * DAY + MINUTE).toISOString() },
    })
    expect(await run()).toMatchObject({ updated: 1 })
    expect(await eventOf(occurrence1.id)).toMatchObject({ start_at: new Date(horizon + 30 * DAY).toISOString() })
  })

  it('an event that failed does not hold the cursor, and the next full sync captures it', async () => {
    calendar.put(timed, occurrence1)
    let failed = false
    const flaky: StorageBinding = {
      ...e.binding,
      runtime: {
        ...e.binding.runtime,
        execute: (who, op) => {
          if (op.name !== 'identities.resolve' || failed) return e.binding.runtime.execute(who, op)
          failed = true
          return Promise.reject(new Error('database went away'))
        },
      },
    }
    expect(await run({ binding: flaky })).toMatchObject({ end: 'complete', taken: 1, failed: 1 })
    expect(await captured()).toEqual([occurrence1.id])
    expect(await state()).toMatchObject({ cursor: 's.1.2', page_token: null })

    later(DAY)
    expect(await run()).toMatchObject({ taken: 1, unchanged: 1 })
    expect(await captured()).toEqual(ids([timed, occurrence1]))
  })

  it('a deleted event’s stub travels through the run to cancelled', async () => {
    calendar.put(timed)
    await run()
    later(MINUTE)
    calendar.put(deletedStub, { ...occurrence2, id: 'neverseen', status: 'cancelled' })
    expect(await run()).toMatchObject({ updated: 1, taken: 0 })
    expect(await eventOf(timed.id)).toMatchObject({ status: 'cancelled', title: 'Intro call' })
    expect(await captured()).toEqual([timed.id])
  })
})

describe('failures (D15)', () => {
  interface Case {
    name: string
    arrange: () => void
    code: string
    end: 'reauth' | 'failed'
    sleeps: string[]
  }
  const answer = (failure: FakeCalendarFailure) => () => calendar.fail(failure)
  const cases: Case[] = [
    {
      name: 'invalid_grant',
      arrange: () => google.revoke(refreshToken),
      code: 'invalid_grant',
      end: 'reauth',
      sleeps: [],
    },
    {
      name: '403 missing permission',
      arrange: answer('scope_missing'),
      code: 'calendar_scope_missing',
      end: 'failed',
      sleeps: [],
    },
    {
      name: '403 API not enabled',
      arrange: answer('api_disabled'),
      code: 'calendar_api_disabled',
      end: 'failed',
      sleeps: [],
    },
    {
      name: '429 with Retry-After',
      arrange: answer({ status: 429, retryAfter: '900' }),
      code: 'calendar_rate_limited',
      end: 'failed',
      sleeps: ['900 seconds'],
    },
    {
      name: '429 without Retry-After',
      arrange: answer({ status: 429 }),
      code: 'calendar_rate_limited',
      end: 'failed',
      sleeps: ['30 seconds'],
    },
    {
      name: '5xx',
      arrange: answer({ status: 503 }),
      code: 'calendar_server_error',
      end: 'failed',
      sleeps: ['30 seconds'],
    },
    {
      name: 'any other refusal',
      arrange: answer({ status: 400, reason: 'invalid' }),
      code: 'calendar_request_failed',
      end: 'failed',
      sleeps: [],
    },
  ]

  it.each(cases)('$name', async ({ arrange, code, end, sleeps }) => {
    calendar.put(timed)
    await run()
    later(MINUTE)
    const synced = await state()
    const mail = await mailRows()
    const updates = async () => (await e.rows('events')).filter((x) => x.type === 'connection.updated').length
    const updatedBefore = await updates()
    arrange()

    const { shim, done } = start()
    const summary = await done

    expect(summary).toMatchObject(end === 'reauth' ? { end } : { end, code })
    expect(await state()).toMatchObject({
      last_error_code: code,
      last_error_at: now.toISOString(),
      lease_until: null,
      run_id: null,
      cursor: synced!.cursor,
      last_success_at: synced!.last_success_at,
    })
    expect((await e.rows('connections'))[0]).toMatchObject({ status: end === 'reauth' ? 'reauth_required' : 'active' })
    expect(await updates()).toBe(updatedBefore + (end === 'reauth' ? 1 : 0))
    expect(await mailRows()).toEqual(mail)
    expect(shim.sleeps.map((s) => s.duration)).toEqual(sleeps)
    const said = JSON.stringify([await state(), summary, shim.returns, lines])
    for (const text of [...Object.values(GOOGLE_TEXT), 'Token has been expired or revoked'])
      expect(said).not.toContain(text)
  })

  it('holds the lease for as long as Google said to wait, then releases it', async () => {
    calendar.fail({ status: 429, retryAfter: '900' })
    let held: Record<string, unknown> | undefined
    await run({
      shim: {
        beforeStep: async (step) => {
          if (step === 'release') held = await state()
        },
      },
    })
    expect(held!.run_id).toEqual(expect.any(String))
    expect(Date.parse(held!.lease_until as string)).toBeGreaterThan(now.getTime() + 900_000)
    expect(await state()).toMatchObject({ run_id: null, lease_until: null })
  })

  it('clears the code once a run succeeds', async () => {
    calendar.fail('api_disabled')
    await run()
    later(MINUTE)
    expect(await run()).toMatchObject({ end: 'complete' })
    expect(await state()).toMatchObject({ last_error_code: null, last_error_at: null })
  })
})
