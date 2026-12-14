import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { uuidv7 } from '@vibase/storage'
import { CALENDAR_EVENTS_READONLY, GMAIL_READONLY } from '../connections/google.js'
import { dispatchCalendarSyncs, dueCalendarConnections, type CalendarDispatchDeps } from '../channels/gcal/dispatch.js'
import { loadCalendarConnection } from '../channels/gcal/state.js'
import { openD1Engine, type Engine } from '../test/engines.js'
import { seedGmailConnection } from '../test/gmail-sync.js'
import {
  claimLease,
  extendLease,
  finishPass,
  LEASE_MS,
  releaseLease,
  writeUnderLease,
  type LeaseDeps,
} from './lease.js'
import { dueConnections, markRequested } from './request.js'
import { CALENDAR_STREAM, MAIL_STREAM } from './streams.js'

// [[CHN1013]] D2, D7, D8, D12b-c: one row per (connection, stream), one set of lease primitives. The owner's acceptance test (ruling 1013.2) first: a
// third stream on one connection is a new value and nothing else. Then each reader acts on its own stream only.
const KEY = new Uint8Array(32).fill(3)
const T0 = new Date('2026-12-11T10:00:00.000Z')
const MINUTE = 60_000
let e: Engine
let now: Date
let id: string
beforeAll(async () => {
  e = await openD1Engine()
})
afterAll(() => e.close())
beforeEach(async () => {
  await e.reset()
  now = T0
  id = await seedGmailConnection(e, { key: KEY, refreshToken: 'rt', lastSyncedAt: T0.toISOString() })
  await e.update('connections', id, {
    granted_scopes: ['openid', 'email', GMAIL_READONLY, CALENDAR_EVENTS_READONLY],
    connected_at: new Date(T0.getTime() - 60 * MINUTE).toISOString(),
  })
})

const lease = (): LeaseDeps => ({ binding: e.binding, organizationId: e.organizationId, clock: () => now })
const iso = (offsetMs: number) => new Date(now.getTime() + offsetMs).toISOString()
const streamRow = async (stream: string) =>
  (await e.rows('connection_sync_streams')).find((r) => r.connection_id === id && r.stream === stream)
const tableShape = async () =>
  JSON.stringify(
    (await e.d1!.prepare("select name, sql from sqlite_master where name like 'connection_sync%'").all()).results,
  )
const claim = (stream: string, run: string) => claimLease(lease(), id, stream, e.userId, run)
/** Writes the columns of one stream's row directly: the other streams' states the readers must ignore. */
const setRow = async (stream: string, patch: Record<string, string | null>) => {
  const names = Object.keys(patch)
  await e
    .d1!.prepare(
      `insert into connection_sync_streams (connection_id, stream, created_by, created_at) values (?, ?, ?, ?) on conflict (connection_id, stream) do nothing`,
    )
    .bind(id, stream, e.userId, iso(0))
    .run()
  if (names.length === 0) return
  await e
    .d1!.prepare(
      `update connection_sync_streams set ${names.map((n) => `${n} = ?`).join(', ')} where connection_id = ? and stream = ?`,
    )
    .bind(...names.map((n) => patch[n]), id, stream)
    .run()
}

describe('a third stream on one connection (ruling 1013.2, D12b)', () => {
  it('is claimed, holds its own cursor, page token and error, is extended and released, and leaves the mail and calendar rows byte for byte alone', async () => {
    // Mail and calendar both hold their leases, calendar has failed, mail has a request waiting.
    expect(await claim(MAIL_STREAM, 'mail-run')).toBe(true)
    expect(await claim(CALENDAR_STREAM, 'cal-run')).toBe(true)
    await setRow(CALENDAR_STREAM, { last_error_code: 'calendar_api_disabled', last_error_at: iso(0), cursor: 's.1' })
    await setRow(MAIL_STREAM, { sync_requested_at: iso(0) })
    const [mail, calendar] = [await streamRow('mail'), await streamRow('calendar')]
    const shape = await tableShape()

    // Claimed with a third value: no schema change, a new row.
    expect(await claim('contacts', 'c-run')).toBe(true)
    expect(await streamRow('contacts')).toMatchObject({ run_id: 'c-run', lease_until: iso(LEASE_MS), cursor: null })
    // Another run cannot take it while it is held, and mail's and calendar's rows do not move.
    expect(await claim('contacts', 'other-run')).toBe(false)

    // Its own cursor, page token and error.
    expect(
      await writeUnderLease(lease(), 'test.contacts_cursor', id, 'contacts', 'c-run', {
        cursor: 'c-1',
        page_token: 'page-2',
        last_error_code: 'quota',
        last_error_at: iso(0),
      }),
    ).toBe(true)
    now = new Date(now.getTime() + MINUTE)
    expect(await extendLease(lease(), id, 'contacts', 'c-run')).toBe(true)
    expect(await extendLease(lease(), id, 'contacts', 'not-its-run')).toBe(false)
    expect(await streamRow('contacts')).toMatchObject({
      cursor: 'c-1',
      page_token: 'page-2',
      last_error_code: 'quota',
      lease_until: iso(LEASE_MS),
    })
    await releaseLease(lease(), id, 'contacts', 'c-run', true)
    expect(await streamRow('contacts')).toMatchObject({
      run_id: null,
      lease_until: null,
      cursor: 'c-1',
      page_token: 'page-2',
      last_error_code: null,
      last_success_at: iso(0),
    })

    expect(await streamRow('mail')).toEqual(mail)
    expect(await streamRow('calendar')).toEqual(calendar)
    expect(await tableShape()).toBe(shape)
  })

  it('a held mail lease does not block the third stream, and a held third lease does not block mail or calendar', async () => {
    expect(await claim(MAIL_STREAM, 'mail-run')).toBe(true)
    expect(await claim('contacts', 'c-run')).toBe(true)
    expect(await claim(CALENDAR_STREAM, 'cal-run')).toBe(true)
    // Each is released by its own run only.
    await releaseLease(lease(), id, MAIL_STREAM, 'c-run')
    expect((await streamRow('mail'))!.run_id).toBe('mail-run')
    await releaseLease(lease(), id, MAIL_STREAM, 'mail-run')
    expect((await streamRow('mail'))!.run_id).toBeNull()
    expect((await streamRow('contacts'))!.run_id).toBe('c-run')
    expect((await streamRow('calendar'))!.run_id).toBe('cal-run')
  })

  it('the claim creates the row of a stream that has none, owned by the connection’s owner', async () => {
    expect(await streamRow('contacts')).toBeUndefined()
    expect(await claim('contacts', 'c-run')).toBe(true)
    expect(await streamRow('contacts')).toMatchObject({ created_by: e.userId, created_at: now.toISOString() })
  })
})

describe('each reader acts on its own stream only (D12c)', () => {
  it('the mail claim, pass end and request ignore a calendar row that is leased, failed and requested', async () => {
    await setRow(CALENDAR_STREAM, {
      lease_until: iso(LEASE_MS),
      run_id: 'cal-run',
      last_error_code: 'calendar_api_disabled',
      last_error_at: iso(0),
      sync_requested_at: iso(5000),
    })
    const calendar = await streamRow('calendar')
    expect(await claim(MAIL_STREAM, 'mail-run')).toBe(true)
    await markRequested(lease(), id, iso(1000))
    expect(await extendLease(lease(), id, MAIL_STREAM, 'mail-run')).toBe(true)
    // The calendar request is later than the pass start: only mail's own request decides `again`.
    expect(await finishPass(lease(), id, MAIL_STREAM, 'mail-run', iso(2000), true)).toMatchObject({ again: false })
    expect(await streamRow('calendar')).toEqual(calendar)
    expect(await streamRow('mail')).toMatchObject({
      run_id: null,
      sync_requested_at: iso(1000),
      last_success_at: iso(0),
    })
  })

  it('a claim on one stream takes a free lease of that stream only: the connection’s other free rows are left as they were', async () => {
    await setRow(CALENDAR_STREAM, {})
    const [mail, calendar] = [await streamRow('mail'), await streamRow('calendar')]
    expect(await claim('contacts', 'c-run')).toBe(true)
    expect(await streamRow('mail')).toEqual(mail)
    expect(await streamRow('calendar')).toEqual(calendar)
  })

  it('a pass end releases its own stream’s lease only, even when another stream’s row names the same run id', async () => {
    expect(await claim(MAIL_STREAM, 'shared-run')).toBe(true)
    expect(await claim(CALENDAR_STREAM, 'shared-run')).toBe(true)
    const calendar = await streamRow('calendar')
    await finishPass(lease(), id, MAIL_STREAM, 'shared-run', iso(-1000), false)
    expect(await streamRow('mail')).toMatchObject({ run_id: null, lease_until: null })
    expect(await streamRow('calendar')).toEqual(calendar)
    // The same goes for a write under the lease.
    expect(await writeUnderLease(lease(), 'test.write', id, MAIL_STREAM, 'shared-run', { cursor: 'x' })).toBe(false)
    expect(await extendLease(lease(), id, CALENDAR_STREAM, 'shared-run')).toBe(true)
    await releaseLease(lease(), id, MAIL_STREAM, 'shared-run', true)
    expect((await streamRow('calendar'))!.run_id).toBe('shared-run')
  })

  it('markRequested writes the mail row only', async () => {
    await setRow(CALENDAR_STREAM, {})
    const calendar = await streamRow('calendar')
    await markRequested(lease(), id, iso(1000))
    expect((await streamRow('mail'))!.sync_requested_at).toBe(iso(1000))
    expect(await streamRow('calendar')).toEqual(calendar)
  })

  it('the 15-minute due query reads mail’s row: a calendar row in any state neither makes a fresh connection due nor hides a stale one', async () => {
    // Fresh mail, calendar row as stale/expired/requested as a row can be: not due.
    await setRow(MAIL_STREAM, { last_success_at: iso(-MINUTE) })
    await setRow(CALENDAR_STREAM, {
      last_success_at: null,
      lease_until: iso(-MINUTE),
      run_id: 'x',
      sync_requested_at: iso(-MINUTE),
    })
    expect(await dueConnections(lease(), now)).toEqual([])
    // Stale mail, calendar row leased and fresh: due.
    await setRow(MAIL_STREAM, { last_success_at: iso(-20 * MINUTE) })
    await setRow(CALENDAR_STREAM, {
      last_success_at: iso(0),
      lease_until: iso(LEASE_MS),
      run_id: 'x',
      sync_requested_at: null,
    })
    expect(await dueConnections(lease(), now)).toEqual([id])
    // Mail leased: not due, whatever the calendar row says.
    await setRow(MAIL_STREAM, { lease_until: iso(LEASE_MS), run_id: 'm' })
    await setRow(CALENDAR_STREAM, { lease_until: null, run_id: null })
    expect(await dueConnections(lease(), now)).toEqual([])
  })

  it('a connection with no mail row is not due, however its other rows look', async () => {
    await e.d1!.prepare("delete from connection_sync_streams where stream = 'mail'").run()
    await setRow('contacts', { last_success_at: iso(-20 * MINUTE) })
    expect(await dueConnections(lease(), now)).toEqual([])
  })

  const dispatchDeps = (over: Partial<CalendarDispatchDeps> = {}): CalendarDispatchDeps => ({
    binding: e.binding,
    organizationId: e.organizationId,
    clock: () => now,
    newId: () => uuidv7(now),
    instances: { create: async () => undefined },
    ...over,
  })
  const mailBusy = () => ({
    lease_until: iso(LEASE_MS),
    run_id: 'mail-run',
    last_started_at: iso(-1000),
    last_error_code: 'calendar_api_disabled',
    last_error_at: iso(-1000),
    sync_requested_at: iso(-500),
  })

  it('the calendar dispatch reads the calendar row only: a mail row that is leased, just started and failed does not hold it back', async () => {
    await setRow(MAIL_STREAM, mailBusy())
    const mail = await streamRow('mail')
    expect((await dueCalendarConnections(dispatchDeps())).map((c) => c.id)).toEqual([id])
    const created: unknown[] = []
    const out = await dispatchCalendarSyncs(dispatchDeps({ instances: { create: async (o) => void created.push(o) } }))
    expect(out.started).toEqual([id])
    expect(created).toEqual([expect.objectContaining({ params: { connection_id: id, stream: 'calendar' } })])
    // It stamped its own row, created for the connection's owner, and left mail's alone.
    expect(await streamRow('calendar')).toMatchObject({ last_started_at: now.toISOString(), created_by: e.userId })
    expect(await streamRow('mail')).toEqual(mail)
  })

  it('and a calendar row that is leased or just started is not due whatever the mail row says', async () => {
    await setRow(CALENDAR_STREAM, { lease_until: iso(LEASE_MS), run_id: 'cal-run' })
    expect(await dueCalendarConnections(dispatchDeps())).toEqual([])
    await setRow(CALENDAR_STREAM, { lease_until: null, run_id: null, last_started_at: iso(-1000) })
    expect(await dueCalendarConnections(dispatchDeps())).toEqual([])
  })

  it('the calendar run’s state load reads the calendar row’s cursor, never mail’s', async () => {
    await setRow(CALENDAR_STREAM, { cursor: 's.1.1', page_token: 'cal-page', settings_digest: 'digest' })
    expect(await loadCalendarConnection(lease(), id)).toMatchObject({
      syncToken: 's.1.1',
      pageToken: 'cal-page',
      settingsDigest: 'digest',
    })
    await e.d1!.prepare("delete from connection_sync_streams where stream = 'calendar'").run()
    // Mail's row holds a cursor and a page token: with no calendar row they read as none.
    await setRow(MAIL_STREAM, { page_token: 'mail-page' })
    expect(await loadCalendarConnection(lease(), id)).toMatchObject({ syncToken: null, pageToken: null })
  })
})

describe('machinery, no event (D11, invariant 5)', () => {
  it('claim, extend, cursor write, error, finish, release, request and dispatch write `connection_sync_streams` and insert no event', async () => {
    const events = async () => (await e.rows('events')).length
    const before = await events()
    await claim(MAIL_STREAM, 'mail-run')
    await claim('contacts', 'c-run')
    await extendLease(lease(), id, 'contacts', 'c-run')
    await writeUnderLease(lease(), 'test.cursor', id, 'contacts', 'c-run', {
      cursor: 'c',
      last_error_code: 'x',
      last_error_at: iso(0),
    })
    await markRequested(lease(), id, iso(1000))
    await finishPass(lease(), id, MAIL_STREAM, 'mail-run', iso(-1000), false)
    await releaseLease(lease(), id, 'contacts', 'c-run', true)
    await dispatchCalendarSyncs({
      binding: e.binding,
      organizationId: e.organizationId,
      clock: () => now,
      newId: () => uuidv7(now),
      instances: { create: async () => undefined },
    })
    expect((await e.rows('connection_sync_streams')).length).toBeGreaterThanOrEqual(3)
    expect(await events()).toBe(before)
  })
})
