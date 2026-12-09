// Test-only ([[CORE930]]): one queued job of either kind in a populated database, a settable clock, a counted binding, store and Workflow binding,
// and the fake JOBS binding that Miniflare cannot be (it accepts a duplicate instance id; the "already exists" branches are reached only through a fake).
import type { D1Binding } from '@vibase/storage'
import { d1Binding, type D1Like, type D1PreparedLike } from '@vibase/storage-d1'
import type { ErasureDefinitions } from '../erasures/classify.js'
import { fileBlobKey } from '../messaging/r2-keys.js'
import type { JobInstances, JobParams } from '../jobs/job-dispatch.js'
import { JOB_LEASE_MS, type JobKind } from '../jobs/job-runner.js'
import { r2ObjectStore, type ObjectStore } from '../objects/store.js'
import { PURGE_COUNT_NAMES } from '../resources/connection-purges.js'
import { TickBudget } from '../webhooks/budget.js'
import { LINK, openD1Engine, type Engine, type RawRow } from './engines.js'
import { RUN_AT, openEngineKit, world } from './erasure-engine-kit.js'
import { builtInDefinitions } from './job-kit.js'
import { fakeR2Bucket } from './objects.js'
import { all } from './purge-kit.js'
import { runnerWorld } from './purge-runner-kit.js'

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
        const w = await runnerWorld(e)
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
