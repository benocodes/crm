// Test-only ([[CORE930]]): one queued job of either kind in a populated database, a settable clock, a counted binding, store and Workflow binding,
// and the fake JOBS binding that Miniflare cannot be (it accepts a duplicate instance id; the "already exists" branches are reached only through a fake).
import type { D1Binding } from '@vibase/storage'
import { d1Binding, type D1Like, type D1PreparedLike } from '@vibase/storage-d1'
import type { ErasureDefinitions } from '../erasures/classify.js'
import { fileBlobKey } from '../messaging/r2-keys.js'
import type { JobInstances, JobParams } from '../jobs/job-dispatch.js'
import { JOB_LEASE_MS, type JobErrorCode, type JobKind } from '../jobs/job-runner.js'
import type { JobDispatchResult } from '../jobs/job-dispatch.js'
import { dispatchJob } from '../jobs/job-dispatch.js'
import { finishJob, runJobStep, type JobPhase, type JobStepResult } from '../jobs/job-step.js'
import { runJobWorkflow, type JobWorkflowRuntime } from '../jobs/workflow-run.js'
import { r2ObjectStore, type ObjectStore } from '../objects/store.js'
import { PURGE_COUNT_NAMES } from '../resources/connection-purges.js'
import { TickBudget } from '../webhooks/budget.js'
import { LINK, openD1Engine, type Engine, type RawRow } from './engines.js'
import { RUN_AT, openEngineKit, world } from './erasure-engine-kit.js'
import { builtInDefinitions } from './job-kit.js'
import { fakeR2Bucket } from './objects.js'
import { PURGE_AT, all, anchor, populate, purgeKit, type Populated, type PurgeKit } from './purge-kit.js'
import { recordingObjectStore, type RecordingStore } from './objects.js'
import { makeWorkerdStepShim } from './workerd-boundary.js'

export const TABLE = { purge: 'connection_purges', erasure: 'erasures' } as const

export interface JobCase {
  kind: JobKind
  e: Engine
  id: string
  store: ObjectStore
  definitions: ErasureDefinitions
  t: { now: number }
  clock: () => Date
  advance(ms: number): void
  record(): Promise<RawRow>
  /** Sets columns of the job's row directly (setup only). */
  set(columns: Record<string, string | number | null>): Promise<void>
  /** Marks the job `done` as the finish write leaves it (setup only). */
  markDone(): Promise<void>
  /** Every row of both job tables and the events, for "nothing was written". */
  snapshot(): Promise<unknown>
  /** The job's own `updated` events. */
  events(): Promise<RawRow[]>
}
export interface JobCases {
  reset(): Promise<JobCase>
  close(): Promise<void>
}

export async function openJobCases(kind: JobKind): Promise<JobCases> {
  if (kind === 'purge') {
    const e = await openD1Engine()
    return {
      close: () => e.close(),
      async reset() {
        const w = await purgeWorld(e)
        return build(kind, e, w.purgeId, w.store, builtInDefinitions(), w)
      },
    }
  }
  const kit = await openEngineKit()
  return {
    close: () => kit.close(),
    async reset() {
      const w = await world(kit)
      const bucket = fakeR2Bucket()
      const store = r2ObjectStore(bucket)
      const gone = new Set(w.removed.messages)
      const goneFiles = new Set(w.removed.files)
      for (const m of await kit.all('select id, content_key from messages'))
        if (gone.has(m.id as string)) await store.put(`${m.content_key as string}/v1/body.md`, 'x')
      for (const f of await kit.all('select id, storage_key from files'))
        if (goneFiles.has(f.id as string)) await store.put(fileBlobKey(f.storage_key as string), 'x')
      const id = await w.queue()
      return build(kind, kit.e, id, store, kit.definitions, { now: Date.parse(RUN_AT) })
    },
  }
}

function build(
  kind: JobKind,
  e: Engine,
  id: string,
  store: ObjectStore,
  definitions: ErasureDefinitions,
  t: { now: number },
): JobCase {
  const table = TABLE[kind]
  return {
    kind,
    e,
    id,
    store,
    definitions,
    t,
    clock: () => new Date(t.now),
    advance: (ms) => {
      t.now += ms
    },
    record: async () => (await all(e, `select * from ${table} where id = ?`, id))[0]!,
    set: async (columns) => {
      await e
        .d1!.prepare(
          `update ${table} set ${Object.keys(columns)
            .map((c) => `${c} = ?`)
            .join(', ')} where id = ?`,
        )
        .bind(...Object.values(columns), id)
        .run()
    },
    markDone: async () => {
      const at = new Date(t.now).toISOString()
      const counts = JSON.stringify(Object.fromEntries(PURGE_COUNT_NAMES.map((n) => [n, 0])))
      await e
        .d1!.prepare(
          `update ${table} set status = 'done', finished_at = ?, updated_at = ?${kind === 'purge' ? ', counts = ?' : ''} where id = ?`,
        )
        .bind(...(kind === 'purge' ? [at, at, counts, id] : [at, at, id]))
        .run()
    },
    snapshot: async () => ({
      purges: await all(e, 'select * from connection_purges order by id'),
      erasures: await all(e, 'select * from erasures order by id'),
      events: await e.events(),
    }),
    events: async () =>
      (await e.events()).filter((ev) => ev.resource_type === (kind === 'purge' ? 'connection_purge' : 'erasure')),
  }
}

/** The binding over a D1 that spends one of `budget` for every query (a batch is one), as Workers Free counts them. */
export function countedBinding(
  e: Engine,
  budget: TickBudget,
  seen: { writes: string[] } = { writes: [] },
  throwOn?: (sql: string) => Error | null,
): D1Binding {
  const sqlOf = new WeakMap<object, string>()
  const real = e.d1!
  const d1: D1Like = {
    prepare(query: string) {
      const p = real.prepare(query)
      return {
        bind: (...values: unknown[]) => {
          const bound = p.bind(...values)
          sqlOf.set(bound, query)
          return bound
        },
        run: () => {
          budget.spend(1)
          return p.run()
        },
        all: () => {
          budget.spend(1)
          return p.all()
        },
        first: () => {
          budget.spend(1)
          return p.first()
        },
      } as D1PreparedLike
    },
    async batch(statements: D1PreparedLike[]) {
      budget.spend(1)
      for (const s of statements) {
        const sql = sqlOf.get(s) ?? ''
        if (/^\s*(update|insert|delete)/i.test(sql)) seen.writes.push(sql)
        const err = throwOn?.(sql)
        if (err) throw err
      }
      return real.batch(statements)
    },
  }
  return d1Binding(d1, { organizationId: e.organizationId, authProvider: LINK.authProvider, authOrgId: LINK.authOrgId })
}

/** The store, spending one of `budget` per call (a list, a delete call). */
export const countedStore = (store: ObjectStore, budget: TickBudget): ObjectStore =>
  ({
    ...store,
    list: (prefix: string) => {
      budget.spend(1)
      return store.list(prefix)
    },
    delete: (keys: string | readonly string[]) => {
      budget.spend(1)
      return store.delete(keys)
    },
  }) as ObjectStore

export interface FakeJobs extends JobInstances {
  created: Array<{ id: string; params: JobParams }>
  /** Throws on every `create` while set. */
  failCreate: Error | null
  /** Runs inside `create`, before it throws or records. */
  during: (() => Promise<void>) | null
  /** What `get` answers for an id: absent throws. */
  existing: Set<string>
}
export function fakeJobs(budget?: TickBudget): FakeJobs {
  const jobs: FakeJobs = {
    created: [],
    failCreate: null,
    during: null,
    existing: new Set(),
    async create(options) {
      budget?.spend(1)
      await jobs.during?.()
      if (jobs.failCreate) throw jobs.failCreate
      jobs.created.push(structuredClone(options))
      jobs.existing.add(options.id)
      return {}
    },
    async get(id) {
      budget?.spend(1)
      if (!jobs.existing.has(id)) throw new Error('instance.not_found')
      return {}
    },
  }
  return jobs
}

export const LEASE_MS = JOB_LEASE_MS

export const COUNT_NAMES = [
  'messages_removed',
  'messages_detached',
  'threads_removed',
  'interactions_removed',
  'files_removed',
  'objects_deleted',
  'events_scrubbed',
  'links_removed',
  'requests_detached',
  'calendar_events_removed',
  'calendar_events_detached',
]

/** What a test overrides of the runtime a step or a dispatch is given; `stepsPerInstance` is the orchestrator's. */
export type RunOver = Partial<JobWorkflowRuntime> & { stepsPerInstance?: number }

/**
 * What `JobDriver.run` answers: the dispatcher's outcome when nothing was started, else how the instance ended (`chained`: it handed over after
 * `stepsPerInstance` steps). A `failed` answer carries the code the step recorded.
 */
export type RunAnswer =
  | Exclude<JobDispatchResult, { outcome: 'started' } | { outcome: 'create_failed' }>
  | { outcome: 'create_failed'; kind: JobKind; job_id: string }
  | { outcome: 'done' | 'lease_lost' | 'chained'; kind: JobKind; job_id: string }
  | { outcome: 'failed'; kind: JobKind; job_id: string; code: JobErrorCode }

export interface JobDriver {
  jobs: FakeJobs
  /** The instance params the last dispatch created. */
  params(): JobParams
  runtime(over?: RunOver): JobWorkflowRuntime
  /** The claim and the instance's creation, as the tick's stage and the requests make them: no engine call. */
  dispatch(over?: RunOver): Promise<JobDispatchResult>
  /** One `run-<n>` step of the dispatched job, from the phase the last step ended in. */
  step(over?: RunOver): Promise<JobStepResult>
  finish(over?: RunOver): Promise<{ outcome: 'done' | 'lease_lost' }>
  /** The dispatch, then the instance through the orchestrator (`run-<n>` steps, `finish`, the workerd step shim) to its end. */
  run(over?: RunOver): Promise<RunAnswer>
}

/** Drives the real dispatcher, step and orchestrator over `e` (a kit's engine), on the settable clock `t`. */
export function jobDriver(
  e: Engine,
  store: ObjectStore,
  t: { now: number },
  definitions: ErasureDefinitions | undefined = builtInDefinitions(),
): JobDriver {
  const jobs = fakeJobs()
  let phase: JobPhase = 'rows'
  const clock = () => new Date(t.now)
  const runtime = (over: RunOver = {}): JobWorkflowRuntime => {
    const { stepsPerInstance: _steps, ...rest } = over
    return { binding: e.binding as D1Binding, objects: store, definitions, clock, jobs, ...rest }
  }
  const driver: JobDriver = {
    jobs,
    params: () => jobs.created.at(-1)!.params,
    runtime,
    async dispatch(over = {}) {
      const rt = runtime(over)
      phase = 'rows'
      return dispatchJob({
        binding: rt.binding,
        jobs: rt.jobs,
        definitions: rt.definitions,
        clock: rt.clock!,
        ...(rt.newId ? { newId: rt.newId } : {}),
        ...(rt.budget ? { budget: rt.budget } : {}),
      })
    },
    async step(over = {}) {
      const out = await runJobStep(runtime(over), driver.params(), phase)
      phase = out.phase
      return out
    },
    finish: (over = {}) => finishJob(runtime(over), driver.params()),
    async run(over = {}) {
      const dispatched = await driver.dispatch(over)
      if (dispatched.outcome !== 'started') return dispatched as RunAnswer
      const job = { kind: dispatched.kind, job_id: dispatched.job_id }
      const shim = makeWorkerdStepShim()
      const out = await runJobWorkflow(
        { payload: driver.params() },
        shim.step,
        () => runtime(over),
        over.stepsPerInstance === undefined ? {} : { stepsPerInstance: over.stepsPerInstance },
      )
      if (out.end !== 'failed') return { outcome: out.end, ...job }
      const [row] = await all(e, `select last_error_code from ${TABLE[job.kind]} where id = ?`, job.job_id)
      return { outcome: 'failed', ...job, code: row!.last_error_code as JobErrorCode }
    },
  }
  return driver
}

export interface PurgeWorld extends JobDriver {
  e: Engine
  kit: PurgeKit
  fx: Populated
  store: RecordingStore
  /** The queued record of the populated mailbox, asked for by the second user. */
  purgeId: string
  now: number
  advance(ms: number): void
  /** Past any lease a run could have written until now. */
  expire(): void
  /** Runs until the answer is `done`; returns every answer. */
  untilDone(over?: RunOver): Promise<RunAnswer[]>
  record(id?: string): Promise<RawRow>
  purgeEvents(): Promise<RawRow[]>
}

/** A populated, disconnected mailbox with a queued record, a settable clock and an object store holding its objects, and the driver over them. */
export async function purgeWorld(e: Engine): Promise<PurgeWorld> {
  await e.reset()
  const kit = await purgeKit(e)
  const fx = await populate(kit)
  await anchor(kit, fx)
  const store = recordingObjectStore()
  for (const p of Object.values(fx.parts)) {
    if (p.contentKey) await store.put(`${p.contentKey}/v1/body.md`, 'x')
    for (const k of p.keys) await store.put(fileBlobKey(k), 'x')
  }
  await kit.disconnect()
  const purgeId = await kit.queue({ created_by: e.user2Id })
  const t = { now: Date.parse(PURGE_AT) }
  const driver = jobDriver(e, store, t)
  const w: PurgeWorld = {
    ...driver,
    e,
    kit,
    fx,
    store,
    purgeId,
    get now() {
      return t.now
    },
    set now(v: number) {
      t.now = v
    },
    advance: (ms) => {
      t.now += ms
    },
    expire: () => {
      t.now += JOB_LEASE_MS
    },
    untilDone: async (over = {}) => {
      const out: RunAnswer[] = []
      for (let i = 0; i < 60; i++) {
        out.push(await w.run(over))
        if (out.at(-1)!.outcome === 'done') return out
      }
      throw new Error(`not done: ${JSON.stringify(out.slice(-3))}`)
    },
    record: async (id = purgeId) => (await all(e, 'select * from connection_purges where id = ?', id))[0]!,
    purgeEvents: async () => (await e.events()).filter((ev) => ev.resource_type === 'connection_purge'),
  }
  return w
}
