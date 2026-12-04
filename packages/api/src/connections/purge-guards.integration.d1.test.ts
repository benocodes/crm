import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { UnitDriftError } from '@vibase/storage'
import { withStaged } from '@vibase/storage-d1/test'
import { deleteAssociation } from '../associations/operations.js'
import { endpointTypesOf } from '../associations/definition.js'
import { mergeOperation } from '../identity/merge.js'
import { createVibaseRegistry } from '../operations.js'
import { openD1Engine, type Engine } from '../test/engines.js'
import {
  CONN1,
  CONN2,
  OTHER,
  POPULATED_PROGRESS,
  SEEDED_AT,
  all,
  anchor,
  dump,
  other,
  populate,
  progressOf,
  purgeKit,
  type Populated,
  type PurgeKit,
} from '../test/purge-kit.js'
import { PurgeRefused } from './purge-engine.js'

// [[CHN864]] group 1 (P1, P2; 859.20, 859.22): the chunk's commit guards. Each case drives a real write between the chunk's reads and its commit batch
// (`betweenPlanAndCommit`), and asserts the unit wrote nothing and that the next run ends in the known state for what is then in the database.
let e: Engine
let kit: PurgeKit
let fx: Populated
let links: Awaited<ReturnType<typeof anchor>>
let purgeId: string
beforeAll(async () => {
  e = await openD1Engine()
})
afterAll(() => e.close())
beforeEach(async () => {
  await e.reset()
  kit = await purgeKit(e)
  fx = await populate(kit)
  links = await anchor(kit, fx)
  await kit.disconnect()
  purgeId = await kit.queue()
})

/** A run's first unit is the read of what is left (`purge.next`), its second the chunk. */
const afterSelection = (drift: () => Promise<void>) => e.betweenPlanAndCommit(drift)
const insideChunk = (drift: () => Promise<void>) => {
  const state = { before: null as Awaited<ReturnType<typeof dump>> | null }
  e.betweenPlanAndCommit(async () =>
    e.betweenPlanAndCommit(async () => {
      await drift()
      state.before = await dump(e)
    }),
  )
  return state
}
/** The chunk the drift lands in is refused as drift and nothing of it is written: no row, staged id, event, progress or pending key. */
const refused = async (state: ReturnType<typeof insideChunk>) => {
  await expect(kit.run(purgeId)).rejects.toBeInstanceOf(UnitDriftError)
  expect(state.before, 'the drift ran').not.toBeNull()
  expect(await dump(e)).toEqual(state.before)
}
/** Runs the messages phase (one chunk holds every candidate), so that the next chunk is the threads chunk. */
const toThreads = async () => expect(await kit.run(purgeId, { maxChunks: 1 })).toEqual({ phase: 'threads' })

const count = async (table: string, where = '1', ...params: unknown[]) =>
  Number((await all(e, `select count(*) as n from "${table}" where ${where}`, ...params))[0]!.n)

const dropSources = async (table: 'message_sources' | 'thread_sources', column: string, id: string) => {
  const rows = await all(e, `select id from "${table}" where "${column}" = ?`, id)
  expect(rows.length).toBeGreaterThan(0)
  await withStaged(
    e.d1!,
    rows.map((r) => r.id as string),
    [e.d1!.prepare(`delete from "${table}" where "${column}" = ?`).bind(id)],
  )
}

describe('P1: a removal rests on positive evidence', () => {
  /** m1 with no source at all: it stays, with its parts and its thread; the rest of the mailbox goes. */
  const m1Kept = async () => {
    expect(await count('messages', 'id = ?', fx.parts.m1.id)).toBe(1)
    expect(await count('interactions', 'message_id = ?', fx.parts.m1.id)).toBe(1)
    expect(await count('message_attachments', 'message_id = ?', fx.parts.m1.id)).toBe(2)
    expect(await count('threads', 'id = ?', fx.parts.m1.thread)).toBe(1)
    expect(await count('connection_purge_objects', '"key" = ?', fx.parts.m1.contentKey)).toBe(0)
    expect(await count('messages')).toBe(4)
    expect(await progressOf(e, purgeId)).toMatchObject({
      messages_removed: 5,
      messages_detached: 2,
      threads_removed: 1,
    })
  }

  it('a message whose sources are gone when the chunk reads it is not removed and not counted', async () => {
    afterSelection(() => dropSources('message_sources', 'message_id', fx.parts.m1.id))
    expect(await kit.run(purgeId)).toEqual({ phase: 'rows_done' })
    await m1Kept()
  })

  it('a message whose sources go between the read and the commit: the chunk writes nothing, and the next run leaves it', async () => {
    const state = insideChunk(() => dropSources('message_sources', 'message_id', fx.parts.m1.id))
    await refused(state)
    expect(await kit.run(purgeId)).toEqual({ phase: 'rows_done' })
    await m1Kept()
  })

  it('a source of another account arriving between the read and the commit refuses the chunk, and the next run detaches the message', async () => {
    const state = insideChunk(() => kit.capture(fx.messages.m1, other))
    await refused(state)
    expect(await kit.run(purgeId)).toEqual({ phase: 'rows_done' })
    expect(await count('messages', 'id = ?', fx.parts.m1.id)).toBe(1)
    expect(await all(e, 'select connection_id from message_sources where message_id = ?', fx.parts.m1.id)).toEqual([
      { connection_id: OTHER },
    ])
    expect(await progressOf(e, purgeId)).toMatchObject({ messages_removed: 5, messages_detached: 3 })
  })

  /** The thread "gone" with no source at all stays; "news" still goes. */
  const goneThreadKept = async () => {
    expect(await count('threads', 'id = ?', fx.parts.m1.thread)).toBe(1)
    expect(await count('threads', 'id = ?', fx.parts.m8.thread)).toBe(0)
    expect(await progressOf(e, purgeId)).toMatchObject({ threads_removed: 1 })
  }

  it('a thread whose sources are gone when the threads chunk reads it is not removed', async () => {
    await toThreads()
    afterSelection(() => dropSources('thread_sources', 'thread_id', fx.parts.m1.thread))
    expect(await kit.run(purgeId)).toEqual({ phase: 'rows_done' })
    await goneThreadKept()
  })

  it('a thread whose sources go between the read and the commit: the chunk writes nothing, and the next run leaves it', async () => {
    await toThreads()
    const state = insideChunk(() => dropSources('thread_sources', 'thread_id', fx.parts.m1.thread))
    await refused(state)
    expect(await kit.run(purgeId)).toEqual({ phase: 'rows_done' })
    await goneThreadKept()
  })

  it('a thread source of another account arriving between the read and the commit refuses the threads chunk', async () => {
    await toThreads()
    const state = insideChunk(async () => {
      await e.insert('thread_sources', {
        id: kit.id(),
        thread_id: fx.parts.m1.thread,
        connection_id: OTHER,
        provider_thread_id: 'pt-late',
      })
    })
    await refused(state)
    expect(await kit.run(purgeId)).toEqual({ phase: 'rows_done' })
    expect(await all(e, 'select connection_id from thread_sources where thread_id = ?', fx.parts.m1.thread)).toEqual([
      { connection_id: OTHER },
    ])
    await goneThreadKept()
  })
})

describe('P2 (a): a new live association to a removed record', () => {
  const linkTo = (type: string, id: string, into: { id: string }) => async () => {
    into.id = kit.id()
    // The two ends are stored in type order.
    const [a, b] = [
      ['notes', links.note],
      [type, id],
    ].sort(([x], [y]) => (x! < y! ? -1 : 1))
    await e.insert('associations', { id: into.id, a_type: a![0], a_id: a![1], b_type: b![0], b_id: b![1] })
  }
  const softDeleted = async (id: string) => {
    expect(await count('associations', 'id = ? and deleted_at is not null', id)).toBe(1)
    expect(await count('events', "type = 'association.deleted' and resource_id = ?", id)).toBe(1)
  }

  it.each([
    ['an interaction', 'interactions', () => fx.parts.m2.interaction],
    ['a file', 'files', () => fx.parts.m1.files[1]!],
  ])('to %s the messages chunk removes: nothing is written, and the next run soft-deletes it', async (_n, type, id) => {
    const link = { id: '' }
    const state = insideChunk(linkTo(type, id(), link))
    await refused(state)
    expect(await kit.run(purgeId)).toEqual({ phase: 'rows_done' })
    await softDeleted(link.id)
    expect(await progressOf(e, purgeId)).toEqual({ ...POPULATED_PROGRESS, links_removed: 6 })
  })

  it('to a thread the threads chunk removes: nothing is written, and the next run soft-deletes it', async () => {
    await toThreads()
    const link = { id: '' }
    const state = insideChunk(linkTo('threads', fx.parts.m8.thread, link))
    await refused(state)
    expect(await kit.run(purgeId)).toEqual({ phase: 'rows_done' })
    await softDeleted(link.id)
  })
})

describe('P2 (a), extended (864.26): a link the chunk read is changed before the commit', () => {
  const LATE = '2026-11-30T00:00:00.000Z'
  const eventsOfLink = async (id: string) =>
    all(e, 'select type, "before" from events where resource_id = ? order by seq', id)
  const userDeletes = (id: string) => async () => {
    await e.run(deleteAssociation(e.env({ as: 'user' }), endpointTypesOf(createVibaseRegistry().resources()), id))
  }

  /** The link deleted by its user keeps that delete's stamp and its one event; the purge adds neither. */
  const stillTheUsers = async (id: string, state: ReturnType<typeof insideChunk>) => {
    const [theirs] = state.before!.associations!.filter((r) => r.id === id)
    expect(theirs!.deleted_at).not.toBeNull()
    expect((await all(e, 'select * from associations where id = ?', id))[0]).toEqual(theirs)
    expect((await eventsOfLink(id)).map((r) => r.type)).toEqual(['association.deleted'])
    expect(await progressOf(e, purgeId)).toMatchObject({ links_removed: POPULATED_PROGRESS.links_removed - 1 })
  }

  it('deleted through associations.delete, messages chunk: nothing is written, and the next run leaves it alone', async () => {
    const id = links.removedLinks.noteInteraction
    const state = insideChunk(userDeletes(id))
    await refused(state)
    expect(await kit.run(purgeId)).toEqual({ phase: 'rows_done' })
    await stillTheUsers(id, state)
  })

  it('deleted through associations.delete, threads chunk: nothing is written, and the next run leaves it alone', async () => {
    const id = links.removedLinks.noteThread
    await toThreads()
    const state = insideChunk(userDeletes(id))
    await refused(state)
    expect(await kit.run(purgeId)).toEqual({ phase: 'rows_done' })
    await stillTheUsers(id, state)
  })

  it('re-pointed by contacts.merge: nothing is written, and the next event names the survivor', async () => {
    const id = links.removedLinks.contactFile
    const survivor = kit.id()
    await e.insert('contacts', { id: survivor, name: 'Survivor' })
    const state = insideChunk(async () => {
      await e.run(mergeOperation(e.env({ as: 'user' }), survivor, links.contact))
    })
    await refused(state)
    expect(await kit.run(purgeId)).toEqual({ phase: 'rows_done' })
    const deleted = (await eventsOfLink(id)).filter((r) => r.type === 'association.deleted')
    expect(deleted).toHaveLength(1)
    expect(JSON.parse(deleted[0]!.before as string)).toMatchObject({ a_type: 'contacts', a_id: survivor })
  })

  // One column at a time, `updated_at` left where it was unless it is the column: the guard does not lean on a stamp.
  it.each([
    ['deleted_at', () => LATE],
    ['a_id', () => kit.id()],
    ['updated_at', () => LATE],
  ])('its %s alone moves: nothing is written', async (column, value) => {
    const id = links.removedLinks.companyFile
    const state = insideChunk(async () => {
      await e.d1!.prepare(`update associations set "${column}" = ? where id = ?`).bind(value(), id).run()
    })
    await refused(state)
  })
})

describe('P2 (b): a request the chunk detaches is edited', () => {
  const lastBefore = async (id: string) => {
    const rows = await all(
      e,
      'select "before" from events where type = \'action_request.updated\' and resource_id = ? order by seq',
      id,
    )
    return JSON.parse(rows[0]!.before as string) as Record<string, unknown>
  }

  // One column at a time and without moving `updated_at`: the guard compares what the event's `before` says, not a stamp.
  it.each([
    ['reason', 'edited mid-chunk'],
    ['expires_at', '2027-02-01T00:00:00.000Z'],
    ['dedup_key', 'late-key'],
    ['updated_at', '2026-11-30T00:00:00.000Z'],
  ])(
    'its %s changes between the read and the commit: nothing is written, and the next event says so',
    async (column, value) => {
      const id = links.requests.both
      const state = insideChunk(() => e.update('action_requests', id, { [column]: value }))
      await refused(state)
      expect(await kit.run(purgeId)).toEqual({ phase: 'rows_done' })
      expect((await lastBefore(id))[column]).toBe(value)
      expect(await progressOf(e, purgeId)).toEqual(POPULATED_PROGRESS)
    },
  )
})

describe('P2 (c): a new event of a removed record', () => {
  it('written between the read and the commit: nothing is written, and the next run scrubs and counts it', async () => {
    const eventId = kit.id()
    const state = insideChunk(async () => {
      await e
        .d1!.prepare(
          'insert into events (id, actor_id, type, resource_type, resource_id, "before", "after", created_at) values (?, ?, ?, ?, ?, null, ?, ?)',
        )
        .bind(eventId, e.userId, 'message.updated', 'message', fx.parts.m1.id, '{"late":"content"}', SEEDED_AT)
        .run()
    })
    await refused(state)
    expect(await kit.run(purgeId)).toEqual({ phase: 'rows_done' })
    expect(
      await all(e, 'select "after", scrubbed_at is not null as scrubbed from events where id = ?', eventId),
    ).toEqual([{ after: null, scrubbed: 1 }])
    expect(await progressOf(e, purgeId)).toEqual({
      ...POPULATED_PROGRESS,
      events_scrubbed: POPULATED_PROGRESS.events_scrubbed + 1,
    })
  })
})

describe('P2 (d): a connection of the account going live', () => {
  it.each([
    ['the named row', CONN1],
    ['another row of the account', CONN2],
  ])(
    '%s between the read and the commit: nothing is written; the next run refuses until it is disconnected',
    async (_n, live) => {
      const state = insideChunk(() => e.update('connections', live, { deleted_at: null }))
      await refused(state)
      const before = await dump(e)
      await expect(kit.run(purgeId)).rejects.toBeInstanceOf(PurgeRefused)
      expect(await dump(e)).toEqual(before)
      await e.update('connections', live, { deleted_at: SEEDED_AT })
      expect(await kit.run(purgeId)).toEqual({ phase: 'rows_done' })
      expect(await progressOf(e, purgeId)).toEqual(POPULATED_PROGRESS)
    },
  )
})

describe('progress is added to, never overwritten', () => {
  it('a tally another writer added between the read and the commit: nothing is written, and the next run adds to it', async () => {
    const state = insideChunk(() =>
      e.update('connection_purges', purgeId, { progress: { files_removed: 100, objects_deleted: 7 } }),
    )
    await refused(state)
    expect(await kit.run(purgeId, { maxChunks: 1 })).toEqual({ phase: 'threads' })
    expect(await progressOf(e, purgeId)).toMatchObject({ files_removed: 105, objects_deleted: 7 })
  })
})
