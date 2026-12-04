import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { D1Like, D1PreparedLike } from './binding.js'
import { clearD1, openLocalD1, withStaged, type LocalD1 } from './test/index.js'
import { seedDeployment, seedPrincipal } from './test/seed.js'

// [[CHN858]] ([[CHN857]] D10 to D12, D18, D19): what the database itself refuses once `0004` is applied. Raw SQL is the permitted exception: nothing in
// production stages, deletes or scrubs yet, and these guards are the backstop under the engine that will.
const ORG = '0190b2c4-0000-7000-8000-00000000a001'
const USER = '0190b2c4-0000-7000-8000-00000000b001'
const AT = '2026-12-04T09:00:00.000Z'
const SCRUB_AT = '2026-12-04T10:00:00.000Z'
const id = (n: number) => `0190b2c4-0000-7000-8000-${String(n).padStart(12, '0')}`
const IDENTITY = id(1)
const CONNECTION = id(2)
const THREAD = id(3)
const MESSAGE = id(4)
const STRANGER = id(999_999)

let local: LocalD1
let d1: D1Like
beforeAll(async () => {
  local = await openLocalD1(['PURGE'])
  d1 = local.bindings.PURGE!
})
afterAll(() => local.dispose())

const stmt = (text: string, ...binds: unknown[]) => d1.prepare(text).bind(...binds)
const attempt = (text: string, ...binds: unknown[]) =>
  d1
    .batch([stmt(text, ...binds)])
    .then(() => null)
    .catch((e: Error) => e.message)
const insertSql = (table: string, row: Record<string, unknown>): [string, unknown[]] => {
  const cols = Object.keys(row)
  return [
    `INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
    Object.values(row),
  ]
}
const insert = (table: string, row: Record<string, unknown>) => {
  const [text, binds] = insertSql(table, row)
  return attempt(text, ...binds)
}
const must = async (table: string, row: Record<string, unknown>) => expect(await insert(table, row), table).toBeNull()
const all = async (text: string, ...binds: unknown[]) =>
  ((await stmt(text, ...binds).all()).results ?? []) as Record<string, unknown>[]
/** The batch of a staged unit: the message it fails with, or null. */
const staged = (ids: string[], ...statements: D1PreparedLike[]) =>
  withStaged(d1, ids, statements)
    .then(() => null)
    .catch((e: Error) => e.message)

const base = { created_by: USER, created_at: AT }

beforeEach(async () => {
  await clearD1(d1)
  await seedDeployment(d1, { organizationId: ORG })
  await seedPrincipal(d1, { id: USER, kind: 'user' })
  await must('identities', { id: IDENTITY, kind: 'email', value: 'a@x.test', ...base, updated_at: AT })
  await must('connections', {
    id: CONNECTION,
    provider: 'google',
    identity_id: IDENTITY,
    owner_id: USER,
    account_id: 'acct-1',
    status: 'active',
    granted_scopes: '[]',
    connected_at: AT,
    ...base,
    updated_at: AT,
  })
  await must('threads', { id: THREAD, channel: 'email', ...base })
  await must('messages', message(MESSAGE))
})

function message(messageId: string) {
  return {
    id: messageId,
    thread_id: THREAD,
    channel: 'email',
    kind: 'message',
    external_id: `ext-${messageId}`,
    occurred_at: AT,
    preview: 'p',
    content_key: 'k',
    version: 1,
    ...base,
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// D11: the delete guards, one row of each table that nothing references.

const interaction = (rowId: string, origin: 'captured' | 'logged') => ({
  id: rowId,
  kind: 'call',
  channel: 'phone',
  direction: 'outbound',
  occurred_at: AT,
  origin,
  updated_at: AT,
  ...base,
})
const participant = (rowId: string, interactionId: string) => ({
  id: rowId,
  interaction_id: interactionId,
  identity_id: IDENTITY,
  role: 'to',
  ...base,
})

/** table -> the id of the row to delete, after making it. */
const GUARDED: Record<string, () => Promise<string>> = {
  threads: async () => {
    await must('threads', { id: id(10), channel: 'email', ...base })
    return id(10)
  },
  messages: async () => {
    await must('messages', message(id(11)))
    return id(11)
  },
  files: async () => {
    await must('files', {
      id: id(12),
      name: 'f',
      mime_type: 'text/plain',
      size_bytes: 1,
      sha256: 'a'.repeat(64),
      storage_key: 'k',
      ...base,
    })
    return id(12)
  },
  message_attachments: async () => {
    await must('message_attachments', {
      id: id(13),
      message_id: MESSAGE,
      position: 0,
      type: 'file',
      inline: 0,
      fetch_status: 'skipped',
      ...base,
    })
    return id(13)
  },
  message_sources: async () => {
    await must('message_sources', {
      id: id(14),
      message_id: MESSAGE,
      connection_id: CONNECTION,
      provider_message_id: 'p-1',
      provider_thread_id: 't-1',
      ...base,
    })
    return id(14)
  },
  thread_sources: async () => {
    await must('thread_sources', {
      id: id(15),
      thread_id: THREAD,
      connection_id: CONNECTION,
      provider_thread_id: 't-1',
      ...base,
    })
    return id(15)
  },
  interactions: async () => {
    await must('interactions', interaction(id(16), 'captured'))
    return id(16)
  },
  interaction_participants: async () => {
    await must('interactions', interaction(id(17), 'captured'))
    await must('interaction_participants', participant(id(18), id(17)))
    return id(18)
  },
}

describe('D11: an unstaged DELETE is refused, a staged one succeeds', () => {
  it('covers the eight tables', () => expect(Object.keys(GUARDED)).toHaveLength(8))

  describe.each(Object.keys(GUARDED))('%s', (table) => {
    const remaining = async (rowId: string) => (await all(`SELECT id FROM ${table} WHERE id = ?`, rowId)).length

    it('refuses an unstaged DELETE with append_only and keeps the row', async () => {
      const rowId = await GUARDED[table]!()
      expect(await attempt(`DELETE FROM ${table} WHERE id = ?`, rowId)).toMatch(/append_only/)
      expect(await remaining(rowId)).toBe(1)
    })

    it('a different staged id does not admit it', async () => {
      const rowId = await GUARDED[table]!()
      expect(await staged([STRANGER], stmt(`DELETE FROM ${table} WHERE id = ?`, rowId))).toMatch(/append_only/)
      expect(await remaining(rowId)).toBe(1)
      expect(await all('SELECT id FROM purge_staged'), 'the failed batch staged nothing').toEqual([])
    })

    it('deletes a row whose id is staged, and the staging does not outlive the unit', async () => {
      const rowId = await GUARDED[table]!()
      expect(await staged([rowId], stmt(`DELETE FROM ${table} WHERE id = ?`, rowId))).toBeNull()
      expect(await remaining(rowId)).toBe(0)
      expect(await all('SELECT id FROM purge_staged')).toEqual([])
    })
  })

  it("a logged interaction's hard delete is refused unless staged", async () => {
    await must('interactions', interaction(id(20), 'logged'))
    expect(await attempt('DELETE FROM interactions WHERE id = ?', id(20))).toMatch(/append_only/)
    expect(await staged([id(20)], stmt('DELETE FROM interactions WHERE id = ?', id(20)))).toBeNull()
  })

  it("a logged interaction's participants still delete unstaged", async () => {
    await must('interactions', interaction(id(21), 'logged'))
    await must('interaction_participants', participant(id(22), id(21)))
    expect(await attempt('DELETE FROM interaction_participants WHERE id = ?', id(22))).toBeNull()
  })

  it("a captured participant is admitted by its own id, not by its interaction's", async () => {
    await must('interactions', interaction(id(23), 'captured'))
    await must('interaction_participants', participant(id(24), id(23)))
    expect(await staged([id(23)], stmt('DELETE FROM interaction_participants WHERE id = ?', id(24)))).toMatch(
      /append_only/,
    )
  })

  it('the UPDATE guards are unchanged: a staged id admits no UPDATE of a captured row', async () => {
    expect(await staged([MESSAGE], stmt("UPDATE messages SET preview = 'x' WHERE id = ?", MESSAGE))).toMatch(
      /append_only/,
    )
    expect(await staged([THREAD], stmt("UPDATE threads SET subject = 'x' WHERE id = ?", THREAD))).toMatch(/append_only/)
  })

  it('purge_staged holds one UUID per row', async () => {
    expect(await attempt('INSERT INTO purge_staged (id) VALUES (?)', 'not-a-uuid')).toMatch(/purge_staged_id_uuid/)
    expect(await attempt('INSERT INTO purge_staged (id) VALUES (?)', id(30))).toBeNull()
    expect(await attempt('INSERT INTO purge_staged (id) VALUES (?)', id(30))).toMatch(/UNIQUE constraint failed/)
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// D12: the scrub.

describe('D12: events_no_update allows exactly the scrub of a staged resource', () => {
  const EVENT = id(40)
  const RESOURCE = id(41)
  const OTHER_PRINCIPAL = id(42)
  const row = async () => (await all('SELECT * FROM events WHERE id = ?', EVENT))[0]!

  beforeEach(async () => {
    await seedPrincipal(d1, { id: OTHER_PRINCIPAL, kind: 'agent' })
    await must('events', {
      id: EVENT,
      actor_id: USER,
      type: 'message.created',
      resource_type: 'message',
      resource_id: RESOURCE,
      before: '{"a":1}',
      after: '{"b":2}',
      created_at: AT,
    })
  })

  const SCRUB = '"before" = NULL, "after" = NULL, scrubbed_at = \'' + SCRUB_AT + "'"
  const update = (set: string) => stmt(`UPDATE events SET ${set} WHERE id = ?`, EVENT)

  it('the exact change succeeds, with every other column as it was', async () => {
    const before = await row()
    expect(await staged([RESOURCE], update(SCRUB))).toBeNull()
    expect(await row()).toEqual({ ...before, before: null, after: null, scrubbed_at: SCRUB_AT })
  })

  it('a row whose before and after were already NULL is scrubbed too', async () => {
    await must('events', {
      id: id(43),
      actor_id: USER,
      type: 'thread.created',
      resource_type: 'thread',
      resource_id: RESOURCE,
      created_at: AT,
    })
    expect(await staged([RESOURCE], stmt(`UPDATE events SET ${SCRUB} WHERE id = ?`, id(43)))).toBeNull()
  })

  const refused: [string, string[], string][] = [
    ['unstaged', [], SCRUB],
    ['a different id staged', [STRANGER], SCRUB],
    ['the event id staged, not the resource id', [EVENT], SCRUB],
    ['scrubbed_at left NULL', [RESOURCE], '"before" = NULL, "after" = NULL'],
    ['before kept', [RESOURCE], `"after" = NULL, scrubbed_at = '${SCRUB_AT}'`],
    ['after kept', [RESOURCE], `"before" = NULL, scrubbed_at = '${SCRUB_AT}'`],
    ['before rewritten', [RESOURCE], `"before" = '{}', "after" = NULL, scrubbed_at = '${SCRUB_AT}'`],
    ['after rewritten', [RESOURCE], `"before" = NULL, "after" = '{}', scrubbed_at = '${SCRUB_AT}'`],
    ['seq changed', [RESOURCE], `${SCRUB}, seq = seq + 100`],
    ['id changed', [RESOURCE], `${SCRUB}, id = '${id(44)}'`],
    ['actor_id changed', [RESOURCE], `${SCRUB}, actor_id = '${OTHER_PRINCIPAL}'`],
    ['type changed', [RESOURCE], `${SCRUB}, type = 'message.deleted'`],
    ['resource_type changed', [RESOURCE], `${SCRUB}, resource_type = 'thread'`],
    ['resource_id changed', [RESOURCE], `${SCRUB}, resource_id = '${id(45)}'`],
    ['created_at changed', [RESOURCE], `${SCRUB}, created_at = '${SCRUB_AT}'`],
  ]
  it.each(refused)('refused with append_only: %s', async (_name, ids, set) => {
    const before = await row()
    expect(await staged(ids, update(set))).toMatch(/append_only/)
    expect(await row()).toEqual(before)
  })

  it('a scrubbed event is never changed again, staged or not', async () => {
    expect(await staged([RESOURCE], update(SCRUB))).toBeNull()
    const scrubbed = await row()
    for (const set of [
      SCRUB,
      "scrubbed_at = '2026-12-05T00:00:00.000Z'",
      'scrubbed_at = NULL',
      '"after" = \'{"back":1}\'',
    ])
      expect(await staged([RESOURCE], update(set)), set).toMatch(/append_only/)
    expect(await row()).toEqual(scrubbed)
  })

  it('a scrubbed_at that is not the canonical timestamp is refused by the CHECK', async () => {
    for (const value of ['2026-12-04', 'yesterday', '2026-12-04T10:00:00Z'])
      expect(
        await staged([RESOURCE], update(`"before" = NULL, "after" = NULL, scrubbed_at = '${value}'`)),
        value,
      ).toMatch(/events_scrubbed_at_timestamp/)
  })

  it('DELETE of an event is refused even when its resource id or its own id is staged', async () => {
    for (const ids of [[], [RESOURCE], [EVENT]]) {
      expect(await staged(ids, stmt('DELETE FROM events WHERE id = ?', EVENT))).toMatch(/append_only/)
      expect(await row()).toBeDefined()
    }
  })

  // A later migration that adds a column to events must recreate the trigger, or that column would be open to the scrub.
  it('the trigger names every column of events', async () => {
    const columns = (await all("SELECT name FROM pragma_table_info('events')")).map((r) => String(r.name))
    const [{ sql }] = (await all("SELECT sql FROM sqlite_master WHERE name = 'events_no_update'")) as [{ sql: string }]
    for (const column of columns) expect(sql, column).toMatch(new RegExp(`new\\."?${column}\\b`))
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// D18, P1, P2: the purge tables.

describe('connection_purges and connection_purge_objects', () => {
  const OTHER_CONNECTION = id(50)
  let seq = 60
  const purge = (over: Record<string, unknown> = {}) => ({
    id: id(seq++),
    provider: 'google',
    account_id: 'acct-1',
    connection_id: CONNECTION,
    mailbox: 'me@x.test',
    status: 'queued',
    ...base,
    updated_at: AT,
    ...over,
  })
  const done = (over: Record<string, unknown> = {}) => purge({ status: 'done', counts: '{}', finished_at: AT, ...over })

  it('accepts a queued, a running and a done purge, with progress defaulting to {}', async () => {
    const first = purge()
    await must('connection_purges', first)
    expect(await all('SELECT progress, counts, lease_until, finished_at FROM connection_purges')).toEqual([
      { progress: '{}', counts: null, lease_until: null, finished_at: null },
    ])
    expect(await attempt("UPDATE connection_purges SET status = 'running' WHERE id = ?", first.id)).toBeNull()
    await must('connection_purges', done())
  })

  it('refuses a status outside queued, running and done', async () => {
    expect(await insert('connection_purges', purge({ status: 'failed' }))).toMatch(/connection_purges_status/)
  })

  it('counts is set exactly when done', async () => {
    for (const status of ['queued', 'running'])
      expect(await insert('connection_purges', purge({ status, counts: '{}' })), status).toMatch(
        /connection_purges_counts_when_done/,
      )
    expect(await insert('connection_purges', done({ counts: null }))).toMatch(/connection_purges_counts_when_done/)
  })

  it('finished_at is set exactly when done', async () => {
    for (const status of ['queued', 'running'])
      expect(await insert('connection_purges', purge({ status, finished_at: AT })), status).toMatch(
        /connection_purges_finished_when_done/,
      )
    expect(await insert('connection_purges', done({ finished_at: null }))).toMatch(
      /connection_purges_finished_when_done/,
    )
  })

  it('counts and progress are JSON objects', async () => {
    for (const bad of ['{', '[]', '1']) {
      expect(await insert('connection_purges', done({ counts: bad })), bad).toMatch(
        /connection_purges_counts|malformed JSON/,
      )
      expect(await insert('connection_purges', purge({ progress: bad })), bad).toMatch(
        /connection_purges_progress|malformed JSON/,
      )
    }
    expect(await insert('connection_purges', purge({ progress: null }))).toMatch(/NOT NULL/)
    await must('connection_purges', done({ counts: '{"messages":1}', progress: '{"messages":1}' }))
  })

  it('the times are canonical timestamps', async () => {
    for (const column of ['lease_until', 'last_error_at', 'created_at', 'updated_at'])
      expect(await insert('connection_purges', purge({ [column]: '2026-12-04' })), column).toMatch(
        new RegExp(`connection_purges_${column}_timestamp`),
      )
    expect(await insert('connection_purges', done({ finished_at: '2026-12-04' }))).toMatch(
      /connection_purges_finished_at_timestamp/,
    )
  })

  it('refuses a dangling connection_id, an unknown provider and an empty account_id', async () => {
    expect(await insert('connection_purges', purge({ connection_id: STRANGER }))).toMatch(/FOREIGN KEY/)
    expect(await insert('connection_purges', purge({ provider: 'nobody' }))).toMatch(/FOREIGN KEY/)
    expect(await insert('connection_purges', purge({ account_id: '' }))).toMatch(/connection_purges_account_id/)
  })

  const UNIQUE = /UNIQUE constraint failed: connection_purges\.provider, connection_purges\.account_id/

  it.each(['queued', 'running'])('refuses a second unfinished purge of the account while one is %s', async (status) => {
    await must('connection_purges', purge({ status }))
    expect(await insert('connection_purges', purge())).toMatch(UNIQUE)
    expect(await insert('connection_purges', purge({ status: 'running' }))).toMatch(UNIQUE)
  })

  it('admits an unfinished purge beside a done one, and one for another account', async () => {
    await must('connection_purges', done())
    await must('connection_purges', done())
    await must('connection_purges', purge())
    await must('connections', {
      id: OTHER_CONNECTION,
      provider: 'google',
      identity_id: IDENTITY,
      owner_id: USER,
      account_id: 'acct-2',
      status: 'active',
      granted_scopes: '[]',
      connected_at: AT,
      ...base,
      updated_at: AT,
    })
    await must('connection_purges', purge({ account_id: 'acct-2', connection_id: OTHER_CONNECTION }))
  })

  it('an object has a key, a kind and a purge, once per (purge_id, key)', async () => {
    const owner = purge()
    await must('connection_purges', owner)
    const object = (over: Record<string, unknown> = {}) => ({
      purge_id: owner.id,
      key: 'messages/email/abc/',
      kind: 'message_prefix',
      ...over,
    })
    await must('connection_purge_objects', object())
    await must('connection_purge_objects', object({ key: 'blobs/abc', kind: 'blob' }))
    expect(await insert('connection_purge_objects', object({ key: 'other', kind: 'prefix' }))).toMatch(
      /connection_purge_objects_kind/,
    )
    expect(await insert('connection_purge_objects', object())).toMatch(
      /UNIQUE constraint failed: connection_purge_objects\.purge_id, connection_purge_objects\.key/,
    )
    expect(await insert('connection_purge_objects', object({ purge_id: STRANGER, key: 'x' }))).toMatch(/FOREIGN KEY/)
    // An empty prefix would name every object of the bucket.
    for (const key of ['', 'k'.repeat(1025)])
      expect(await insert('connection_purge_objects', object({ key })), `${key.length}`).toMatch(
        /connection_purge_objects_key_length/,
      )
    // The same key for another purge is another row.
    const second = done()
    await must('connection_purges', second)
    await must('connection_purge_objects', object({ purge_id: second.id }))
  })

  it('a purge with objects pending cannot be deleted from under them', async () => {
    const owner = purge()
    await must('connection_purges', owner)
    await must('connection_purge_objects', { purge_id: owner.id, key: 'blobs/a', kind: 'blob' })
    expect(await attempt('DELETE FROM connection_purges WHERE id = ?', owner.id)).toMatch(/FOREIGN KEY/)
  })
})
