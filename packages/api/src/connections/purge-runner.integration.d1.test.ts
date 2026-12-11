import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { openD1Engine, type Engine } from '../test/engines.js'
import { SEEDED_AT, all, dump, populate, purgeKit, CONN1 } from '../test/purge-kit.js'
import { COUNT_NAMES, purgeWorld, type PurgeWorld } from '../test/job-workflow-kit.js'
import { JOB_LEASE_MS, JOB_RUN_MS } from '../jobs/job-runner.js'

// [[CHN860]] groups 2 and 3 (§E, P3 to P5), ported by [[CORE942]] onto `dispatchJob` and the Workflow step: the job's status writes and counts, and its
// failures in each phase.
type Kind = 'rows' | 'objects'
const engine = vi.hoisted(() => ({
  calls: [] as { kind: Kind; phase?: string }[],
  before: null as null | ((kind: 'rows' | 'objects') => void | Promise<void>),
  after: null as null | ((kind: 'rows' | 'objects', phase: string) => void | Promise<void>),
}))
vi.mock('./purge-engine.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('./purge-engine.js')>()
  const wrap =
    (kind: 'rows' | 'objects', f: (...args: any[]) => Promise<{ phase: string }>) =>
    async (...args: any[]) => {
      const call: { kind: 'rows' | 'objects'; phase?: string } = { kind }
      engine.calls.push(call)
      await engine.before?.(kind)
      const out = await f(...args)
      call.phase = out.phase
      await engine.after?.(kind, out.phase)
      return out
    }
  return { ...real, runPurge: wrap('rows', real.runPurge), runPurgeObjects: wrap('objects', real.runPurgeObjects) }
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
  engine.after = null
  w = await purgeWorld(e)
})

/**
 * Every engine call that works uses up the step's time budget, so one step does one piece of work. The `rows_done` answer a later run starts with
 * is a read: it costs nothing here, or no run would ever reach the objects phase.
 */
const oneCallARun = () => {
  engine.after = (kind, phase) => {
    if (!(kind === 'rows' && phase === 'rows_done')) w.advance(JOB_RUN_MS)
  }
}
const small = { chunkSize: 2, maxKeys: 2 }
const countsOf = (progress: Record<string, number>) => Object.fromEntries(COUNT_NAMES.map((k) => [k, progress[k] ?? 0]))
const iso = (ms: number) => new Date(ms).toISOString()

describe('status and counts (P3, P4)', () => {
  it('drives a queued record through running to done by repeated steps, one event per status write', async () => {
    oneCallARun()
    const startedAt = iso(w.now)
    expect(await w.dispatch(small)).toEqual({
      outcome: 'started',
      kind: 'purge',
      job_id: w.purgeId,
      instance_id: `job-${w.params().token}-0`,
    })
    const running = await w.record()
    expect(running).toMatchObject({
      status: 'running',
      counts: null,
      finished_at: null,
      lease_token: w.params().token,
      updated_at: startedAt,
    })
    expect(await w.purgeEvents()).toHaveLength(1)

    let calls = 0
    for (;;) {
      const out = await w.step(small)
      calls++
      if (out.outcome === 'done') break
      expect(out.outcome).toBe('more')
      // Progress and lease writes are machinery: `updated_at` stays and nothing is emitted.
      expect(await w.record()).toMatchObject({ status: 'running', updated_at: startedAt })
      expect(await w.purgeEvents()).toHaveLength(1)
      expect(calls).toBeLessThan(60)
    }
    expect(await w.finish(small)).toEqual({ outcome: 'done' })
    expect(calls).toBeGreaterThan(5)
    // The objects phase starts only after the rows phase has answered `rows_done` (P3).
    const firstObjects = engine.calls.findIndex((c) => c.kind === 'objects')
    expect(firstObjects).toBeGreaterThan(0)
    expect(engine.calls[firstObjects - 1]).toEqual({ kind: 'rows', phase: 'rows_done' })

    const done = await w.record()
    const progress = JSON.parse(done.progress as string)
    const counts = JSON.parse(done.counts as string)
    expect(Object.keys(counts).sort()).toEqual([...COUNT_NAMES].sort())
    expect(counts).toEqual(countsOf(progress))
    expect(counts.messages_removed).toBe(6)
    expect(counts.objects_deleted).toBeGreaterThan(0)
    expect([...w.store.deletes].length).toBe(counts.objects_deleted)
    expect(await all(e, 'select * from connection_purge_objects')).toEqual([])
    const finishedAt = done.finished_at as string
    expect(done).toMatchObject({ status: 'done', updated_at: finishedAt, lease_until: null, lease_token: null })
    expect(Date.parse(finishedAt)).toBeGreaterThan(Date.parse(startedAt))

    const events = await w.purgeEvents()
    expect(events.map((ev) => [ev.type, ev.resource_id, ev.actor_id, ev.created_at])).toEqual([
      ['connection_purge.updated', w.purgeId, e.user2Id, startedAt],
      ['connection_purge.updated', w.purgeId, e.user2Id, finishedAt],
    ])
    expect(events[0]!.before).toMatchObject({ status: 'queued', updated_at: SEEDED_AT, counts: null })
    expect(events[0]!.after).toMatchObject({ status: 'running', updated_at: startedAt, counts: null })
    expect(events[1]!.before).toMatchObject({ status: 'running', counts: null, finished_at: null })
    expect(events[1]!.after).toMatchObject({ status: 'done', counts, finished_at: finishedAt })
    for (const ev of events)
      for (const side of [ev.before, ev.after])
        expect(Object.keys(side).sort()).toEqual(
          [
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
          ].sort(),
        )

    // A done record is never claimed again (859.9).
    const settled = await dump(e)
    const made = engine.calls.length
    w.expire()
    expect(await w.run()).toEqual({ outcome: 'idle' })
    expect(await dump(e)).toEqual(settled)
    expect(engine.calls).toHaveLength(made)
  })

  it('finishes in one call when the time budget allows', async () => {
    expect(await w.run()).toEqual({ outcome: 'done', kind: 'purge', job_id: w.purgeId })
    expect((await w.record()).status).toBe('done')
    expect(await w.purgeEvents()).toHaveLength(2)
  })

  it('counts a name absent from progress as 0', async () => {
    await e.reset()
    const kit = await purgeKit(e)
    await kit.disconnect()
    const id = await kit.queue()
    expect(await w.run()).toEqual({ outcome: 'done', kind: 'purge', job_id: id })
    const [row] = await all(e, 'select counts, progress from connection_purges')
    expect(row!.progress).toBe('{}')
    expect(JSON.parse(row!.counts as string)).toEqual(countsOf({}))
  })

  it('with no unfinished record writes nothing', async () => {
    await e.reset()
    const kit = await purgeKit(e)
    await populate(kit)
    await kit.disconnect()
    await kit.queue({ status: 'done', counts: countsOf({}), finished_at: SEEDED_AT })
    const before = await dump(e)
    expect(await w.run()).toEqual({ outcome: 'idle' })
    expect(await dump(e)).toEqual(before)
    expect(engine.calls).toEqual([])
  })
})

describe('failures (P5): the code is recorded, nothing else changes, the next run resumes', () => {
  const disconnectAgain = () => e.update('connections', CONN1, { deleted_at: SEEDED_AT })
  const reconnect = () => e.update('connections', CONN1, { deleted_at: null })

  /** A `running` record with rows still to remove. */
  const inRows = async () => {
    oneCallARun()
    expect((await w.dispatch(small)).outcome).toBe('started')
    expect((await w.step(small)).outcome).toBe('more')
    engine.after = null
    expect((await w.record()).status).toBe('running')
    expect(await all(e, 'select * from message_sources where connection_id = ?', CONN1)).not.toEqual([])
    engine.calls = []
  }
  /** A `running` record whose rows are done, with every recorded key still to delete. */
  const inObjects = async () => {
    engine.after = (kind, phase) => {
      if (kind === 'rows' && phase === 'rows_done') w.advance(JOB_RUN_MS)
    }
    expect((await w.dispatch()).outcome).toBe('started')
    expect(await w.step()).toEqual({ outcome: 'more', phase: 'objects' })
    engine.after = null
    expect(await all(e, 'select * from connection_purge_objects')).not.toEqual([])
    engine.calls = []
  }
  /** What the failed run may not touch. */
  const kept = async () => {
    const r = await w.record()
    return {
      status: r.status,
      counts: r.counts,
      progress: r.progress,
      updated_at: r.updated_at,
      finished_at: r.finished_at,
      events: (await e.events()).length,
    }
  }

  const cases: {
    name: string
    phase: 'rows' | 'objects'
    code: string
    inject: () => void | Promise<void>
    heal: () => void | Promise<void>
  }[] = [
    { name: 'connection_live', phase: 'rows', code: 'connection_live', inject: reconnect, heal: disconnectAgain },
    {
      name: 'connection_live',
      phase: 'objects',
      code: 'connection_live',
      inject: () => {
        engine.before = async (kind) => {
          if (kind === 'objects') await reconnect()
        }
      },
      heal: disconnectAgain,
    },
    {
      name: 'a drift',
      phase: 'rows',
      code: 'drift',
      // A connection comes back between the chunk's read and its commit.
      inject: () => {
        engine.before = () => {
          engine.before = null
          e.betweenPlanAndCommit(async () => e.betweenPlanAndCommit(reconnect))
        }
      },
      heal: disconnectAgain,
    },
    {
      name: 'a drift',
      phase: 'objects',
      code: 'drift',
      // The pending row goes between R2's delete and the unit that forgets it.
      inject: () => {
        const real = w.store.delete.bind(w.store)
        w.store.delete = async (keys) => {
          w.store.delete = real
          await real(keys)
          await e
            .d1!.prepare(
              'delete from connection_purge_objects where "key" = (select min("key") from connection_purge_objects)',
            )
            .run()
        }
      },
      heal: () => {},
    },
    {
      name: 'an R2 delete failure',
      phase: 'objects',
      code: 'object_store',
      inject: () => w.store.failDeletes(() => true),
      heal: () => w.store.failDeletes(() => false),
    },
    {
      name: 'an R2 listing failure',
      phase: 'objects',
      code: 'object_store',
      inject: async () => {
        // Blob keys sort first and need no listing: without them the first call to R2 is a listing.
        await e.d1!.prepare("delete from connection_purge_objects where kind = 'blob'").run()
        const real = w.store.list.bind(w.store)
        w.store.list = async () => {
          w.store.list = real
          throw new Error('list failed')
        }
      },
      heal: () => {},
    },
    {
      name: 'an unexpected throw',
      phase: 'rows',
      code: 'internal',
      inject: () => {
        engine.before = () => {
          throw new Error('boom: orgs/secret/key')
        }
      },
      heal: () => {},
    },
    {
      name: 'an unexpected throw',
      phase: 'objects',
      code: 'internal',
      inject: () => {
        engine.before = (kind) => {
          if (kind === 'objects') throw new Error('boom: orgs/secret/key')
        }
      },
      heal: () => {},
    },
  ]

  it.each(cases)('$name in the $phase phase', async ({ phase, code, inject, heal }) => {
    await (phase === 'rows' ? inRows() : inObjects())
    w.advance(1000)
    const before = await kept()
    await inject()
    const at = iso(w.now)
    // Every key in one objects call, so the listing of a message prefix is reached.
    expect(await w.step({ chunkSize: 2 })).toEqual({ outcome: 'failed', phase, code })
    // It failed in this phase, and nothing is called after the failure (a drift included).
    expect(engine.calls.at(-1)).toEqual({ kind: phase })
    expect(await kept()).toEqual(before)
    expect(await w.record()).toMatchObject({ last_error_code: code, last_error_at: at })

    engine.before = null
    await heal()
    // An R2 delete of a failed objects call may still be in flight, so its lease is kept until it expires. A refusal is thrown before any call
    // to R2, and the rows phase has none: those release.
    if (phase === 'objects' && code !== 'connection_live') {
      // [[CORE929]] P2: the token is cleared and the time kept, so claims stay blocked until it lapses and the failure is not counted again.
      expect(await w.record()).toMatchObject({ lease_token: null, lease_until: iso(w.now + JOB_LEASE_MS) })
      expect(await w.run(small)).toEqual({ outcome: 'held' })
      w.advance(JOB_LEASE_MS + 2 * 60_000)
    } else {
      expect(await w.record()).toMatchObject({ lease_token: null, lease_until: null })
      // The failure's back-off.
      w.advance(2 * 60_000)
    }
    await w.untilDone(small)
    const done = await w.record()
    expect(done.status).toBe('done')
    expect(JSON.parse(done.counts as string)).toEqual(countsOf(JSON.parse(done.progress as string)))
    expect(await all(e, 'select * from connection_purge_objects')).toEqual([])
    expect(await w.purgeEvents()).toHaveLength(2)
  })
})
