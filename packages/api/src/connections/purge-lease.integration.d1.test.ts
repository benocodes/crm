import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { D1Binding } from '@vibase/storage'
import { d1Binding, type D1Like } from '@vibase/storage-d1'
import { LINK, openD1Engine, type Engine } from '../test/engines.js'
import { OTHER, SEEDED_AT, all, dump } from '../test/purge-kit.js'
import { runnerWorld, type RunnerWorld } from '../test/purge-runner-kit.js'
import { JOB_DELETE_MARGIN_MS, JOB_LEASE_MS, JOB_RUN_MS } from '../jobs/job-runner.js'

// [[CHN860]] group 4 (P1, P2; 860.4, 864.17, 864.23, 864.24): one purge at a time in the workspace, one run of it at a time, under a lease that
// outlives any R2 delete of an earlier run.
const engine = vi.hoisted(() => ({
  calls: [] as ('rows' | 'objects')[],
  before: null as null | ((kind: 'rows' | 'objects') => void | Promise<void>),
  after: null as null | ((kind: 'rows' | 'objects', phase: string) => void | Promise<void>),
}))
vi.mock('./purge-engine.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('./purge-engine.js')>()
  const wrap =
    (kind: 'rows' | 'objects', f: (...args: any[]) => Promise<{ phase: string }>) =>
    async (...args: any[]) => {
      engine.calls.push(kind)
      await engine.before?.(kind)
      const out = await f(...args)
      await engine.after?.(kind, out.phase)
      return out
    }
  return { ...real, runPurge: wrap('rows', real.runPurge), runPurgeObjects: wrap('objects', real.runPurgeObjects) }
})

let e: Engine
let w: RunnerWorld
beforeAll(async () => {
  e = await openD1Engine()
})
afterAll(() => e.close())
beforeEach(async () => {
  engine.calls = []
  engine.before = null
  engine.after = null
  w = await runnerWorld(e)
})

const iso = (ms: number) => new Date(ms).toISOString()
const lease = (token: string, until: number, id = w.purgeId) =>
  e.update('connection_purges', id, { lease_token: token, lease_until: iso(until) })
const replaceToken = (id = w.purgeId) => e.update('connection_purges', id, { lease_token: 'taken-over' })

/** A purge of the other account's mailbox, disconnected. */
const queueOther = async (over: Record<string, unknown> = {}) => {
  await e.update('connections', OTHER, { deleted_at: SEEDED_AT })
  const [other] = await all(e, 'select account_id from connections where id = ?', OTHER)
  return w.kit.queue({ account_id: other!.account_id, connection_id: OTHER, ...over })
}

/** Holds every commit that writes `connection_purges` until `parties` have arrived: each has then read and none has committed. */
const barrier = (real: D1Like, parties: number) => {
  const sqlOf = new WeakMap<object, string>()
  let release!: () => void
  const all = new Promise<void>((resolve) => {
    release = resolve
  })
  const seen = { arrived: 0 }
  const d1 = {
    prepare(query: string) {
      const p = real.prepare(query)
      return {
        ...p,
        bind: (...values: unknown[]) => {
          const bound = p.bind(...values)
          sqlOf.set(bound, query)
          return bound
        },
      }
    },
    async batch(statements: any[]) {
      if (statements.some((s) => /update "connection_purges"/i.test(sqlOf.get(s) ?? '')) && seen.arrived < parties) {
        if (++seen.arrived === parties) release()
        await all
      }
      return real.batch(statements)
    },
  } as D1Like
  return { d1, seen }
}

describe('one purge at a time in the workspace (P1)', () => {
  /**
   * Two records of different accounts where every order but the wanted one puts `first` ahead: it is stored first, has the smaller id and the
   * smaller account id (SQLite walks the unfinished records through the (provider, account_id) index when no order is asked for).
   */
  const pair = async (first: Record<string, unknown>, second: Record<string, unknown>) => {
    await e.d1!.prepare('delete from connection_purges').run()
    const ids = [await w.kit.queue(first), await queueOther(second)] as const
    const accounts = [(await w.record(ids[0])).account_id as string, (await w.record(ids[1])).account_id as string]
    expect(ids[0] < ids[1]).toBe(true)
    expect(accounts[0]! < accounts[1]!).toBe(true)
    return ids
  }

  it('leaves a younger record of another account queued and untouched until the older one is done', async () => {
    const [younger, older] = await pair({ created_at: '2026-10-23T00:00:00.000Z' }, { created_at: SEEDED_AT })
    const untouched = await w.record(younger)
    // A run does one piece of work; the `rows_done` answer a later run starts with costs nothing.
    engine.after = (kind, phase) => {
      if (!(kind === 'rows' && phase === 'rows_done')) w.advance(JOB_RUN_MS)
    }
    let out
    let runs = 0
    do {
      out = await w.run({ chunkSize: 1, maxKeys: 1 })
      expect(out).toMatchObject({ kind: 'purge', job_id: older })
      expect(await w.record(younger)).toEqual(untouched)
      expect(++runs).toBeLessThan(60)
    } while (out.outcome !== 'done')
    expect(runs).toBeGreaterThan(2)
    engine.after = null
    expect(await w.run()).toEqual({ outcome: 'done', kind: 'purge', job_id: younger })
    expect((await w.record(younger)).status).toBe('done')
  })

  it('takes records with the same created_at in id order', async () => {
    await e.d1!.prepare('delete from connection_purges').run()
    // The lower id has the larger account id and is stored last, so only the id puts it first.
    const higher = '00000000-0000-7000-8000-ffffffffff02'
    const lower = '00000000-0000-7000-8000-ffffffffff01'
    await w.kit.queue({ id: higher })
    await queueOther({ id: lower })
    expect((await w.record(higher)).account_id! < (await w.record(lower)).account_id!).toBe(true)
    expect(await w.run()).toEqual({ outcome: 'done', kind: 'purge', job_id: lower })
    expect((await w.record(higher)).status).toBe('queued')
  })

  it('does nothing while another record holds a lease, even though the oldest is free', async () => {
    const other = await queueOther({ created_at: '2026-10-23T00:00:00.000Z' })
    await lease('theirs', w.now + 1, other)
    const before = await dump(e)
    expect(await w.run()).toEqual({ outcome: 'held' })
    expect(await dump(e)).toEqual(before)
    expect(engine.calls).toEqual([])
  })

  it('writes nothing when another record is leased between the claim read and its commit', async () => {
    const other = await queueOther({ created_at: '2026-10-23T00:00:00.000Z' })
    let before: Awaited<ReturnType<typeof dump>> | null = null
    e.betweenPlanAndCommit(async () => {
      await lease('theirs', w.now + 1000, other)
      before = await dump(e)
    })
    expect(await w.run()).toEqual({ outcome: 'held' })
    expect(await dump(e)).toEqual(before)
    expect(engine.calls).toEqual([])
  })
})

describe('one run at a time (P2)', () => {
  it.each(['queued', 'running'])('two concurrent runs on a %s record: exactly one does engine work', async (status) => {
    if (status === 'running') await e.update('connection_purges', w.purgeId, { status })
    const gate = barrier(e.d1!, 2)
    const binding = d1Binding(gate.d1, {
      organizationId: e.organizationId,
      authProvider: LINK.authProvider,
      authOrgId: LINK.authOrgId,
    }) as D1Binding
    engine.after = () => w.advance(JOB_RUN_MS)
    const out = await Promise.all([w.run({ binding }), w.run({ binding })])
    expect(gate.seen.arrived, 'both reached the claim commit').toBe(2)
    expect(out.map((o) => o.outcome).sort()).toEqual(['held', 'running'])
    expect(engine.calls).toEqual(['rows'])
    expect(await w.purgeEvents()).toHaveLength(status === 'queued' ? 1 : 0)
  })

  it('never takes over an unexpired lease, and takes an expired one', async () => {
    await lease('theirs', w.now + 1)
    const before = await dump(e)
    expect(await w.run()).toEqual({ outcome: 'held' })
    expect(await dump(e)).toEqual(before)
    expect(engine.calls).toEqual([])

    // [[CORE929]] 929.4: a lease that lapsed with its token is a failure (`lapsed`), backed off 1 min from the lease's time; the job is taken once that is over.
    w.advance(1)
    expect(await w.run()).toEqual({ outcome: 'backoff' })
    expect(await w.record()).toMatchObject({ failures: 1, last_error_code: 'lapsed', lease_token: null })
    w.advance(60_000)
    let claimed: Record<string, unknown> | null = null
    engine.before = async () => {
      engine.before = null
      claimed = await w.record()
    }
    expect((await w.run()).outcome).toBe('done')
    expect(claimed!.lease_token).not.toBe('theirs')
    expect(claimed!.lease_until).toBe(iso(w.now + JOB_LEASE_MS))
  })

  it('takes a new token for each claim and renews the lease before each engine call', async () => {
    const seen: { token: unknown; until: unknown; at: number }[] = []
    engine.before = async () => {
      const r = await w.record()
      seen.push({ token: r.lease_token, until: r.lease_until, at: w.now })
    }
    engine.after = () => w.advance(JOB_RUN_MS / 4)
    expect((await w.run({ chunkSize: 1 })).outcome).toBe('running')
    expect((await w.run({ chunkSize: 1 })).outcome).toBe('running')
    expect(seen).toHaveLength(8)
    for (const s of seen) expect(s.until).toBe(iso(s.at + JOB_LEASE_MS))
    expect(new Set(seen.slice(0, 4).map((s) => s.token)).size).toBe(1)
    expect(seen[0]!.token).not.toBe(seen[4]!.token)
  })

  // The in-flight R2 delete: the first run is stuck inside R2 and its delete has not taken effect. Nobody else may delete, or forget a key.
  it('keeps out every other run while an R2 delete of this one is still in flight, up to the end of the lease', async () => {
    let release!: () => void
    const stuck = new Promise<void>((resolve) => {
      release = resolve
    })
    let reached!: () => void
    const inDelete = new Promise<void>((resolve) => {
      reached = resolve
    })
    const real = w.store.delete.bind(w.store)
    let deletes = 0
    w.store.delete = async (keys) => {
      if (deletes++ === 0) {
        reached()
        await stuck
      }
      await real(keys)
    }
    const first = w.run()
    await Promise.race([
      inDelete,
      first.then((r) => {
        throw new Error(`the first run ended without reaching R2: ${r.outcome}`)
      }),
    ])
    const started = w.now
    const pending = await all(e, 'select * from connection_purge_objects')
    for (const later of [JOB_RUN_MS, JOB_RUN_MS + JOB_DELETE_MARGIN_MS, JOB_LEASE_MS - 1]) {
      w.now = started + later
      expect(await w.run(), `after ${later} ms`).toEqual({ outcome: 'held' })
    }
    expect(deletes).toBe(1)
    expect(await all(e, 'select * from connection_purge_objects')).toEqual(pending)
    w.now = started + 1
    release()
    expect((await first).outcome).toBe('done')
  })

  it('keeps the lease after an R2 delete fails, since the delete may still take effect', async () => {
    w.store.failDeletes(() => true)
    expect(await w.run()).toMatchObject({ outcome: 'failed', code: 'object_store' })
    w.store.failDeletes(() => false)
    const failedAt = w.now
    const made = w.store.deletes.length
    w.now = failedAt + JOB_LEASE_MS - 1
    expect(await w.run()).toEqual({ outcome: 'held' })
    expect(w.store.deletes).toHaveLength(made)
    // The kept lease lapses, and then the failure's 1 min back-off counted from it.
    w.now = failedAt + JOB_LEASE_MS
    expect(await w.run()).toEqual({ outcome: 'backoff' })
    w.now = failedAt + JOB_LEASE_MS + 60_000
    expect((await w.run()).outcome).toBe('done')
  })

  it('releases the lease when a run ends with its budget spent, so the next run starts at once', async () => {
    engine.after = () => w.advance(JOB_RUN_MS)
    expect((await w.run({ chunkSize: 2 })).outcome).toBe('running')
    expect(await w.record()).toMatchObject({ lease_token: null, lease_until: null })
    expect((await w.run({ chunkSize: 2 })).outcome).toBe('running')
  })
})

describe('a run whose token was replaced writes nothing (P2)', () => {
  /** Replaces the token at the chosen moment and returns the database as it was just after. */
  const takeOver = () => {
    const seen = { state: null as Awaited<ReturnType<typeof dump>> | null }
    return {
      seen,
      take: async () => {
        await replaceToken()
        seen.state = await dump(e)
      },
    }
  }

  it('no renewal, and no further engine call', async () => {
    const t = takeOver()
    engine.after = async () => {
      engine.after = null
      await t.take()
    }
    expect(await w.run({ chunkSize: 2 })).toEqual({ outcome: 'lease_lost', kind: 'purge', job_id: w.purgeId })
    expect(engine.calls).toEqual(['rows'])
    expect(await dump(e)).toEqual(t.seen.state)
  })

  it('no status: the done write', async () => {
    const t = takeOver()
    engine.after = async (kind, phase) => {
      if (kind === 'objects' && phase === 'done') await t.take()
    }
    expect(await w.run()).toEqual({ outcome: 'lease_lost', kind: 'purge', job_id: w.purgeId })
    expect(await dump(e)).toEqual(t.seen.state)
    expect(await w.record()).toMatchObject({ status: 'running', counts: null, finished_at: null })
    expect(await w.purgeEvents()).toHaveLength(1)
  })

  it('no error', async () => {
    const t = takeOver()
    engine.before = async () => {
      await t.take()
      throw new Error('boom')
    }
    expect(await w.run()).toEqual({ outcome: 'lease_lost', kind: 'purge', job_id: w.purgeId })
    expect(await dump(e)).toEqual(t.seen.state)
    expect(await w.record()).toMatchObject({ last_error_code: null, last_error_at: null })
  })

  it('no release', async () => {
    const t = takeOver()
    engine.after = async () => {
      w.advance(JOB_RUN_MS)
      await t.take()
    }
    expect(await w.run({ chunkSize: 2 })).toEqual({ outcome: 'lease_lost', kind: 'purge', job_id: w.purgeId })
    expect(await dump(e)).toEqual(t.seen.state)
    expect(await w.record()).toMatchObject({ lease_token: 'taken-over' })
  })

  it('no status when progress moved under the done write: a drift, and the next run counts it', async () => {
    engine.after = async (kind, phase) => {
      if (kind !== 'objects' || phase !== 'done') return
      engine.after = null
      e.betweenPlanAndCommit(async () => {
        const r = await w.record()
        const progress = JSON.parse(r.progress as string)
        progress.objects_deleted += 100
        await e.update('connection_purges', w.purgeId, { progress })
      })
    }
    expect(await w.run()).toEqual({ outcome: 'failed', kind: 'purge', job_id: w.purgeId, code: 'drift' })
    expect((await w.record()).status).toBe('running')
    w.expire()
    expect((await w.run()).outcome).toBe('done')
    const done = await w.record()
    expect(JSON.parse(done.counts as string).objects_deleted).toBe(JSON.parse(done.progress as string).objects_deleted)
    expect(JSON.parse(done.counts as string).objects_deleted).toBeGreaterThan(100)
  })
})

describe('the numbers (P2)', () => {
  it('the lease is longer than the time budget plus the margin for a delete still in flight', () => {
    expect(JOB_LEASE_MS).toBeGreaterThan(JOB_RUN_MS + JOB_DELETE_MARGIN_MS)
    // A cron invocation lives at most 15 minutes of wall time, so no caller of a delete outlives the margin.
    expect(JOB_DELETE_MARGIN_MS).toBeGreaterThanOrEqual(15 * 60_000)
  })

  it.each([
    ['the whole budget in one call', JOB_RUN_MS, undefined, 1],
    ['half of it', JOB_RUN_MS / 2, undefined, 2],
    ['one millisecond short', JOB_RUN_MS - 1, undefined, 2],
    ['a longer budget asked for is capped', JOB_RUN_MS, JOB_RUN_MS * 10, 1],
    ['a shorter one is honoured', 100, 200, 2],
    ['none at all', 100, 0, 0],
  ])('starts no engine call after the budget is spent: %s', async (_name, perCall, timeBudgetMs, calls) => {
    engine.after = () => w.advance(perCall)
    expect(await w.run({ chunkSize: 1, ...(timeBudgetMs === undefined ? {} : { timeBudgetMs }) })).toEqual({
      outcome: 'running',
      kind: 'purge',
      job_id: w.purgeId,
    })
    expect(engine.calls).toHaveLength(calls)
  })
})
