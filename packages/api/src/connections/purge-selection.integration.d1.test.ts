import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { CaptureSource } from '../messaging/capture.js'
import { openD1Engine, type Engine } from '../test/engines.js'
import {
  CONN1,
  CONN2,
  FORM,
  OTHER,
  SEEDED_AT,
  all,
  form,
  other,
  partsOf,
  purgeKit,
  row1,
  row2,
  type Parts,
  type PurgeKit,
} from '../test/purge-kit.js'

// [[CHN859]] group 1 ([[CHN857]] D5, D7, P2): what a purge removes, detaches and leaves alone, one case per source shape.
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

const purge = async () => {
  await kit.disconnect()
  await kit.run(await kit.queue())
}

/** Every row of one message and its thread that a purge may remove, as stored. */
const rowsOf = async (p: Parts) => ({
  message: await all(e, 'select * from messages where id = ?', p.id),
  thread: await all(e, 'select * from threads where id = ?', p.thread),
  attachments: await all(e, 'select * from message_attachments where message_id = ?', p.id),
  files: await all(e, `select * from files where id in (select value from json_each(?))`, JSON.stringify(p.files)),
  interaction: await all(e, 'select * from interactions where id = ?', p.interaction),
  participants: await all(e, 'select * from interaction_participants where interaction_id = ?', p.interaction),
  messageSources: await all(e, 'select * from message_sources where message_id = ? order by id', p.id),
  threadSources: await all(e, 'select * from thread_sources where thread_id = ? order by id', p.thread),
})
const sourcesLeft = (rows: Record<string, unknown>[]) =>
  rows.map((r) => (r.connection_id ?? r.form_id) as string).sort()
const gone = {
  message: [],
  thread: [],
  attachments: [],
  files: [],
  interaction: [],
  participants: [],
  messageSources: [],
  threadSources: [],
}

describe('a message by the sources that hold it', () => {
  const seed = async (...sources: CaptureSource[]) => {
    const m = kit.message('m', { attachments: [kit.attachment(0, 'a'), kit.attachment(1, 'b')] })
    await kit.capture(m, ...sources)
    const parts = await partsOf(e, m)
    const before = await rowsOf(parts)
    expect(before.attachments).toHaveLength(2)
    expect(before.files).toHaveLength(2)
    expect(before.participants).toHaveLength(2)
    expect(before.messageSources).toHaveLength(sources.length)
    return { parts, before }
  }

  it.each([
    ['only the purged account, row 1', [row1]],
    ['only the purged account, row 2', [row2]],
    ['the purged account, rows 1 and 2', [row1, row2]],
  ])('%s: removed, with its attachments, files, interaction, participants, sources and thread', async (_n, sources) => {
    const { parts } = await seed(...sources)
    await purge()
    expect(await rowsOf(parts)).toEqual(gone)
  })

  it.each([
    ['the purged account and another account', [row1, other], [OTHER]],
    ['the purged account and a form', [row2, form], [FORM]],
  ])("%s: kept, and loses only the mailbox's source rows", async (_n, sources, left) => {
    const { parts, before } = await seed(...sources)
    await purge()
    const after = await rowsOf(parts)
    const { messageSources, threadSources, ...kept } = after
    const { messageSources: _m, threadSources: _t, ...was } = before
    expect(kept).toEqual(was)
    expect(sourcesLeft(messageSources)).toEqual(left)
    expect(sourcesLeft(threadSources)).toEqual(left)
  })

  it('another account only: left alone', async () => {
    const { parts, before } = await seed(other)
    await purge()
    expect(await rowsOf(parts)).toEqual(before)
  })

  it('no source at all: never selected (P2)', async () => {
    const m = kit.message('m')
    await kit.capture(m, other)
    const parts = await partsOf(e, m)
    const [source] = await all(e, 'select id from message_sources where message_id = ?', parts.id)
    await e.d1!.batch([
      e.d1!.prepare('insert into purge_staged (id) values (?)').bind(source!.id),
      e.d1!.prepare('delete from message_sources where id = ?').bind(source!.id),
      e.d1!.prepare('delete from purge_staged where id = ?').bind(source!.id),
    ])
    const before = await rowsOf(parts)
    expect(before.messageSources).toEqual([])
    await purge()
    expect(await rowsOf(parts)).toEqual(before)
  })
})

describe('a thread by the messages and sources left to it', () => {
  const first = async (...sources: CaptureSource[]) => {
    const m = kit.message('t1')
    await kit.capture(m, ...sources)
    return { m, parts: await partsOf(e, m) }
  }
  const threadSource = (thread: string, over: Record<string, unknown>) =>
    e.insert('thread_sources', { thread_id: thread, provider_thread_id: 'pt-foreign', ...over })
  const threadRows = async (id: string) => ({
    thread: (await all(e, 'select id from threads where id = ?', id)).length,
    sources: sourcesLeft(await all(e, 'select * from thread_sources where thread_id = ?', id)),
    messages: (await all(e, 'select id from messages where thread_id = ?', id)).length,
  })

  it("every message gone and only the account's sources: removed, with its sources", async () => {
    const { parts } = await first(row1)
    const m = kit.message('t2', { provider_thread_id: 'pt-t1', in_reply_to: 't1@purge.test' })
    await kit.capture(m, row2)
    expect(await threadRows(parts.thread)).toEqual({ thread: 1, sources: [CONN1, CONN2], messages: 2 })
    await purge()
    expect(await threadRows(parts.thread)).toEqual({ thread: 0, sources: [], messages: 0 })
  })

  it("a message kept: the thread is kept and loses the account's thread_sources", async () => {
    const { parts } = await first(row1)
    await kit.capture(kit.message('t2', { in_reply_to: 't1@purge.test' }), other)
    expect(await threadRows(parts.thread)).toEqual({ thread: 1, sources: [CONN1, OTHER], messages: 2 })
    await purge()
    expect(await threadRows(parts.thread)).toEqual({ thread: 1, sources: [OTHER], messages: 1 })
  })

  it.each([
    ["another account's", { connection_id: OTHER }, OTHER],
    ["a form's", { form_id: FORM }, FORM],
  ])('every message gone but %s thread_source: kept', async (_n, over, left) => {
    const { parts } = await first(row1)
    await threadSource(parts.thread, over)
    await purge()
    expect(await threadRows(parts.thread)).toEqual({ thread: 1, sources: [left], messages: 0 })
  })

  // An earlier purge of another account can leave a thread whose only message is this mailbox's, with no thread_source naming it: the mailbox's
  // provider thread id was already aliased to another thread. Nothing else could ever select it, so it goes with its last message.
  it('no message left and no thread_source at all: removed with the last message', async () => {
    const aliased = kit.message('a', { provider_thread_id: 'pt-shared' })
    await kit.capture(aliased, row1)
    const m = kit.message('b', { provider_thread_id: 'pt-b' })
    await kit.capture(m, other)
    await kit.capture({ ...m, provider_thread_id: 'pt-shared' }, row1)
    const parts = await partsOf(e, m)
    const [foreign] = await all(e, 'select id from message_sources where connection_id = ?', OTHER)
    const [alias] = await all(e, 'select id from thread_sources where connection_id = ?', OTHER)
    const ids = [foreign!.id, alias!.id]
    await e.d1!.batch([
      ...ids.map((id) => e.d1!.prepare('insert into purge_staged (id) values (?)').bind(id)),
      e.d1!.prepare('delete from message_sources where id = ?').bind(foreign!.id),
      e.d1!.prepare('delete from thread_sources where id = ?').bind(alias!.id),
      ...ids.map((id) => e.d1!.prepare('delete from purge_staged where id = ?').bind(id)),
    ])
    expect(await threadRows(parts.thread)).toEqual({ thread: 1, sources: [], messages: 1 })
    await purge()
    expect(await threadRows(parts.thread)).toEqual({ thread: 0, sources: [], messages: 0 })
  })

  it('a thread that keeps a message with no source keeps itself', async () => {
    const { parts } = await first(row1)
    await e.insert('messages', {
      thread_id: parts.thread,
      channel: 'email',
      kind: 'reaction',
      external_id: 'unsourced@purge.test',
      occurred_at: SEEDED_AT,
      preview: '',
      version: 1,
    })
    await purge()
    expect(await threadRows(parts.thread)).toEqual({ thread: 1, sources: [], messages: 1 })
  })
})
