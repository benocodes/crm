import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { UnitDriftError, type D1Binding } from '@vibase/storage'
import { d1Binding, type D1Like, type D1PreparedLike } from '@vibase/storage-d1'
import { LINK, openD1Engine, type Engine } from '../test/engines.js'
import {
  CONN1,
  CONN2,
  POPULATED_PROGRESS,
  PURGE_AT,
  SEEDED_AT,
  all,
  anchor,
  comparable,
  dump,
  populate,
  progressOf,
  purgeKit,
  row1,
  type PurgeKit,
} from '../test/purge-kit.js'
import { PurgeRefused, runPurge } from './purge-engine.js'

// [[CHN859]] group 6 ([[CHN857]] D15, P1, P4): chunks, resume after a failed chunk, repeats and refusals.
let e: Engine
beforeAll(async () => {
  e = await openD1Engine()
})
afterAll(() => e.close())

const scenario = async () => {
  await e.reset()
  const kit = await purgeKit(e)
  const fx = await populate(kit)
  await anchor(kit, fx)
  await kit.disconnect()
  return { kit, fx, id: await kit.queue() }
}

/** The engine's binding, with the `failAt`-th chunk batch made to fail after all its statements; `seen` is the database just before it. */
function failing(failAt: number) {
  const sqlOf = new WeakMap<object, string>()
  const state = { chunks: 0, seen: null as Awaited<ReturnType<typeof dump>> | null }
  const d1: D1Like = {
    prepare(query: string) {
      const p = e.d1!.prepare(query)
      return {
        bind: (...values: unknown[]) => {
          const bound = p.bind(...values)
          sqlOf.set(bound, query)
          return bound
        },
        run: () => p.run(),
        all: () => p.all(),
        first: () => p.first(),
      } as D1PreparedLike
    },
    async batch(statements: D1PreparedLike[]) {
      if (statements.some((s) => /^\s*insert into "purge_staged"/i.test(sqlOf.get(s) ?? ''))) {
        if (++state.chunks === failAt) {
          state.seen = await dump(e)
          return e.d1!.batch([...statements, e.d1!.prepare('insert into unit_assertion (ok) values (0)')])
        }
      }
      return e.d1!.batch(statements)
    },
  }
  const binding = d1Binding(d1, {
    organizationId: e.organizationId,
    authProvider: LINK.authProvider,
    authOrgId: LINK.authOrgId,
  })
  return { binding, state }
}

const runOn = (binding: D1Binding, id: string, chunkSize: number) =>
  runPurge(binding, id, { clock: () => new Date(PURGE_AT), chunkSize })

describe('chunks', () => {
  it('small chunks end in the same state as one large chunk, and progress holds the real counts', async () => {
    const large = await scenario()
    await large.kit.run(large.id, { chunkSize: 100 })
    const expected = await comparable(e)
    expect(await progressOf(e, large.id)).toEqual(POPULATED_PROGRESS)
    for (const chunkSize of [1, 2, 3]) {
      const small = await scenario()
      expect(await small.kit.run(small.id, { chunkSize })).toEqual({ phase: 'rows_done' })
      expect(await comparable(e), `chunkSize ${chunkSize}`).toBe(expected)
    }
    // The counts agree with the rows themselves.
    expect(await all(e, 'select id from messages')).toHaveLength(9 - POPULATED_PROGRESS.messages_removed)
    expect(await all(e, 'select id from threads')).toHaveLength(5 - POPULATED_PROGRESS.threads_removed)
    expect(await all(e, 'select id from interactions')).toHaveLength(9 - POPULATED_PROGRESS.interactions_removed)
    expect(await all(e, 'select id from files')).toHaveLength(7 - POPULATED_PROGRESS.files_removed)
  })

  it('threads go only after no message of the mailbox is left, and each chunk reports the next phase', async () => {
    const { kit, id } = await scenario()
    const mailboxMessages = async () =>
      (await all(e, 'select id from message_sources where connection_id in (?, ?)', CONN1, CONN2)).length
    const threads = (await all(e, 'select id from threads')).length
    expect(await kit.run(id, { chunkSize: 2, maxChunks: 0 })).toEqual({ phase: 'messages' })
    expect(await progressOf(e, id)).toEqual({})
    const phases: string[] = []
    let phase: string = 'messages'
    while (phase !== 'rows_done') {
      phase = (await kit.run(id, { chunkSize: 2, maxChunks: 1 })).phase
      phases.push(phase)
      if ((await all(e, 'select id from threads')).length < threads) expect(await mailboxMessages()).toBe(0)
      if (phase !== 'messages') expect(await mailboxMessages()).toBe(0)
      expect(phases.length).toBeLessThan(30)
    }
    expect(phases).toContain('threads')
    expect(phases.join()).toMatch(/^(messages,)+(threads,)+rows_done$/)
  })

  it('a fault in the batch of any chunk commits nothing of it, and a later run reaches the same final state', async () => {
    const reference = await scenario()
    const counter = failing(0)
    await runOn(counter.binding, reference.id, 2)
    const chunks = counter.state.chunks
    expect(chunks).toBeGreaterThan(4)
    const expected = await comparable(e)
    expect(await progressOf(e, reference.id)).toEqual(POPULATED_PROGRESS)

    for (let k = 1; k <= chunks; k++) {
      const { id } = await scenario()
      const { binding, state } = failing(k)
      await expect(runOn(binding, id, 2), `chunk ${k}`).rejects.toBeInstanceOf(UnitDriftError)
      expect(state.seen, `chunk ${k}`).not.toBeNull()
      expect(await dump(e), `nothing of chunk ${k}`).toEqual(state.seen)
      expect(await runOn(e.binding as D1Binding, id, 2)).toEqual({ phase: 'rows_done' })
      expect(await comparable(e), `resumed after chunk ${k}`).toBe(expected)
      expect(await progressOf(e, id), `counts after chunk ${k}`).toEqual(POPULATED_PROGRESS)
      expect(
        await all(e, 'select id from message_sources where connection_id in (?, ?)', CONN1, CONN2),
        `nothing of the mailbox left after chunk ${k}`,
      ).toEqual([])
    }
  })

  it('running again after the rows are done changes no row, writes no event and leaves progress as it was', async () => {
    const { kit, id } = await scenario()
    const [queued] = await all(e, 'select * from connection_purges')
    await kit.run(id)
    const done = await dump(e)
    expect(await progressOf(e, id)).toEqual(POPULATED_PROGRESS)
    // Only `progress` of the record is the engine's: status, counts, finished_at and updated_at are not (P1).
    expect(done.connection_purges).toEqual([{ ...queued, progress: done.connection_purges![0]!.progress }])
    expect(await kit.run(id)).toEqual({ phase: 'rows_done' })
    expect(await dump(e)).toEqual(done)
  })

  it('a record already done is left alone, whatever the mailbox holds by then', async () => {
    const { kit, id } = await scenario()
    await e.update('connection_purges', id, { status: 'done', counts: {}, finished_at: SEEDED_AT })
    const before = await dump(e)
    expect(await kit.run(id)).toEqual({ phase: 'rows_done' })
    expect(await dump(e)).toEqual(before)
  })
})

describe('refusals', () => {
  const refusal = async (run: Promise<unknown>, code: string) => {
    const error = await run.then(
      () => null,
      (x: unknown) => x,
    )
    expect(error).toBeInstanceOf(PurgeRefused)
    expect((error as PurgeRefused).code).toBe(code)
  }

  it.each([
    ['the named row', CONN1],
    ['another row of the account', CONN2],
  ])('a live connection row (%s) refuses, writing nothing', async (_n, live) => {
    const { kit, id } = await scenario()
    await e.update('connections', live, { deleted_at: null })
    const before = await dump(e)
    await refusal(kit.run(id), 'connection_live')
    expect(await dump(e)).toEqual(before)
  })

  it('a row that comes back to life between chunks stops the next chunk', async () => {
    const { kit, id } = await scenario()
    await kit.run(id, { chunkSize: 1, maxChunks: 1 })
    await e.update('connections', CONN2, { deleted_at: null })
    const before = await dump(e)
    await refusal(kit.run(id, { chunkSize: 1 }), 'connection_live')
    expect(await dump(e)).toEqual(before)
  })

  it('an unknown purge id refuses', async () => {
    await e.reset()
    const kit: PurgeKit = await purgeKit(e)
    await kit.capture(kit.message('m'), row1)
    const before = await dump(e)
    await refusal(kit.run('00000000-0000-7000-8000-00000000dead'), 'not_found')
    expect(await dump(e)).toEqual(before)
  })
})
