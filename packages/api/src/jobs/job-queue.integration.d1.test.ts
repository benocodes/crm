import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { D1Binding } from '@vibase/storage'
import { d1Binding, type D1Like, type D1PreparedLike } from '@vibase/storage-d1'
import { LINK, openD1Engine, type Engine } from '../test/engines.js'
import { erasureRecord, queueErasureRow } from '../test/job-kit.js'
import { CONN1, OTHER, SEEDED_AT, all, dump } from '../test/purge-kit.js'
import { purgeWorld, type PurgeWorld } from '../test/job-workflow-kit.js'
import { JOB_LEASE_MS } from './job-runner.js'

// [[CORE900]] group 1 ([[CORE875]] D24): purges and erasures are one queue. The oldest unfinished job of either kind is claimed (`created_at`, then
// `id`), nothing is claimed while a job of either kind holds a live lease, and a run whose lease was replaced writes nothing more. Ported by [[CORE942]]
// onto `dispatchJob` (the claim, which starts an instance) and the Workflow step.
type Call = 'rows' | 'objects'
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
beforeAll(async () => {
  e = await openD1Engine()
})
afterAll(() => e.close())
beforeEach(async () => {
  engine.calls = []
  engine.before = null
  w = await purgeWorld(e)
})

const OLDER = '2026-10-20T00:00:00.000Z'
const NEWER = '2026-10-25T00:00:00.000Z'
const iso = (ms: number) => new Date(ms).toISOString()
const live = () => ({ lease_token: 'another run', lease_until: iso(w.now + 60_000) })
const jobs = async () => ({
  connection_purges: await all(e, 'select * from connection_purges order by id'),
  erasures: await all(e, 'select * from erasures order by id'),
})
const purge = (id = w.purgeId) => ({ kind: 'purge' as const, job_id: id })
const erasure = (id: string) => ({ kind: 'erasure' as const, job_id: id })
const lease = (table: 'connection_purges' | 'erasures', id: string, token: string | null, until: string | null) =>
  e.d1!.prepare(`update ${table} set lease_token = ?, lease_until = ? where id = ?`).bind(token, until, id).run()

/** A second purge, of the other account's mailbox. */
const queueOtherPurge = async (over: Record<string, unknown> = {}) => {
  await e.update('connections', OTHER, { deleted_at: SEEDED_AT })
  const [other] = await all(e, 'select account_id from connections where id = ?', OTHER)
  return w.kit.queue({ account_id: other!.account_id, connection_id: OTHER, ...over })
}

/** A D1 that records nothing and runs `act` before the nth batch with a statement matching. */
function before(real: D1Like, match: RegExp, nth: number, act: () => Promise<unknown>): D1Binding {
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
/** The batch that writes a job: the claim's commit is the first. */
const JOB_WRITE = /^\s*update "(connection_purges|erasures)"/i

describe('one queue, oldest first (D24)', () => {
  it('takes an erasure older than the purge, and leaves the purge untouched until it is done', async () => {
    const id = await queueErasureRow(e, { created_at: OLDER, updated_at: OLDER })
    const untouched = await w.record()
    expect(await w.run()).toEqual({ outcome: 'done', ...erasure(id) })
    expect(await w.record()).toEqual(untouched)
    expect((await erasureRecord(e, id)).status).toBe('done')
    expect(engine.calls.every((c) => c.job === 'erasure')).toBe(true)
    expect(await w.run()).toEqual({ outcome: 'done', ...purge() })
  })

  it('takes a purge older than the erasure, and then the erasure', async () => {
    const id = await queueErasureRow(e, { created_at: NEWER, updated_at: NEWER })
    const untouched = await erasureRecord(e, id)
    expect(await w.run()).toEqual({ outcome: 'done', ...purge() })
    expect(await erasureRecord(e, id)).toEqual(untouched)
    expect(await w.run()).toEqual({ outcome: 'done', ...erasure(id) })
    expect(await w.run()).toEqual({ outcome: 'idle' })
  })

  it.each([
    ['erasure', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002'],
    ['purge', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000001'],
  ])('with equal created_at the lower id wins across the tables: the %s', async (winner, erasureId, purgeId) => {
    await e.d1!.prepare('delete from connection_purges').run()
    await w.kit.queue({ id: purgeId, created_at: OLDER, updated_at: OLDER })
    await queueErasureRow(e, { id: erasureId, created_at: OLDER, updated_at: OLDER })
    expect(await w.dispatch()).toMatchObject({
      outcome: 'started',
      ...(winner === 'erasure' ? erasure(erasureId) : purge(purgeId)),
    })
  })

  // [[CORE929]] D10 flips 900.17's two blocking cases: a job in back-off no longer holds the younger ones back (`job-back-off.integration.d1.test.ts`
  // holds the matrix); an error code alone is no back-off.
  it('a younger purge runs while an older erasure is in back-off, and waits behind one that carries only an error code', async () => {
    const id = await queueErasureRow(e, {
      created_at: OLDER,
      updated_at: OLDER,
      last_error_code: 'internal',
      last_error_at: OLDER,
    })
    const untouched = await w.record()
    expect(await w.dispatch()).toMatchObject({ outcome: 'started', ...erasure(id) })
    expect(await w.record()).toEqual(untouched)
    // The claim holds its lease for the instance: give it up, as an instance that ended would.
    await lease('erasures', id, null, null)
    await e
      .d1!.prepare('update erasures set failures = 1, retry_at = ? where id = ?')
      .bind(iso(w.now + 60_000), id)
      .run()
    expect(await w.dispatch()).toMatchObject({ outcome: 'started', ...purge() })
  })

  it('a younger erasure runs while a purge that keeps failing is in back-off', async () => {
    const id = await queueErasureRow(e, { created_at: NEWER, updated_at: NEWER })
    await e.update('connections', CONN1, { deleted_at: null })
    expect(await w.run()).toEqual({ outcome: 'failed', ...purge(), code: 'connection_live' })
    expect(await w.run()).toEqual({ outcome: 'done', ...erasure(id) })
    expect((await erasureRecord(e, id)).status).toBe('done')
  })
})

describe('nothing is claimed while a job of either kind is leased', () => {
  it('a leased purge keeps out the older erasure', async () => {
    await queueErasureRow(e, { created_at: OLDER, updated_at: OLDER })
    await lease('connection_purges', w.purgeId, 'another run', iso(w.now + 60_000))
    const was = await jobs()
    expect(await w.run()).toEqual({ outcome: 'held' })
    expect(await jobs()).toEqual(was)
    expect(engine.calls).toEqual([])
  })

  it('a leased erasure keeps out the older purge', async () => {
    await queueErasureRow(e, { created_at: NEWER, updated_at: NEWER, ...live() })
    const was = await jobs()
    expect(await w.run()).toEqual({ outcome: 'held' })
    expect(await jobs()).toEqual(was)
    expect(engine.calls).toEqual([])
  })

  it('an expired lease of the other kind keeps out nothing', async () => {
    await queueErasureRow(e, {
      created_at: NEWER,
      updated_at: NEWER,
      lease_token: 'gone',
      lease_until: iso(w.now - 1),
    })
    expect(await w.dispatch()).toMatchObject({ outcome: 'started', ...purge() })
  })

  /** Holds the commits that write a job until `parties` have arrived: each has then read and none has committed. */
  const barrier = (parties: number) => {
    let release!: () => void
    const go = new Promise<void>((resolve) => (release = resolve))
    const seen = { arrived: 0 }
    const hold = async () => {
      if (seen.arrived >= parties) return
      if (++seen.arrived === parties) release()
      await go
    }
    const binding = () => {
      const real = e.d1!
      const sqlOf = new WeakMap<object, string>()
      const d1: D1Like = {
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
          if (statements.some((s) => JOB_WRITE.test(sqlOf.get(s) ?? ''))) await hold()
          return real.batch(statements)
        },
      }
      return d1Binding(d1, {
        organizationId: e.organizationId,
        authProvider: LINK.authProvider,
        authOrgId: LINK.authOrgId,
      }) as D1Binding
    }
    return { binding, seen }
  }

  it.each([['queued'], ['running']])(
    'two concurrent claims of a %s purge: one claim, the other held',
    async (status) => {
      await e.update('connection_purges', w.purgeId, { status })
      const gate = barrier(2)
      const binding = gate.binding()
      const out = await Promise.all([w.dispatch({ binding }), w.dispatch({ binding })])
      expect(out.map((o) => o.outcome).sort()).toEqual(['held', 'started'])
    },
  )

  it('two concurrent claims of an erasure: one claim, the other held', async () => {
    const id = await queueErasureRow(e, { created_at: OLDER, updated_at: OLDER })
    const gate = barrier(2)
    const binding = gate.binding()
    const out = await Promise.all([w.dispatch({ binding }), w.dispatch({ binding })])
    expect(out.map((o) => o.outcome).sort()).toEqual(['held', 'started'])
    expect(out.find((o) => o.outcome === 'started')).toMatchObject(erasure(id))
  })

  it('claims of two different kinds, read before either committed: one claim, the other held', async () => {
    const gate = barrier(2)
    const binding = gate.binding()
    // The first run reads when the purge is the only job, and waits at its commit.
    const first = w.dispatch({ binding })
    await vi.waitFor(() => expect(gate.seen.arrived).toBe(1))
    // An older erasure appears: the second run reads it, with no lease anywhere.
    await queueErasureRow(e, { created_at: OLDER, updated_at: OLDER })
    const out = await Promise.all([first, w.dispatch({ binding })])
    expect(out.map((o) => o.outcome).sort()).toEqual(['held', 'started'])
    const leased = [...(await jobs()).connection_purges, ...(await jobs()).erasures].filter((r) => r.lease_token)
    // The one claim holds the lease for its instance; the other wrote nothing.
    expect(leased).toHaveLength(1)
  })
})

describe('each guard of the claim: a write between its read and its commit leaves nothing written', () => {
  let erasureId: string
  let otherErasure: string
  let otherPurge: string
  beforeEach(async () => {
    erasureId = ''
    otherErasure = ''
    otherPurge = ''
  })
  const future = () => iso(w.now + 60_000)
  const asErasure = async () => {
    erasureId = await queueErasureRow(e, { created_at: OLDER, updated_at: OLDER })
    otherErasure = await queueErasureRow(e, { created_at: NEWER, updated_at: NEWER })
  }
  const asPurge = async () => {
    erasureId = await queueErasureRow(e, { created_at: NEWER, updated_at: NEWER })
    otherPurge = await queueOtherPurge({ created_at: NEWER, updated_at: NEWER })
  }

  const cases: [string, 'purge' | 'erasure', () => Promise<unknown>][] = [
    [
      'the erasure finished',
      'erasure',
      () =>
        e
          .d1!.prepare("update erasures set status = 'done', finished_at = ?, updated_at = ? where id = ?")
          .bind(NEWER, NEWER, erasureId)
          .run(),
    ],
    ['the erasure’s lease token changed', 'erasure', () => lease('erasures', erasureId, 'x', null)],
    ['the erasure’s lease time changed', 'erasure', () => lease('erasures', erasureId, null, OLDER)],
    ['another erasure was leased', 'erasure', () => lease('erasures', otherErasure, 'x', future())],
    ['a purge was leased', 'erasure', () => lease('connection_purges', w.purgeId, 'x', future())],
    ['the purge’s status changed', 'purge', () => e.update('connection_purges', w.purgeId, { status: 'running' })],
    ['the purge’s lease token changed', 'purge', () => lease('connection_purges', w.purgeId, 'x', null)],
    ['the purge’s lease time changed', 'purge', () => lease('connection_purges', w.purgeId, null, OLDER)],
    ['another purge was leased', 'purge', () => lease('connection_purges', otherPurge, 'x', future())],
    ['an erasure was leased', 'purge', () => lease('erasures', erasureId, 'x', future())],
  ]

  it.each(cases)('%s (claiming the %s)', async (_name, kind, change) => {
    await (kind === 'erasure' ? asErasure() : asPurge())
    let left!: Awaited<ReturnType<typeof dump>> & Awaited<ReturnType<typeof jobs>>
    const binding = before(e.d1!, JOB_WRITE, 1, async () => {
      await change()
      left = { ...(await dump(e)), ...(await jobs()) }
    })
    expect(await w.dispatch({ binding })).toEqual({ outcome: 'held' })
    expect({ ...(await dump(e)), ...(await jobs()) }).toEqual(left)
    expect(engine.calls).toEqual([])
  })
})

describe('a run whose lease was replaced writes nothing more', () => {
  const replace = (table: 'erasures', id: string) =>
    e.d1!.prepare(`update ${table} set lease_token = 'taken over' where id = ?`).bind(id).run()
  /** What the runner could have written. `progress` is the engine's, which the call that is under way may still write. */
  const untouched = async (id: string) => {
    const { progress: _theEngines, ...row } = await erasureRecord(e, id)
    return row
  }

  it.each([
    ['the rows call', 'rows'],
    ['the objects call', 'objects'],
  ] as const)('replaced during %s: no further call, no done, no error', async (_n, at) => {
    const id = await queueErasureRow(e, { created_at: OLDER, updated_at: OLDER })
    let was!: Record<string, unknown>
    let calls = 0
    engine.before = async (_job, phase) => {
      if (phase !== at) return
      engine.before = null
      await replace('erasures', id)
      was = await untouched(id)
      calls = engine.calls.length
    }
    expect(await w.run()).toEqual({ outcome: 'lease_lost', ...erasure(id) })
    expect(await untouched(id)).toEqual(was)
    expect(engine.calls).toHaveLength(calls)
    expect((await e.events()).filter((ev) => ev.resource_type === 'erasure')).toEqual([])
  })

  it('replaced before a failure is recorded: no code', async () => {
    const id = await queueErasureRow(e, { created_at: OLDER, updated_at: OLDER })
    engine.before = async () => {
      await replace('erasures', id)
      throw new Error('boom')
    }
    expect(await w.run()).toEqual({ outcome: 'lease_lost', ...erasure(id) })
    expect(await erasureRecord(e, id)).toMatchObject({ last_error_code: null, last_error_at: null, status: 'queued' })
  })

  it('a claim holds the lease for JOB_LEASE_MS', async () => {
    const id = await queueErasureRow(e, { created_at: OLDER, updated_at: OLDER })
    let row!: Record<string, unknown>
    engine.before = async () => {
      engine.before = null
      row = await erasureRecord(e, id)
    }
    await w.run()
    expect(row).toMatchObject({ lease_until: iso(w.now + JOB_LEASE_MS), lease_token: expect.any(String) })
  })
})

describe('without definitions no erasure is claimed (900.4)', () => {
  const without = { definitions: undefined }

  it('the oldest job an erasure: nothing is written, and the younger purge waits', async () => {
    const id = await queueErasureRow(e, { created_at: OLDER, updated_at: OLDER })
    const was = { ...(await dump(e)), ...(await jobs()) }
    expect(await w.run(without)).toEqual({ outcome: 'no_definitions', ...erasure(id) })
    expect({ ...(await dump(e)), ...(await jobs()) }).toEqual(was)
    expect(engine.calls).toEqual([])
  })

  it('the oldest job a purge: it runs, and the erasure then waits', async () => {
    const id = await queueErasureRow(e, { created_at: NEWER, updated_at: NEWER })
    expect(await w.run(without)).toEqual({ outcome: 'done', ...purge() })
    expect(await w.run(without)).toEqual({ outcome: 'no_definitions', ...erasure(id) })
  })

  it('a leased job is held first', async () => {
    await queueErasureRow(e, { created_at: OLDER, updated_at: OLDER, ...live() })
    expect(await w.run(without)).toEqual({ outcome: 'held' })
  })
})
