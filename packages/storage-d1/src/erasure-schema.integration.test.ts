import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { D1Like, D1PreparedLike } from './binding.js'
import { clearD1, openLocalD1, withStaged, type LocalD1 } from './test/index.js'
import { seedDeployment, seedPrincipal } from './test/seed.js'

// [[CORE875]] D17 (P1, P3, P4, P5): what the database itself refuses once `0005` is applied. Raw SQL is the permitted exception: nothing in production writes
// the new tables or hard-deletes a contact yet, and these constraints and guards are the backstop under the code that will (#877 to #879).
const ORG = '0190b2c4-0000-7000-8000-00000000a001'
const USER = '0190b2c4-0000-7000-8000-00000000b001'
const AT = '2026-12-04T09:00:00.000Z'
const id = (n: number) => `0190b2c4-0000-7000-8000-${String(n).padStart(12, '0')}`
const CONTACT = id(1)
const IDENTITY = id(2)
const STRANGER = id(999_999)

let local: LocalD1
let d1: D1Like
beforeAll(async () => {
  local = await openLocalD1(['ERASE'])
  d1 = local.bindings.ERASE!
})
afterAll(() => local.dispose())

const stmt = (text: string, ...binds: unknown[]) => d1.prepare(text).bind(...binds)
/** Runs one statement: the message it fails with, or null. */
const attempt = (text: string, ...binds: unknown[]) =>
  d1
    .batch([stmt(text, ...binds)])
    .then(() => null)
    .catch((e: Error) => e.message)
const insert = (table: string, row: Record<string, unknown>) => {
  const cols = Object.keys(row)
  return attempt(
    `INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
    ...Object.values(row),
  )
}
const must = async (table: string, row: Record<string, unknown>) => expect(await insert(table, row), table).toBeNull()
const all = async (text: string, ...binds: unknown[]) =>
  ((await stmt(text, ...binds).all()).results ?? []) as Record<string, unknown>[]
/** The batch of a staged unit: the message it fails with, or null. */
const staged = (ids: string[], ...statements: D1PreparedLike[]) =>
  withStaged(d1, ids, statements)
    .then(() => null)
    .catch((e: Error) => e.message)

beforeEach(async () => {
  await clearD1(d1)
  await seedDeployment(d1, { organizationId: ORG })
  await seedPrincipal(d1, { id: USER, kind: 'user' })
})

let seq = 100
const erasure = (over: Record<string, unknown> = {}) => {
  const contact = (over.contact_id as string | undefined) ?? CONTACT
  return {
    id: id(seq++),
    contact_id: contact,
    contact_ids: JSON.stringify([contact]),
    identity_ids: '[]',
    status: 'queued',
    created_by: USER,
    created_at: AT,
    updated_at: AT,
    ...over,
  }
}
const done = (over: Record<string, unknown> = {}) => erasure({ status: 'done', counts: '{}', finished_at: AT, ...over })

describe('erasures (P1)', () => {
  it('accepts a queued, a running and a done erasure; kept, erased_from_review and progress default', async () => {
    const first = erasure()
    await must('erasures', first)
    expect(await all('SELECT kept, erased_from_review, progress, counts, finished_at FROM erasures')).toEqual([
      { kept: '[]', erased_from_review: '[]', progress: '{}', counts: null, finished_at: null },
    ])
    expect(await attempt("UPDATE erasures SET status = 'running' WHERE id = ?", first.id)).toBeNull()
    await must('erasures', done({ contact_id: id(3), contact_ids: JSON.stringify([id(3), id(4)]) }))
  })

  it('names a contact that need not exist (no foreign key)', async () => {
    expect(await all('SELECT id FROM contacts')).toEqual([])
    await must('erasures', erasure({ contact_id: STRANGER }))
  })

  it('refuses an id or contact_id that is not a UUID', async () => {
    expect(await insert('erasures', erasure({ id: 'nope' }))).toMatch(/erasures_id_uuid/)
    expect(await insert('erasures', erasure({ contact_id: 'nope' }))).toMatch(/erasures_contact_id_uuid/)
  })

  it('refuses a status outside queued, running and done', async () => {
    expect(await insert('erasures', erasure({ status: 'failed' }))).toMatch(/erasures_status/)
  })

  it('counts is set exactly when done', async () => {
    for (const status of ['queued', 'running'])
      expect(await insert('erasures', erasure({ status, counts: '{}' })), status).toMatch(/erasures_counts_when_done/)
    expect(await insert('erasures', done({ counts: null }))).toMatch(/erasures_counts_when_done/)
  })

  it('finished_at is set exactly when done', async () => {
    for (const status of ['queued', 'running'])
      expect(await insert('erasures', erasure({ status, finished_at: AT })), status).toMatch(
        /erasures_finished_when_done/,
      )
    expect(await insert('erasures', done({ finished_at: null }))).toMatch(/erasures_finished_when_done/)
  })

  const ARRAYS = ['identity_ids', 'kept', 'erased_from_review'] as const
  it.each(ARRAYS)('%s is a JSON array and not null', async (column) => {
    for (const bad of ['{', '{}', '1', '"x"'])
      expect(await insert('erasures', erasure({ [column]: bad })), bad).toMatch(
        new RegExp(`erasures_${column}\\b|malformed JSON`),
      )
    expect(await insert('erasures', erasure({ [column]: null }))).toMatch(/NOT NULL/)
    await must('erasures', erasure({ [column]: '[{"any":"shape"}, 1]' }))
  })

  it('contact_ids is a JSON array and not null', async () => {
    for (const bad of ['{', '{}', '1', `"${CONTACT}"`, `{"0":"${CONTACT}"}`])
      expect(await insert('erasures', erasure({ contact_ids: bad })), bad).toMatch(
        /erasures_contact_ids(?!_)|malformed JSON/,
      )
    expect(await insert('erasures', erasure({ contact_ids: null }))).toMatch(/NOT NULL/)
  })

  it('refuses an empty contact_ids', async () => {
    expect(await insert('erasures', erasure({ contact_ids: '[]' }))).toMatch(/erasures_contact_ids(?!_)/)
  })

  it('refuses contact_ids whose first element is not contact_id', async () => {
    for (const ids of [[id(3)], [id(3), CONTACT], [null, CONTACT], [1]])
      expect(await insert('erasures', erasure({ contact_ids: JSON.stringify(ids) })), JSON.stringify(ids)).toMatch(
        /erasures_contact_ids_first/,
      )
  })

  it('counts and progress are JSON objects', async () => {
    for (const bad of ['{', '[]', '1']) {
      expect(await insert('erasures', done({ counts: bad })), bad).toMatch(/erasures_counts\b|malformed JSON/)
      expect(await insert('erasures', erasure({ progress: bad })), bad).toMatch(/erasures_progress|malformed JSON/)
    }
    expect(await insert('erasures', erasure({ progress: null }))).toMatch(/NOT NULL/)
    await must('erasures', done({ counts: '{"contacts":1}', progress: '{"contacts":1}' }))
  })

  it.each(['lease_until', 'last_error_at', 'created_at', 'updated_at'])(
    '%s is a canonical timestamp',
    async (column) => {
      expect(await insert('erasures', erasure({ [column]: '2026-12-04' }))).toMatch(
        new RegExp(`erasures_${column}_timestamp`),
      )
    },
  )

  it('finished_at is a canonical timestamp', async () => {
    expect(await insert('erasures', done({ finished_at: '2026-12-04' }))).toMatch(/erasures_finished_at_timestamp/)
  })

  it('refuses a created_by that names no principal', async () => {
    expect(await insert('erasures', erasure({ created_by: STRANGER }))).toMatch(/FOREIGN KEY/)
  })

  const UNIQUE = /UNIQUE constraint failed: erasures\.contact_id/

  it.each(['queued', 'running'])(
    'refuses a second unfinished erasure of one contact while one is %s',
    async (status) => {
      await must('erasures', erasure({ status }))
      expect(await insert('erasures', erasure())).toMatch(UNIQUE)
      expect(await insert('erasures', erasure({ status: 'running' }))).toMatch(UNIQUE)
    },
  )

  it('admits an unfinished erasure beside a done one, and one of another contact', async () => {
    await must('erasures', done())
    await must('erasures', done())
    await must('erasures', erasure())
    await must('erasures', erasure({ contact_id: id(3) }))
  })
})

describe('erasure_objects (P3)', () => {
  const owner = async (over: Record<string, unknown> = {}) => {
    const row = erasure(over)
    await must('erasures', row)
    return row.id
  }

  it('an object has a key of 1 to 1024 characters, a kind and an erasure, once per (erasure_id, key)', async () => {
    const erasureId = await owner()
    const object = (over: Record<string, unknown> = {}) => ({
      erasure_id: erasureId,
      key: 'messages/email/abc/',
      kind: 'message_prefix',
      ...over,
    })
    await must('erasure_objects', object())
    await must('erasure_objects', object({ key: 'blobs/abc', kind: 'blob' }))
    await must('erasure_objects', object({ key: 'k'.repeat(1024), kind: 'blob' }))
    expect(await insert('erasure_objects', object({ key: 'other', kind: 'prefix' }))).toMatch(/erasure_objects_kind/)
    expect(await insert('erasure_objects', object())).toMatch(
      /UNIQUE constraint failed: erasure_objects\.erasure_id, erasure_objects\.key/,
    )
    // An empty prefix would name every object of the bucket.
    for (const key of ['', 'k'.repeat(1025)])
      expect(await insert('erasure_objects', object({ key })), `${key.length}`).toMatch(/erasure_objects_key_length/)
    expect(await insert('erasure_objects', object({ erasure_id: STRANGER, key: 'x' }))).toMatch(/FOREIGN KEY/)
    const second = await owner({ contact_id: id(3) })
    await must('erasure_objects', object({ erasure_id: second }))
  })
})

describe('erased_addresses (P4)', () => {
  const HASH = '0123456789abcdef'.repeat(4)

  it('holds one lowercase hex hash of 64 characters per row, naming an erasure', async () => {
    const owner = erasure()
    await must('erasures', owner)
    const row = (over: Record<string, unknown> = {}) => ({ hash: HASH, erasure_id: owner.id, created_at: AT, ...over })
    await must('erased_addresses', row())
    expect(await insert('erased_addresses', row())).toMatch(/UNIQUE constraint failed: erased_addresses\.hash/)
    const bad = { short: 'a'.repeat(63), long: 'a'.repeat(65), upper: 'A'.repeat(64), nonHex: `${'a'.repeat(63)}g` }
    for (const [name, hash] of Object.entries(bad))
      expect(await insert('erased_addresses', row({ hash })), name).toMatch(/erased_addresses_hash/)
    expect(await insert('erased_addresses', row({ hash: null }))).toMatch(/NOT NULL/)
    expect(await insert('erased_addresses', row({ hash: 'b'.repeat(64), erasure_id: STRANGER }))).toMatch(/FOREIGN KEY/)
    expect(await insert('erased_addresses', row({ hash: 'b'.repeat(64), created_at: '2026-12-04' }))).toMatch(
      /erased_addresses_created_at_timestamp/,
    )
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// P5: the guards. Contacts and identities are hard-deleted only for an id staged in the same unit.

const base = { created_by: USER, created_at: AT, updated_at: AT }
const contact = (rowId: string) => must('contacts', { id: rowId, name: 'Ada', ...base })
const identity = (rowId: string, contactId: string | null) =>
  must('identities', { id: rowId, kind: 'email', contact_id: contactId, value: `${rowId}@x.test`, ...base })

const GUARDED: Record<'contacts' | 'identities', () => Promise<string>> = {
  contacts: async () => {
    await contact(CONTACT)
    return CONTACT
  },
  identities: async () => {
    await identity(IDENTITY, null)
    return IDENTITY
  },
}

describe.each(Object.keys(GUARDED) as (keyof typeof GUARDED)[])('P5: the %s delete guard', (table) => {
  const remaining = async (rowId: string) => (await all(`SELECT id FROM ${table} WHERE id = ?`, rowId)).length

  it('refuses an unstaged DELETE with append_only and keeps the row', async () => {
    const rowId = await GUARDED[table]()
    expect(await attempt(`DELETE FROM ${table} WHERE id = ?`, rowId)).toMatch(/append_only/)
    expect(await remaining(rowId)).toBe(1)
  })

  it('a different staged id does not admit it', async () => {
    const rowId = await GUARDED[table]()
    expect(await staged([STRANGER], stmt(`DELETE FROM ${table} WHERE id = ?`, rowId))).toMatch(/append_only/)
    expect(await remaining(rowId)).toBe(1)
    expect(await all('SELECT id FROM purge_staged'), 'the failed batch staged nothing').toEqual([])
  })

  it('deletes a row whose id is staged, and the staging does not outlive the unit', async () => {
    const rowId = await GUARDED[table]()
    expect(await staged([rowId], stmt(`DELETE FROM ${table} WHERE id = ?`, rowId))).toBeNull()
    expect(await remaining(rowId)).toBe(0)
    expect(await all('SELECT id FROM purge_staged')).toEqual([])
  })

  it('soft delete, restore and update are untouched', async () => {
    const rowId = await GUARDED[table]()
    expect(await attempt(`UPDATE ${table} SET deleted_at = ?, updated_at = ? WHERE id = ?`, AT, AT, rowId)).toBeNull()
    expect(await attempt(`UPDATE ${table} SET deleted_at = NULL WHERE id = ?`, rowId)).toBeNull()
    expect(await remaining(rowId)).toBe(1)
  })
})

describe('P5: the engine order (D16)', () => {
  it('a staged contact delete fails on the foreign key while a live identity points at it, and succeeds after it', async () => {
    await contact(CONTACT)
    await identity(IDENTITY, CONTACT)
    const remove = () => stmt('DELETE FROM contacts WHERE id = ?', CONTACT)
    expect(await staged([CONTACT], remove())).toMatch(/FOREIGN KEY/)
    expect(await all('SELECT id FROM contacts')).toEqual([{ id: CONTACT }])
    expect(await staged([IDENTITY], stmt('DELETE FROM identities WHERE id = ?', IDENTITY))).toBeNull()
    expect(await staged([CONTACT], remove())).toBeNull()
    expect(await all('SELECT id FROM contacts')).toEqual([])
  })
})
