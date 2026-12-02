import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { D1Like } from './binding.js'
import { clearD1, openLocalD1, type LocalD1 } from './test/index.js'
import { seedDeployment, seedPrincipal } from './test/seed.js'

// [[CORE805]] D14, 805.4: `record_links` reads any link from either side: the live associations as stored and swapped. No
// operation reads it; it is for SQL readers (agents with a query tool, people), and the partial indexes of `associations` serve it.
const ORG = '0190b2c4-0000-7000-8000-00000000a001'
const USER = '0190b2c4-0000-7000-8000-00000000b001'
const AT = '2026-10-22T09:00:00.000Z'
const CONTACT = '0190b2c4-0000-7000-8000-0000000000c1'
const FILE = '0190b2c4-0000-7000-8000-0000000000f1'
const LINK = '0190b2c4-0000-7000-8000-000000000a01'

let local: LocalD1
let d1: D1Like
beforeAll(async () => {
  local = await openLocalD1(['D1'])
  d1 = local.bindings.D1!
})
afterAll(() => local.dispose())
beforeEach(async () => {
  await clearD1(d1)
  await seedDeployment(d1, { organizationId: ORG, provider: 'clerk', externalId: 'org_x' })
  await seedPrincipal(d1, { id: USER, kind: 'user' })
  await d1
    .prepare(
      'INSERT INTO associations (id, created_by, created_at, updated_at, a_type, a_id, b_type, b_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    )
    .bind(LINK, USER, AT, AT, 'contacts', CONTACT, 'files', FILE)
    .run()
})
const all = async (sql: string, ...binds: unknown[]) =>
  ((await d1.prepare(sql).bind(...binds).all()).results ?? []) as Record<string, unknown>[]

describe('record_links', () => {
  it('has exactly the spec columns in order', async () => {
    const cols = await all("SELECT name FROM pragma_table_info('record_links') ORDER BY cid")
    expect(cols.map((c) => c.name)).toEqual([
      'association_id',
      'type',
      'record_id',
      'linked_type',
      'linked_id',
      'relation',
      'created_by',
      'created_at',
    ])
  })

  it('returns one stored association once from each side, the other end as linked_*', async () => {
    expect(await all('SELECT * FROM record_links WHERE type = ? AND record_id = ?', 'contacts', CONTACT)).toEqual([
      {
        association_id: LINK,
        type: 'contacts',
        record_id: CONTACT,
        linked_type: 'files',
        linked_id: FILE,
        relation: 'related_to',
        created_by: USER,
        created_at: AT,
      },
    ])
    expect(await all('SELECT * FROM record_links WHERE type = ? AND record_id = ?', 'files', FILE)).toEqual([
      {
        association_id: LINK,
        type: 'files',
        record_id: FILE,
        linked_type: 'contacts',
        linked_id: CONTACT,
        relation: 'related_to',
        created_by: USER,
        created_at: AT,
      },
    ])
  })

  it('shows a tombstoned association from neither side', async () => {
    await d1.prepare('UPDATE associations SET deleted_at = ?, updated_at = ? WHERE id = ?').bind(AT, AT, LINK).run()
    expect(await all('SELECT * FROM record_links WHERE type = ? AND record_id = ?', 'contacts', CONTACT)).toEqual([])
    expect(await all('SELECT * FROM record_links WHERE type = ? AND record_id = ?', 'files', FILE)).toEqual([])
  })

  it('is answered from idx_associations_a and idx_associations_b, with no scan of associations', async () => {
    const plan = async (type: string, id: string) =>
      (await all('EXPLAIN QUERY PLAN SELECT * FROM record_links WHERE type = ? AND record_id = ?', type, id))
        .map((r) => String(r.detail))
        .join('\n')
    for (const p of [await plan('contacts', CONTACT), await plan('files', FILE)]) {
      expect(p).toMatch(/idx_associations_a/)
      expect(p).toMatch(/idx_associations_b/)
      expect(p).not.toMatch(/SCAN (associations|a)\b(?! USING)/)
      expect(p).not.toMatch(/SCAN .*(?<!USING INDEX \w+)$/m)
    }
  })
})
