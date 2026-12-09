import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { D1Binding } from '@vibase/storage'
import { fileBlobKey } from '../messaging/r2-keys.js'
import { r2ObjectStore, type ObjectStore } from '../objects/store.js'
import { openD1Engine, type Engine } from '../test/engines.js'
import type { ErasureKit } from '../test/erasure-kit.js'
import { openRecordsKit, seedEvent } from '../test/erasure-records-kit.js'
import {
  MATE,
  OWNER,
  PAT,
  RUN_AT,
  erasureRow,
  interrupting,
  isCommit,
  queueErasure,
  seedForm,
} from '../test/erasure-engine-kit.js'
import { all } from '../test/purge-kit.js'
import { runnerWorld } from '../test/purge-runner-kit.js'
import { fakeR2Bucket, type FakeR2Bucket } from '../test/objects.js'
import { JOB_LEASE_MS, runNextJob, type JobRunOptions } from './job-runner.js'

// [[CORE900]] group 3 ([[CORE875]] D24; 893.24, 900.3): what a failed run records. A class in `last_error_code`, never a message, a key or an
// address; the lease kept only after a failed objects call.
const engine = vi.hoisted(() => ({
  before: null as null | ((kind: 'rows' | 'objects') => void),
}))
vi.mock('../erasures/engine.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../erasures/engine.js')>()
  return {
    ...real,
    runErasure: async (...args: Parameters<typeof real.runErasure>) => {
      engine.before?.('rows')
      return real.runErasure(...args)
    },
    runErasureObjects: async (...args: Parameters<typeof real.runErasureObjects>) => {
      engine.before?.('objects')
      return real.runErasureObjects(...args)
    },
  }
})

let kit: ErasureKit
beforeAll(async () => {
  kit = await openRecordsKit()
})
afterAll(() => kit.close())

let contact: string
let id: string
let bucket: FakeR2Bucket
let now: number
let threadId: string
beforeEach(async () => {
  engine.before = null
  await kit.reset()
  await seedForm(kit)
  contact = await kit.contact('Pat Person')
  await kit.identity(PAT, { contact_id: contact })
  await kit.identity(MATE, { own: true })
  // One conversation only between Pat and the team, with an attachment: the objects phase has keys to delete.
  const mail = await kit.mail([PAT, OWNER], { attachments: 1 })
  threadId = mail.threadId
  bucket = fakeR2Bucket()
  const store = r2ObjectStore(bucket)
  const [message] = await kit.all('select content_key from messages where id = ?', mail.messageId)
  await store.put(`${message!.content_key as string}/v1/body.md`, 'x')
  for (const f of await kit.all('select storage_key from files'))
    await store.put(fileBlobKey(f.storage_key as string), 'x')
  id = await queueErasure(kit, contact)
  now = Date.parse(RUN_AT)
})

const run = (over: Partial<JobRunOptions> = {}) =>
  runNextJob({
    binding: kit.e.binding as D1Binding,
    objects: r2ObjectStore(bucket),
    definitions: kit.definitions,
    clock: () => new Date(now),
    ...over,
  })
const failed = (code: string) => ({ outcome: 'failed', kind: 'erasure', job_id: id, code })
const LEAKS = /@|orgs\/|FOREIGN KEY|constraint|boom/i
/** No column of the record and nothing the runner answered carries a message, a key or an address. */
async function noLeak(out: unknown) {
  const row = await erasureRow(kit, id)
  for (const value of [JSON.stringify(out), ...Object.values(row).map(String)]) expect(value).not.toMatch(LEAKS)
}
const unfinished = async (code: string, lease: 'kept' | 'released') => {
  expect(await erasureRow(kit, id)).toMatchObject({
    status: 'queued',
    finished_at: null,
    last_error_code: code,
    last_error_at: new Date(now).toISOString(),
    // [[CORE929]] P2: a failure recorded with a kept lease clears the token and keeps lease_until, so it is never also `lapsed`.
    lease_token: null,
    lease_until: lease === 'kept' ? new Date(now + JOB_LEASE_MS).toISOString() : null,
    failures: 1,
    retry_at: new Date(now + (lease === 'kept' ? JOB_LEASE_MS : 0) + 60_000).toISOString(),
  })
}
const heals = async () => {
  // Past the kept lease and the back-off, whatever failures were recorded.
  now += JOB_LEASE_MS + 2 * 3_600_000
  engine.before = null
  expect(await run()).toEqual({ outcome: 'done', kind: 'erasure', job_id: id })
  expect(await kit.all('select 1 from contacts where id = ?', contact)).toEqual([])
}

describe('an erasure’s failures', () => {
  it('a foreign key in the rows phase (a drifted archived reference): foreign_key, the lease released', async () => {
    const project = await kit.custom('projects__c', { company: await kit.company('Acme') })
    await kit.all('update projects__c set legacy_contact = ? where id = ?', contact, project)
    const out = await run()
    expect(out).toEqual(failed('foreign_key'))
    await unfinished('foreign_key', 'released')
    await noLeak(out)
    // The next run, once the back-off is over, meets the same key and records the same class.
    expect(await run()).toEqual({ outcome: 'backoff' })
    now += 60_000
    expect(await run()).toEqual(failed('foreign_key'))
    await kit.all('update projects__c set legacy_contact = null where id = ?', project)
    await heals()
  })

  it('a drift in the rows phase: drift, the lease released', async () => {
    const { binding, state } = interrupting(kit, isCommit, () => seedEvent(kit, 'thread', threadId, 'updated'))
    // Run until the chunk the event drifts.
    const out = await run({ binding })
    expect(state.fired).toBe(true)
    expect(out).toEqual(failed('drift'))
    await unfinished('drift', 'released')
    await noLeak(out)
    await heals()
  })

  it('an object store failing in the objects phase: object_store, the lease kept', async () => {
    const inner = r2ObjectStore(bucket)
    const broken: ObjectStore = {
      ...inner,
      async delete() {
        throw new Error(`boom: delete of orgs/secret/key for ${PAT}`)
      },
    }
    const out = await run({ objects: broken })
    expect(out).toEqual(failed('object_store'))
    await unfinished('object_store', 'kept')
    await noLeak(out)
    expect(await run()).toEqual({ outcome: 'held' })
    await heals()
  })

  it.each([
    ['rows', 'released'],
    ['objects', 'kept'],
  ] as const)('an unexpected throw in the %s phase: internal, the lease %s', async (phase, lease) => {
    engine.before = (kind) => {
      if (kind === phase) throw new Error(`boom: ${PAT} orgs/secret/key`)
    }
    const out = await run()
    expect(out).toEqual(failed('internal'))
    await unfinished('internal', lease)
    await noLeak(out)
    await heals()
  })
})

describe('a purge unit stopped on a key', () => {
  let e: Engine
  beforeAll(async () => {
    e = await openD1Engine()
  })
  afterAll(() => e.close())

  it('records foreign_key and releases the lease', async () => {
    const w = await runnerWorld(e)
    // No product table can hold such a reference past the engine's guards, so a table of the test's stands in for one.
    await e.d1!.prepare('create table fk_probe (message_id text not null references messages (id))').run()
    try {
      await e.d1!.prepare('insert into fk_probe select id from messages').run()
      const out = await w.run()
      expect(out).toEqual({ outcome: 'failed', kind: 'purge', job_id: w.purgeId, code: 'foreign_key' })
      expect(await w.record()).toMatchObject({
        status: 'running',
        last_error_code: 'foreign_key',
        lease_token: null,
        lease_until: null,
      })
      expect((await all(e, 'select count(*) as n from messages'))[0]!.n).toBeGreaterThan(0)
    } finally {
      await e.d1!.prepare('drop table fk_probe').run()
    }
    // The failure's 1 min back-off.
    w.advance(2 * 60_000)
    await w.untilDone()
  })
})
