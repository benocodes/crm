import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { uuidv7 } from '@vibase/storage'
import { openControlDb, writeControlMarker, MIGRATIONS, type D1Like } from '@vibase/storage-d1'
import { createMigrationTracker, recordMigrations } from '@vibase/storage-d1/test'
import { EXTEND, fileBlobKey, heavyPerson, openErasureKit, type ErasureKit } from '@vibase/api/test/erasure'
import { fakeR2Bucket, type FakeR2Bucket } from '@vibase/api/test/objects'
import { openD1Engine, purgeWorld, type Engine, type PurgeWorld } from '@vibase/api/test/purge'
import { makeWorkerdStepShim } from '@vibase/api/test/workerd-boundary'
import {
  TickBudget,
  dispatchJob,
  r2ObjectStore,
  runJobStep,
  finishJob,
  type JobInstances,
  type JobParams,
  type R2BucketLike,
} from '@vibase/api'
import type { D1WorkerEnv } from './compose.js'
import { countCalls, countD1 } from './count-d1.js'
import { composeD1Worker } from './test/kit.js'

// [[CORE931]] group 1 ([[CORE919]] D1, D16, P1): the composition's `runJobWorkflow`, the body of the `JobWorkflow` class, driven through the workerd step shim on a composed D1 Worker with `JOBS` and `BODIES`
// bound: a claimed purge and a claimed erasure run to `done` (record `done`, lease released), a small step count chains through the env's own `JOBS` binding, and the runtime is resolved only inside steps.

const KEY = Buffer.from(Uint8Array.from({ length: 32 }, (_, i) => i + 1)).toString('base64')

/** The `JOBS` binding as far as the jobs use it; Miniflare accepts a duplicate id, so the binding is a fake (as `job-workflow-kit`'s). */
function fakeJobs() {
  const created: { id: string; params: JobParams }[] = []
  const reads: string[] = []
  const jobs: JobInstances & { created: typeof created; reads: typeof reads } = {
    created,
    reads,
    create: async (o) => void created.push(o),
    get: async (id) => {
      reads.push(id)
      throw new Error('not found')
    },
  }
  return jobs
}

interface Case {
  d1: D1Like
  control: D1Like
  bucket: FakeR2Bucket
  now: number
  definitions?: ReturnType<typeof defs>
  extend?: typeof EXTEND
  record(): Promise<Record<string, unknown>>
  /** What is left to delete, to know the job really worked. */
  left(): Promise<number>
}
const defs = (d: unknown) => d as { definitions: never }

let engine: Engine
let kit: ErasureKit
beforeAll(async () => {
  engine = await openD1Engine()
  kit = await openErasureKit()
  for (const d1 of [engine.d1!, kit.e.d1!]) {
    await createMigrationTracker(d1)
    await recordMigrations(
      d1,
      MIGRATIONS.map((m) => m.name),
    )
  }
}, 60_000)
afterAll(async () => {
  await engine.close()
  await kit.close()
})

const setups: Record<'purge' | 'erasure', () => Promise<Case>> = {
  async purge() {
    const w: PurgeWorld = await purgeWorld(engine)
    await writeControlMarker(openControlDb(engine.control!), engine.organizationId)
    const bucket = fakeR2Bucket()
    for (const p of Object.values(w.fx.parts)) {
      if (p.contentKey) await bucket.put(`${p.contentKey}/v1/body.md`, 'x')
      for (const k of p.keys) await bucket.put(fileBlobKey(k), 'x')
    }
    return {
      d1: engine.d1!,
      control: engine.control!,
      bucket,
      now: w.now,
      record: async () =>
        (await engine.d1!.prepare('select * from connection_purges where id = ?').bind(w.purgeId).first()) as never,
      left: async () =>
        ((await engine.d1!.prepare('select count(*) as n from connection_purge_objects').first()) as { n: number }).n,
    }
  },
  async erasure() {
    await kit.reset()
    await writeControlMarker(openControlDb(kit.e.control!), kit.e.organizationId)
    const id = await heavyPerson(kit)
    const bucket = fakeR2Bucket()
    for (const m of await kit.all('select content_key from messages where content_key is not null'))
      await bucket.put(`${m.content_key as string}/v1/body.md`, 'x')
    for (const f of await kit.all('select storage_key from files'))
      await bucket.put(fileBlobKey(f.storage_key as string), 'x')
    return {
      d1: kit.e.d1!,
      control: kit.e.control!,
      bucket,
      now: Date.parse('2026-12-05T12:00:00.000Z'),
      definitions: kit.definitions as never,
      extend: EXTEND,
      record: async () => (await kit.all('select * from erasures where id = ?', id))[0] as never,
      left: async () => ((await kit.all('select count(*) as n from erasure_objects'))[0] as { n: number }).n,
    }
  },
}

describe.each(['purge', 'erasure'] as const)('the composed runJobWorkflow, a %s (CORE931 group 1)', (kind) => {
  let c: Case
  let tick: { t: number }
  let lines: string[]
  beforeEach(async () => {
    c = await setups[kind]()
    tick = { t: c.now }
    lines = []
    for (const level of ['log', 'warn', 'error'] as const)
      vi.spyOn(console, level).mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(' ')))
  }, 120_000)
  afterEach(() => vi.restoreAllMocks())

  const compose = (jobs: JobInstances | undefined, over: Partial<D1WorkerEnv> = {}) =>
    composeD1Worker(
      {
        DB: c.d1,
        CONTROL_DB: c.control,
        BODIES: c.bucket,
        ...(jobs ? { JOBS: jobs } : {}),
        AUTH_PROVIDER: '',
        CREDENTIALS_KEY: KEY,
        ...over,
      } as D1WorkerEnv,
      {
        ...(c.definitions ? { definitions: c.definitions.definitions } : {}),
        ...(c.extend ? { extend: c.extend } : {}),
        fetch: (async () => new Response(null, { status: 200 })) as typeof fetch,
        clock: () => new Date(tick.t),
        newId: () => uuidv7(new Date(tick.t)),
      },
    )
  /** The dispatcher's claim, as the tick makes it ([[CORE941]]): the lease taken and the instance started on the fake binding. */
  async function claim(jobs: ReturnType<typeof fakeJobs>) {
    // The runtime the dispatcher needs is the one the composed worker resolves; the claim goes through the real `dispatchJob` on the same database.
    const { d1Binding } = await import('@vibase/storage-d1')
    const { readDeployment } = await import('./init-deployment.js')
    const link = (await readDeployment(c.d1))!
    const out = await dispatchJob({
      binding: d1Binding(c.d1, link),
      jobs,
      ...(c.definitions
        ? { definitions: { builtIns: undefined as never, definitions: c.definitions.definitions } }
        : {}),
      clock: () => new Date(tick.t),
    })
    expect(out.outcome).toBe('started')
    return jobs.created[0]!.params
  }

  /** Runs the chain of instances to its end; the next instance of a chain is what the env binding's `create` received. */
  async function untilDone(jobs: ReturnType<typeof fakeJobs>, params: JobParams, stepsPerInstance?: number) {
    let p = params
    const ends: string[] = []
    const names: string[][] = []
    const worker = compose(jobs)
    for (let i = 0; i < 300; i++) {
      const shim = makeWorkerdStepShim()
      const out = await worker.runJobWorkflow({ payload: p }, shim.step, stepsPerInstance ? { stepsPerInstance } : {})
      ends.push(out.end)
      names.push(shim.names)
      if (out.end !== 'chained') break
      const next = jobs.created.at(-1)!
      expect(next.id).toBe(`job-${params.token}-${p.seq + 1}`)
      expect(next.params).toEqual({ ...p, seq: p.seq + 1, phase: expect.stringMatching(/^(rows|objects)$/) })
      // The lease is still the chain's between instances.
      expect(await c.record()).toMatchObject({ lease_token: params.token })
      p = next.params
    }
    return { ends, names }
  }

  it('takes the claimed job to done: the record done, the lease released, the work gone', async () => {
    const jobs = fakeJobs()
    const { ends, names } = await untilDone(jobs, await claim(jobs))
    expect(ends.at(-1)).toBe('done')
    expect(names[0]![0]).toBe('run-0')
    expect(names.at(-1)!.at(-1)).toBe('finish')
    expect(await c.record()).toMatchObject({ status: 'done', lease_token: null, lease_until: null })
    expect(await c.left()).toBe(0)
  }, 240_000)

  it('after its steps an instance chains through the env JOBS binding: same token, seq + 1, the lease held', async () => {
    const jobs = fakeJobs()
    const params = await claim(jobs)
    const shim = makeWorkerdStepShim()
    const out = await compose(jobs).runJobWorkflow({ payload: params }, shim.step, { stepsPerInstance: 1 })
    expect(out).toEqual({ end: 'chained', steps: 2 })
    expect(shim.names).toEqual(['run-0', 'chain'])
    expect(jobs.created.map((x) => x.id)).toEqual([`job-${params.token}-0`, `job-${params.token}-1`])
    // [[CORE941]] 941.1: the chain carries the phase the instance's last step ended in.
    expect(jobs.created[1]!.params).toEqual({ ...params, seq: 1, phase: expect.stringMatching(/^(rows|objects)$/) })
    expect(await c.record()).toMatchObject({ lease_token: params.token })
  }, 240_000)

  it('a chain of instances of two steps each ends with one that finishes: the lease held between them, released at the end', async () => {
    const jobs = fakeJobs()
    const { ends } = await untilDone(jobs, await claim(jobs), 2)
    expect(ends.slice(0, -1).every((e) => e === 'chained')).toBe(true)
    expect(ends.at(-1)).toBe('done')
    expect(jobs.created).toHaveLength(ends.length)
    expect(await c.record()).toMatchObject({ status: 'done', lease_token: null })
  }, 240_000)

  // P1 (930.22, `cloudflare-workflows` Anti-patterns): the runtime reads the env's bindings, so nothing may resolve it outside `step.do`, a replay included.
  it('P1: no binding is read outside a step, counted across a replay', async () => {
    const jobs = fakeJobs()
    const params = await claim(jobs)
    let inStep = false
    const outside: string[] = []
    let inside = 0
    let armed = false
    const env = new Proxy(
      {
        DB: c.d1,
        CONTROL_DB: c.control,
        BODIES: c.bucket,
        JOBS: jobs,
        AUTH_PROVIDER: '',
        CREDENTIALS_KEY: KEY,
      } as Record<string, unknown>,
      {
        get(target, prop) {
          if (armed && (prop === 'BODIES' || prop === 'JOBS' || prop === 'DB')) {
            if (inStep) inside++
            else outside.push(String(prop))
          }
          return Reflect.get(target, prop)
        },
      },
    )
    const worker = composeD1Worker(env as unknown as D1WorkerEnv, {
      ...(c.definitions ? { definitions: c.definitions.definitions } : {}),
      ...(c.extend ? { extend: c.extend } : {}),
      fetch: (async () => new Response(null, { status: 200 })) as typeof fetch,
      clock: () => new Date(tick.t),
      newId: () => uuidv7(new Date(tick.t)),
    })
    armed = true
    const shim = makeWorkerdStepShim()
    const guarded = {
      ...shim.step,
      do: ((name: string, a: unknown, b?: () => Promise<unknown>) => {
        const body = (typeof a === 'function' ? a : b) as () => Promise<unknown>
        const wrapped = async () => {
          inStep = true
          try {
            return await body()
          } finally {
            inStep = false
          }
        }
        return typeof a === 'function'
          ? shim.step.do(name, wrapped as never)
          : shim.step.do(name, a as never, wrapped as never)
      }) as typeof shim.step.do,
    }
    // A replay: the same instance is run again from its first step after a partial run (a step that threw after its work, retried by the engine).
    await worker.runJobWorkflow({ payload: params }, guarded, { stepsPerInstance: 1 })
    await worker.runJobWorkflow({ payload: params }, guarded, { stepsPerInstance: 1 })
    expect(inside).toBeGreaterThan(0)
    expect(outside).toEqual([])
  }, 240_000)

  it('a Worker without JOBS or without BODIES throws from the step (retryable), not from the class', async () => {
    const params: JobParams = { kind, job_id: uuidv7(new Date(tick.t)), token: 'tok', seq: 0 }
    const run = (w: ReturnType<typeof compose>) =>
      w.runJobWorkflow({ payload: params }, makeWorkerdStepShim({ retries: 0 }).step)
    await expect(run(compose(undefined))).rejects.toThrow(/JOBS Workflow binding is missing/)
    await expect(run(compose(fakeJobs(), { BODIES: undefined }))).rejects.toThrow(/BODIES bucket is missing/)
  })

  // 931.13: the composition does not charge the resolve's reads to the step's budget (`JOB_STEP_RESERVE` is their room), so what keeps a step inside Free's 50 calls is measured here: every
  // real call on DB, BODIES and JOBS inside one `step.do`, the resolve included, at the default `CRON_TICK_BUDGET`, over a whole job (the objects phase included).
  it('one step makes at most 50 calls on DB, BODIES and JOBS, resolve included, at the default CRON_TICK_BUDGET', async () => {
    const jobs = fakeJobs()
    const params = await claim(jobs)
    const real = new TickBudget(Number.MAX_SAFE_INTEGER)
    const bucketMethods = ['list', 'delete', 'get', 'put'] as const
    const worker = compose(countCalls(jobs, ['create', 'get'], real), {
      DB: countD1(c.d1, real),
      BODIES: countCalls(c.bucket, bucketMethods, real),
    })
    const perStep: number[] = []
    const shim = makeWorkerdStepShim()
    const measured = {
      ...shim.step,
      do: ((name: string, a: unknown, b?: () => Promise<unknown>) => {
        const body = (typeof a === 'function' ? a : b) as () => Promise<unknown>
        const wrapped = async () => {
          const before = real.used
          try {
            return await body()
          } finally {
            perStep.push(real.used - before)
          }
        }
        return typeof a === 'function'
          ? shim.step.do(name, wrapped as never)
          : shim.step.do(name, a as never, wrapped as never)
      }) as typeof shim.step.do,
    }
    let p = params
    for (let i = 0; i < 300; i++) {
      const out = await worker.runJobWorkflow({ payload: p }, measured, { stepsPerInstance: 200 })
      if (out.end !== 'chained') {
        expect(out.end).toBe('done')
        break
      }
      p = jobs.created.at(-1)!.params
    }
    expect(await c.record()).toMatchObject({ status: 'done' })
    expect(perStep.length).toBeGreaterThan(2)
    expect(Math.max(...perStep)).toBeGreaterThan(10)
    expect(Math.max(...perStep)).toBeLessThanOrEqual(50)
  }, 240_000)
})

// [[CORE941]] group 5 ([[CORE919]] D15), [[CORE942]]: the upgrade. A database an earlier release left mid-purge or mid-erasure is taken to `done` by the dispatcher and the Workflow with no conversion: the lease
// the earlier run released is not held, `running` and `queued` records with progress are both claimed, and a live lease written by the earlier release is honoured until it lapses ([[CORE929]] D9). The mid-state is
// built without the retired runner: the engines driven by a step under a lease, which is then released, as the old run's end left it (942, D15's proof kept).
describe.each(['purge', 'erasure'] as const)(
  'the upgrade: a %s an earlier release left part-way (CORE941 group 5, D15)',
  (kind) => {
    const table = kind === 'purge' ? 'connection_purges' : 'erasures'
    let c: Case
    let tick: { t: number }
    beforeEach(async () => {
      c = await setups[kind]()
      tick = { t: c.now }
      for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => {})
    }, 120_000)
    afterEach(() => vi.restoreAllMocks())

    const compose = (jobs: JobInstances) =>
      composeD1Worker(
        {
          DB: c.d1,
          CONTROL_DB: c.control,
          BODIES: c.bucket,
          JOBS: jobs,
          AUTH_PROVIDER: '',
          CREDENTIALS_KEY: KEY,
        } as D1WorkerEnv,
        {
          ...(c.definitions ? { definitions: c.definitions.definitions } : {}),
          ...(c.extend ? { extend: c.extend } : {}),
          fetch: (async () => new Response(null, { status: 200 })) as typeof fetch,
          clock: () => new Date(tick.t),
          newId: () => uuidv7(new Date(tick.t)),
        },
      )
    const progressOf = async () => {
      const r = await c.record()
      return { progress: JSON.parse(r.progress as string), counts: r.counts ? JSON.parse(r.counts as string) : null }
    }
    /**
     * The state the old runner's run left: the engines driven by one step under a claimed lease on a small call budget (so it makes one call), then the lease
     * released, which is what that run's end did. The claim also made the record `running`, as it did.
     */
    async function midRun(budget: number) {
      const { d1Binding } = await import('@vibase/storage-d1')
      const { readDeployment } = await import('./init-deployment.js')
      const link = (await readDeployment(c.d1))!
      const b = new TickBudget(budget)
      tick.t += 60_000
      const jobs = fakeJobs()
      const binding = d1Binding(countD1(c.d1, b), link)
      const definitions = c.definitions ? (c.definitions as never) : undefined
      const claimed = await dispatchJob({ binding, jobs, definitions, clock: () => new Date(tick.t), budget: b })
      if (claimed.outcome !== 'started') return claimed.outcome
      const runtime = {
        binding,
        objects: r2ObjectStore(countCalls(c.bucket as unknown as R2BucketLike, ['list', 'delete'], b)),
        definitions,
        clock: () => new Date(tick.t),
        budget: b,
        chunkSize: 2,
        maxKeys: 1,
      }
      const params = jobs.created[0]!.params
      const out = await runJobStep(runtime, params, 'rows')
      if (out.outcome === 'done') await finishJob(runtime, params)
      await c.d1
        .prepare(`update ${table} set lease_token = null, lease_until = null where id = ? and lease_token = ?`)
        .bind(params.job_id, params.token)
        .run()
      return out.outcome
    }
    async function dispatchAndRun() {
      const jobs = fakeJobs()
      const { d1Binding } = await import('@vibase/storage-d1')
      const { readDeployment } = await import('./init-deployment.js')
      const out = await dispatchJob({
        binding: d1Binding(c.d1, (await readDeployment(c.d1))!),
        jobs,
        ...(c.definitions
          ? { definitions: { builtIns: undefined as never, definitions: c.definitions.definitions } }
          : {}),
        clock: () => new Date(tick.t),
      })
      expect(out.outcome).toBe('started')
      const worker = compose(jobs)
      let p = jobs.created[0]!.params
      for (let i = 0; i < 300; i++) {
        const done = await worker.runJobWorkflow({ payload: p }, makeWorkerdStepShim().step, { stepsPerInstance: 3 })
        if (done.end !== 'chained') {
          expect(done.end).toBe('done')
          return
        }
        p = jobs.created.at(-1)!.params
      }
      throw new Error('not done')
    }

    /** What an uninterrupted run leaves: the bar the resumed run is held to. */
    async function reference() {
      await dispatchAndRun()
      const end = { ...(await progressOf()), objects: c.bucket.objects.size }
      expect((await c.record()).status).toBe('done')
      c = await setups[kind]()
      tick = { t: c.now }
      return end
    }

    it.each([
      ['rows', 'the state after a rows call'],
      ['objects', 'the state after an objects call'],
    ] as const)(
      'mid-%s: %s; the dispatcher claims it and the Workflow takes it to done, with the same progress, counts and every object gone',
      async (where, _why) => {
        const bar = await reference()
        const total = c.bucket.objects.size
        // Steps under a lease, released each time, until the job has moved into the phase asked for and not finished (the step keeps `JOB_STEP_RESERVE` in hand: 3 more than the old runner needed).
        const budget = (where === 'rows' ? (kind === 'purge' ? 10 : 17) : kind === 'purge' ? 16 : 26) + 3
        for (let i = 0; i < 400; i++) {
          const out = await midRun(budget)
          expect(['more', 'done']).toContain(out)
          const objectsStarted = c.bucket.objects.size < total
          if (where === 'rows' ? Object.keys((await progressOf()).progress).length > 0 : objectsStarted) break
        }
        const mid = await c.record()
        expect(mid.status).not.toBe('done')
        expect(mid.lease_token).toBeNull()
        expect(Object.keys(JSON.parse(mid.progress as string)).length).toBeGreaterThan(0)
        if (where === 'objects') {
          expect(c.bucket.objects.size).toBeLessThan(total)
          expect(c.bucket.objects.size).toBeGreaterThan(bar.objects)
        } else {
          expect(c.bucket.objects.size).toBe(total)
        }
        // Brought to this state by steps under a released lease; now the dispatcher and the composition's `runJobWorkflow`.
        await dispatchAndRun()
        expect(await c.record()).toMatchObject({ status: 'done', lease_token: null, lease_until: null })
        expect({ ...(await progressOf()), objects: c.bucket.objects.size }).toEqual(bar)
        expect(await c.left()).toBe(0)
      },
      480_000,
    )

    it('a live lease written by the earlier release is honoured until it lapses: no instance is created, then one lapsed failure and a claim after its back-off', async () => {
      const jobs = fakeJobs()
      const { d1Binding } = await import('@vibase/storage-d1')
      const { readDeployment } = await import('./init-deployment.js')
      const dispatch = async () =>
        dispatchJob({
          binding: d1Binding(c.d1, (await readDeployment(c.d1))!),
          jobs,
          ...(c.definitions
            ? { definitions: { builtIns: undefined as never, definitions: c.definitions.definitions } }
            : {}),
          clock: () => new Date(tick.t),
        })
      const id = (await c.record()).id as string
      // An earlier run in flight: it holds the lease for 20 minutes.
      await c.d1
        .prepare(`update ${table} set lease_token = ?, lease_until = ? where id = ?`)
        .bind('old-run', new Date(tick.t + 20 * 60_000).toISOString(), id)
        .run()
      expect(await dispatch()).toEqual({ outcome: 'held' })
      tick.t += 19 * 60_000
      expect(await dispatch()).toEqual({ outcome: 'held' })
      expect(jobs.created).toEqual([])
      expect(await c.record()).toMatchObject({ lease_token: 'old-run', failures: 0 })
      // It lapses without a release: one `lapsed` failure, the job waits out its back-off, then it is claimed.
      tick.t += 90_000
      expect(await dispatch()).toEqual({ outcome: 'backoff' })
      expect(await c.record()).toMatchObject({ failures: 1, last_error_code: 'lapsed', lease_token: null })
      expect(jobs.created).toEqual([])
      tick.t += 60_000
      expect((await dispatch()).outcome).toBe('started')
      expect(jobs.created).toHaveLength(1)
      await dispatchAndRunFrom(jobs)
    }, 240_000)

    async function dispatchAndRunFrom(jobs: ReturnType<typeof fakeJobs>) {
      const worker = compose(jobs)
      let p = jobs.created[0]!.params
      for (let i = 0; i < 300; i++) {
        const done = await worker.runJobWorkflow({ payload: p }, makeWorkerdStepShim().step, { stepsPerInstance: 3 })
        if (done.end !== 'chained') {
          expect(done.end).toBe('done')
          break
        }
        p = jobs.created.at(-1)!.params
      }
      expect(await c.record()).toMatchObject({ status: 'done', failures: 0 })
    }
  },
)
