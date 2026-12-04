import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { uuidv7, type D1Binding } from '@vibase/storage'
import { d1Binding, type D1Like, type D1PreparedLike } from '@vibase/storage-d1'
import { captureMessages, type PipelineContext } from '../messaging/pipeline.js'
import { memoryObjectStore } from '../objects/store.js'
import { bytesOf, FakeChannel, type FakeMessageScript } from '../test/channels.js'
import { captureMessage, runCapture, storedAttachment } from '../test/capture-kit.js'
import { LINK, openD1Engine, type Engine } from '../test/engines.js'
import { CONN1, OTHER, PURGE_AT, all, anchor, populate, purgeKit, type PurgeKit } from '../test/purge-kit.js'
import { nodeStreams } from '../test/streams.js'
import { runPurge } from './purge-engine.js'

// [[CHN864]] group 4 (P6, 864.3): the premise "one storage_key serves one sha256" over capture's key assignment, and the chunk's blob check reading
// `files` through `idx_files_sha256`.
let e: Engine
let kit: PurgeKit
beforeAll(async () => {
  e = await openD1Engine()
})
afterAll(() => e.close())
beforeEach(async () => {
  await e.reset()
  kit = await purgeKit(e)
})

const sharedKeys = () => all(e, 'select storage_key from files group by storage_key having count(distinct sha256) > 1')
const keysBySha = () =>
  all(
    e,
    'select sha256, count(distinct storage_key) as keys, count(*) as files from files group by sha256 order by files',
  )

describe('one storage_key serves one sha256', () => {
  it('through the unit: a repeated SHA reuses its key, within a chunk and across chunks and sources; a new SHA keeps its own', async () => {
    const [a, b, c] = ['a', 'b', 'c'].map((x) => x.repeat(64))
    const att = (position: number, sha256: string) => storedAttachment(e.organizationId, position, { sha256 })
    const msg = (...attachments: ReturnType<typeof att>[]) => captureMessage(e.organizationId, { attachments })
    await runCapture(e, {
      source: { kind: 'connection', id: CONN1 },
      channel: 'email',
      messages: [msg(att(0, a!), att(1, a!), att(2, b!)), msg(att(0, b!), att(1, c!))],
    })
    await runCapture(e, {
      source: { kind: 'connection', id: OTHER },
      channel: 'email',
      messages: [msg(att(0, c!), att(1, a!))],
    })
    expect(await sharedKeys()).toEqual([])
    expect(await keysBySha()).toEqual([
      { sha256: b, keys: 1, files: 2 },
      { sha256: c, keys: 1, files: 2 },
      { sha256: a, keys: 1, files: 3 },
    ])
  })

  it('through the pipeline: every stored attachment gets a fresh key, and equal bytes end on one', async () => {
    const attachments = (...seeds: number[]) => seeds.map((s) => ({ name: `${s}.bin`, bytes: bytesOf(64, s) }))
    const scripts: FakeMessageScript[] = [
      { providerMessageId: 'p1', attachments: attachments(1, 1, 2) },
      { providerMessageId: 'p2', attachments: attachments(2, 3) },
    ]
    const later: FakeMessageScript[] = [{ providerMessageId: 'p3', attachments: attachments(3, 1) }]
    const ctx: PipelineContext = {
      binding: e.binding,
      organizationId: e.organizationId,
      actorId: e.userId,
      objects: memoryObjectStore(),
      streams: nodeStreams(),
      clock: () => new Date('2026-10-22T10:00:00.000Z'),
      newId: () => uuidv7(),
      randomBytes: (n) => crypto.getRandomValues(new Uint8Array(n)),
    }
    for (const batch of [scripts, later])
      await captureMessages(
        ctx,
        new FakeChannel(batch),
        { id: CONN1 },
        batch.map((s) => s.providerMessageId),
      )
    expect(await sharedKeys()).toEqual([])
    expect((await keysBySha()).map((r) => [r.keys, r.files])).toEqual([
      [1, 2],
      [1, 2],
      [1, 3],
    ])
  })
})

describe('the blob check reads files through idx_files_sha256', () => {
  it('the compiled statement that records blob keys plans an index search on files, never a scan', async () => {
    const fx = await populate(kit)
    await anchor(kit, fx)
    await kit.disconnect()
    const id = await kit.queue()
    const bound = new WeakMap<object, { sql: string; values: unknown[] }>()
    const blobInserts: { sql: string; values: unknown[] }[] = []
    const d1: D1Like = {
      prepare(query: string) {
        const p = e.d1!.prepare(query)
        return {
          bind: (...values: unknown[]) => {
            const statement = p.bind(...values)
            bound.set(statement, { sql: query, values })
            return statement
          },
          run: () => p.run(),
          all: () => p.all(),
          first: () => p.first(),
        } as D1PreparedLike
      },
      async batch(statements: D1PreparedLike[]) {
        for (const s of statements) {
          const b = bound.get(s)
          if (b && /insert into "connection_purge_objects"/.test(b.sql) && /'blob'/.test(b.sql)) blobInserts.push(b)
        }
        return e.d1!.batch(statements)
      },
    }
    const binding = d1Binding(d1, {
      organizationId: e.organizationId,
      authProvider: LINK.authProvider,
      authOrgId: LINK.authOrgId,
    }) as D1Binding
    expect(await runPurge(binding, id, { clock: () => new Date(PURGE_AT) })).toEqual({ phase: 'rows_done' })
    expect(blobInserts.length).toBeGreaterThan(0)
    for (const statement of blobInserts) {
      const plan = (
        await e
          .d1!.prepare(`explain query plan ${statement.sql}`)
          .bind(...statement.values)
          .all()
      ).results as { detail: string }[]
      const onFiles = plan.map((r) => r.detail).filter((d) => /\bfiles\b/.test(d))
      expect(onFiles).toEqual([expect.stringMatching(/^SEARCH files USING INDEX idx_files_sha256 \(sha256=\?\)/)])
    }
  })
})
