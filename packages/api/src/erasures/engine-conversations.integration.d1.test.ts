import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createVibaseRegistry } from '../operations.js'
import { createApp } from '../rest/app.js'
import { fakeUserAuthenticator, mintTestUserToken } from '../test/user-auth.js'
import type { ErasureKit } from '../test/erasure-kit.js'
import {
  dumpAll,
  erase,
  openEngineKit,
  queueErasure,
  world,
  PAT,
  type Dump,
  type World,
} from '../test/erasure-engine-kit.js'

// [[CORE878]] groups 1 and 2 ([[CORE875]] D5, D14 to D16): what the conversations chunks remove, what they leave as it was, and the scrub.
let kit: ErasureKit
let w: World
beforeAll(async () => {
  kit = await openEngineKit()
})
afterAll(() => kit.close())
beforeEach(async () => {
  w = await world(kit)
})

const ids = (rows: Record<string, unknown>[]) => rows.map((r) => r.id as string).sort()
const sorted = (values: readonly string[]) => [...values].sort()
const inRemoved = (values: readonly string[]) => {
  const set = new Set(values)
  return (v: unknown) => set.has(v as string)
}

/** `before` less every captured row that belongs to the removed messages, threads, interactions and files. */
function expectedCaptured(before: Dump, removed: World['removed']): Dump {
  const message = inRemoved(removed.messages)
  const thread = inRemoved(removed.threads)
  const interaction = inRemoved(removed.interactions)
  const file = inRemoved(removed.files)
  return {
    messages: before.messages!.filter((r) => !message(r.id)),
    threads: before.threads!.filter((r) => !thread(r.id)),
    message_attachments: before.message_attachments!.filter((r) => !message(r.message_id)),
    files: before.files!.filter((r) => !file(r.id)),
    message_sources: before.message_sources!.filter((r) => !message(r.message_id)),
    thread_sources: before.thread_sources!.filter((r) => !thread(r.thread_id)),
    interactions: before.interactions!.filter((r) => !interaction(r.id)),
  }
}

describe('conversations removed, others untouched (D5)', () => {
  it('removes the team-only threads of both mailboxes and the form and the marked messages, and nothing else', async () => {
    // The classifier lists the same threads for erasure, less the one the owner keeps.
    const listed = (await kit.classify(w.contact)).unless_kept.threads
    expect(sorted(listed)).toEqual(sorted([w.team1.threadId, w.formed.threadId, w.keptThread.threadId]))
    const id = await w.queue()
    const before = await dumpAll(kit)
    const pats = new Set(
      (await kit.all("select id from identities where value like 'pat%@person.test'")).map((r) => r.id),
    )
    expect(await erase(kit, id)).toEqual({ phase: 'rows_done' })
    const after = await dumpAll(kit)

    // The logged interactions only theirs or marked go in chunk (2) ([[CORE893]]).
    const logs = [w.onlyLog, w.listedLog]
    for (const [table, rows] of Object.entries(expectedCaptured(before, w.removed)))
      expect(after[table], table).toEqual(
        table === 'interactions' ? rows.filter((r) => !logs.includes(r.id as string)) : rows,
      )

    // Participants: the removed interactions' rows are gone, the others lose only Pat's.
    const gone = inRemoved([...w.removed.interactions, ...logs])
    const losing = inRemoved(w.losing)
    expect(after.interaction_participants).toEqual(
      before.interaction_participants!.filter(
        (r) => !gone(r.interaction_id) && !(losing(r.interaction_id) && pats.has(r.identity_id)),
      ),
    )
    // The with-others thread the outsider is in only through the second mailbox is there whole.
    expect(await kit.all('select id from messages where thread_id = ?', w.others1.threadId)).toHaveLength(2)
    // The thread whose only outsider message was marked stays.
    expect(ids(await kit.all('select id from messages where thread_id = ?', w.stays.threadId))).toEqual([
      w.stays.messageId,
    ])
    expect(after.action_executions).toEqual(before.action_executions)
    expect(after.purge_staged).toEqual([])
  })

  it('nulls the anchors that name removed rows, with one action_request.updated each, attributed to who asked', async () => {
    const id = await w.queue()
    const before = await dumpAll(kit)
    await erase(kit, id)
    const after = await dumpAll(kit)
    const anchors = (d: Dump) =>
      Object.fromEntries(d.action_requests!.map((r) => [r.id as string, [r.thread_id, r.interaction_id]]))
    expect(anchors(after)).toEqual({
      [w.requests.thread]: [null, null],
      [w.requests.interaction]: [w.stays.threadId, null],
      [w.requests.kept]: [w.others1.threadId, w.others1.interactionId],
    })
    const kept = ({ thread_id: _t, interaction_id: _i, updated_at: _u, ...rest }: Record<string, unknown>) => rest
    expect(after.action_requests!.map(kept)).toEqual(before.action_requests!.map(kept))
    const added = after.events!.slice(before.events!.length).filter((x) => x.resource_type === 'action_request')
    expect(added.map((x) => [x.type, x.resource_id, x.actor_id]).sort()).toEqual(
      [w.requests.thread, w.requests.interaction]
        .map((r) => ['action_request.updated', r, kit.e.user2Id.toLowerCase()])
        .sort(),
    )
  })

  it('records the R2 key of every removed row, once, and no other', async () => {
    const keys = async (sql: string, values: readonly string[]) =>
      (await kit.all(sql, JSON.stringify(values))).map((r) => r.key as string)
    const prefixes = await keys(
      'select content_key as key from messages where id in (select value from json_each(?))',
      w.removed.messages,
    )
    const blobs = await keys(
      'select storage_key as key from files where id in (select value from json_each(?))',
      w.removed.files,
    )
    expect(prefixes).toHaveLength(5)
    expect(blobs).toHaveLength(3)
    const id = await w.queue()
    await erase(kit, id)
    expect(await kit.all('select erasure_id, key, kind from erasure_objects order by key')).toEqual(
      [
        ...prefixes.map((key) => ({ erasure_id: id, key, kind: 'message_prefix' })),
        ...blobs.map((key) => ({ erasure_id: id, key, kind: 'blob' })),
      ].sort((a, b) => (a.key < b.key ? -1 : 1)),
    )
  })

  it('does not record a blob that a remaining file still uses', async () => {
    // The with-others thread's file holds the same stored key and SHA as a removed one.
    const [kept] = await kit.all('select * from files where id = ?', w.others1.fileIds[0])
    const [removed] = await kit.all('select * from files where id = ?', w.team1.fileIds[0])
    await kit.all('drop trigger files_append_only')
    await kit.all(
      'update files set storage_key = ?, sha256 = ? where id = ?',
      removed!.storage_key,
      removed!.sha256,
      kept!.id,
    )
    await kit.all(
      "create trigger files_append_only before update on files begin select raise(abort, 'append_only'); end",
    )
    await erase(kit, await w.queue())
    const recorded = (await kit.all("select key from erasure_objects where kind = 'blob'")).map((r) => r.key)
    expect(recorded).toHaveLength(2)
    expect(recorded).not.toContain(removed!.storage_key)
  })

  it('leaves a marked message of a kept thread', async () => {
    const id = await w.queue({
      kept: [{ type: 'threads', id: w.stays.threadId }],
      erased_from_review: [{ type: 'messages', id: w.marked.messageId }],
    })
    await erase(kit, id)
    expect(await kit.all('select id from messages where thread_id = ?', w.stays.threadId)).toHaveLength(2)
    expect(JSON.parse((await kit.all('select progress from erasures'))[0]!.progress as string)).not.toHaveProperty(
      'conversations_done',
    )
  })

  it('leaves a thread the person is not in', async () => {
    await erase(kit, await w.queue())
    expect(await kit.all('select id from threads where id = ?', w.unrelated.threadId)).toHaveLength(1)
  })

  it('a person with no conversation and no interaction runs to the end, writing only progress until the person goes', async () => {
    const lonely = await kit.contact('Lonely')
    await kit.identity('lonely@person.test', { contact_id: lonely })
    const id = await queueErasure(kit, lonely)
    const before = await dumpAll(kit)
    // Chunk (2) of a person with nothing linked: `progress` and nothing else.
    expect(await erase(kit, id, { maxChunks: 1 })).toEqual({ phase: 'person' })
    const closed = await dumpAll(kit)
    expect(JSON.parse(closed.erasures![0]!.progress as string)).toEqual({ records_done: true })
    for (const [table, rows] of Object.entries(before))
      if (table !== 'erasures') expect(closed[table], table).toEqual(rows)
    expect(await erase(kit, id)).toEqual({ phase: 'rows_done' })
    const after = await dumpAll(kit)
    expect(after.contacts).toEqual(before.contacts!.filter((r) => r.id !== lonely))
    expect(after.identities).toEqual(before.identities!.filter((r) => r.contact_id !== lonely))
    for (const [table, rows] of Object.entries(before))
      if (!['erasures', 'contacts', 'identities'].includes(table)) expect(after[table], table).toEqual(rows)
  })
})

describe('nothing removed leaves an event (D14)', () => {
  const removedRecords = () => Object.values(w.removed).flat()
  const eventsOf = async (records: readonly string[]) =>
    kit.all(
      'select * from events where resource_id in (select value from json_each(?)) order by rowid',
      JSON.stringify(records),
    )

  it('scrubs every event of every removed message, thread, interaction and file', async () => {
    const id = await w.queue()
    const earlier = await eventsOf(removedRecords())
    expect([...new Set(earlier.map((x) => x.type))].sort()).toEqual([
      'file.created',
      'interaction.created',
      'message.created',
      'thread.created',
    ])
    // The interaction events name Pat.
    expect(JSON.stringify(earlier)).toContain(`Name of ${PAT}`)
    const previews = (
      await kit.all(
        'select preview from messages where id in (select value from json_each(?))',
        JSON.stringify(w.removed.messages),
      )
    ).map((r) => r.preview as string)
    expect(previews).toHaveLength(5)
    await erase(kit, id)
    const later = await eventsOf(removedRecords())
    expect(later).toHaveLength(earlier.length)
    expect(later.map((x) => [x.id, x.type, x.resource_id, x.before, x.after, x.scrubbed_at !== null])).toEqual(
      earlier.map((x) => [x.id, x.type, x.resource_id, null, null, true]),
    )
    // And nothing anywhere in the feed still says a removed message's preview.
    const feed = JSON.stringify(await kit.all('select "before", "after" from events'))
    for (const preview of previews) expect(feed).not.toContain(preview)
  })

  it('events.list skips them, from a cursor that names one', async () => {
    const registry = createVibaseRegistry()
    const app = createApp({ storage: () => kit.e.binding, registry, userAuthenticator: fakeUserAuthenticator() })
    const token = mintTestUserToken({
      userId: kit.e.userId,
      organizationId: kit.e.organizationId,
      scopes: registry.declaredScopes(),
      kind: 'user',
    })
    const list = async (after: string) => {
      const res = await app.request(`/api/v1/events?limit=200&after=${after}`, {
        headers: { authorization: `Bearer ${token}` },
      })
      expect(res.status).toBe(200)
      return ((await res.json()) as { data: { resource_id: string }[] }).data
    }
    const removed = new Set(removedRecords())
    const cursor = (await eventsOf([w.team1.threadId]))[0]!.id as string
    expect((await list(cursor)).some((x) => removed.has(x.resource_id))).toBe(true)
    const id = await w.queue()
    await erase(kit, id)
    const after = await list(cursor)
    expect(after.length).toBeGreaterThan(0)
    expect(after.filter((x) => removed.has(x.resource_id))).toEqual([])
  })

  it('leaves purge_staged empty after every unit', async () => {
    const id = await w.queue()
    let chunks = 0
    for (let phase = 'conversations'; phase !== 'rows_done'; chunks++) {
      phase = (await erase(kit, id, { chunkSize: 1, maxChunks: 1 })).phase
      expect(await kit.all('select * from purge_staged')).toEqual([])
      expect(chunks).toBeLessThan(30)
    }
    expect(chunks).toBeGreaterThan(5)
  })

  it('does not touch the events of kept messages and threads', async () => {
    const kept = [w.others1, w.keptThread, w.stays].flatMap((m) => [m.messageId, m.threadId, ...m.fileIds])
    const id = await w.queue()
    const before = await eventsOf(kept)
    expect(before.length).toBeGreaterThan(5)
    await erase(kit, id)
    expect(await eventsOf(kept)).toEqual(before)
    expect(before.every((x) => x.scrubbed_at === null)).toBe(true)
  })
})
