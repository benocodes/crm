import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { D1Like } from './binding.js'
import { clearD1, openLocalD1, type LocalD1 } from './test/index.js'
import { seedDeployment, seedPrincipal } from './test/seed.js'

// [[CORE842]] (spec [[CORE135]] D12, D13a): the database guards of `contacts.do_not_contact` and the `message_categories` vocabulary, on a database built from the
// whole migration chain. Raw SQL is the permitted exception: the schema test proves what the database refuses, which no operation reaches.
const ORG = '0190b2c4-0000-7000-8000-00000000a001'
const USER = '0190b2c4-0000-7000-8000-00000000b001'
const CONTACT = '0190b2c4-0000-7000-8000-0000000000d1'
const AT = '2026-12-04T09:00:00.000Z'

let local: LocalD1
let d1: D1Like
beforeAll(async () => {
  local = await openLocalD1(['G'])
  d1 = local.bindings.G!
})
afterAll(() => local.dispose())

const rows = async <T = Record<string, unknown>>(sql: string) => ((await d1.prepare(sql).all()).results ?? []) as T[]
const attempt = (sql: string, ...binds: unknown[]) =>
  d1
    .batch([d1.prepare(sql).bind(...binds)])
    .then(() => null)
    .catch((e: Error) => e.message)
const insert = (id: string, extra: Record<string, unknown> = {}) => {
  const row = { id, name: 'Ada', created_by: USER, created_at: AT, updated_at: AT, ...extra }
  return attempt(
    `INSERT INTO contacts (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row)
      .map(() => '?')
      .join(', ')})`,
    ...Object.values(row),
  )
}

beforeEach(async () => {
  await clearD1(d1)
  await seedDeployment(d1, { organizationId: ORG })
  await seedPrincipal(d1, { id: USER, kind: 'user' })
})

describe('contacts.do_not_contact (D12)', () => {
  it('is 0 when a writer does not name it, and takes 0 and 1', async () => {
    expect(await insert(CONTACT)).toBeNull()
    expect(await rows('SELECT do_not_contact FROM contacts')).toEqual([{ do_not_contact: 0 }])
    for (const value of [1, 0]) expect(await attempt('UPDATE contacts SET do_not_contact = ?', value)).toBeNull()
  })

  it.each([2, -1])('refuses %s on insert and update, naming contacts_do_not_contact', async (value) => {
    expect(await insert(CONTACT, { do_not_contact: value })).toMatch(
      /CHECK constraint failed: contacts_do_not_contact/,
    )
    expect(await insert(CONTACT)).toBeNull()
    expect(await attempt('UPDATE contacts SET do_not_contact = ?', value)).toMatch(
      /CHECK constraint failed: contacts_do_not_contact/,
    )
  })

  // SQLite checks NOT NULL before any CHECK, so a NULL is refused by the column's NOT NULL, which names the column.
  it('refuses NULL on insert and update', async () => {
    expect(await insert(CONTACT, { do_not_contact: null })).toMatch(/NOT NULL constraint failed: contacts\.do_not_contact/)
    expect(await insert(CONTACT)).toBeNull()
    expect(await attempt('UPDATE contacts SET do_not_contact = NULL')).toMatch(
      /NOT NULL constraint failed: contacts\.do_not_contact/,
    )
  })
})

describe('message_categories is a vocabulary shaped like identity_kinds (D13a)', () => {
  const categories = async () =>
    (await rows<{ category: string }>('SELECT category FROM message_categories ORDER BY 1')).map((r) => r.category)

  it('its exact text', async () => {
    expect(await rows("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'message_categories'")).toEqual([
      { sql: 'CREATE TABLE message_categories (\n  category TEXT PRIMARY KEY NOT NULL\n) STRICT' },
    ])
  })

  it('its rows are exactly outreach and service', async () => {
    expect(await categories()).toEqual(['outreach', 'service'])
  })

  // No column references it until CORE853: no foreign key names it, and no table has a CHECK listing its values.
  it('no table references it yet', async () => {
    const tables = await rows<{ name: string; sql: string }>(
      "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name <> 'message_categories' AND sql IS NOT NULL",
    )
    expect(tables.filter((t) => /message_categories|'outreach'/.test(t.sql)).map((t) => t.name)).toEqual([])
  })

  it('clearD1 leaves its rows in place', async () => {
    expect(await insert(CONTACT)).toBeNull()
    await clearD1(d1)
    expect(await rows('SELECT id FROM contacts')).toEqual([])
    expect(await categories()).toEqual(['outreach', 'service'])
  })
})
