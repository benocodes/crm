import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { uuidv7 } from '@vibase/storage'
import { d1Binding, openControlDb, writeControlMarker, type D1Like, type D1PreparedLike } from '@vibase/storage-d1'
import { createMigrationTracker, recordMigrations } from '@vibase/storage-d1/test'
import { MIGRATIONS } from '@vibase/storage-d1'
import { fakeR2Bucket, type FakeR2Bucket } from '@vibase/api/test/objects'
import {
  all,
  dump,
  fileBlobKey,
  openD1Engine,
  runPurge,
  runPurgeObjects,
  purgeWorld,
  type Engine,
  type PurgeWorld,
} from '@vibase/api/test/purge'
import {
  type JobInstances,
  type JobParams,
  JOB_STEP_MAX_KEYS,
  JOB_STEP_RESERVE,
  dispatchJob,
  objectsCallCost,
  leaseCheck,
  runJobStep,
  TickBudget,
  r2ObjectStore,
  type ObjectStore,
  type R2BucketLike,
} from '@vibase/api'
import { JOB_DISPATCH_COST, type D1WorkerEnv } from './compose.js'
import { countCalls, countD1 } from './count-d1.js'
import { composeD1Worker } from './test/kit.js'

// [[CHN868]] groups 1 and 2 ([[CHN857]] §E, 860.20, 860.21), [[CORE942]]: the purge job as the job stage of the minute rail tick (which only dispatches), on a real D1 with a fake R2 bucket,
// over a populated, disconnected mailbox whose record the purge kit queued; and what each of its calls costs against a Workflow step's budget.

/** What each dispatch of the tick's job stage was handed and what it spent of it. */
const stage = vi.hoisted(() => ({
  calls: [] as { budget: number; spent: number }[],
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
    dispatchJob: async (options: Parameters<typeof real.dispatchJob>[0]) => {
      // `deferred` needs a rail sweep that all but spends the tick, so it is answered here; the dispatcher's own side of it is `job-dispatch`'s.
      if (stage.forced) return stage.forced
      const budget = options.budget?.remaining() ?? Number.POSITIVE_INFINITY
      const out = await real.dispatchJob(options)
      stage.calls.push({ budget, spent: budget - (options.budget?.remaining() ?? 0) })
      return out
    },
  }
})

/** What a Workflow step is handed at the floor of `CRON_TICK_BUDGET` (50): the whole of it, with the step's own lease read counted against it ([[CORE942]]: the pre-switch tick's half-slice is gone). */
const STEP_BUDGET = 50
/** What a step reads before it asks anything: its lease. */
const READ = 1
const CRON = '* * * * *'
const KEY = Buffer.from(Uint8Array.from({ length: 32 }, (_, i) => i + 1)).toString('base64')

/** The `JOBS` binding as far as the jobs use it; Miniflare accepts a duplicate id, so the binding is a fake. */
function fakeJobs(over: Partial<JobInstances> = {}) {
  const created: { id: string; params: JobParams }[] = []
  const out: JobInstances & { created: typeof created } = {
    created,
    create: async (o) => void created.push(o),
    get: async () => {
      throw new Error('not found')
    },
    ...over,
  }
  return out
}
/** The bucket calls an engine makes; the tick's job stage makes none. */
let engineLog: string[]
const spyOn = (b: FakeR2Bucket): FakeR2Bucket =>
  new Proxy(b, {
    get(target, prop) {
      const value = Reflect.get(target, prop)
      if ((prop === 'list' || prop === 'delete') && typeof value === 'function')
        return (...a: unknown[]) => {
          engineLog.push(String(prop))
          return (value as (...x: unknown[]) => unknown).apply(target, a)
        }
      return value
    },
  })

let e: Engine
let jobs: ReturnType<typeof fakeJobs>
let w: PurgeWorld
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
  jobs = fakeJobs()
  engineLog = []
  fetches = []
  w = await purgeWorld(e)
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
      BODIES: spyOn(bucket),
      JOBS: jobs,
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
const purgeLines = () => lines.filter((l) => /\b(purge|jobs|job)\b/i.test(l))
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

describe('the job stage on the tick only dispatches (CORE941 D3, P1)', () => {
  /** Every call the engine could make on the bucket; the tick makes none. */
  const engineCalls = () => engineLog.length
  it('dispatches a queued purge: one JOBS.create of job-<token>-0 with the claimed lease, and no engine call on the tick', async () => {
    const before = await dump(e)
    const objectsBefore = bucket.objects.size
    await tick()
    expect(jobs.created).toHaveLength(1)
    const { id, params } = jobs.created[0]!
    expect(params).toEqual({ kind: 'purge', job_id: w.purgeId, token: params.token, seq: 0 })
    expect(id).toBe(`job-${params.token}-0`)
    expect(purgeLines()).toEqual([line(`dispatched ${w.purgeId}`)])
    expect(lines.join('\n')).not.toContain(params.token)
    noContent()
    // The lease is taken for the instance; nothing is deleted, listed or removed by the tick.
    expect(await record()).toMatchObject({ lease_token: params.token })
    expect(engineCalls()).toBe(0)
    expect((await dump(e)).messages).toEqual(before.messages)
    expect(bucket.objects.size).toBe(objectsBefore)
  })

  it('the next tick finds the lease held and creates no second instance', async () => {
    await tick()
    await tick()
    expect(purgeLines()).toEqual([line('held')])
    expect(jobs.created).toHaveLength(1)
  })

  it('is handed its pinned cost, not a half-slice, and spends only what it used', async () => {
    await tick()
    expect(stage.calls).toEqual([{ budget: JOB_DISPATCH_COST, spent: 3 }])
  })

  it('without the JOBS binding nothing runs: one line says so, no engine call, the record untouched', async () => {
    const before = await dump(e)
    await tick({ JOBS: undefined })
    expect(purgeLines()).toEqual([`[cron] ${CRON}: jobs skipped, the JOBS Workflow binding is missing`])
    expect(stage.calls).toEqual([])
    expect(jobs.created).toEqual([])
    expect(engineCalls()).toBe(0)
    expect((await dump(e)).connection_purges).toEqual(before.connection_purges)
    expect((await dump(e)).messages).toEqual(before.messages)
  })

  it('with no bodies bucket nothing is dispatched, and today’s line says so', async () => {
    const before = await dump(e)
    await tick({ BODIES: undefined })
    expect(purgeLines()).toEqual([line('skipped, the BODIES bucket is missing')])
    expect(stage.calls).toEqual([])
    expect(jobs.created).toEqual([])
    expect((await dump(e)).connection_purges).toEqual(before.connection_purges)
  })

  it('a throw of the stage leaves dispatch and the sender run, and the tick rethrows it', async () => {
    const DB = onBatch(e.d1!, /from "connection_purges"/, 1, broken)
    await expect(tick({ DB })).rejects.toThrow('D1 is unavailable')
    expect(purgeLines()).toHaveLength(1)
    expect(purgeLines()[0]).toMatch(/^\[cron\] \* \* \* \* \*: job dispatch failed: \w+$/)
    expect(lines.some((l) => l.includes('webhooks dispatched'))).toBe(true)
    expect(lines.some((l) => l.includes('webhooks sent'))).toBe(true)
  })

  it('a webhook dispatch throw leaves the stage run', async () => {
    stage.dispatchThrows = true
    await expect(tick()).rejects.toThrow('dispatch is broken')
    expect(lines.join('\n')).toContain('webhook dispatch failed')
    expect(purgeLines()).toEqual([line(`dispatched ${w.purgeId}`)])
    expect(jobs.created).toHaveLength(1)
  })

  it('a failed create is an error line with the code, the lease is given up and the tick does not throw', async () => {
    jobs = fakeJobs({
      create: async () => {
        throw Object.assign(new Error('orgs/x for pat@y.test'), { code: 'workflows_down' })
      },
    })
    const errors = vi.mocked(console.error)
    await tick()
    expect(purgeLines()).toEqual([
      `[cron] ${CRON}: job dispatch: the instance was not created (workflows_down)`,
      line(`create_failed ${w.purgeId}`),
    ])
    expect(errors.mock.calls.map((c) => String(c[0]))).toContain(line(`create_failed ${w.purgeId}`))
    noContent()
    expect(await record()).toMatchObject({ lease_token: null })
  })

  it('a throw before the stage does not stop it', async () => {
    // The rail's expiry sweep is the first unit of the tick that reads action requests.
    const DB = onBatch(e.d1!, /from "action_requests"/, 1, broken)
    await expect(tick({ DB })).rejects.toThrow()
    expect(lines.some((l) => l.startsWith(`[cron] ${CRON}: failed:`))).toBe(true)
    expect(purgeLines()).toEqual([line(`dispatched ${w.purgeId}`)])
  })

  it('the stage runs whatever the control-plane condition', async () => {
    await tick({ CONTROL_DB: undefined })
    expect(lines.some((l) => l.includes('webhooks skipped'))).toBe(true)
    expect(purgeLines()).toEqual([line(`dispatched ${w.purgeId}`)])
  })

  it('the stage stays behind the tick gates', async () => {
    await e.d1!.prepare('delete from d1_migrations where name = ?').bind(MIGRATIONS.at(-1)!.name).run()
    try {
      await tick()
      expect(purgeLines()).toEqual([])
      expect((await record()).status).toBe('queued')
      expect(jobs.created).toEqual([])
    } finally {
      await recordMigrations(e.d1!, [MIGRATIONS.at(-1)!.name])
    }
  })

  it('an idle tick says so', async () => {
    await e.d1!.prepare('delete from connection_purges').run()
    await tick()
    expect(purgeLines()).toEqual([line('idle')])
    expect(jobs.created).toEqual([])
  })

  it('a dispatch with no room to claim says it is deferred', async () => {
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
    expect(jobs.created).toEqual([])
  })
})

// Withdrawn with the switch (CORE941 P5): "successive ticks take a queued purge to done", "a failed purge names its id and code", "a lost lease names its id". A job no longer runs on the tick.
// Counterparts: the Workflow runs it to `done` (`job-workflow.integration.d1.test.ts`, `compose-jobs.test.ts`, `smoke:worker`), a failure is recorded and answered as data by the step
// (`job-step-failures.integration.d1.test.ts`: `connection_live`), and a lost lease ends the instance (`job-step.integration.d1.test.ts`).

// Re-based by CORE942 (the in-tick runner and its half-slice of 21 at `CRON_TICK_BUDGET` 50 are gone): the cost pins measure a Workflow step (`runJobStep` with the real lease check, at
// `JOB_STEP_MAX_KEYS`, whole budget of 50), "no run spends more than the slice" is "no step spends more than", and the claim's cost is measured through `dispatchJob`.
describe('what a step costs at CRON_TICK_BUDGET 50 (P2)', () => {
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
  /** The write that ends a step. */
  const CLOSING = 1
  /**
   * The worst objects call: exactly JOB_STEP_MAX_KEYS prefix keys (a blob is one derived key and needs no list), each holding an object, so one call
   * takes them all and ends the job.
   */
  const worstObjects = async () => {
    await e.d1!.prepare('delete from connection_purge_objects').run()
    for (let i = 0; i < JOB_STEP_MAX_KEYS; i++) {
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

  it('the idle stage costs one query, out of its pinned budget', async () => {
    await e.d1!.prepare('delete from connection_purges').run()
    await tick()
    expect(stage.calls).toEqual([{ budget: JOB_DISPATCH_COST, spent: 1 }])
  })

  // [[CORE929]] group 5: the claim with D10's eligibility and D9's `lapsed` record is still `COST.claim` of 2 (its reads are one batch, its lapsed record and its lease one unit),
  // measured through the real dispatcher on the counted binding (the instance's creation is the fake JOBS binding, not D1 or R2): a claim that also records a lapsed failure costs what a plain one does.
  it('a claim costs 2 with or without a lapsed record in its unit', async () => {
    const claimCost = async () => {
      const m = meter()
      const out = await m.cost(() =>
        dispatchJob({ binding: m.binding, jobs: fakeJobs(), clock, budget: m.budget, definitions: undefined }),
      )
      expect(out.value).toMatchObject({ outcome: 'started', kind: 'purge' })
      return out.cost
    }
    expect(await claimCost()).toBe(2)
    await e
      .d1!.prepare('update connection_purges set lease_token = ?, lease_until = ? where id = ?')
      .bind('dead run', new Date(w.now - 2 * 60_000).toISOString(), w.purgeId)
      .run()
    expect(await claimCost()).toBe(2)
    expect(await w.record()).toMatchObject({ failures: 1, last_error_code: 'lapsed' })
  })

  it('one worst-case rows chunk and one worst-case objects call each fit a step with their renewal, at maxKeys', async () => {
    // Multi-version bodies: several objects under every message's prefix.
    for (const p of Object.values(w.fx.parts))
      if (p.contentKey) for (const v of [2, 3, 4]) await bucket.put(`${p.contentKey}/v${v}/body.md`, 'x')
    const m = meter()
    const rows: number[] = []
    for (;;) {
      const out = await m.cost(() => runPurge(m.binding, w.purgeId, { clock, maxChunks: 1 }))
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
        runPurgeObjects(m.binding, w.purgeId, m.objects, { maxKeys: JOB_STEP_MAX_KEYS, check }),
      )
      objects.push(out.cost)
      if (out.value.phase === 'done') break
    }
    // The worst: a chunk reads, writes and asks what is next; a call lists each of its message prefixes and then makes one lease check, one delete call
    // and one forget unit for all of them (CORE928): the step's model is the measured call, a query for query.
    expect(Math.max(...rows)).toBe(4)
    expect(rowsRead.cost).toBe(1)
    expect(objects[0]).toBe(objectsCallCost('purge', JOB_STEP_MAX_KEYS))
    expect(Math.max(...objects)).toBe(objectsCallCost('purge', JOB_STEP_MAX_KEYS))
    // The step's lease read, its renewal, the call, the write that ends the step and the reserve it keeps in hand, within the budget at the floor.
    expect(READ + RENEW + Math.max(...rows) + CLOSING + JOB_STEP_RESERVE).toBeLessThanOrEqual(STEP_BUDGET)
    expect(READ + RENEW + Math.max(...objects) + CLOSING + JOB_STEP_RESERVE).toBeLessThanOrEqual(STEP_BUDGET)
  })

  it.each([
    ['the budget at the floor, 50', STEP_BUDGET],
    ['a budget with room for the rows phase alone', 12],
  ])('no step spends more than %s, whatever it does', async (_name, limit) => {
    const jobsFake = fakeJobs()
    expect(await dispatchJob({ binding: e.binding as never, jobs: jobsFake, clock })).toMatchObject({
      outcome: 'started',
    })
    const params = jobsFake.created[0]!.params
    await rowsPhase()
    await worstObjects()
    const outcomes: string[] = []
    let widest = 0
    let phase: 'rows' | 'objects' = 'rows'
    for (let i = 0; i < 12; i++) {
      const budget = new TickBudget(limit)
      const binding = d1Binding(countD1(e.d1!, budget), {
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
      const out = await runJobStep({ binding, objects, clock, budget, maxKeys: JOB_STEP_MAX_KEYS }, params, phase)
      phase = out.phase
      expect(budget.used, `step ${i}: ${out.outcome}`).toBeLessThanOrEqual(limit)
      outcomes.push(out.outcome)
      widest = Math.max(widest, listed)
      if (out.outcome === 'done') break
    }
    // At the floor a step reached an objects call over JOB_STEP_MAX_KEYS prefix keys that all held objects: the model is what bounds it. The rows-done read
    // leaves too little for that call in the same step (50 less the lease read, two renewals and the read, against the call, its closing write and the reserve), so it is the next step's.
    if (limit === STEP_BUDGET) {
      expect(widest).toBe(JOB_STEP_MAX_KEYS)
      expect(outcomes).toEqual(['more', 'done'])
    } else {
      expect(outcomes.at(-1)).toBe('more')
      expect(widest).toBe(0)
    }
    expect(outcomes).not.toContain('failed')
  })

  it('a whole tick, the stage included, stays within its 50', async () => {
    const used: number[] = []
    // The tick that dispatches, then ticks that find the lease held (the instance does the work, off the tick).
    for (let i = 0; i < 3; i++) {
      const total = new TickBudget(1_000_000)
      await tick({
        DB: countD1(e.d1!, total),
        CONTROL_DB: countD1(e.control!, total),
        BODIES: countCalls(bucket as R2BucketLike, ['list', 'delete'], total),
        JOBS: countCalls(jobs, ['create', 'get'], total),
      })
      used.push(total.used)
    }
    expect(jobs.created).toHaveLength(1)
    expect(Math.max(...used)).toBeLessThanOrEqual(50)
  })
})
