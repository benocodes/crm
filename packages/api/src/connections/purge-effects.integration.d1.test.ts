import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { memoryObjectStore } from '../objects/store.js'
import { fileBlobKey, messageBodyKey } from '../messaging/r2-keys.js'
import { createVibaseRegistry } from '../operations.js'
import { createApp } from '../rest/app.js'
import { openD1Engine, type Engine, type RawRow } from '../test/engines.js'
import { fakeUserAuthenticator, mintTestUserToken } from '../test/user-auth.js'
import {
  CONN1,
  PURGE_AT,
  SEEDED_AT,
  all,
  anchor,
  dump,
  populate,
  progressOf,
  purgeKit,
  POPULATED_PROGRESS,
  type Populated,
  type PurgeKit,
} from '../test/purge-kit.js'

// [[CHN859]] groups 2 to 5: what stays (D6, ruling 135.47), the writes to survivors (D8, D9), the scrub and its silence (D12, D14) and the recorded
// R2 keys (P3), all over one populated fixture and one full purge.
let e: Engine
let kit: PurgeKit
let fx: Populated
let links: Awaited<ReturnType<typeof anchor>>
beforeAll(async () => {
  e = await openD1Engine()
})
afterAll(() => e.close())
beforeEach(async () => {
  await e.reset()
  kit = await purgeKit(e)
  fx = await populate(kit)
  links = await anchor(kit, fx)
})

const purge = async (chunkSize?: number) => {
  await kit.disconnect()
  const id = await kit.queue()
  expect(await kit.run(id, chunkSize ? { chunkSize } : {})).toEqual({ phase: 'rows_done' })
  return id
}
const inJson = (ids: readonly string[]) => JSON.stringify(ids)
const rowsById = (table: string, ids: readonly string[]) =>
  all(e, `select * from "${table}" where id in (select value from json_each(?)) order by id`, inJson(ids))

/** The ids of every record the purge of `populate` removes. */
const removedRecords = () => {
  const p = fx.parts
  const messages = [p.m1, p.m2, p.m4, p.m7, p.m8, p.m9]
  return {
    messages: messages.map((m) => m.id),
    threads: [p.m1.thread, p.m8.thread],
    interactions: messages.map((m) => m.interaction),
    files: messages.flatMap((m) => m.files),
  }
}

describe('everything D6 names, and the connection rows, stays exactly as it was', () => {
  const KEPT = [
    'contacts',
    'identities',
    'companies',
    'deals',
    'tasks',
    'notes',
    'tags',
    'blocked_senders',
    'connection_capture_labels',
    'connections',
  ] as const

  it('every column of every row, before and after a full purge, and no event for any of them', async () => {
    const pipeline = await e.insert('pipelines', { name: 'Sales' })
    const stage = await e.insert('pipeline_stages', {
      name: 'New',
      pipeline_id: pipeline.id,
      kind: 'open',
      position: 0,
    })
    await e.insert('deals', { name: 'Deal', pipeline_id: pipeline.id, stage_id: stage.id })
    await e.insert('tasks', { title: 'Call back' })
    await e.insert('blocked_senders', { kind: 'domain', value: 'spam.test', connection_id: CONN1 })
    await e.insert('connection_capture_labels', { connection_id: CONN1, label_id: 'INBOX' })
    const [removedOnly] = await all(e, "select * from identities where value = 'only.removed@news.test'")
    const logged = await e.insert('interactions', {
      kind: 'call',
      channel: 'phone',
      direction: 'inbound',
      occurred_at: SEEDED_AT,
      origin: 'logged',
      summary: 'Called',
    })
    const [jane] = await all(e, "select id from identities where value = 'jane@acme.test'")
    await e.insert('interaction_participants', { interaction_id: logged.id, identity_id: jane!.id, role: 'from' })
    await e.insert('identities', { kind: 'email', value: 'unattached@acme.test', contact_id: null, own: false })
    await kit.disconnect()

    // The contact capture created from removed mail only, and its identity, are there to be kept.
    const named = await all(
      e,
      'select m.external_id from interaction_participants p join interactions i on i.id = p.interaction_id join messages m on m.id = i.message_id where p.identity_id = ?',
      removedOnly!.id,
    )
    expect(named).toEqual([{ external_id: 'm8@purge.test' }])
    expect(removedOnly!.contact_id).toBeTruthy()
    const loggedBefore = await rowsById('interactions', [logged.id])
    const loggedParticipants = await all(
      e,
      'select * from interaction_participants where interaction_id = ?',
      logged.id,
    )
    const before = await dump(e, KEPT)
    for (const t of KEPT) expect(before[t]!.length, t).toBeGreaterThan(0)
    const eventsBefore = (await e.events()).length

    await kit.run(await kit.queue())

    expect((await progressOf(e, (await all(e, 'select id from connection_purges'))[0]!.id)).messages_removed).toBe(6)
    expect(await dump(e, KEPT)).toEqual(before)
    expect(await rowsById('interactions', [logged.id])).toEqual(loggedBefore)
    expect(await all(e, 'select * from interaction_participants where interaction_id = ?', logged.id)).toEqual(
      loggedParticipants,
    )
    const added = (await e.events()).slice(eventsBefore).map((x) => x.resource_type)
    expect([...new Set(added)].sort()).toEqual(['action_request', 'association'])
  })
})

describe('writes to surviving resources (D8, D9)', () => {
  const eventsFor = async (type: string) =>
    (await e.events()).filter((x) => x.type === type).map((x) => x.resource_id as string)

  it('a request loses the anchor naming a removed record, with an event each time, and nothing else of it changes', async () => {
    const raw = () => all(e, 'select * from action_requests order by id')
    const executionsBefore = await all(e, 'select * from action_executions order by id')
    const before = await raw()
    const id = await purge()
    const after = await raw()
    const { requests } = links
    const p = fx.parts
    const expected: Record<string, [string | null, string | null]> = {
      [requests.thread]: [null, null],
      [requests.interaction]: [p.m3.thread, null],
      [requests.both]: [null, null],
      [requests.kept]: [p.m3.thread, p.m3.interaction],
      [requests.none]: [null, null],
    }
    for (const row of after) {
      const was = before.find((x) => x.id === row.id)!
      const changed = row.id === requests.thread || row.id === requests.interaction || row.id === requests.both
      expect([row.thread_id, row.interaction_id], row.id).toEqual(expected[row.id])
      expect(row).toEqual({
        ...was,
        thread_id: expected[row.id]![0],
        interaction_id: expected[row.id]![1],
        updated_at: changed ? PURGE_AT : was.updated_at,
      })
      expect(row.arguments).toBe(was.arguments)
      expect(row.evidence).toBe(was.evidence)
    }
    expect(await all(e, 'select * from action_executions order by id')).toEqual(executionsBefore)

    // `both` loses its interaction with the message and its thread with the thread: two writes, two events.
    expect((await eventsFor('action_request.updated')).sort()).toEqual(
      [requests.thread, requests.interaction, requests.both, requests.both].sort(),
    )
    const events = (await e.events()).filter((x) => x.type === 'action_request.updated')
    const forInteraction = events.find((x) => x.resource_id === requests.interaction)!
    expect(forInteraction.actor_id).toBe(e.userId)
    expect(forInteraction.before).toMatchObject({ interaction_id: p.m4.interaction, thread_id: p.m3.thread })
    expect(forInteraction.after).toMatchObject({ interaction_id: null, thread_id: p.m3.thread, updated_at: PURGE_AT })
    expect((await progressOf(e, id)).requests_detached).toBe(3)
  })

  it('live associations to removed records are soft-deleted with association.deleted; the others and the other ends stay', async () => {
    const notes = await dump(e, ['notes', 'tags', 'contacts', 'companies'])
    const before = await rowsById('associations', [...Object.values(links.keptLinks)])
    const id = await purge()
    const removed = Object.values(links.removedLinks)
    for (const row of await rowsById('associations', removed))
      expect([row.deleted_at, row.updated_at]).toEqual([PURGE_AT, PURGE_AT])
    expect(await rowsById('associations', removed)).toHaveLength(removed.length)
    expect(await rowsById('associations', Object.values(links.keptLinks))).toEqual(before)
    expect((await eventsFor('association.deleted')).sort()).toEqual([...removed].sort())
    const deleted = (await e.events()).find((x) => x.type === 'association.deleted')!
    expect(deleted.before).toMatchObject({ id: deleted.resource_id })
    expect(deleted.after).toBeNull()
    expect(await dump(e, ['notes', 'tags', 'contacts', 'companies'])).toEqual(notes)
    expect((await progressOf(e, id)).links_removed).toBe(5)
  })
})

describe('the scrub, and the silence (D12, D14)', () => {
  const rawEvents = () => all(e, 'select * from events order by seq')

  it('every event of a removed record is scrubbed and nothing else of it; every other event is unchanged', async () => {
    const removed = removedRecords()
    const ids = new Set(Object.values(removed).flat())
    // The rule is the resource id, not a type list.
    await e.insert('events', {
      type: 'message.flagged',
      resource_type: 'message',
      resource_id: fx.parts.m1.id,
      actor_id: e.userId,
      before: null,
      after: { note: 'x' },
    })
    const before = await rawEvents()
    const id = await purge()
    const after = (await rawEvents()).slice(0, before.length)
    const scrubbed = after.filter((x) => x.scrubbed_at !== null)
    expect(scrubbed.length).toBe(20)
    for (const [i, row] of after.entries()) {
      const was = before[i]!
      if (ids.has(was.resource_id)) {
        expect(row).toEqual({ ...was, before: null, after: null, scrubbed_at: PURGE_AT })
      } else expect(row).toEqual(was)
    }
    for (const type of ['message.created', 'thread.created', 'interaction.created', 'file.created'])
      expect(
        scrubbed.map((x) => x.type),
        type,
      ).toContain(type)
    expect((await progressOf(e, id)).events_scrubbed).toBe(20)
    expect(await all(e, 'select * from purge_staged')).toEqual([])
  })

  it("the events a full purge adds are exactly the survivors' events", async () => {
    const before = await rawEvents()
    await purge()
    const added = (await rawEvents()).slice(before.length)
    const { requests, removedLinks } = links
    expect(added.map((x) => `${x.type} ${x.resource_id}`).sort()).toEqual(
      [
        ...[requests.thread, requests.interaction, requests.both, requests.both].map(
          (r) => `action_request.updated ${r}`,
        ),
        ...Object.values(removedLinks).map((l) => `association.deleted ${l}`),
      ].sort(),
    )
  })

  it('events.list from a cursor taken before the purge still resolves, and skips the scrubbed events', async () => {
    const registry = createVibaseRegistry()
    const app = createApp({ storage: () => e.binding, registry, userAuthenticator: fakeUserAuthenticator() })
    const token = mintTestUserToken({
      userId: e.userId,
      organizationId: e.organizationId,
      scopes: registry.declaredScopes(),
      kind: 'user',
    })
    const list = async (after: string) => {
      const res = await app.request(`/api/v1/events?limit=200&after=${after}`, {
        headers: { authorization: `Bearer ${token}` },
      })
      expect(res.status).toBe(200)
      return ((await res.json()) as { data: { id: string; resource_id: string }[] }).data
    }
    const removed = new Set(Object.values(removedRecords()).flat())
    // The cursor is itself an event of a removed message.
    const cursor = (await rawEvents()).find((x) => x.resource_id === fx.parts.m1.id)!.id as string
    expect((await list(cursor)).some((x) => removed.has(x.resource_id))).toBe(true)
    await purge()
    const after = await list(cursor)
    expect(after.length).toBeGreaterThan(0)
    expect(after.filter((x) => removed.has(x.resource_id))).toEqual([])
  })

  it('purge_staged is empty after every chunk', async () => {
    await kit.disconnect()
    const id = await kit.queue()
    let chunks = 0
    for (let phase = 'messages'; phase !== 'rows_done'; chunks++) {
      phase = (await kit.run(id, { chunkSize: 1, maxChunks: 1 })).phase
      expect(await all(e, 'select * from purge_staged')).toEqual([])
      expect(chunks).toBeLessThan(30)
    }
    expect(chunks).toBeGreaterThan(5)
  })
})

describe('R2 keys are recorded, R2 untouched (P3)', () => {
  const recorded = (id: string) =>
    all(e, 'select "key", kind from connection_purge_objects where purge_id = ? order by "key"', id)
  const expected = () => {
    const p = fx.parts
    return [
      ...[p.m1, p.m2, p.m4, p.m7, p.m8].map((m) => ({ key: m.contentKey!, kind: 'message_prefix' })),
      // `twice` (m1 and m8 hold the same stored key) once, and `solo`; never `det` or `oth`.
      { key: p.m1.keys[0]!, kind: 'blob' },
      { key: p.m1.keys[1]!, kind: 'blob' },
    ].sort((a, b) => (a.key < b.key ? -1 : 1))
  }

  const store = () => {
    const objects = memoryObjectStore()
    const keys = Object.values(fx.parts).flatMap((p: { contentKey: string | null; keys: string[] }) => [
      ...(p.contentKey ? [messageBodyKey(p.contentKey, 1)] : []),
      ...p.keys.map(fileBlobKey),
    ])
    return { objects, keys: [...new Set(keys)] }
  }

  it.each([
    ['in one chunk', undefined],
    ['across chunks of one', 1],
  ])('%s', async (_n, chunkSize) => {
    const p = fx.parts
    expect(p.m1.keys[0]).toBe(p.m8.keys[0])
    expect(p.m4.keys[0]).toBe(p.m3.keys[0])
    expect(p.m7.keys[0]).toBe(p.m6.keys[0])
    expect(p.m9.contentKey).toBeNull()
    const { objects, keys } = store()
    for (const key of keys) await objects.put(key, new TextEncoder().encode('x'), { contentType: 'text/plain' })
    const id = await purge(chunkSize)
    expect(await recorded(id)).toEqual(expected())
    for (const key of keys) expect(await objects.get(key), key).not.toBeNull()
  })

  it('a detached message records nothing', async () => {
    const id = await purge()
    const keys = (await recorded(id)).map((r: RawRow) => r.key)
    for (const m of [fx.parts.m3, fx.parts.m5, fx.parts.m6]) expect(keys).not.toContain(m.contentKey)
    expect((await progressOf(e, id)).messages_detached).toBe(POPULATED_PROGRESS.messages_detached)
  })
})
