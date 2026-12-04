import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { D1Like } from './binding.js'
import { MIGRATIONS_DIR, buildMigrationPrefix, splitStatements, withLocalD1, withStaged } from './test/index.js'
import { seedDeployment, seedPrincipal } from './test/seed.js'

// [[CORE875]] D17 (P7, 875.37): the five search indexes have FTS5 `secure-delete`, so the terms of a removed row leave the index's pages, and `0005` runs
// `optimize` so the terms of rows removed before it leave too. The probe reads the raw `<t>_data` blocks. FTS5 stores a leaf's terms prefix-compressed
// (every term of the main index shares one leading byte), so a probed term must start with a letter no other indexed term starts with: `z`.
const ORG = '0190b2c4-0000-7000-8000-00000000a001'
const USER = '0190b2c4-0000-7000-8000-00000000b001'
const AT = '2026-12-04T09:00:00.000Z'
const id = (n: number) => `0190b2c4-0000-7000-8000-${String(n).padStart(12, '0')}`

/** Only the row under test holds this word, and only it starts with `z`. */
const WORD = 'zqxvw'
const TERM = 'zqx'
const GONE = id(1)
const LIVE = id(2)
const IDENTITY = id(3)

const rows = async <T = Record<string, unknown>>(d1: D1Like, sql: string, ...binds: unknown[]) =>
  ((
    await d1
      .prepare(sql)
      .bind(...binds)
      .all()
  ).results ?? []) as T[]
const run = (d1: D1Like, sql: string, ...binds: unknown[]) =>
  d1
    .prepare(sql)
    .bind(...binds)
    .run()
const blocksHolding = async (d1: D1Like, table: string) =>
  (
    await rows<{ n: number }>(d1, `SELECT count(*) AS n FROM ${table}_data WHERE instr(hex(block), hex(?)) > 0`, TERM)
  )[0]!.n
const found = async (d1: D1Like, table: string, term: string) =>
  (await rows<{ id: string }>(d1, `SELECT id FROM ${table} WHERE ${table} MATCH ? ORDER BY id`, `"${term}"`)).map(
    (r) => r.id,
  )

const at = [USER, AT, AT]
const stamps = 'created_by, created_at, updated_at'

const insertContact = (d1: D1Like, rowId: string, name: string) =>
  run(d1, `INSERT INTO contacts (id, name, ${stamps}) VALUES (?, ?, ?, ?, ?)`, rowId, name, ...at)
const insertIdentity = (d1: D1Like, rowId: string, contactId: string, value: string) =>
  run(
    d1,
    `INSERT INTO identities (id, kind, contact_id, value, ${stamps}) VALUES (?, 'email', ?, ?, ?, ?, ?)`,
    rowId,
    contactId,
    value,
    ...at,
  )
const softDelete = (d1: D1Like, table: string, rowId: string) =>
  run(d1, `UPDATE ${table} SET deleted_at = ?, updated_at = ? WHERE id = ?`, AT, AT, rowId)

/** table -> the index, and how a row holding `name` is written. */
const INDEXES: Record<string, (d1: D1Like, rowId: string, name: string) => Promise<unknown>> = {
  contacts: insertContact,
  companies: (d1, rowId, name) =>
    run(d1, `INSERT INTO companies (id, name, ${stamps}) VALUES (?, ?, ?, ?, ?)`, rowId, name, ...at),
  deals: async (d1, rowId, name) => {
    const pipeline = id(20)
    const stage = id(21)
    await run(d1, `INSERT OR IGNORE INTO pipelines (id, name, ${stamps}) VALUES (?, 'p', ?, ?, ?)`, pipeline, ...at)
    await run(
      d1,
      `INSERT OR IGNORE INTO pipeline_stages (id, name, pipeline_id, kind, position, ${stamps}) VALUES (?, 's', ?, 'open', 0, ?, ?, ?)`,
      stage,
      pipeline,
      ...at,
    )
    await run(
      d1,
      `INSERT INTO deals (id, name, pipeline_id, stage_id, ${stamps}) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      rowId,
      name,
      pipeline,
      stage,
      ...at,
    )
  },
  tasks: (d1, rowId, name) =>
    run(d1, `INSERT INTO tasks (id, title, ${stamps}) VALUES (?, ?, ?, ?, ?)`, rowId, name, ...at),
  notes: (d1, rowId, name) =>
    run(d1, `INSERT INTO notes (id, content, ${stamps}) VALUES (?, ?, ?, ?, ?)`, rowId, name, ...at),
}

const seedActor = async (d1: D1Like) => {
  await seedDeployment(d1, { organizationId: ORG })
  await seedPrincipal(d1, { id: USER, kind: 'user' })
}
/** A migrated database with an actor, disposed after `fn`. */
const migrated = (fn: (d1: D1Like) => Promise<void>) =>
  withLocalD1(['DB'], async ({ bindings }) => {
    const d1 = bindings.DB!
    await seedActor(d1)
    await fn(d1)
  })

/** The row is in the index's pages before (the control), gone from every block after, and the other row still answers. */
async function leavesNoTerm(d1: D1Like, table: string, remove: () => Promise<unknown>) {
  const index = `${table}_search`
  expect(await blocksHolding(d1, index), 'the control: the term is in a block').toBeGreaterThan(0)
  await remove()
  expect(await found(d1, index, WORD)).toEqual([])
  expect(await blocksHolding(d1, index)).toBe(0)
  expect(await found(d1, index, 'keeper')).toEqual([LIVE])
}

describe.each(Object.keys(INDEXES))('%s_search', (table) => {
  const insert = INDEXES[table]!

  it(`a soft-deleted row leaves no term in ${table}_search_data`, async () => {
    await migrated(async (d1) => {
      await insert(d1, LIVE, 'keeper row')
      await insert(d1, GONE, `${WORD} row`)
      await leavesNoTerm(d1, table, () => softDelete(d1, table, GONE))
    })
  })

  it(`0005 removes the term of a row soft-deleted before it from ${table}_search_data`, async () => {
    await withLocalD1(
      ['DB'],
      async ({ bindings }) => {
        const d1 = bindings.DB!
        await buildMigrationPrefix(d1, MIGRATIONS_DIR, '0004_purge_schema.sql')
        await seedActor(d1)
        await insert(d1, LIVE, 'keeper row')
        await insert(d1, GONE, `${WORD} row`)
        await softDelete(d1, table, GONE)
        const index = `${table}_search`
        expect(await found(d1, index, WORD)).toEqual([])
        expect(await blocksHolding(d1, index), 'the control: without 0005 the term stays').toBeGreaterThan(0)
        const step = readFileSync(join(MIGRATIONS_DIR, '0005_erasure_schema.sql'), 'utf-8')
        await d1.batch(splitStatements(step).map((s) => d1.prepare(s)))
        expect(await blocksHolding(d1, index)).toBe(0)
        expect(await found(d1, index, 'keeper')).toEqual([LIVE])
      },
      { migrate: false },
    )
  })
})

describe('contacts_search: the other two ways a person leaves it', () => {
  it('a staged hard delete of a contact leaves no term in contacts_search_data', async () => {
    await migrated(async (d1) => {
      await insertContact(d1, LIVE, 'keeper row')
      await insertContact(d1, GONE, `${WORD} row`)
      await leavesNoTerm(d1, 'contacts', () =>
        withStaged(d1, [GONE], [d1.prepare('DELETE FROM contacts WHERE id = ?').bind(GONE)]),
      )
    })
  })

  it('an identity removed leaves no term of its value in contacts_search_data', async () => {
    await migrated(async (d1) => {
      await insertContact(d1, LIVE, 'keeper row')
      await insertContact(d1, GONE, 'plain name')
      await insertIdentity(d1, IDENTITY, GONE, `${WORD}@example.test`)
      expect(await found(d1, 'contacts_search', WORD)).toEqual([GONE])
      await leavesNoTerm(d1, 'contacts', () => softDelete(d1, 'identities', IDENTITY))
      expect(await found(d1, 'contacts_search', 'plain name')).toEqual([GONE])
    })
  })
})
