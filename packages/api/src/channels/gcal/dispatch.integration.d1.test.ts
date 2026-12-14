import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { uuidv7 } from '@vibase/storage'
import { CALENDAR_EVENTS_READONLY, GMAIL_READONLY } from '../../connections/google.js'
import { openD1Engine, type Engine } from '../../test/engines.js'
import { seedGmailConnection } from '../../test/gmail-sync.js'
import { TickBudget } from '../../webhooks/budget.js'
import { dispatchCalendarSyncs, dueCalendarConnections, type CalendarDispatchDeps } from './dispatch.js'

// [[CHN986]] ([[CHN983]] D11, D15; 986.2, 986.3): which connections are due for a calendar run, and what dispatching one writes and creates.
const KEY = new Uint8Array(32).fill(3)
const NOW = new Date('2026-12-11T10:00:00.000Z')
const SECOND = 1000
const MINUTE = 60 * SECOND
const SCOPES = ['openid', 'email', GMAIL_READONLY, CALENDAR_EVENTS_READONLY]

let e: Engine
beforeAll(async () => {
  e = await openD1Engine()
})
afterAll(() => e.close())

let id: string
let created: Array<{ id: string; params: unknown }>
let lines: string[]
let broken: Set<string>
beforeEach(async () => {
  await e.reset()
  created = []
  lines = []
  broken = new Set()
  id = await connection('owner@vibase.test')
})

async function connection(mailbox: string): Promise<string> {
  const made = await seedGmailConnection(e, { key: KEY, refreshToken: `rt-${mailbox}`, mailbox })
  await e.update('connections', made, { granted_scopes: SCOPES, connected_at: ago(60 * MINUTE) })
  return made
}
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString()
const stateRow = (patch: Record<string, unknown>, connectionId = id) =>
  e.insert('connection_sync_streams', {
    connection_id: connectionId,
    stream: 'calendar',
    created_by: e.userId,
    created_at: ago(120 * MINUTE),
    ...patch,
  })
const deps = (over: Partial<CalendarDispatchDeps> = {}): CalendarDispatchDeps => ({
  binding: e.binding,
  organizationId: e.organizationId,
  clock: () => NOW,
  newId: () => uuidv7(NOW),
  instances: {
    create: async (o) => {
      if (broken.has(o.params.connection_id)) throw new TypeError(`secret text about ${o.params.connection_id}`)
      created.push(o)
    },
  },
  log: (line) => void lines.push(line),
  ...over,
})
const due = async () => (await dueCalendarConnections(deps())).map((c) => c.id)
const states = async () => (await e.rows('connection_sync_streams')).filter((r) => r.stream === 'calendar')

describe('which connections are due (D11, D15)', () => {
  it('a connection with no calendar stream row is due', async () => {
    expect(await states()).toEqual([])
    expect(await due()).toEqual([id])
  })

  it.each<[string, Record<string, unknown>]>([
    ['without the calendar scope', { granted_scopes: ['openid', 'email', GMAIL_READONLY] }],
    ['reauth_required', { status: 'reauth_required' }],
    ['suspended', { status: 'suspended' }],
    ['disconnected', { deleted_at: ago(MINUTE) }],
  ])('a connection that is %s is not due', async (_name, patch) => {
    await e.update('connections', id, patch)
    expect(await due()).toEqual([])
  })

  it('a connection of another provider is not due', async () => {
    await e.d1!.prepare("insert into connection_providers (provider) values ('microsoft')").run()
    await e.d1!.prepare("update connections set provider = 'microsoft' where id = ?").bind(id).run()
    try {
      expect(await due()).toEqual([])
    } finally {
      await e.d1!.prepare("update connections set provider = 'google' where id = ?").bind(id).run()
      await e.d1!.prepare("delete from connection_providers where provider = 'microsoft'").run()
    }
  })

  it.each<[string, Record<string, unknown>, boolean]>([
    ['a live lease', { lease_until: new Date(NOW.getTime() + MINUTE).toISOString(), run_id: 'r' }, false],
    ['an expired lease', { lease_until: ago(SECOND), run_id: 'r' }, true],
    ['a run started 30 seconds ago', { last_started_at: ago(30 * SECOND) }, false],
    ['a run started 54 seconds ago', { last_started_at: ago(54 * SECOND) }, false],
    ['a run started 55 seconds ago', { last_started_at: ago(55 * SECOND) }, true],
    ['a run started 60 seconds ago', { last_started_at: ago(60 * SECOND) }, true],
    ['a row that never started', {}, true],
    [
      'calendar_api_disabled 59 minutes ago',
      { last_started_at: ago(59 * MINUTE), last_error_code: 'calendar_api_disabled', last_error_at: ago(59 * MINUTE) },
      false,
    ],
    [
      'calendar_api_disabled 61 minutes ago',
      { last_started_at: ago(61 * MINUTE), last_error_code: 'calendar_api_disabled', last_error_at: ago(61 * MINUTE) },
      true,
    ],
    [
      'calendar_rate_limited a minute ago',
      { last_started_at: ago(MINUTE), last_error_code: 'calendar_rate_limited', last_error_at: ago(MINUTE) },
      true,
    ],
  ])('%s', async (_name, patch, expected) => {
    await stateRow(patch)
    expect(await due()).toEqual(expected ? [id] : [])
  })

  it('calendar_scope_missing parks the connection while it has not reconnected since', async () => {
    await stateRow({
      last_started_at: ago(30 * MINUTE),
      last_error_code: 'calendar_scope_missing',
      last_error_at: ago(30 * MINUTE),
    })
    expect(await due()).toEqual([])
    // Connected in the same instant as the error is still before it.
    await e.update('connections', id, { connected_at: ago(30 * MINUTE) })
    expect(await due()).toEqual([])
  })

  it('a reconnect lifts the parking, though the code is still set', async () => {
    await stateRow({
      last_started_at: ago(30 * MINUTE),
      last_error_code: 'calendar_scope_missing',
      last_error_at: ago(30 * MINUTE),
    })
    await e.update('connections', id, { connected_at: ago(10 * MINUTE) })
    expect(await due()).toEqual([id])
    expect((await states())[0]).toMatchObject({ last_error_code: 'calendar_scope_missing' })
  })

  it('lists those never started first, then the longest waiting', async () => {
    const second = await connection('second@vibase.test')
    const third = await connection('third@vibase.test')
    await stateRow({ last_started_at: ago(2 * MINUTE) })
    await stateRow({ last_started_at: ago(9 * MINUTE) }, second)
    expect(await due()).toEqual([third, second, id])
  })
})

describe('dispatch (D11, 986.3)', () => {
  it('stamps last_started_at in a new row owned by the connection owner, then creates one calendar instance', async () => {
    const before = await e.rows('events')
    expect(await dispatchCalendarSyncs(deps())).toEqual({ started: [id], failed: 0 })
    expect(created).toEqual([
      {
        id: expect.stringMatching(new RegExp(`^calendar-sync-${id}-[0-9a-f-]{36}$`)),
        params: { connection_id: id, stream: 'calendar' },
      },
    ])
    expect(await states()).toEqual([
      expect.objectContaining({
        connection_id: id,
        created_by: e.userId,
        last_started_at: NOW.toISOString(),
        lease_until: null,
        run_id: null,
      }),
    ])
    // Machinery: no event.
    expect(await e.rows('events')).toEqual(before)
  })

  it('moves only last_started_at on a row that exists', async () => {
    await stateRow({
      cursor: 's.1.1',
      last_started_at: ago(5 * MINUTE),
      last_success_at: ago(5 * MINUTE),
      last_error_code: 'calendar_rate_limited',
      last_error_at: ago(5 * MINUTE),
    })
    const [was] = await states()
    await dispatchCalendarSyncs(deps())
    expect(await states()).toEqual([{ ...was, last_started_at: NOW.toISOString() }])
  })

  it('has stamped the row by the time the instance is created, so a second dispatch within 55 s does nothing', async () => {
    let seen: unknown
    await dispatchCalendarSyncs(
      deps({
        instances: {
          create: async () => {
            seen = (await states())[0]?.last_started_at
          },
        },
      }),
    )
    expect(seen).toBe(NOW.toISOString())
    expect(await dispatchCalendarSyncs(deps({ clock: () => new Date(NOW.getTime() + 54 * SECOND) }))).toEqual({
      started: [],
      failed: 0,
    })
    expect(created).toEqual([])
  })

  it('a create that throws is logged by kind, and the next connection is still dispatched', async () => {
    const second = await connection('second@vibase.test')
    broken.add(id)
    expect(await dispatchCalendarSyncs(deps())).toEqual({ started: [second], failed: 1 })
    expect(lines).toEqual([`calendar run for ${id} not started: TypeError`])
    expect(created).toHaveLength(1)
    // The stamp stays: the failed one is retried by a later tick, not by the next one.
    expect(await due()).toEqual([])
  })

  it('stops when the budget cannot hold another stamp and create', async () => {
    await connection('second@vibase.test')
    await connection('third@vibase.test')
    const budget = new TickBudget(3)
    const out = await dispatchCalendarSyncs(
      deps({
        budget,
        instances: {
          create: async (o) => {
            budget.spend(1)
            created.push(o)
          },
        },
      }),
    )
    // The caller counts the creates; the stage asks before each connection for the stamp and the create.
    expect(out.started.length).toBeLessThan(3)
    expect(out.started.length).toBeGreaterThan(0)
    expect(await states()).toHaveLength(out.started.length)
  })

  it('asks nothing when the budget cannot hold the read, a stamp and a create', async () => {
    expect(await dispatchCalendarSyncs(deps({ budget: new TickBudget(2) }))).toEqual({ started: [], failed: 0 })
    expect(await states()).toEqual([])
  })

  it('asks whether it can run only when something is due, and writes nothing when it cannot', async () => {
    let asked = 0
    const ready = async () => {
      asked++
      return false
    }
    expect(await dispatchCalendarSyncs(deps({ ready }))).toEqual({ started: [], failed: 0 })
    expect(asked).toBe(1)
    expect(await states()).toEqual([])
    await e.update('connections', id, { status: 'suspended' })
    await dispatchCalendarSyncs(deps({ ready }))
    expect(asked).toBe(1)
  })
})
