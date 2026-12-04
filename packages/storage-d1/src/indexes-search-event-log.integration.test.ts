import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { D1Like } from './binding.js'
import { applyMigrations, clearD1, openLocalD1, withStaged, type LocalD1 } from './test/index.js'
import { seedDeployment, seedPrincipal } from './test/seed.js'

// CORE813 (CORE796 D18-D21; 813.2-813.6): the tasks indexes, the contacts and deals search tables and the closed event log, proven at SQL level.
const ORG = '0190b2c4-0000-7000-8000-00000000a001'
const USER = '0190b2c4-0000-7000-8000-00000000b001'
const AT = '2026-10-22T09:00:00.000Z'
const DEL = '2026-10-23T09:00:00.000Z'
const id = (n: number) => `0190b2c4-0000-7000-8000-${String(n).padStart(12, '0')}`

let local: LocalD1
let d1: D1Like
const seed = async () => {
  await seedDeployment(d1, { organizationId: ORG, provider: 'clerk', externalId: 'org_x' })
  await seedPrincipal(d1, { id: USER, kind: 'user' })
}
beforeAll(async () => {
  local = await openLocalD1(['D1'], { migrate: false })
  d1 = local.bindings.D1!
  await applyMigrations(d1)
  await seed()
})
afterAll(async () => {
  await local.dispose()
})

const all = async (text: string, ...binds: unknown[]) =>
  ((
    await d1
      .prepare(text)
      .bind(...binds)
      .all()
  ).results ?? []) as Record<string, any>[]
const run = (text: string, ...binds: unknown[]) =>
  d1
    .prepare(text)
    .bind(...binds)
    .run()

/** A hard delete is refused unless the id is staged in the same unit ([[CORE875]] P5). */
const hardDelete = (table: 'contacts' | 'identities', rowId: string) =>
  withStaged(d1, [rowId], [d1.prepare(`DELETE FROM ${table} WHERE id = ?`).bind(rowId)])

describe('D18: the tasks indexes', () => {
  const cols = async (name: string) =>
    (await all(`SELECT name FROM pragma_index_info('${name}') ORDER BY seqno`)).map((r) => r.name)
  it('idx_tasks_assignee_id_status_due_at is (assignee_id, status, due_at, id)', async () => {
    expect(await cols('idx_tasks_assignee_id_status_due_at')).toEqual(['assignee_id', 'status', 'due_at', 'id'])
  })
  it('idx_tasks_status_due_at is (status, due_at, id)', async () => {
    expect(await cols('idx_tasks_status_due_at')).toEqual(['status', 'due_at', 'id'])
  })
  it('neither index is partial', async () => {
    const rows = await all("SELECT name, partial FROM pragma_index_list('tasks') WHERE name LIKE 'idx_tasks_%'")
    expect(rows.map((r) => [r.name, r.partial]).sort()).toEqual([
      ['idx_tasks_assignee_id_status_due_at', 0],
      ['idx_tasks_status_due_at', 0],
    ])
  })
})

const contact = (n: number, name: string | null, deleted: string | null = null) =>
  run(
    'INSERT INTO contacts (id, created_by, created_at, updated_at, name, deleted_at) VALUES (?, ?, ?, ?, ?, ?)',
    id(n),
    USER,
    AT,
    AT,
    name,
    deleted,
  )
const identity = (
  n: number,
  contactId: number | null,
  value: string,
  over: { own?: boolean; deleted?: string | null } = {},
) =>
  run(
    'INSERT INTO identities (id, created_by, created_at, updated_at, kind, value, contact_id, own, deleted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    id(n),
    USER,
    AT,
    AT,
    'email',
    value,
    contactId === null ? null : id(contactId),
    over.own ? 1 : 0,
    over.deleted ?? null,
  )
const q = (s: string) => `"${s.replaceAll('"', '""')}"`
const hits = async (table: string, term: string) =>
  (await all(`SELECT id FROM "${table}" WHERE "${table}" MATCH ? ORDER BY id`, q(term))).map((r) => r.id as string)
const rows = async (table: string) => (await all(`SELECT id FROM "${table}" ORDER BY id`)).map((r) => r.id as string)

describe('D19 matrix: contacts_search follows every change', () => {
  beforeAll(async () => {
    await clearD1(d1)
    await seed()
  })
  it('is a trigram FTS5 table of (id UNINDEXED, name, identities)', async () => {
    const [row] = await all("SELECT sql FROM sqlite_master WHERE name = 'contacts_search'")
    expect(row?.sql).toMatch(/fts5\(id UNINDEXED, name, identities, tokenize = 'trigram'\)/i)
  })
  it('a created contact is found by name and by each live identity', async () => {
    await contact(1, 'Ada Lovelace')
    await identity(101, 1, 'ada@analytical.test')
    await identity(102, 1, 'babbage@engine.test')
    expect(await hits('contacts_search', 'lovelace')).toEqual([id(1)])
    expect(await hits('contacts_search', 'analytical')).toEqual([id(1)])
    expect(await hits('contacts_search', 'engine.test')).toEqual([id(1)])
  })
  it('a rename replaces the indexed name', async () => {
    await run('UPDATE contacts SET name = ? WHERE id = ?', 'Grace Hopper', id(1))
    expect(await hits('contacts_search', 'lovelace')).toEqual([])
    expect(await hits('contacts_search', 'hopper')).toEqual([id(1)])
    expect(await hits('contacts_search', 'analytical')).toEqual([id(1)])
  })
  it('an identity added, changed, soft-deleted and hard-deleted follows', async () => {
    await identity(103, 1, 'third@added.test')
    expect(await hits('contacts_search', 'added.test')).toEqual([id(1)])
    await run('UPDATE identities SET value = ? WHERE id = ?', 'third@changed.test', id(103))
    expect(await hits('contacts_search', 'added.test')).toEqual([])
    expect(await hits('contacts_search', 'changed.test')).toEqual([id(1)])
    await run('UPDATE identities SET deleted_at = ? WHERE id = ?', DEL, id(103))
    expect(await hits('contacts_search', 'changed.test')).toEqual([])
    await identity(104, 1, 'fourth@gone.test')
    await hardDelete('identities', id(104))
    expect(await hits('contacts_search', 'gone.test')).toEqual([])
    expect(await hits('contacts_search', 'hopper')).toEqual([id(1)])
  })
  it('an identity moved from contact A to B leaves A and reaches B', async () => {
    await contact(2, 'Bob Builder')
    await identity(105, 1, 'moving@mover.test')
    expect(await hits('contacts_search', 'mover.test')).toEqual([id(1)])
    await run('UPDATE identities SET contact_id = ? WHERE id = ?', id(2), id(105))
    expect(await hits('contacts_search', 'mover.test')).toEqual([id(2)])
    expect(await hits('contacts_search', 'analytical')).toEqual([id(1)])
  })
  it('an own identity is never indexed', async () => {
    await identity(106, null, 'mailbox@own.test', { own: true })
    expect(await hits('contacts_search', 'own.test')).toEqual([])
  })
  it('a contact with a NULL name and one identity is indexed with a NULL name', async () => {
    await contact(3, null)
    await identity(107, 3, 'nameless@anon.test')
    expect(await hits('contacts_search', 'anon.test')).toEqual([id(3)])
    expect((await all('SELECT name FROM contacts_search WHERE id = ?', id(3)))[0]!.name).toBeNull()
  })
  it('a soft-deleted contact leaves the index and a restore is not needed; a hard delete leaves it too', async () => {
    await run('UPDATE contacts SET deleted_at = ? WHERE id = ?', DEL, id(2))
    expect(await rows('contacts_search')).not.toContain(id(2))
    await contact(4, 'Hard Delete')
    expect(await hits('contacts_search', 'hard delete')).toEqual([id(4)])
    await hardDelete('contacts', id(4))
    expect(await rows('contacts_search')).not.toContain(id(4))
  })
  it('an identity of a soft-deleted contact does not bring it back', async () => {
    await identity(108, 2, 'late@dead.test')
    expect(await hits('contacts_search', 'dead.test')).toEqual([])
    expect(await rows('contacts_search')).not.toContain(id(2))
  })
  it('clearD1 leaves contacts_search and deals_search empty', async () => {
    await contact(9, 'Clear Me')
    await identity(190, 9, 'clear@me.test')
    await run(
      'INSERT INTO pipelines (id, created_by, created_at, updated_at, name) VALUES (?, ?, ?, ?, ?)',
      id(791),
      USER,
      AT,
      AT,
      'P',
    )
    await run(
      'INSERT INTO pipeline_stages (id, created_by, created_at, updated_at, pipeline_id, name, kind, position) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      id(792),
      USER,
      AT,
      AT,
      id(791),
      'S',
      'open',
      0,
    )
    await run(
      'INSERT INTO deals (id, created_by, created_at, updated_at, name, pipeline_id, stage_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
      id(793),
      USER,
      AT,
      AT,
      'Live Deal',
      id(791),
      id(792),
    )
    expect(await rows('contacts_search')).toContain(id(9))
    expect(await rows('deals_search')).toEqual([id(793)])
    await clearD1(d1)
    expect(await rows('contacts_search')).toEqual([])
    expect(await rows('deals_search')).toEqual([])
    await seed()
  })
})

describe('D19: deals_search', () => {
  const deal = (n: number, name: string, deleted: string | null = null) =>
    run(
      'INSERT INTO deals (id, created_by, created_at, updated_at, name, pipeline_id, stage_id, deleted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      id(n),
      USER,
      AT,
      AT,
      name,
      id(701),
      id(702),
      deleted,
    )
  beforeAll(async () => {
    await run(
      'INSERT INTO pipelines (id, created_by, created_at, updated_at, name) VALUES (?, ?, ?, ?, ?)',
      id(701),
      USER,
      AT,
      AT,
      'Sales',
    )
    await run(
      'INSERT INTO pipeline_stages (id, created_by, created_at, updated_at, pipeline_id, name, kind, position) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      id(702),
      USER,
      AT,
      AT,
      id(701),
      'Open',
      'open',
      0,
    )
  })
  it('is a trigram FTS5 table of (id UNINDEXED, name)', async () => {
    const [row] = await all("SELECT sql FROM sqlite_master WHERE name = 'deals_search'")
    expect(row?.sql).toMatch(/fts5\(id UNINDEXED, name, tokenize = 'trigram'\)/i)
  })
  it('follows create, rename, soft delete and hard delete', async () => {
    await deal(1, 'Renewal Q4')
    expect(await hits('deals_search', 'renewal')).toEqual([id(1)])
    await run('UPDATE deals SET name = ? WHERE id = ?', 'Expansion Q1', id(1))
    expect(await hits('deals_search', 'renewal')).toEqual([])
    expect(await hits('deals_search', 'expansion')).toEqual([id(1)])
    await run('UPDATE deals SET deleted_at = ? WHERE id = ?', DEL, id(1))
    expect(await rows('deals_search')).toEqual([])
    await deal(2, 'Hard Gone')
    expect(await rows('deals_search')).toEqual([id(2)])
    await run('DELETE FROM deals WHERE id = ?', id(2))
    expect(await rows('deals_search')).toEqual([])
  })
})

describe('D19: the tables are machinery', () => {
  it('the search tables and their triggers are exactly the five tables', async () => {
    const t = (await all("SELECT name FROM sqlite_master WHERE name LIKE '%\\_search' ESCAPE '\\' ORDER BY name")).map(
      (r) => r.name,
    )
    expect(t).toEqual(['companies_search', 'contacts_search', 'deals_search', 'notes_search', 'tasks_search'])
    const trg = (
      await all(
        "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE '%\\_search\\_%' ESCAPE '\\' ORDER BY name",
      )
    ).map((r) => r.name)
    expect(trg).toEqual(
      [
        'companies_search_ai',
        'companies_search_au',
        'companies_search_ad',
        'contacts_search_ai',
        'contacts_search_au',
        'contacts_search_ad',
        'identities_search_ai',
        'identities_search_au',
        'identities_search_ad',
        'deals_search_ai',
        'deals_search_au',
        'deals_search_ad',
        'notes_search_ai',
        'notes_search_au',
        'notes_search_ad',
        'tasks_search_ai',
        'tasks_search_au',
        'tasks_search_ad',
      ].sort(),
    )
  })
})

describe('D21: the closed event log', () => {
  const insertEvent = (n: number) =>
    run(
      'INSERT INTO events (id, created_at, type, resource_type, resource_id, actor_id) VALUES (?, ?, ?, ?, ?, ?)',
      id(n),
      AT,
      'task.created',
      'task',
      id(900 + n),
      USER,
    )
  it('has events_no_update and events_no_delete and no events_append_only', async () => {
    const names = (
      await all("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'events' ORDER BY name")
    ).map((r) => r.name)
    expect(names).toEqual(['events_no_delete', 'events_no_update'])
  })
  it('refuses DELETE and UPDATE with append_only and keeps the row', async () => {
    await insertEvent(1)
    await expect(run('DELETE FROM events WHERE id = ?', id(1))).rejects.toThrow(/append_only/)
    await expect(run("UPDATE events SET type = 'x' WHERE id = ?", id(1))).rejects.toThrow(/append_only/)
    expect(await all('SELECT id FROM events WHERE id = ?', id(1))).toHaveLength(1)
  })
  it('clearD1 empties events and leaves both triggers as genesis made them', async () => {
    const before = await all(
      "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'events' ORDER BY name",
    )
    await clearD1(d1)
    expect(await all('SELECT id FROM events')).toEqual([])
    expect(
      await all("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'events' ORDER BY name"),
    ).toEqual(before)
    await seed()
  })
})

describe('813.22: keyed search writes (search_keys)', () => {
  beforeAll(async () => {
    await clearD1(d1)
    await seed()
  })
  const keyOf = async (recordId: string) =>
    (await all('SELECT n FROM search_keys WHERE id = ?', recordId))[0]?.n as number | undefined
  const rowidOf = async (table: string, recordId: string) =>
    (await all(`SELECT rowid AS r FROM "${table}" WHERE id = ?`, recordId))[0]?.r as number | undefined

  it('(a) every trigger statement that deletes from a search table keys on rowid through search_keys, and none filters it by id', async () => {
    const triggers = await all(
      "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND sql LIKE '%\\_search%' ESCAPE '\\'",
    )
    expect(triggers).toHaveLength(18)
    let deletes = 0
    for (const t of triggers) {
      for (const m of String(t.sql).matchAll(/DELETE FROM (\w+_search)\b([^;]*);/g)) {
        deletes++
        expect(m[2], `${t.name}: ${m[0]}`).toMatch(
          /^\s*WHERE rowid = \(SELECT n FROM search_keys WHERE id = [a-z_.]+\)\s*$/,
        )
      }
    }
    expect(deletes).toBeGreaterThanOrEqual(12)
  })

  it('(a) each of the six tables stores a record at rowid = its search_keys.n', async () => {
    await contact(21, 'Keyed Contact')
    await identity(221, 21, 'keyed@c.test')
    await run(
      'INSERT INTO companies (id, created_by, created_at, updated_at, name) VALUES (?, ?, ?, ?, ?)',
      id(22),
      USER,
      AT,
      AT,
      'Keyed Co',
    )
    await run(
      'INSERT INTO notes (id, created_by, created_at, updated_at, title, content) VALUES (?, ?, ?, ?, ?, ?)',
      id(23),
      USER,
      AT,
      AT,
      'Keyed note',
      'body',
    )
    await run(
      'INSERT INTO tasks (id, created_by, created_at, updated_at, title) VALUES (?, ?, ?, ?, ?)',
      id(24),
      USER,
      AT,
      AT,
      'Keyed task',
    )
    await run(
      'INSERT INTO pipelines (id, created_by, created_at, updated_at, name) VALUES (?, ?, ?, ?, ?)',
      id(791),
      USER,
      AT,
      AT,
      'P',
    )
    await run(
      'INSERT INTO pipeline_stages (id, created_by, created_at, updated_at, pipeline_id, name, kind, position) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      id(792),
      USER,
      AT,
      AT,
      id(791),
      'S',
      'open',
      0,
    )
    await run(
      'INSERT INTO deals (id, created_by, created_at, updated_at, name, pipeline_id, stage_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
      id(25),
      USER,
      AT,
      AT,
      'Keyed deal',
      id(791),
      id(792),
    )
    for (const [table, rec] of [
      ['contacts_search', 21],
      ['companies_search', 22],
      ['notes_search', 23],
      ['tasks_search', 24],
      ['deals_search', 25],
    ] as const) {
      const n = await keyOf(id(rec))
      expect(n, table).toBeDefined()
      expect(await rowidOf(table, id(rec)), table).toBe(n)
    }
    expect(await all('SELECT id FROM search_keys ORDER BY id')).toHaveLength(5)
  })

  it('(c) a soft delete keeps the key, re-indexing reuses it, a hard delete removes it', async () => {
    const n = await keyOf(id(22))
    await run('UPDATE companies SET deleted_at = ? WHERE id = ?', DEL, id(22))
    expect(await rows('companies_search')).toEqual([])
    expect(await keyOf(id(22))).toBe(n)
    await run('UPDATE companies SET deleted_at = NULL WHERE id = ?', id(22))
    expect(await rowidOf('companies_search', id(22))).toBe(n)
    await run('DELETE FROM companies WHERE id = ?', id(22))
    expect(await keyOf(id(22))).toBeUndefined()
    expect(await rows('companies_search')).toEqual([])
  })

  it('(c) a contact inserted already deleted gets no key until it is live; identity moves keep both rows keyed', async () => {
    await contact(31, 'Born Deleted', DEL)
    expect(await keyOf(id(31))).toBeUndefined()
    await run('UPDATE contacts SET deleted_at = NULL WHERE id = ?', id(31))
    expect(await rowidOf('contacts_search', id(31))).toBe(await keyOf(id(31)))
    await identity(232, 31, 'move@keys.test')
    await run('UPDATE identities SET contact_id = ? WHERE id = ?', id(21), id(232))
    expect(await hits('contacts_search', 'keys.test')).toEqual([id(21)])
    expect(await rowidOf('contacts_search', id(21))).toBe(await keyOf(id(21)))
    expect(await rowidOf('contacts_search', id(31))).toBe(await keyOf(id(31)))
    // a no-op move (same contact) must not collide on the rowid
    await run('UPDATE identities SET value = ? WHERE id = ?', 'same@keys.test', id(232))
    expect(await hits('contacts_search', 'same@keys')).toEqual([id(21)])
  })

  it('(c) clearD1 leaves search_keys and every search table empty', async () => {
    await clearD1(d1)
    expect(await all('SELECT n FROM search_keys')).toEqual([])
    for (const t of ['companies', 'contacts', 'deals', 'notes', 'tasks'])
      expect(await rows(`${t}_search`), t).toEqual([])
    await seed()
  })
})
