import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { uuidv7 } from '@vibase/storage'
import { d1Binding, openControlDb, writeControlMarker, type D1Like, type D1PreparedLike } from '@vibase/storage-d1'
import { createMigrationTracker, recordMigrations } from '@vibase/storage-d1/test'
import { MIGRATIONS } from '@vibase/storage-d1'
import {
  EXTEND,
  dumpAll,
  fileBlobKey,
  heavyPerson,
  openErasureKit,
  runErasure,
  runErasureObjects,
  type ErasureKit,
} from '@vibase/api/test/erasure'
import { fakeR2Bucket, type FakeR2Bucket } from '@vibase/api/test/objects'
import {
  JOB_TICK_MAX_KEYS,
  TickBudget,
  type JobInstances,
  type JobParams,
  objectsCallCost,
  leaseCheck,
  r2ObjectStore,
  runNextJob,
  type ObjectStore,
  type R2BucketLike,
} from '@vibase/api'
import { JOB_DISPATCH_COST, type D1WorkerEnv } from './compose.js'
import { countCalls, countD1 } from './count-d1.js'
import { readSchemaFile } from './schema-file-module.js'
import { composeD1Worker } from './test/kit.js'

// [[CORE900]] group 4 ([[CORE875]] D24; 893.28, 900.4): an erasure as the job stage of the minute rail tick, on a real D1 with a fake R2 bucket, over
// the heaviest person the engine has (records of every kind, so links dangle and the unlinked phase runs); what its calls cost against the tick's
// budget; and what an invalid attached schema file does.

/** What each dispatch of the job stage was handed and what it spent of it. */
const stage = vi.hoisted(() => ({ calls: [] as { budget: number; spent: number }[] }))
vi.mock('@vibase/api', async (importOriginal) => {
  const real = await importOriginal<typeof import('@vibase/api')>()
  return {
    ...real,
    dispatchJob: async (options: Parameters<typeof real.dispatchJob>[0]) => {
      const budget = options.budget?.remaining() ?? Number.POSITIVE_INFINITY
      const out = await real.dispatchJob(options)
      stage.calls.push({ budget, spent: budget - (options.budget?.remaining() ?? 0) })
      return out
    },
  }
})

/** The slice the stage gets at `CRON_TICK_BUDGET` 50 after a rail sweep with nothing to do: half of what that left. */
const IDLE_SLICE = 21
const CRON = '* * * * *'
const KEY = Buffer.from(Uint8Array.from({ length: 32 }, (_, i) => i + 1)).toString('base64')

/** The `JOBS` binding as far as the jobs use it; Miniflare accepts a duplicate id, so the binding is a fake. */
function fakeJobs() {
  const created: { id: string; params: JobParams }[] = []
  const out: JobInstances & { created: typeof created } = {
    created,
    create: async (o) => void created.push(o),
    get: async () => {
      throw new Error('not found')
    },
  }
  return out
}
let jobs: ReturnType<typeof fakeJobs>
let kit: ErasureKit
let id: string
let bucket: FakeR2Bucket
let now: number
let lines: string[]

beforeAll(async () => {
  kit = await openErasureKit()
  await createMigrationTracker(kit.e.d1!)
  await recordMigrations(
    kit.e.d1!,
    MIGRATIONS.map((m) => m.name),
  )
}, 60_000)
afterAll(() => kit.close())
beforeEach(async () => {
  stage.calls = []
  jobs = fakeJobs()
  await kit.reset()
  await writeControlMarker(openControlDb(kit.e.control!), kit.e.organizationId)
  id = await heavyPerson(kit)
  bucket = fakeR2Bucket()
  for (const m of await kit.all('select content_key from messages where content_key is not null'))
    await bucket.put(`${m.content_key as string}/v1/body.md`, 'x')
  for (const f of await kit.all('select storage_key from files'))
    await bucket.put(fileBlobKey(f.storage_key as string), 'x')
  // Several versions under the prefixes: an objects call lists and deletes them all.
  now = Date.parse('2026-12-05T12:00:00.000Z')
  lines = []
  for (const level of ['log', 'warn', 'error'] as const)
    vi.spyOn(console, level).mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(' ')))
}, 120_000)
afterEach(() => vi.restoreAllMocks())

const worker = (over: Partial<D1WorkerEnv> = {}, deps: Parameters<typeof composeD1Worker>[1] = {}) =>
  composeD1Worker(
    {
      DB: kit.e.d1!,
      CONTROL_DB: kit.e.control!,
      BODIES: bucket,
      JOBS: jobs,
      AUTH_PROVIDER: '',
      CREDENTIALS_KEY: KEY,
      ...over,
    } as D1WorkerEnv,
    {
      definitions: kit.definitions.definitions,
      extend: EXTEND,
      fetch: (async () => new Response(null, { status: 200 })) as typeof fetch,
      clock: () => new Date(now),
      newId: () => uuidv7(new Date(now)),
      ...deps,
    },
  )
/** One tick a minute after the last. */
async function tick(over: Partial<D1WorkerEnv> = {}, deps: Parameters<typeof composeD1Worker>[1] = {}) {
  now += 60_000
  lines = []
  await worker(over, deps).scheduled({ cron: CRON })
}
const jobLines = () => lines.filter((l) => /\b(purge|erasure)\b/i.test(l))
const line = (rest: string) => `[cron] ${CRON}: erasure ${rest}`
const record = async () => (await kit.all('select * from erasures where id = ?', id))[0]!
const noContent = () => {
  for (const l of lines) {
    expect(l).not.toContain('@')
    expect(l).not.toMatch(/Subject|Preview|orgs\//)
  }
}

describe('the job stage on the tick only dispatches an erasure (CORE941 D3)', () => {
  it('dispatches a queued erasure: one JOBS.create of job-<token>-0 with its lease, one line naming the kind, no engine call', async () => {
    const before = await dumpAll(kit, ['erasure_objects', 'contacts', 'messages'] as const)
    await tick()
    expect(jobs.created).toHaveLength(1)
    const { id: instance, params } = jobs.created[0]!
    expect(params).toEqual({ kind: 'erasure', job_id: id, token: params.token, seq: 0 })
    expect(instance).toBe(`job-${params.token}-0`)
    expect(jobLines()).toEqual([line(`dispatched ${id}`)])
    expect(lines.join('\n')).not.toContain(params.token)
    noContent()
    expect(await record()).toMatchObject({ lease_token: params.token })
    // Nothing of the person is removed by the tick.
    expect(await dumpAll(kit, ['erasure_objects', 'contacts', 'messages'] as const)).toEqual(before)
    expect(stage.calls).toEqual([{ budget: JOB_DISPATCH_COST, spent: 3 }])
  })

  it('with an invalid attached schema file no erasure is claimed and nothing is written', async () => {
    const schemaFile = readSchemaFile('{ not json')
    expect(schemaFile.error).toBeDefined()
    const tables = ['erasures', 'erasure_objects', 'contacts', 'messages', 'events'] as const
    const before = await dumpAll(kit, tables)
    await tick({}, { schemaFile, definitions: undefined, extend: undefined })
    expect(jobLines()).toEqual([line(`no_definitions ${id}`)])
    expect(jobs.created).toEqual([])
    expect(vi.mocked(console.error).mock.calls).toEqual([])
    expect(await dumpAll(kit, tables)).toEqual(before)
  })
})

// Withdrawn with the switch (CORE941 P5): "takes a queued erasure to done, one line a tick, each run within its slice" and "a failing object store is logged with the id and class". A job no longer
// runs on the tick. Counterparts: `job-erasure.integration.d1.test.ts` (an erasure run to done by the dispatcher and the step, within a step's cost) and `job-step-failures.integration.d1.test.ts`
// (an objects call's failure recorded as data under the lease, the lease kept) and `job-failures`/`job-delete-lease` (the `object_store` code, never the message; these drive `runNextJob` and move with #942).

describe('what an erasure costs the stage at CRON_TICK_BUDGET 50 (893.28)', () => {
  /** Counts D1 queries (a `batch()` is one) and R2 calls, as the tick does, and records the SQL of each batch. */
  const meter = () => {
    const budget = new TickBudget(1_000_000)
    const sent: string[] = []
    const sqlOf = new WeakMap<object, { sql: string; real: D1PreparedLike }>()
    const wrap = (sql: string, inner: D1PreparedLike): D1PreparedLike => {
      const out = {
        bind: (...v: unknown[]) => wrap(sql, inner.bind(...v)),
        run: () => inner.run(),
        all: () => inner.all(),
        first: () => inner.first(),
      } as D1PreparedLike
      sqlOf.set(out, { sql, real: inner })
      return out
    }
    const real = kit.e.d1!
    const recording: D1Like = {
      prepare: (q: string) => wrap(q, real.prepare(q)),
      batch: (statements: D1PreparedLike[]) => {
        sent.push(...statements.map((s) => sqlOf.get(s)!.sql))
        return real.batch(statements.map((s) => sqlOf.get(s)?.real ?? s))
      },
    }
    const binding = d1Binding(countD1(recording, budget), {
      organizationId: kit.e.organizationId,
      authProvider: kit.e.authProvider,
      authOrgId: kit.e.authOrgId,
    })
    const objects = r2ObjectStore(countCalls(bucket as R2BucketLike, ['list', 'delete'], budget))
    const cost = async <T>(work: () => Promise<T>) => {
      const start = budget.used
      const value = await work()
      return { value, cost: budget.used - start }
    }
    return { budget, binding, objects, cost, sent }
  }
  const clock = () => new Date(now)
  const iso = (ms: number) => new Date(ms).toISOString()
  const RENEW = 1
  /** The claim's reads and commit. */
  const CLAIM = 2
  /** The finish's read and commit. */
  const FINISH = 2
  /** The worst objects call: exactly JOB_TICK_MAX_KEYS prefix keys, each holding an object, so one call takes them all and ends the job. */
  const worstObjects = async () => {
    await kit.e.d1!.prepare('delete from erasure_objects').run()
    for (let i = 0; i < JOB_TICK_MAX_KEYS; i++) {
      await bucket.put(`extra/p${i}/v1/body.md`, 'x')
      await kit.all(
        'insert into erasure_objects (erasure_id, "key", kind) values (?, ?, \'message_prefix\')',
        id,
        `extra/p${i}`,
      )
    }
  }
  /** The rows phase, to its end, on the uncounted engine. */
  const rowsPhase = async () => {
    for (;;)
      if (
        (await runErasure(kit.e.binding as never, id, kit.definitions, { clock, maxChunks: 1 })).phase === 'rows_done'
      )
        break
  }

  it('the worst rows call, the worst objects call and the rows-done read each fit the slice with their renewal', async () => {
    const m = meter()
    const rows: Record<string, number> = {}
    for (;;) {
      const out = await m.cost(() => runErasure(m.binding, id, kit.definitions, { clock, maxChunks: 1 }))
      rows[out.value.phase] = Math.max(rows[out.value.phase] ?? 0, out.cost)
      if (out.value.phase === 'rows_done') break
    }
    // The dangling-links scan is one statement of the batch that says what is next.
    expect(m.sent.some((s) => /from "associations"/i.test(s) && /not exists/i.test(s))).toBe(true)
    expect(Object.keys(rows).length).toBeGreaterThan(3)
    const rowsRead = await m.cost(() => runErasure(m.binding, id, kit.definitions, { clock, maxChunks: 1 }))
    // The worst call lists every key it takes: a blob is one derived key and needs no list, so only prefixes are left.
    await worstObjects()
    // The check really reads D1, through the counted binding: one query per delete call (CORE928 review).
    await kit.all('update erasures set lease_token = ?, lease_until = ? where id = ?', 't', iso(now + 20 * 60_000), id)
    const check = leaseCheck(m.binding, { kind: 'erasure', id, token: 't' }, clock)
    const objects: number[] = []
    for (;;) {
      const out = await m.cost(() =>
        runErasureObjects(m.binding, id, kit.definitions, m.objects, {
          maxKeys: JOB_TICK_MAX_KEYS,
          check,
        }),
      )
      objects.push(out.cost)
      if (out.value.phase === 'done') break
    }
    // The runner's table asks for 12, the most `engine-driver`'s BATCHES pins (893.28); this person's worst call is 10.
    const ROWS_COST = 12
    expect(Math.max(...Object.values(rows))).toBe(10)
    expect(Math.max(...Object.values(rows))).toBeLessThanOrEqual(ROWS_COST)
    expect(rowsRead.cost).toBe(2)
    expect(Math.max(...objects)).toBe(objectsCallCost('erasure', JOB_TICK_MAX_KEYS))
    // Claim, renewal, the rows call and the release.
    expect(CLAIM + RENEW + ROWS_COST + 1).toBeLessThanOrEqual(IDLE_SLICE)
    // A run that starts on the objects phase reaches its call and the done write: claim, renewal, the rows-done read, renewal, the call, the finish.
    expect(CLAIM + RENEW + rowsRead.cost + RENEW + Math.max(...objects) + FINISH).toBeLessThanOrEqual(IDLE_SLICE)
  }, 240_000)

  it.each([
    ['the slice at 50', IDLE_SLICE],
    ['a slice with room for the rows phase alone', 18],
  ])(
    'no run spends more than %s, whatever it does',
    async (_name, limit) => {
      const m = meter()
      const outcomes: string[] = []
      let widest = 0
      await rowsPhase()
      await worstObjects()
      for (let i = 0; i < 400; i++) {
        const budget = new TickBudget(limit)
        const binding = d1Binding(countD1(countD1(kit.e.d1!, budget), m.budget), {
          organizationId: kit.e.organizationId,
          authProvider: kit.e.authProvider,
          authOrgId: kit.e.authOrgId,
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
          definitions: kit.definitions,
          clock,
          budget,
          maxKeys: JOB_TICK_MAX_KEYS,
        })
        expect(budget.used, `run ${i}: ${out.outcome}`).toBeLessThanOrEqual(limit)
        outcomes.push(out.outcome)
        widest = Math.max(widest, listed)
        if (out.outcome === 'done') break
        if (limit !== IDLE_SLICE && i > 60) break
      }
      // At the full slice a run reached an objects call over JOB_TICK_MAX_KEYS prefix keys that all held objects.
      if (limit === IDLE_SLICE) expect(widest).toBe(JOB_TICK_MAX_KEYS)
      // ... and its run ends in the done write within the same slice: a model that undercounts the call defers that write to a second run.
      if (limit === IDLE_SLICE) expect(outcomes).toEqual(['done'])
      expect(outcomes.at(-1)).toBe(limit === IDLE_SLICE ? 'done' : 'running')
      expect(outcomes).not.toContain('failed')
    },
    240_000,
  )
})
