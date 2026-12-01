import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { D1Like } from './binding.js'
import { credentialStore, openControlDb } from './control-store.js'
import { clearD1, openLocalD1, type LocalD1 } from './test/index.js'

// [[CORE758]] D8 ([[CORE760]] group 2): the credential port's six functions on a database built from the control genesis. Each is judged on the whole table afterwards: the rows of another
// connection and the rows carrying another organisation id (same connection id, even the same row id order) must be exactly as they were.
const uid = (n: number) => `0190b2c4-0000-7000-8000-${String(n).padStart(12, '0')}`
const ORG = uid(1)
const OTHER_ORG = uid(2)
const BY = uid(3)
const CONN = uid(10)
const OTHER_CONN = uid(11)
const T1 = '2026-12-01T09:00:00.000Z'
const T2 = '2026-12-01T09:00:00.001Z'
const T3 = '2026-12-02T00:00:00.000Z'

let local: LocalD1
let d1: D1Like
beforeAll(async () => {
  local = await openLocalD1(['CONTROL'], { control: ['CONTROL'] })
  d1 = local.bindings.CONTROL!
})
afterAll(() => local.dispose())
beforeEach(() => clearD1(d1))

const store = () => credentialStore(openControlDb(d1), ORG)

interface Seed {
  id: string
  org?: string
  conn?: string
  at?: string
}
const seed = async (...rows: Seed[]) => {
  for (const r of rows)
    await d1
      .prepare(
        'insert into connection_credentials (id, created_at, organization_id, created_by, connection_id, sealed, key_version) values (?, ?, ?, ?, ?, ?, ?)',
      )
      .bind(r.id, r.at ?? T1, r.org ?? ORG, BY, r.conn ?? CONN, `sealed-${r.id.slice(-3)}`, 2)
      .run()
}
const table = async () =>
  ((await d1.prepare('select * from connection_credentials order by id').all()).results ?? []) as Array<
    Record<string, unknown>
  >
const ids = async () => (await table()).map((r) => r.id)
const fresh = (id: string, at = T3) => ({
  id,
  connectionId: CONN,
  sealed: `sealed-new-${id.slice(-3)}`,
  keyVersion: 4,
  createdBy: BY,
  createdAt: at,
})
const stored = (id: string, at = T3) => ({
  id,
  created_at: at,
  organization_id: ORG,
  created_by: BY,
  connection_id: CONN,
  sealed: `sealed-new-${id.slice(-3)}`,
  key_version: 4,
})

/** The bystanders of every write: another connection's row, and two rows of another organisation, one on the same connection id. Each is newer than anything the tests write. */
const LATE = '2027-01-01T00:00:00.000Z'
const BYSTANDERS: Seed[] = [
  { id: uid(901), conn: OTHER_CONN, at: LATE },
  { id: uid(902), org: OTHER_ORG, at: LATE },
  { id: uid(903), org: OTHER_ORG, conn: OTHER_CONN, at: LATE },
]
const bystanders = async () => (await table()).filter((r) => BYSTANDERS.some((b) => b.id === r.id))
let before: Array<Record<string, unknown>>
const seedAll = async (...mine: Seed[]) => {
  await seed(...BYSTANDERS, ...mine)
  before = await bystanders()
  expect(before).toHaveLength(3)
}

describe('newest', () => {
  it('takes the latest created_at, whatever the id order and the insertion order', async () => {
    await seedAll({ id: uid(300), at: T1 }, { id: uid(100), at: T3 }, { id: uid(200), at: T2 })
    expect(await store().newest(CONN)).toEqual({ id: uid(100), sealed: 'sealed-100', keyVersion: 2 })
  })

  // Both ways: the index ends in `id`, so a backwards scan of it hands ties over in id order even from a query with no tie-break. Without the index only the query's own order is left.
  it.each(['with the index', 'without the index'])('breaks a tie on created_at by the greater id, %s', async (way) => {
    await seedAll(
      { id: uid(200), at: T2 },
      { id: uid(300), at: T2 },
      { id: uid(100), at: T2 },
      { id: uid(400), at: T1 },
    )
    const index = (await d1
      .prepare("select sql from sqlite_master where name = 'idx_connection_credentials_connection'")
      .first()) as { sql: string }
    if (way === 'without the index') await d1.prepare('drop index idx_connection_credentials_connection').run()
    try {
      expect((await store().newest(CONN))?.id).toBe(uid(300))
    } finally {
      if (way === 'without the index') await d1.prepare(index.sql).run()
    }
  })

  it('is null for a connection with no row', async () => {
    await seedAll()
    expect(await store().newest(uid(12))).toBeNull()
  })

  it('does not see another connection or a row carrying another organisation', async () => {
    await seedAll({ id: uid(100) })
    expect((await store().newest(CONN))?.id).toBe(uid(100))
  })

  it('is null when only a row of another organisation names the connection', async () => {
    await seedAll()
    expect(await store().newest(CONN)).toBeNull()
  })
})

describe('insert', () => {
  it('writes the row as given, under the organisation the port was built with, and nothing else', async () => {
    await seedAll({ id: uid(100) })
    await store().insert(fresh(uid(500)))
    expect((await table()).find((r) => r.id === uid(500))).toEqual(stored(uid(500)))
    expect(await ids()).toEqual([uid(100), uid(500), uid(901), uid(902), uid(903)])
    expect(await bystanders()).toEqual(before)
  })

  it('rejects when the database refuses the row', async () => {
    await expect(store().insert({ ...fresh(uid(500)), sealed: '' })).rejects.toThrow('connection_credentials_sealed')
    expect(await table()).toEqual([])
  })
})

describe('rotate', () => {
  it('leaves exactly the new row for the connection', async () => {
    await seedAll({ id: uid(100) }, { id: uid(200), at: T2 })
    await store().rotate(fresh(uid(500)))
    expect(await ids()).toEqual([uid(500), uid(901), uid(902), uid(903)])
    expect((await table())[0]).toEqual(stored(uid(500)))
    expect(await bystanders()).toEqual(before)
  })

  /** A fault in the real database: a trigger that refuses one statement of the batch. */
  const refusing = async (when: 'INSERT' | 'DELETE', run: () => Promise<void>) => {
    await d1
      .prepare(`create trigger boom before ${when} on connection_credentials begin select raise(abort, 'boom'); end`)
      .run()
    try {
      await run()
    } finally {
      await d1.prepare('drop trigger boom').run()
    }
  }

  it.each(['INSERT', 'DELETE'] as const)(
    'is atomic: when the database refuses the %s, the table is as before',
    async (when) => {
      await seedAll({ id: uid(100) }, { id: uid(200), at: T2 })
      const was = await table()
      await refusing(when, async () => {
        await expect(store().rotate(fresh(uid(500)))).rejects.toThrow('boom')
      })
      expect(await table()).toEqual(was)
    },
  )
})

describe('deleteOthers', () => {
  it('keeps only the named row of that connection', async () => {
    await seedAll({ id: uid(100) }, { id: uid(200), at: T2 }, { id: uid(300), at: T3 })
    await store().deleteOthers(CONN, uid(200))
    expect(await ids()).toEqual([uid(200), uid(901), uid(902), uid(903)])
    expect(await bystanders()).toEqual(before)
  })
})

describe('deleteById', () => {
  it('removes that one row', async () => {
    await seedAll({ id: uid(100) }, { id: uid(200), at: T2 })
    await store().deleteById(uid(100))
    expect(await ids()).toEqual([uid(200), uid(901), uid(902), uid(903)])
    expect(await bystanders()).toEqual(before)
  })

  it('does not delete a row carrying another organisation, though its id is named', async () => {
    await seedAll({ id: uid(100) })
    await store().deleteById(uid(902))
    expect(await ids()).toEqual([uid(100), uid(901), uid(902), uid(903)])
  })
})

describe('deleteAll', () => {
  it("removes that connection's rows", async () => {
    await seedAll({ id: uid(100) }, { id: uid(200), at: T2 })
    await store().deleteAll(CONN)
    expect(await ids()).toEqual([uid(901), uid(902), uid(903)])
    expect(await bystanders()).toEqual(before)
  })
})
