import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { uuidv7 } from '@vibase/storage'
import { d1Binding, openControlDb, writeControlMarker, type D1Like, type D1PreparedLike } from '@vibase/storage-d1'
import { createMigrationTracker, recordMigrations } from '@vibase/storage-d1/test'
import { MIGRATIONS } from '@vibase/storage-d1'
import { fakeR2Bucket, type FakeR2Bucket } from '@vibase/api/test/objects'
import {
  CONN1,
  all,
  dump,
  fileBlobKey,
  openD1Engine,
  runPurge,
  runPurgeObjects,
  runnerWorld,
  type Engine,
  type RunnerWorld,
} from '@vibase/api/test/purge'
import {
  PURGE_TICK_CHUNK_SIZE,
  JOB_TICK_MAX_KEYS,
  objectsCallCost,
  leaseCheck,
  TickBudget,
  r2ObjectStore,
  runNextJob,
  type ObjectStore,
  type R2BucketLike,
} from '@vibase/api'
import { type D1WorkerEnv } from './compose.js'
import { countCalls, countD1 } from './count-d1.js'
import { composeD1Worker } from './test/kit.js'

// [[CHN868]] groups 1 and 2 ([[CHN857]] §E, 860.20, 860.21): the purge runner as a stage of the minute rail tick, on a real D1 with a fake R2 bucket,
// over a populated, disconnected mailbox whose record the purge kit queued; and what each of its steps costs against the tick's budget.

/** What each stage call was handed and what it spent of it. */
const stage = vi.hoisted(() => ({
  calls: [] as { slice: number; spent: number }[],
  dispatchThrows: false,
  forced: null as null | { outcome: 'deferred' },
}))
vi.mock('@vibase/api', async (importOriginal) => {
  const real = await importOriginal<typeof import('@vibase/api')>()
  return {
    ...real,
    dispatchWebhooks: async (options: Parameters<typeof real.dispatchWebhooks>[0]) => {
      if (stage.dispatchThrows) throw new Error('dispatch is broken')
      return real.dispatchWebhooks(options)
    },
    runNextJob: async (options: Parameters<typeof real.runNextJob>[0]) => {
      // `deferred` needs a rail sweep that all but spends the tick, so it is answered here; the runner's own side of it is `purge-budget`'s.
      if (stage.forced) return stage.forced
      const slice = options.budget?.remaining() ?? Number.POSITIVE_INFINITY
      const out = await real.runNextJob(options)
      stage.calls.push({ slice, spent: slice - (options.budget?.remaining() ?? 0) })
      return out
    },
  }
})

/** The slice the stage gets at `CRON_TICK_BUDGET` 50 after a rail sweep with nothing to do: half of what that left. */
const IDLE_SLICE = 21
const CRON = '* * * * *'
const KEY = Buffer.from(Uint8Array.from({ length: 32 }, (_, i) => i + 1)).toString('base64')

let e: Engine
let w: RunnerWorld
let bucket: FakeR2Bucket
let now: number
let lines: string[]
let fetches: string[]

beforeAll(async () => {
  e = await openD1Engine()
  await createMigrationTracker(e.d1!)
  await recordMigrations(
    e.d1!,
    MIGRATIONS.map((m) => m.name),
  )
})
afterAll(() => e.close())
beforeEach(async () => {
  stage.calls = []
  stage.dispatchThrows = false
  stage.forced = null
  fetches = []
  w = await runnerWorld(e)
  await writeControlMarker(openControlDb(e.control!), e.organizationId)
  bucket = fakeR2Bucket()
  for (const p of Object.values(w.fx.parts)) {
    if (p.contentKey) await bucket.put(`${p.contentKey}/v1/body.md`, 'x')
    for (const k of p.keys) await bucket.put(fileBlobKey(k), 'x')
  }
  now = w.now
  lines = []
  for (const level of ['log', 'warn', 'error'] as const)
    vi.spyOn(console, level).mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(' ')))
})
afterEach(() => vi.restoreAllMocks())

const worker = (over: Partial<D1WorkerEnv> & { CRON_TICK_BUDGET?: string } = {}) =>
  composeD1Worker(
    {
      DB: e.d1!,
      CONTROL_DB: e.control!,
      BODIES: bucket,
      AUTH_PROVIDER: '',
      CREDENTIALS_KEY: KEY,
      ...over,
    } as D1WorkerEnv,
    {
      fetch: (async (input: Parameters<typeof fetch>[0]) => {
        fetches.push(String(input))
        return new Response(null, { status: 200 })
      }) as typeof fetch,
      clock: () => new Date(now),
      newId: () => uuidv7(new Date(now)),
    },
  )
/** One tick a minute after the last; its log lines. */
async function tick(over: Parameters<typeof worker>[0] = {}) {
  now += 60_000
  lines = []
  await worker(over).scheduled({ cron: CRON })
  return lines
}
const purgeLines = () => lines.filter((l) => /\bpurge\b/i.test(l))
const record = async () => (await all(e, 'select * from connection_purges where id = ?', w.purgeId))[0]!
const line = (rest: string) => `[cron] ${CRON}: purge ${rest}`
/** No line of the tick carries a mailbox address or content. */
const noContent = () => {
  for (const l of lines) {
    expect(l).not.toContain('@')
    expect(l).not.toMatch(/Subject|Preview|orgs\//)
  }
}
/** Real D1 with `act` run before the nth batch that matches. */
function onBatch(real: D1Like, match: RegExp, nth: number, act: () => Promise<void>): D1Like {
  const info = new WeakMap<object, { sql: string; real: D1PreparedLike }>()
  let seen = 0
  const wrap = (sql: string, inner: D1PreparedLike): D1PreparedLike => {
    const wrapped = {
      bind: (...values: unknown[]) => wrap(sql, inner.bind(...values)),
      run: () => inner.run(),
      all: () => inner.all(),
      first: () => inner.first(),
    } as D1PreparedLike
    info.set(wrapped, { sql, real: inner })
    return wrapped
  }
  return {
    prepare: (query: string) => wrap(query, real.prepare(query)),
    async batch(statements: D1PreparedLike[]) {
      if (statements.some((s) => match.test(info.get(s)?.sql ?? '')) && ++seen === nth) await act()
      return real.batch(statements.map((s) => info.get(s)?.real ?? s))
    },
  }
}
const broken = async () => {
  throw new Error('D1 is unavailable')
}

describe('the purge stage on the tick (P1, P3)', () => {
  it('successive ticks take a queued purge to done: rows and objects gone, one line each naming the outcome', async () => {
    const mailboxObjects = () => [...bucket.objects.keys()].length
    const objectsBefore = mailboxObjects()
    const outcomes: string[] = []
    for (let i = 0; i < 60 && (await record()).status !== 'done'; i++) {
      await tick()
      expect(purgeLines(), lines.join('\n')).toHaveLength(1)
      outcomes.push(purgeLines()[0]!)
      noContent()
    }
    expect((await record()).status).toBe('done')
    expect(outcomes.length).toBeGreaterThan(1)
    expect(outcomes.slice(0, -1)).toEqual(outcomes.slice(0, -1).map(() => line(`running ${w.purgeId}`)))
    expect(outcomes.at(-1)).toBe(line(`done ${w.purgeId}`))
    const counts = JSON.parse((await record()).counts as string)
    expect(counts.messages_removed).toBe(6)
    expect(counts.objects_deleted).toBeGreaterThan(0)
    expect(mailboxObjects()).toBe(objectsBefore - counts.objects_deleted)
    expect(await all(e, 'select * from connection_purge_objects')).toEqual([])
    expect(await all(e, "select id from messages where external_id = 'm1@purge.test'")).toEqual([])
    await tick()
    expect(purgeLines()).toEqual([line('idle')])
  })

  it('a throw of the stage leaves dispatch and the sender run, and the tick rethrows it', async () => {
    const DB = onBatch(e.d1!, /from "connection_purges"/, 1, broken)
    await expect(tick({ DB })).rejects.toThrow('D1 is unavailable')
    expect(purgeLines()).toHaveLength(1)
    expect(purgeLines()[0]).toMatch(/^\[cron\] \* \* \* \* \*: purge stage failed: \w+$/)
    expect(lines.some((l) => l.includes('webhooks dispatched'))).toBe(true)
    expect(lines.some((l) => l.includes('webhooks sent'))).toBe(true)
  })

  it('a dispatch throw leaves the stage run', async () => {
    stage.dispatchThrows = true
    await expect(tick()).rejects.toThrow('dispatch is broken')
    expect(lines.join('\n')).toContain('webhook dispatch failed')
    expect(purgeLines()).toEqual([line(`running ${w.purgeId}`)])
    expect((await record()).status).toBe('running')
  })

  it('a throw before the stage does not stop it', async () => {
    // The rail's expiry sweep is the first unit of the tick that reads action requests.
    const DB = onBatch(e.d1!, /from "action_requests"/, 1, broken)
    await expect(tick({ DB })).rejects.toThrow()
    expect(lines.some((l) => l.startsWith(`[cron] ${CRON}: failed:`))).toBe(true)
    expect(purgeLines()).toEqual([line(`running ${w.purgeId}`)])
  })

  it('the stage runs whatever the control-plane condition', async () => {
    await tick({ CONTROL_DB: undefined })
    expect(lines.some((l) => l.includes('webhooks skipped'))).toBe(true)
    expect(purgeLines()).toEqual([line(`running ${w.purgeId}`)])
  })

  it('the stage stays behind the tick gates', async () => {
    await e.d1!.prepare('delete from d1_migrations where name = ?').bind(MIGRATIONS.at(-1)!.name).run()
    try {
      await tick()
      expect(purgeLines()).toEqual([])
      expect((await record()).status).toBe('queued')
    } finally {
      await recordMigrations(e.d1!, [MIGRATIONS.at(-1)!.name])
    }
  })

  it('with no bodies bucket the runner is not called, and one line says so', async () => {
    const before = await dump(e)
    await tick({ BODIES: undefined })
    expect(purgeLines()).toEqual([line('skipped, the BODIES bucket is missing')])
    expect(stage.calls).toEqual([])
    expect((await dump(e)).connection_purges).toEqual(before.connection_purges)
    expect((await dump(e)).messages).toEqual(before.messages)
  })

  it('an idle tick says so', async () => {
    await e.d1!.prepare('delete from connection_purges').run()
    await tick()
    expect(purgeLines()).toEqual([line('idle')])
  })

  it('a run with no room to claim says it is deferred', async () => {
    stage.forced = { outcome: 'deferred' }
    await tick()
    expect(purgeLines()).toEqual([line('deferred')])
  })

  it('a held purge says so', async () => {
    await e.update('connection_purges', w.purgeId, {
      status: 'running',
      lease_token: 'another run',
      lease_until: new Date(now + 3_600_000).toISOString(),
    })
    await tick()
    expect(purgeLines()).toEqual([line('held')])
  })

  it('a failed purge names its id and code, as an error line', async () => {
    // A live connection of the account: the engine refuses.
    await e.d1!.prepare('update connections set deleted_at = null where id = ?').bind(CONN1).run()
    const errors = vi.mocked(console.error)
    await tick()
    expect(purgeLines()).toEqual([line(`failed ${w.purgeId} (connection_live)`)])
    expect(errors.mock.calls.map((c) => String(c[0]))).toContain(line(`failed ${w.purgeId} (connection_live)`))
    noContent()
  })

  it('a lost lease names its id, as an error line', async () => {
    // The second batch that writes the record is the renewal after the claim: the token is replaced just before it.
    const DB = onBatch(e.d1!, /^\s*update "connection_purges" set "(lease_until|status)"/, 2, async () => {
      await e.update('connection_purges', w.purgeId, { lease_token: 'taken over' })
    })
    const errors = vi.mocked(console.error)
    await tick({ DB })
    expect(purgeLines()).toEqual([line(`lease_lost ${w.purgeId}`)])
    expect(errors.mock.calls.map((c) => String(c[0]))).toContain(line(`lease_lost ${w.purgeId}`))
    noContent()
  })
})

describe('what the stage costs at CRON_TICK_BUDGET 50 (P2)', () => {
  /** Counts D1 queries (a `batch()` is one) and R2 calls, as the tick does. */
  const meter = () => {
    const budget = new TickBudget(1_000_000)
    const binding = d1Binding(countD1(e.d1!, budget), {
      organizationId: e.organizationId,
      authProvider: e.authProvider,
      authOrgId: e.authOrgId,
    })
    const objects = r2ObjectStore(countCalls(bucket as R2BucketLike, ['list', 'delete'], budget))
    const cost = async <T>(work: () => Promise<T>) => {
      const start = budget.used
      const value = await work()
      return { value, cost: budget.used - start }
    }
    return { budget, binding, objects, cost }
  }
  const clock = () => new Date(w.now)
  const RENEW = 1
  /**
   * The worst objects call: exactly JOB_TICK_MAX_KEYS prefix keys (a blob is one derived key and needs no list), each holding an object, so one call
   * takes them all and ends the job.
   */
  const worstObjects = async () => {
    await e.d1!.prepare('delete from connection_purge_objects').run()
    for (let i = 0; i < JOB_TICK_MAX_KEYS; i++) {
      await bucket.put(`extra/p${i}/v1/body.md`, 'x')
      await e
        .d1!.prepare('insert into connection_purge_objects (purge_id, "key", kind) values (?, ?, \'message_prefix\')')
        .bind(w.purgeId, `extra/p${i}`)
        .run()
    }
  }
  /** The rows phase, to its end, on the uncounted engine. */
  const rowsPhase = async () => {
    for (;;) if ((await runPurge(e.binding as never, w.purgeId, { clock, maxChunks: 1 })).phase === 'rows_done') break
  }

  it('the idle stage costs one query, out of a slice of half what the idle rail sweep left', async () => {
    await e.d1!.prepare('delete from connection_purges').run()
    await tick()
    expect(stage.calls).toEqual([{ slice: IDLE_SLICE, spent: 1 }])
  })

  // [[CORE929]] group 5: the claim with D10's eligibility and D9's `lapsed` record is still the runner's `COST.claim` of 2 (its reads are one batch, its
  // lapsed record and its lease one unit), measured through the real claim on the counted binding: a claim that also records a lapsed failure costs what a plain one does.
  it('a claim costs 2 with or without a lapsed record in its unit', async () => {
    const claimCost = async () => {
      const m = meter()
      const out = await m.cost(() =>
        runNextJob({ binding: m.binding, objects: m.objects, clock, timeBudgetMs: 0, budget: m.budget }),
      )
      expect(out.value).toMatchObject({ outcome: 'running', kind: 'purge' })
      // The claim, then the lease given up: 2 + 1.
      return out.cost - 1
    }
    expect(await claimCost()).toBe(2)
    await e
      .d1!.prepare('update connection_purges set lease_token = ?, lease_until = ? where id = ?')
      .bind('dead run', new Date(w.now - 2 * 60_000).toISOString(), w.purgeId)
      .run()
    expect(await claimCost()).toBe(2)
    expect(await w.record()).toMatchObject({ failures: 1, last_error_code: 'lapsed' })
  })

  it('one worst-case rows chunk and one worst-case objects call each fit the slice with their renewal', async () => {
    // Multi-version bodies: several objects under every message's prefix.
    for (const p of Object.values(w.fx.parts))
      if (p.contentKey) for (const v of [2, 3, 4]) await bucket.put(`${p.contentKey}/v${v}/body.md`, 'x')
    const m = meter()
    const rows: number[] = []
    for (;;) {
      const out = await m.cost(() =>
        runPurge(m.binding, w.purgeId, { clock, chunkSize: PURGE_TICK_CHUNK_SIZE, maxChunks: 1 }),
      )
      rows.push(out.cost)
      if (out.value.phase === 'rows_done') break
    }
    const rowsRead = await m.cost(() => runPurge(m.binding, w.purgeId, { clock, maxChunks: 1 }))
    await worstObjects()
    // The check really reads D1, through the counted binding: one query per delete call (CORE928 review).
    await e
      .d1!.prepare('update connection_purges set lease_token = ?, lease_until = ? where id = ?')
      .bind('t', new Date(w.now + 20 * 60_000).toISOString(), w.purgeId)
      .run()
    const check = leaseCheck(m.binding, { kind: 'purge', id: w.purgeId, token: 't' }, clock)
    const objects: number[] = []
    for (;;) {
      const out = await m.cost(() =>
        runPurgeObjects(m.binding, w.purgeId, m.objects, { maxKeys: JOB_TICK_MAX_KEYS, check }),
      )
      objects.push(out.cost)
      if (out.value.phase === 'done') break
    }
    // The worst: a chunk reads, writes and asks what is next; a call lists each of its message prefixes and then makes one lease check, one delete call
    // and one forget unit for all of them (CORE928): the runner's model is the measured call, a query for query.
    expect(Math.max(...rows)).toBe(4)
    expect(rowsRead.cost).toBe(1)
    expect(objects[0]).toBe(objectsCallCost('purge', JOB_TICK_MAX_KEYS))
    expect(Math.max(...objects)).toBe(objectsCallCost('purge', JOB_TICK_MAX_KEYS))
    expect(Math.max(...rows) + RENEW).toBeLessThanOrEqual(IDLE_SLICE)
    expect(Math.max(...objects) + RENEW).toBeLessThanOrEqual(IDLE_SLICE)
    // And a run that starts on the objects phase still reaches its call: claim, renewal, the rows-done read, renewal, the call, and the done write.
    expect(2 + RENEW + rowsRead.cost + RENEW + Math.max(...objects) + 2).toBeLessThanOrEqual(IDLE_SLICE)
  })

  it.each([
    ['the slice at 50', IDLE_SLICE],
    ['a slice with room for the rows phase alone', 12],
  ])('no run spends more than %s, whatever it does', async (_name, limit) => {
    const m = meter()
    const outcomes: string[] = []
    let widest = 0
    await rowsPhase()
    await worstObjects()
    for (let i = 0; i < 12; i++) {
      const budget = new TickBudget(limit)
      const binding = d1Binding(countD1(countD1(e.d1!, budget), m.budget), {
        organizationId: e.organizationId,
        authProvider: e.authProvider,
        authOrgId: e.authOrgId,
      })
      const store = r2ObjectStore(countCalls(bucket as R2BucketLike, ['list', 'delete'], budget))
      let listed = 0
      const objects: ObjectStore = {
        ...store,
        list: async (prefix) => {
          const found = await store.list(prefix)
          if (found.length > 0) listed++
          return found
        },
      }
      now += 60_000
      const out = await runNextJob({
        binding,
        objects,
        clock: () => new Date(now),
        budget,
        chunkSize: PURGE_TICK_CHUNK_SIZE,
        maxKeys: JOB_TICK_MAX_KEYS,
      })
      expect(budget.used, `run ${i}: ${out.outcome}`).toBeLessThanOrEqual(limit)
      outcomes.push(out.outcome)
      widest = Math.max(widest, listed)
      if (out.outcome === 'done') break
    }
    // At the full slice a run reached an objects call over JOB_TICK_MAX_KEYS prefix keys that all held objects: the model is what bounds it.
    if (limit === IDLE_SLICE) expect(widest).toBe(JOB_TICK_MAX_KEYS)
    // ... and its run ends in the done write within the same slice: a model that undercounts the call defers that write to a second run.
    if (limit === IDLE_SLICE) expect(outcomes).toEqual(['done'])
    expect(outcomes.at(-1)).toBe(limit === IDLE_SLICE ? 'done' : 'running')
    expect(outcomes).not.toContain('failed')
  })

  it('a whole tick, the stage included, stays within its 50', async () => {
    const used: number[] = []
    for (let i = 0; i < 60 && (await record()).status !== 'done'; i++) {
      const total = new TickBudget(1_000_000)
      await tick({
        DB: countD1(e.d1!, total),
        CONTROL_DB: countD1(e.control!, total),
        BODIES: countCalls(bucket as R2BucketLike, ['list', 'delete'], total),
      })
      used.push(total.used)
    }
    expect(Math.max(...used)).toBeLessThanOrEqual(50)
  })
})
