import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { D1Binding } from '@vibase/storage'
import { d1Binding, type D1Like, type D1PreparedLike } from '@vibase/storage-d1'
import { LINK } from '../test/engines.js'
import type { ErasureKit } from '../test/erasure-kit.js'
import {
  RUN_AT,
  dumpAll,
  erase,
  erasureRow,
  openEngineKit,
  queueErasure,
  world,
  OWNER,
  PAT,
  type Dump,
} from '../test/erasure-engine-kit.js'
import { ERASURE_CHUNK_SIZE, ErasureRefused } from './engine.js'

// [[CORE878]] group 5 ([[CORE875]] D16): resumption, what the driver writes of the record, and what one chunk costs.
let kit: ErasureKit
beforeAll(async () => {
  kit = await openEngineKit()
})
afterAll(() => kit.close())

/**
 * The database after a run, comparable across two seedings of the same scenario: every generated id and key becomes its place in the database as it was
 * before the run, an id the run made becomes `<new>`, and a clock the run did not set `<t>`. Rows are sorted: chunks of other sizes write in another order.
 */
function comparable(before: Dump, after: Dump): string {
  const generated =
    /[0-9a-f]{64}|[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}|(?:Subject|Preview) \d+|(?<=[mt]-)\d+/g
  const tokens = new Map<string, string>()
  for (const rows of Object.values(before))
    for (const [found] of JSON.stringify(rows).matchAll(generated))
      if (!tokens.has(found)) tokens.set(found, `<${tokens.size}>`)
  const clock = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g
  return JSON.stringify(
    Object.fromEntries(
      Object.entries(after).map(([table, rows]) => [
        table,
        rows
          .map((row) =>
            JSON.stringify(table === 'events' ? { ...row, id: null, seq: null } : row)
              .replace(generated, (found) => tokens.get(found) ?? '<new>')
              .replace(clock, (at) => (at === RUN_AT ? at : '<t>')),
          )
          .sort(),
      ]),
    ),
    null,
    1,
  )
}

async function scenario() {
  const w = await world(kit)
  const id = await w.queue()
  return { w, id, before: await dumpAll(kit) }
}

/** The engine's binding, recording each batch's statements and their values. */
function recorded() {
  const real = kit.e.d1!
  const seen = new WeakMap<object, { sql: string; values: unknown[] }>()
  const batches: { sql: string; values: unknown[] }[][] = []
  const d1: D1Like = {
    prepare(query: string) {
      const p = real.prepare(query)
      return {
        bind: (...values: unknown[]) => {
          const bound = p.bind(...values)
          seen.set(bound, { sql: query, values })
          return bound
        },
        run: () => p.run(),
        all: () => p.all(),
        first: () => p.first(),
      } as D1PreparedLike
    },
    batch: (statements: D1PreparedLike[]) => {
      batches.push(statements.map((s) => seen.get(s) ?? { sql: '', values: [] }))
      return real.batch(statements)
    },
  }
  const binding = d1Binding(d1, {
    organizationId: kit.e.organizationId,
    authProvider: LINK.authProvider,
    authOrgId: LINK.authOrgId,
  }) as D1Binding
  return { binding, batches }
}

/** One chunk at a time until nothing is left; each call's phase. */
async function stepwise(id: string, chunkSize: number) {
  const phases: string[] = []
  for (let phase = ''; phase !== 'rows_done'; ) {
    phase = (await erase(kit, id, { chunkSize, maxChunks: 1 })).phase
    phases.push(phase)
    expect(phases.length).toBeLessThan(40)
  }
  return phases
}

describe('resumption', () => {
  it('a run stopped after any number of chunks and run again ends as one run does', async () => {
    const whole = await scenario()
    await erase(kit, whole.id, { chunkSize: 100 })
    const expected = comparable(whole.before, await dumpAll(kit))
    expect(expected).toContain('"erasure_objects"')
    for (const chunkSize of [1, 2]) {
      const parts = await scenario()
      await stepwise(parts.id, chunkSize)
      expect(comparable(parts.before, await dumpAll(kit)), `chunkSize ${chunkSize}`).toBe(expected)
    }
  })

  it('goes conversations, then marked messages, then kept interactions, and stops at maxChunks', async () => {
    const { id, before } = await scenario()
    expect(await erase(kit, id, { maxChunks: 0 })).toEqual({ phase: 'conversations' })
    expect(await dumpAll(kit)).toEqual(before)
    const phases = await stepwise(id, 1)
    expect(phases.join()).toMatch(/^(conversations,)+(messages,)+(interactions,)+rows_done$/)
  })

  it('running again after nothing is left writes nothing', async () => {
    const { id } = await scenario()
    await erase(kit, id)
    const done = await dumpAll(kit)
    expect(await erase(kit, id)).toEqual({ phase: 'rows_done' })
    expect(await dumpAll(kit)).toEqual(done)
  })

  it('never runs a finished erasure, and refuses an unknown one', async () => {
    const { id } = await scenario()
    await kit.all("update erasures set status = 'done', counts = '{}', finished_at = ? where id = ?", RUN_AT, id)
    const before = await dumpAll(kit)
    expect(await erase(kit, id)).toEqual({ phase: 'rows_done' })
    await expect(erase(kit, '0192f000-0000-7000-8000-00000000dead')).rejects.toBeInstanceOf(ErasureRefused)
    expect(await dumpAll(kit)).toEqual(before)
  })
})

describe('the record', () => {
  it('the engine writes no column but progress', async () => {
    const { id } = await scenario()
    const was = await erasureRow(kit, id)
    const { binding, batches } = recorded()
    await erase(kit, id, {}, binding)
    const now = await erasureRow(kit, id)
    expect({ ...now, progress: was.progress }).toEqual(was)
    expect(JSON.parse(now.progress as string)).toEqual({ conversations_done: true })
    const writes = batches.flat().filter((s) => /^\s*(update|insert into|delete from) "erasures"/i.test(s.sql))
    expect(writes.length).toBeGreaterThan(0)
    for (const s of writes) expect(s.sql).toMatch(/^update "erasures" set "progress" = json_set\([\s\S]*where/)
  })
})

describe('what one chunk costs', () => {
  /** A person with more team-only threads, marked messages and logged interactions than one chunk takes. */
  async function heavy() {
    await kit.reset()
    const contact = await kit.contact('Pat Person')
    const pat = await kit.identity(PAT, { contact_id: contact })
    const olive = await kit.identity('olive@out.test')
    const marked: { type: string; id: string }[] = []
    for (let t = 0; t < ERASURE_CHUNK_SIZE + 1; t++) {
      const first = await kit.mail([PAT, OWNER], { attachments: 2 })
      for (let m = 0; m < 4; m++) await kit.mail([OWNER, PAT], { reply: first })
      marked.push({ type: 'messages', id: (await kit.mail(['olive@out.test', PAT])).messageId })
      await kit.logged([pat, olive])
    }
    return queueErasure(kit, contact, { erased_from_review: marked })
  }

  it('a chunk of the chosen size is four batches, as many statements as a chunk of one, none near D1 limits', async () => {
    const shape = async (chunkSize: number) => {
      const id = await heavy()
      const seen: Record<string, number[]> = {}
      for (let i = 0; i < 100; i++) {
        const { binding, batches } = recorded()
        const [phase] = [(await erase(kit, id, { chunkSize, maxChunks: 0 })).phase]
        if (phase === 'rows_done') break
        await erase(kit, id, { chunkSize, maxChunks: 1 }, binding)
        // The selection, the chunk's reads, its commit and the selection that finds the call at its limit.
        expect(batches, phase).toHaveLength(4)
        seen[phase] = batches.map((b) => b.length)
        for (const statement of batches.flat()) {
          expect(statement.values.length).toBeLessThanOrEqual(100)
          for (const value of statement.values) expect(String(value).length).toBeLessThan(200_000)
        }
      }
      return seen
    }
    const one = await shape(1)
    const full = await shape(ERASURE_CHUNK_SIZE)
    expect(Object.keys(full).sort()).toEqual(['conversations', 'interactions', 'messages'])
    expect(full).toEqual(one)
  }, 120_000)
})
