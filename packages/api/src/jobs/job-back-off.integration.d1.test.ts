import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { D1Binding } from '@vibase/storage'
import { d1Binding, type D1Like, type D1PreparedLike } from '@vibase/storage-d1'
import { LINK, openD1Engine, type Engine } from '../test/engines.js'
import { erasureRecord, queueErasureRow } from '../test/job-kit.js'
import { CONN1, OTHER, SEEDED_AT, all, dump } from '../test/purge-kit.js'
import { purgeWorld, type PurgeWorld } from '../test/job-workflow-kit.js'
import { JOB_LEASE_MS } from './job-runner.js'

// [[CORE929]] ([[CORE919]] D10, D9's `lapsed`, D17; supersedes 900.17): a failing job backs off, younger jobs of either kind pass it, and a run that died
// without recording anything is noticed as `lapsed` by the claim. Groups: 2 the arithmetic and the reset, 3 passing (a matrix of kinds), 4 `lapsed`.
// Ported by [[CORE942]] onto `dispatchJob` (the claim, which starts an instance and holds its lease) and the Workflow step.
type Call = 'rows' | 'objects'
type Kind = 'purge' | 'erasure'
const engine = vi.hoisted(() => ({
  calls: [] as { job: 'purge' | 'erasure'; phase: Call }[],
  before: null as null | ((job: 'purge' | 'erasure', phase: Call) => void | Promise<void>),
}))
const wrap = vi.hoisted(
  () =>
    (job: 'purge' | 'erasure', phase: Call, f: (...args: any[]) => Promise<unknown>) =>
    async (...args: any[]) => {
      engine.calls.push({ job, phase })
      await engine.before?.(job, phase)
      return f(...args)
    },
)
vi.mock('../connections/purge-engine.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../connections/purge-engine.js')>()
  return {
    ...real,
    runPurge: wrap('purge', 'rows', real.runPurge as never),
    runPurgeObjects: wrap('purge', 'objects', real.runPurgeObjects as never),
  }
})
vi.mock('../erasures/engine.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../erasures/engine.js')>()
  return {
    ...real,
    runErasure: wrap('erasure', 'rows', real.runErasure as never),
    runErasureObjects: wrap('erasure', 'objects', real.runErasureObjects as never),
  }
})

let e: Engine
let w: PurgeWorld
let purgeUsed: boolean
beforeAll(async () => {
  e = await openD1Engine()
})
afterAll(() => e.close())
beforeEach(async () => {
  engine.calls = []
  engine.before = null
  w = await purgeWorld(e)
  purgeUsed = false
})

const OLDER = '2026-10-20T00:00:00.000Z'
const NEWER = '2026-10-25T00:00:00.000Z'
const MIN = 60_000
const iso = (ms: number) => new Date(ms).toISOString()
const TABLE = { purge: 'connection_purges', erasure: 'erasures' } as const
const named = (kind: Kind, id: string) => ({ kind, job_id: id })

/** A queued job of `kind`: the world's purge first, then a second purge of the other mailbox. */
async function job(kind: Kind, createdAt: string): Promise<string> {
  const stamp = { created_at: createdAt, updated_at: createdAt }
  if (kind === 'erasure') return queueErasureRow(e, stamp)
  if (!purgeUsed) {
    purgeUsed = true
    await e
      .d1!.prepare('update connection_purges set created_at = ?, updated_at = ? where id = ?')
      .bind(createdAt, createdAt, w.purgeId)
      .run()
    return w.purgeId
  }
  await e.update('connections', OTHER, { deleted_at: SEEDED_AT })
  const [other] = await all(e, 'select account_id from connections where id = ?', OTHER)
  return w.kit.queue({ account_id: other!.account_id, connection_id: OTHER, ...stamp })
}
/** Gives the lease of a claimed job up, as an instance that ended would, so the next dispatch claims afresh. */
const release = (kind: Kind, id: string) =>
  e.d1!.prepare(`update ${TABLE[kind]} set lease_token = null, lease_until = null where id = ?`).bind(id).run()
const started = (kind: Kind, id: string) => ({ outcome: 'started', ...named(kind, id) })
const raw = async (kind: Kind, id: string) => (await all(e, `select * from ${TABLE[kind]} where id = ?`, id))[0]!
const set = (kind: Kind, id: string, columns: Record<string, string | number | null>) =>
  e
    .d1!.prepare(
      `update ${TABLE[kind]} set ${Object.keys(columns)
        .map((c) => `${c} = ?`)
        .join(', ')} where id = ?`,
    )
    .bind(...Object.values(columns), id)
    .run()
const backoff = (kind: Kind, id: string, failures: number, retryAt: string | null) =>
  set(kind, id, { failures, retry_at: retryAt })
const jobs = async () => ({
  connection_purges: await all(e, 'select * from connection_purges order by id'),
  erasures: await all(e, 'select * from erasures order by id'),
})
/** A world with no purge: the erasures alone are the queue. */
const noPurge = () => e.d1!.prepare('delete from connection_purges').run()
const everything = async () => ({ ...(await dump(e)), ...(await jobs()), events: await e.events() })
const throwIn = (kind: Kind, phase: Call) => {
  engine.before = (job, at) => {
    if (job === kind && at === phase) throw new Error('boom')
  }
}

describe('the back-off arithmetic, both kinds', () => {
  const DELAYS = [1, 2, 4, 8, 16, 32, 60, 60]
  describe.each([['purge'], ['erasure']] as const)('%s', (kind) => {
    it.each([
      ['released', 'rows'],
      ['kept', 'objects'],
    ] as const)(
      'lease %s: 1, 2, 4, 8, 16, 32, 60, 60 min from the base, no event, updated_at unmoved',
      async (lease, phase) => {
        const id = await job(kind, OLDER)
        if (kind === 'purge') await e.update('connection_purges', id, { status: 'running' })
        throwIn(kind, phase)
        const atStart = await raw(kind, id)
        // The job's own events: a purge's chunks emit those of the rows they remove, which are not the record's.
        const own = async () =>
          (await e.events()).filter((ev) => ev.resource_type === (kind === 'purge' ? 'connection_purge' : 'erasure'))
        let events: Awaited<ReturnType<typeof own>> = []
        for (let i = 1; i <= DELAYS.length; i++) {
          expect(await w.run(), `failure ${i}`).toEqual({ outcome: 'failed', ...named(kind, id), code: 'internal' })
          const row = await raw(kind, id)
          const base = lease === 'kept' ? w.now + JOB_LEASE_MS : w.now
          expect(row, `failure ${i}`).toMatchObject({
            failures: i,
            retry_at: iso(base + DELAYS[i - 1]! * MIN),
            last_error_code: 'internal',
            last_error_at: iso(w.now),
            updated_at: atStart.updated_at,
            lease_token: null,
            lease_until: lease === 'kept' ? iso(w.now + JOB_LEASE_MS) : null,
          })
          // The first run's engine calls may write the record's own events (a purge's progress); the failures after it write none.
          if (i === 1) events = await own()
          // Eligible again exactly at retry_at.
          w.now = Date.parse(row.retry_at as string)
        }
        expect(await own()).toEqual(events)
      },
    )

    it('a later run that completes the job leaves failures 0 and retry_at null', async () => {
      const id = await job(kind, OLDER)
      await backoff(kind, id, 3, iso(w.now - MIN))
      expect(await w.run()).toEqual({ outcome: 'done', ...named(kind, id) })
      expect(await raw(kind, id)).toMatchObject({ failures: 0, retry_at: null })
    })
  })

  it('a run that made progress and then fails counts one failure, not the old count plus one (the reset reaches the renewal)', async () => {
    const id = await job('purge', OLDER)
    await e.update('connection_purges', id, { status: 'running' })
    await backoff('purge', id, 4, iso(w.now - MIN))
    throwIn('purge', 'objects')
    expect(await w.run()).toEqual({ outcome: 'failed', ...named('purge', id), code: 'internal' })
    expect(await raw('purge', id)).toMatchObject({ failures: 1, retry_at: iso(w.now + JOB_LEASE_MS + MIN) })
  })

  it('a step that made progress and ends with work left keeps the lease, with failures 0 and retry_at null', async () => {
    const id = await job('purge', OLDER)
    await backoff('purge', id, 3, iso(w.now - MIN))
    let calls = 0
    engine.before = (job, phase) => {
      // The time budget is spent after the first rows call, which a chunk of one row leaves with rows to go.
      if (job === 'purge' && phase === 'rows' && ++calls === 1) w.advance(21_000)
    }
    expect(await w.dispatch()).toMatchObject(started('purge', id))
    expect(await w.step({ chunkSize: 1 })).toMatchObject({ outcome: 'more' })
    expect(await raw('purge', id)).toMatchObject({
      failures: 0,
      retry_at: null,
      lease_token: w.params().token,
      lease_until: iso(w.now + JOB_LEASE_MS),
    })
  })

  it('a failure with no progress at all keeps counting up from the stored count', async () => {
    const id = await job('erasure', OLDER)
    await backoff('erasure', id, 2, iso(w.now - MIN))
    throwIn('erasure', 'rows')
    await w.run()
    expect(await raw('erasure', id)).toMatchObject({ failures: 3, retry_at: iso(w.now + 4 * MIN) })
  })
})

describe('younger jobs pass a job in back-off, of either kind (D10, supersedes 900.17)', () => {
  const PAIRS: [Kind, Kind][] = [
    ['purge', 'purge'],
    ['purge', 'erasure'],
    ['erasure', 'purge'],
    ['erasure', 'erasure'],
  ]
  describe.each(PAIRS)('older %s, younger %s', (older, younger) => {
    let o: string
    let y: string
    let retryAt: string
    beforeEach(async () => {
      if (older === 'erasure' && younger === 'erasure') await noPurge()
      o = await job(older, OLDER)
      y = await job(younger, NEWER)
      retryAt = iso(w.now + 5 * MIN)
      await backoff(older, o, 1, retryAt)
    })

    it('the younger runs while the older waits, and the older is taken first again once retry_at has passed', async () => {
      expect(await w.dispatch()).toMatchObject(started(younger, y))
      expect((await raw(older, o)).retry_at).toBe(retryAt)
      await release(younger, y)
      w.now = Date.parse(retryAt) - 1
      expect(await w.dispatch()).toMatchObject(started(younger, y))
      await release(younger, y)
      // Exactly at retry_at the older job is eligible: null or past.
      w.now = Date.parse(retryAt)
      expect(await w.dispatch()).toMatchObject(started(older, o))
    })

    it('nothing is claimed while any lease is live, a kept one included', async () => {
      await set(younger, y, { lease_until: iso(w.now + MIN), lease_token: null })
      const was = await everything()
      expect(await w.run()).toEqual({ outcome: 'held' })
      expect(await everything()).toEqual(was)
    })

    it('every unfinished job in back-off: nothing is written and the answer says so', async () => {
      await backoff(younger, y, 2, iso(w.now + 9 * MIN))
      const was = await everything()
      expect(await w.run()).toEqual({ outcome: 'backoff' })
      expect(await everything()).toEqual(was)
      expect(engine.calls).toEqual([])
    })
  })

  it('a null retry_at is eligible, and so is a past one: an erasure carrying only an error code is still first', async () => {
    const o = await job('erasure', OLDER)
    await set('erasure', o, { last_error_code: 'internal', last_error_at: OLDER })
    const y = await job('purge', NEWER)
    expect(await w.dispatch()).toMatchObject(started('erasure', o))
    await release('erasure', o)
    await backoff('erasure', o, 1, iso(w.now - 1))
    expect(await w.dispatch()).toMatchObject(started('erasure', o))
    expect((await raw('purge', y)).status).toBe('queued')
  })

  it('without definitions the oldest eligible erasure still blocks the younger purge (900.4), and an erasure in back-off does not', async () => {
    const o = await job('erasure', OLDER)
    await job('purge', NEWER)
    expect(await w.run({ definitions: undefined })).toEqual({ outcome: 'no_definitions', ...named('erasure', o) })
    await backoff('erasure', o, 1, iso(w.now + 5 * MIN))
    expect(await w.dispatch({ definitions: undefined })).toMatchObject({ outcome: 'started', kind: 'purge' })
  })

  it('a younger erasure waits behind nothing: a purge that keeps failing backs off and the erasure runs to done', async () => {
    const y = await job('erasure', NEWER)
    await e.update('connections', CONN1, { deleted_at: null })
    expect(await w.run()).toEqual({ outcome: 'failed', ...named('purge', w.purgeId), code: 'connection_live' })
    expect(await w.run()).toEqual({ outcome: 'done', ...named('erasure', y) })
    expect((await erasureRecord(e, y)).status).toBe('done')
    expect(await w.run()).toEqual({ outcome: 'backoff' })
    w.advance(2 * MIN)
    expect(await w.run()).toEqual({ outcome: 'failed', ...named('purge', w.purgeId), code: 'connection_live' })
    expect(await raw('purge', w.purgeId)).toMatchObject({ failures: 2 })
  })
})

/** A D1 that runs `act` before the nth batch with a statement matching, as the queue suite's. */
function changeBefore(real: D1Like, match: RegExp, nth: number, act: () => Promise<unknown>): D1Binding {
  const sqlOf = new WeakMap<object, { sql: string; real: D1PreparedLike }>()
  const wrapped = (sql: string, inner: D1PreparedLike): D1PreparedLike => {
    const out = {
      bind: (...values: unknown[]) => wrapped(sql, inner.bind(...values)),
      run: () => inner.run(),
      all: () => inner.all(),
      first: () => inner.first(),
    } as D1PreparedLike
    sqlOf.set(out, { sql, real: inner })
    return out
  }
  let seen = 0
  const d1: D1Like = {
    prepare: (query: string) => wrapped(query, real.prepare(query)),
    async batch(statements: D1PreparedLike[]) {
      if (statements.some((s) => match.test(sqlOf.get(s)?.sql ?? '')) && ++seen === nth) await act()
      return real.batch(statements.map((s) => sqlOf.get(s)?.real ?? s))
    },
  }
  return d1Binding(d1, {
    organizationId: e.organizationId,
    authProvider: LINK.authProvider,
    authOrgId: LINK.authOrgId,
  }) as D1Binding
}
const JOB_WRITE = /^\s*update "(connection_purges|erasures)"/i

describe('a lease that lapsed unreleased is a failure with the code lapsed (929.3, 929.4)', () => {
  const dead = (until: number) => ({ lease_token: 'dead run', lease_until: iso(until) })

  it('records one lapsed failure, then the claim takes the next eligible job', async () => {
    await noPurge()
    const a = await job('erasure', OLDER)
    const b = await job('erasure', NEWER)
    await set('erasure', a, dead(w.now - 1000))
    expect(await w.dispatch()).toMatchObject(started('erasure', b))
    expect(await raw('erasure', a)).toMatchObject({
      failures: 1,
      last_error_code: 'lapsed',
      last_error_at: iso(w.now),
      retry_at: iso(w.now - 1000 + MIN),
      lease_token: null,
      lease_until: null,
      updated_at: OLDER,
    })
    expect((await e.events()).filter((ev) => ev.resource_type === 'erasure')).toEqual([])
  })

  it('takes the lapsed job itself when its back-off from lease_until is already over', async () => {
    const a = await job('purge', OLDER)
    await e.update('connection_purges', a, { status: 'running', ...dead(w.now - 2 * MIN) })
    const b = await job('erasure', NEWER)
    expect(await w.dispatch()).toMatchObject(started('purge', a))
    expect(await raw('purge', a)).toMatchObject({ failures: 1, last_error_code: 'lapsed', retry_at: iso(w.now - MIN) })
    expect((await raw('erasure', b)).failures).toBe(0)
  })

  it('counts on from earlier failures: the second lapse of a job backs off 2 min', async () => {
    await noPurge()
    const a = await job('erasure', OLDER)
    await set('erasure', a, { ...dead(w.now - 1000), failures: 1, retry_at: iso(w.now - MIN) })
    await job('erasure', NEWER)
    await w.dispatch()
    expect(await raw('erasure', a)).toMatchObject({ failures: 2, retry_at: iso(w.now - 1000 + 2 * MIN) })
  })

  it('every other job in back-off: the lapsed record is the only write and the answer says so', async () => {
    await noPurge()
    const a = await job('erasure', OLDER)
    await set('erasure', a, dead(w.now - 1000))
    expect(await w.run()).toEqual({ outcome: 'backoff' })
    expect(await raw('erasure', a)).toMatchObject({ failures: 1, last_error_code: 'lapsed', lease_token: null })
    expect(engine.calls).toEqual([])
  })

  it('a failure recorded with a kept lease is not counted again when that lease lapses', async () => {
    await noPurge()
    const a = await job('erasure', OLDER)
    throwIn('erasure', 'objects')
    expect(await w.run()).toMatchObject({ outcome: 'failed', code: 'internal' })
    const recorded = await raw('erasure', a)
    expect(recorded).toMatchObject({ failures: 1, lease_token: null })
    engine.before = null
    w.now = Date.parse(recorded.lease_until as string) + 1
    // Past the kept lease and not yet past its retry_at: nothing to run, nothing counted.
    expect(await w.run()).toEqual({ outcome: 'backoff' })
    expect(await raw('erasure', a)).toMatchObject({
      failures: 1,
      last_error_code: 'internal',
      retry_at: recorded.retry_at,
    })
  })

  it('a released lease and a live lease are not lapsed', async () => {
    await noPurge()
    const a = await job('erasure', OLDER)
    await set('erasure', a, { lease_token: null, lease_until: null, last_error_code: 'internal' })
    expect(await w.dispatch()).toMatchObject(started('erasure', a))
    expect(await raw('erasure', a)).toMatchObject({ failures: 0, last_error_code: 'internal' })
    await set('erasure', a, dead(w.now + MIN))
    const was = await everything()
    expect(await w.run()).toEqual({ outcome: 'held' })
    expect(await everything()).toEqual(was)
  })

  describe('each guard of the claim: a write between its read and its commit leaves nothing written', () => {
    let a: string
    let b: string
    const setup = async (lapsed: boolean) => {
      await noPurge()
      a = await job('erasure', OLDER)
      b = await job('erasure', NEWER)
      if (lapsed) await set('erasure', a, { ...dead(w.now - 1000), failures: 1, retry_at: iso(w.now - MIN) })
    }
    const cases: [string, boolean, () => Promise<unknown>][] = [
      ['the lapsed job’s token changed', true, () => set('erasure', a, { lease_token: 'someone' })],
      ['the lapsed job’s failures changed', true, () => set('erasure', a, { failures: 2 })],
      ['the lapsed job’s retry_at changed', true, () => set('erasure', a, { retry_at: iso(w.now - 2 * MIN) })],
      ['the lapsed job’s lease time changed', true, () => set('erasure', a, { lease_until: iso(w.now - 5000) })],
      [
        'the claimed job’s retry_at went from null to a time',
        false,
        () => set('erasure', a, { retry_at: iso(w.now + MIN) }),
      ],
      ['the claimed job’s failures changed', false, () => set('erasure', a, { failures: 1 })],
      ['the claimed job’s lease token changed', false, () => set('erasure', a, { lease_token: 'x' })],
    ]
    it.each(cases)('%s', async (_name, lapsed, change) => {
      await setup(lapsed)
      let left!: Awaited<ReturnType<typeof everything>>
      const binding = changeBefore(e.d1!, JOB_WRITE, 1, async () => {
        await change()
        left = await everything()
      })
      expect(await w.dispatch({ binding })).toEqual({ outcome: 'held' })
      expect(await everything()).toEqual(left)
      expect(engine.calls).toEqual([])
      void b
    })

    it('the claimed job’s retry_at went from a past time to a later one', async () => {
      await setup(false)
      await backoff('erasure', a, 1, iso(w.now - MIN))
      let left!: Awaited<ReturnType<typeof everything>>
      const binding = changeBefore(e.d1!, JOB_WRITE, 1, async () => {
        await backoff('erasure', a, 1, iso(w.now + MIN))
        left = await everything()
      })
      expect(await w.dispatch({ binding })).toEqual({ outcome: 'held' })
      expect(await everything()).toEqual(left)
    })
  })
})
