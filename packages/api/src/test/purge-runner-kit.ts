// Test-only ([[CHN860]]): a populated, disconnected mailbox with a queued record, a settable clock and an object store holding its objects.
// The suites record and interrupt the runner's engine calls by mocking `purge-engine.js` themselves.
import type { D1Binding } from '@vibase/storage'
import { JOB_LEASE_MS, runNextJob, type JobRunOptions, type JobRunResult } from '../jobs/job-runner.js'
import { fileBlobKey } from '../messaging/r2-keys.js'
import type { Engine, RawRow } from './engines.js'
import { builtInDefinitions } from './job-kit.js'
import { recordingObjectStore, type RecordingStore } from './objects.js'
import { PURGE_AT, all, anchor, populate, purgeKit, type Populated, type PurgeKit } from './purge-kit.js'

export const NINE = [
  'messages_removed',
  'messages_detached',
  'threads_removed',
  'interactions_removed',
  'files_removed',
  'objects_deleted',
  'events_scrubbed',
  'links_removed',
  'requests_detached',
]

export interface RunnerWorld {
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
  run(over?: Partial<JobRunOptions>): Promise<JobRunResult>
  /** Runs until the answer is `done`; returns every answer. */
  untilDone(over?: Partial<JobRunOptions>): Promise<JobRunResult[]>
  record(id?: string): Promise<RawRow>
  purgeEvents(): Promise<RawRow[]>
}

export async function runnerWorld(e: Engine): Promise<RunnerWorld> {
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
  const w: RunnerWorld = {
    e,
    kit,
    fx,
    store,
    purgeId,
    now: Date.parse(PURGE_AT),
    advance: (ms) => {
      w.now += ms
    },
    expire: () => w.advance(JOB_LEASE_MS),
    run: (over = {}) =>
      runNextJob({
        binding: e.binding as D1Binding,
        objects: store,
        definitions: builtInDefinitions(),
        clock: () => new Date(w.now),
        ...over,
      }),
    untilDone: async (over = {}) => {
      const out: JobRunResult[] = []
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
