import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { UnitDriftError, uuidv7, type D1Binding } from '@vibase/storage'
import { d1Binding, type D1Like, type D1PreparedLike } from '@vibase/storage-d1'
import { createVibaseRegistry } from '../operations.js'
import type { TenantOperation } from '../registry.js'
import { createApp } from '../rest/app.js'
import { controlCredentials, openD1Engine, type Engine } from '../test/engines.js'
import { SEED_AT } from '../test/insert.js'
import { recordingObjectStore } from '../test/objects.js'
import { fakeUserAuthenticator, mintTestUserToken } from '../test/user-auth.js'
import { runNextJob } from '../jobs/job-runner.js'

// [[CHN870]] groups 2 and 3 ([[CHN857]] D18, D20, P3, P4): the request unit of `connections.purge` on a real D1. Disconnect-first, the queued record,
// the second request's answer, two racing requests and every commit guard. The authority matrix is `purge-access.test.ts` (server-d1).
let e: Engine
let app: ReturnType<typeof createApp>
const now = new Date('2026-12-04T10:00:00.000Z')
const AT = now.toISOString()
beforeAll(async () => {
  e = await openD1Engine()
})
afterAll(() => e.close())
beforeEach(async () => {
  await e.reset()
  app = buildApp(e.binding as D1Binding)
})
afterEach(() => vi.restoreAllMocks())

const buildApp = (binding: D1Binding) =>
  createApp({
    storage: () => binding,
    credentials: e.credentials,
    userAuthenticator: fakeUserAuthenticator(),
    clock: () => now,
    newId: () => uuidv7(now),
  })

const MAILBOX = 'ann@vibase.test'
const SCOPES = ['connections:read', 'connections:write']
const auth = (scopes = SCOPES) => ({
  authorization: `Bearer ${mintTestUserToken({ userId: e.userId, organizationId: e.organizationId, scopes })}`,
  'content-type': 'application/json',
})
async function purge(id: string, confirm = MAILBOX, over: { app?: ReturnType<typeof createApp> } = {}) {
  const res = await (over.app ?? app).request(`https://vibase.test/meta/v1/connections/${id}/purge`, {
    method: 'POST',
    headers: auth(),
    body: JSON.stringify({ confirm }),
  })
  return { status: res.status, body: (await res.json()) as any }
}
const get = async (path: string) => {
  const res = await app.request(`https://vibase.test/meta/v1${path}`, { headers: auth(['connections:read']) })
  return { status: res.status, body: (await res.json()) as any }
}

/** One own identity (the mailbox address), the connection rows of ONE account, and the machinery and a credential of the live one. */
async function mailbox(rows: ('live' | 'disconnected')[], address = MAILBOX) {
  const identity = await e.insert('identities', { kind: 'email', value: address, contact_id: null, own: true })
  const account = `sub-${address}`
  const ids: string[] = []
  for (const [i, state] of rows.entries()) {
    const at = `2026-11-0${i + 1}T00:00:00.000Z`
    const row = await e.insert('connections', {
      provider: 'google',
      account_id: account,
      identity_id: identity.id,
      owner_id: e.userId,
      status: 'active',
      granted_scopes: ['openid', 'email'],
      connected_at: at,
      created_at: at,
      updated_at: at,
      ...(state === 'disconnected' ? { deleted_at: SEED_AT } : {}),
    })
    ids.push(row.id)
    if (state !== 'live') continue
    await e.insert('connection_watches', {
      connection_id: row.id,
      address,
      expires_at: '2027-01-01T00:00:00.000Z',
    })
    await e.insert('connection_sync_state', { connection_id: row.id })
    await e.insert('connection_sync_cursors', { connection_id: row.id, cursor: '1' })
    await e.credentials!.insert({
      id: uuidv7(),
      connectionId: row.id,
      sealed: 'sealed',
      keyVersion: 1,
      createdBy: e.userId,
      createdAt: SEED_AT,
    })
  }
  return { ids, account, address }
}

const TABLES = [
  'connections',
  'connection_watches',
  'connection_sync_state',
  'connection_sync_cursors',
  'connection_purges',
]
const state = async () => ({
  tables: await Promise.all(TABLES.map(async (t) => [t, await e.rows(t)] as const)),
  events: await e.events(),
  credentials: await controlCredentials(e),
})
const types = async () => (await e.events()).map((v) => v.type as string)
const purges = () => e.rows('connection_purges')
const live = async () => (await e.rows('connections')).filter((r) => r.deleted_at === null)

const RECORD_KEYS = [
  'account_id',
  'connection_id',
  'counts',
  'created_at',
  'created_by',
  'finished_at',
  'id',
  'mailbox',
  'provider',
  'status',
  'updated_at',
]
const record = (id: string, account: string, over: Record<string, unknown> = {}) => ({
  provider: 'google',
  account_id: account,
  connection_id: id,
  mailbox: MAILBOX,
  status: 'queued',
  counts: null,
  created_by: e.userId,
  created_at: AT,
  updated_at: AT,
  finished_at: null,
  ...over,
})
const runner = () => runNextJob({ binding: e.binding as D1Binding, objects: recordingObjectStore() })

describe('the request unit (D20, D18)', () => {
  it('a connected row: disconnected as connections.delete does it and a queued record, in one unit; credentials gone after', async () => {
    const m = await mailbox(['live'])
    const id = m.ids[0]!
    const res = await purge(id)
    expect([res.status, Object.keys(res.body).sort()], JSON.stringify(res.body)).toEqual([202, RECORD_KEYS])
    expect(res.body).toEqual({ id: res.body.id, ...record(id, m.account) })
    expect((await get(`/connection-purges/${res.body.id}`)).body).toEqual(res.body)
    const row = (await e.rows('connections'))[0]!
    expect([row.deleted_at, row.updated_at]).toEqual([AT, AT])
    for (const table of ['connection_watches', 'connection_sync_state', 'connection_sync_cursors'])
      expect(await e.rows(table), table).toEqual([])
    const events = await e.events()
    expect(events.map((v) => [v.type, v.resource_id, v.actor_id])).toEqual([
      ['connection.deleted', id, e.userId],
      ['connection_purge.created', res.body.id, e.userId],
    ])
    expect(events[0]!.after).toBeNull()
    expect(events[1]!.before).toBeNull()
    expect(events[1]!.after).toMatchObject({ id: res.body.id, status: 'queued', mailbox: MAILBOX })
    expect(await controlCredentials(e)).toEqual([])
    // The disconnect is what lets the engine run: no live connection of the account is left.
    expect(await runner()).toEqual({ outcome: 'done', kind: 'purge', job_id: res.body.id })
  })

  it('the engine can then run: no live connection of the account is left', async () => {
    const m = await mailbox(['live'])
    const res = await purge(m.ids[0]!)
    expect(await runner()).toEqual({ outcome: 'done', kind: 'purge', job_id: res.body.id })
  })

  it('a disconnected row with no live row: the record and its event only', async () => {
    const m = await mailbox(['disconnected'])
    const before = await state()
    const res = await purge(m.ids[0]!)
    expect(res.status, JSON.stringify(res.body)).toBe(202)
    expect(res.body).toEqual({ id: res.body.id, ...record(m.ids[0]!, m.account) })
    expect(await types()).toEqual(['connection_purge.created'])
    const after = await state()
    expect(after.tables.slice(0, 4)).toEqual(before.tables.slice(0, 4))
    expect(after.credentials).toEqual(before.credentials)
  })

  it('a disconnected row while the account is connected again: the live row is disconnected too, whichever row the id names (P3)', async () => {
    const m = await mailbox(['disconnected', 'live'])
    const [old, current] = m.ids as [string, string]
    const res = await purge(old)
    expect(res.status, JSON.stringify(res.body)).toBe(202)
    expect(res.body.connection_id).toBe(old)
    expect(await live()).toEqual([])
    expect((await e.events()).map((v) => [v.type, v.resource_id])).toEqual([
      ['connection.deleted', current],
      ['connection_purge.created', res.body.id],
    ])
    expect(await controlCredentials(e)).toEqual([])
    expect(await runner()).toEqual({ outcome: 'done', kind: 'purge', job_id: res.body.id })
  })

  it('the id is accepted in upper case', async () => {
    const m = await mailbox(['live'])
    const res = await purge(m.ids[0]!.toUpperCase())
    expect([res.status, res.body.connection_id]).toEqual([202, m.ids[0]])
  })

  it.each([
    ['the record insert', 'insert on connection_purges'],
    ['the created event', "insert on events when new.type = 'connection_purge.created'"],
    ['the disconnect', 'update on connections'],
  ])('%s failing: nothing of the unit stays', async (_n, when) => {
    const m = await mailbox(['live'])
    await e
      .d1!.prepare(`create trigger purge_fault before ${when} begin select raise(abort, 'injected fault'); end`)
      .run()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const before = await state()
    try {
      expect((await purge(m.ids[0]!)).status).toBe(500)
      expect(await state()).toEqual(before)
    } finally {
      await e.d1!.prepare('drop trigger purge_fault').run()
    }
  })

  it('a missing or non-string confirm, and an unknown field, are 400 validation_error', async () => {
    const m = await mailbox(['live'])
    const before = await state()
    for (const body of [{}, { confirm: 7 }, { confirm: MAILBOX, extra: true }]) {
      const res = await app.request(`https://vibase.test/meta/v1/connections/${m.ids[0]}/purge`, {
        method: 'POST',
        headers: auth(),
        body: JSON.stringify(body),
      })
      expect([res.status, ((await res.json()) as any).error.code], JSON.stringify(body)).toEqual([
        400,
        'validation_error',
      ])
    }
    expect(await state()).toEqual(before)
  })

  it('confirm is the address of the account’s newest row (870.x), not of an older one', async () => {
    const m = await mailbox(['disconnected', 'live'])
    const renamed = await e.insert('identities', {
      kind: 'email',
      value: 'ann.new@vibase.test',
      contact_id: null,
      own: true,
    })
    await e.update('connections', m.ids[1]!, { identity_id: renamed.id })
    expect((await purge(m.ids[0]!, MAILBOX)).body.error.code).toBe('confirmation_mismatch')
    const res = await purge(m.ids[0]!, 'ann.new@vibase.test')
    expect([res.status, res.body.mailbox]).toEqual([202, 'ann.new@vibase.test'])
  })
})

describe('a second request (D18)', () => {
  it('an unfinished purge of the account, any of its rows named, is answered with that record and nothing is written', async () => {
    const m = await mailbox(['disconnected', 'live'])
    const first = await purge(m.ids[1]!)
    expect(first.status).toBe(202)
    const before = await state()
    for (const id of m.ids) {
      const again = await purge(id)
      expect([again.status, again.body]).toEqual([202, first.body])
    }
    expect(await state()).toEqual(before)
  })

  it('a running purge is answered too, with its current status', async () => {
    const m = await mailbox(['disconnected'])
    const first = await purge(m.ids[0]!)
    await e.d1!.prepare("update connection_purges set status = 'running'").run()
    const again = await purge(m.ids[0]!)
    expect(again.body).toEqual({ ...first.body, status: 'running' })
  })

  it('the confirmation is still asked of it', async () => {
    const m = await mailbox(['disconnected'])
    await purge(m.ids[0]!)
    const before = await state()
    expect((await purge(m.ids[0]!, 'wrong@vibase.test')).body.error.code).toBe('confirmation_mismatch')
    expect(await state()).toEqual(before)
  })

  it('another account’s unfinished purge does not answer for this one', async () => {
    const a = await mailbox(['disconnected'])
    const b = await mailbox(['disconnected'], 'bob@vibase.test')
    const first = await purge(a.ids[0]!)
    const second = await purge(b.ids[0]!, 'bob@vibase.test')
    expect(second.status).toBe(202)
    expect(second.body.id).not.toBe(first.body.id)
    expect(await purges()).toHaveLength(2)
  })

  it('after done, a request queues a new purge', async () => {
    const m = await mailbox(['disconnected'])
    const first = await purge(m.ids[0]!)
    expect(await runner()).toEqual({ outcome: 'done', kind: 'purge', job_id: first.body.id })
    const next = await purge(m.ids[0]!)
    expect(next.status).toBe(202)
    expect(next.body.id).not.toBe(first.body.id)
    expect(next.body.status).toBe('queued')
    expect((await purges()).map((r) => r.status)).toEqual(['done', 'queued'])
  })
})

/** A D1 whose batches that insert a purge record all wait until two of them have arrived: both requests have then read before either commits. */
function barrier(real: D1Like) {
  const sqlOf = new WeakMap<object, string>()
  let waiting: (() => void)[] = []
  let arrived = 0
  const gate: D1Like = {
    prepare(query: string) {
      const p = real.prepare(query)
      return {
        bind: (...values: unknown[]) => {
          const bound = p.bind(...values)
          sqlOf.set(bound, query)
          return bound
        },
        run: () => p.run(),
        all: () => p.all(),
        first: () => p.first(),
      } as D1PreparedLike
    },
    async batch(statements: D1PreparedLike[]) {
      if (arrived < 2 && statements.some((s) => /insert into "connection_purges"/i.test(sqlOf.get(s) ?? ''))) {
        arrived++
        if (arrived === 2) for (const go of waiting) go()
        else await new Promise<void>((go) => (waiting = [...waiting, go]))
      }
      return real.batch(statements)
    },
  } as D1Like
  return { gate, arrived: () => arrived }
}

describe('two requests racing (D18)', () => {
  it.each([
    ['a connected row', ['live'] as const, 1],
    ['a disconnected row', ['disconnected'] as const, 0],
  ])(
    '%s: one record, one created event, at most one connection.deleted, both 202 with the same id',
    async (_n, rows, deleted) => {
      const m = await mailbox([...rows])
      const b = barrier(e.d1!)
      const gated = buildApp(
        d1Binding(b.gate, { organizationId: e.organizationId, authProvider: e.authProvider, authOrgId: e.authOrgId }),
      )
      vi.spyOn(console, 'error').mockImplementation(() => {})
      const answers = await Promise.all([
        purge(m.ids[0]!, MAILBOX, { app: gated }),
        purge(m.ids[0]!, MAILBOX, { app: gated }),
      ])
      expect(b.arrived()).toBe(2)
      expect(
        answers.map((a) => a.status),
        JSON.stringify(answers),
      ).toEqual([202, 202])
      expect(answers[0]!.body.id).toBe(answers[1]!.body.id)
      expect(await purges()).toHaveLength(1)
      const seen = await types()
      expect(seen.filter((t) => t === 'connection_purge.created')).toHaveLength(1)
      expect(seen.filter((t) => t === 'connection.deleted')).toHaveLength(deleted)
    },
  )
})

describe('the commit guards (P4): drift writes nothing, and the next attempt reads again', () => {
  const registry = () => createVibaseRegistry({ credentials: e.credentials })
  const operation = async (id: string) => {
    const op = registry().get('connections.purge') as TenantOperation
    return op.prepare(
      e.env({ newId: () => uuidv7(now), now }),
      { params: { id }, query: {}, body: { confirm: MAILBOX } },
      { read: async (program) => (await e.run(program)).value },
    )
  }
  /** `drift` lands between the unit's own reads and its commit; the unit then writes nothing. */
  const drifts = async (id: string, drift: () => Promise<void>) => {
    const op = await operation(id)
    let after: Awaited<ReturnType<typeof state>> | null = null
    e.betweenPlanAndCommit(async () => {
      await drift()
      after = await state()
    })
    await expect(e.run(op)).rejects.toBeInstanceOf(UnitDriftError)
    expect(after, 'the drift ran').not.toBeNull()
    expect(await state()).toEqual(after)
  }
  const reconnect = (m: { ids: string[]; account: string }) => async () => {
    const [first] = await e.rows('connections')
    await e.insert('connections', {
      provider: 'google',
      account_id: m.account,
      identity_id: first!.identity_id,
      owner_id: e.userId,
      status: 'active',
      granted_scopes: ['openid'],
      connected_at: AT,
      created_at: AT,
    })
  }

  it('a reconnect committing between read and commit', async () => {
    const m = await mailbox(['disconnected'])
    await drifts(m.ids[0]!, reconnect(m))
    expect(await purges()).toEqual([])
  })

  it('the row being disconnected is disconnected between read and commit', async () => {
    const m = await mailbox(['live'])
    await drifts(m.ids[0]!, () => e.update('connections', m.ids[0]!, { deleted_at: AT }))
    expect(await purges()).toEqual([])
  })

  it('the row being disconnected changes between read and commit', async () => {
    const m = await mailbox(['live'])
    await drifts(m.ids[0]!, () => e.update('connections', m.ids[0]!, { updated_at: AT }))
    expect(await purges()).toEqual([])
  })

  const inserted = (m: { ids: string[]; account: string }) => async () => {
    await e.insert('connection_purges', {
      id: uuidv7(),
      provider: 'google',
      account_id: m.account,
      connection_id: m.ids[0]!,
      mailbox: MAILBOX,
      status: 'queued',
      created_by: e.userId,
    })
  }
  it.each([['live'], ['disconnected']] as const)(
    'a record inserted between read and commit (%s row): nothing else is written',
    async (row) => {
      const m = await mailbox([row])
      await drifts(m.ids[0]!, inserted(m))
      expect(await purges()).toHaveLength(1)
    },
  )

  it('a reconnect between the planning read and the unit read drifts, rather than disconnecting a row it did not plan for', async () => {
    const m = await mailbox(['disconnected'])
    const op = await operation(m.ids[0]!)
    await reconnect(m)()
    const before = await state()
    await expect(e.run(op)).rejects.toBeInstanceOf(UnitDriftError)
    expect(await state()).toEqual(before)
  })

  it('the authority is judged on the unit’s own read: a mailbox that moved to another owner in between is refused', async () => {
    const m = await mailbox(['live'])
    const op = await operation(m.ids[0]!)
    await e.d1!.prepare('update connections set owner_id = ?').bind(e.user2Id).run()
    const before = await state()
    await expect(e.run(op)).rejects.toMatchObject({ status: 403, code: 'not_connection_owner' })
    expect(await state()).toEqual(before)
  })

  it('through the app, the next attempt reads again: a reconnected row is disconnected and the purge queued', async () => {
    const m = await mailbox(['disconnected'])
    // The first hook lands after the planning read, the second after the unit's own reads.
    e.betweenPlanAndCommit(async () => e.betweenPlanAndCommit(reconnect(m)))
    const res = await purge(m.ids[0]!)
    expect(res.status, JSON.stringify(res.body)).toBe(202)
    expect(await live()).toEqual([])
    expect(await types()).toEqual(['connection.deleted', 'connection_purge.created'])
  })

  it('through the app, a record inserted in between answers with that record', async () => {
    const m = await mailbox(['live'])
    e.betweenPlanAndCommit(async () => e.betweenPlanAndCommit(inserted(m)))
    const res = await purge(m.ids[0]!)
    expect([res.status, res.body.id]).toEqual([202, (await purges())[0]!.id])
    expect(await purges()).toHaveLength(1)
    expect(await live()).toHaveLength(1)
    expect(await types()).toEqual([])
  })
})

describe('the scope (the registry’s check)', () => {
  it('a person without connections:write is refused by scope, before the id is looked at', async () => {
    const m = await mailbox(['live'])
    const before = await state()
    for (const id of [m.ids[0]!, uuidv7()]) {
      const res = await app.request(`https://vibase.test/meta/v1/connections/${id}/purge`, {
        method: 'POST',
        headers: auth(['connections:read']),
        body: JSON.stringify({ confirm: MAILBOX }),
      })
      expect([res.status, ((await res.json()) as any).error.code]).toEqual([403, 'insufficient_scope'])
    }
    expect(await state()).toEqual(before)
  })
})
