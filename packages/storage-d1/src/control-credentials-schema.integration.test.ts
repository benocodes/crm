import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { D1Like } from './binding.js'
import { openLocalD1, type LocalD1 } from './test/index.js'

// [[CORE758]] D6, D7 ([[CORE760]] group 1): the control database's `connection_credentials` and what it refuses, on a database built from the control genesis alone. Raw inserts are the
// permitted exception: this proves what the database refuses, which no operation reaches. The CRM database keeps its own table until [[CORE758]]'s last cycle.
const ORG = '0190b2c4-0000-7000-8000-000000000001'
const BY = '0190b2c4-0000-7000-8000-000000000002'
const CONNECTION = '0190b2c4-0000-7000-8000-000000000003'
const AT = '2026-12-01T09:00:00.000Z'
// 36 characters, lower-case hex and dashes only, with a dash out of place.
const MISPLACED = '0190b2c40-000-7000-8000-000000000001'

let local: LocalD1
let control: D1Like
let crm: D1Like
beforeAll(async () => {
  local = await openLocalD1(['CRM', 'CONTROL'], { control: ['CONTROL'] })
  control = local.bindings.CONTROL!
  crm = local.bindings.CRM!
})
afterAll(() => local.dispose())

const all = async <T>(d1: D1Like, sql: string) => ((await d1.prepare(sql).all()).results ?? []) as T[]
const columns = async (d1: D1Like) =>
  (
    await all<{ name: string; type: string; notnull: number; pk: number }>(
      d1,
      'select name, type, "notnull", pk from pragma_table_info(\'connection_credentials\') order by cid',
    )
  ).map((c) => `${c.name} ${c.type}${c.notnull ? ' not null' : ''}${c.pk ? ' pk' : ''}`)

let n = 100
const row = (over: Record<string, unknown> = {}) => ({
  id: `0190b2c4-0000-7000-8000-${String(n++).padStart(12, '0')}`,
  created_at: AT,
  organization_id: ORG,
  created_by: BY,
  connection_id: CONNECTION,
  sealed: 'sealed-text',
  key_version: 1,
  ...over,
})
/** The refusal's message, or null when the row went in. */
const insert = (values: Record<string, unknown>): Promise<string | null> => {
  const cols = Object.keys(values)
  return control
    .batch([
      control
        .prepare(`INSERT INTO connection_credentials (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
        .bind(...Object.values(values)),
    ])
    .then(
      () => null,
      (e: Error) => e.message,
    )
}

describe('the control table connection_credentials (D6, D7)', () => {
  it('has exactly these columns, the sealed text in `sealed`', async () => {
    expect(await columns(control)).toEqual([
      'id TEXT not null pk',
      'created_at TEXT not null',
      'organization_id TEXT not null',
      'created_by TEXT not null',
      'connection_id TEXT not null',
      'sealed TEXT not null',
      'key_version INTEGER not null',
    ])
  })

  it('accepts a valid row, for a connection, organisation and creator no table knows', async () => {
    expect(await insert(row())).toBeNull()
    expect(await insert(row({ key_version: 7 }))).toBeNull()
  })

  it.each([
    ['a non-uuid id', { id: 'not-a-uuid' }, 'connection_credentials_id_uuid'],
    ['a misplaced dash in id', { id: MISPLACED }, 'connection_credentials_id_uuid'],
    ['a non-uuid organization_id', { organization_id: 'org_1' }, 'connection_credentials_organization_id_uuid'],
    [
      'a misplaced dash in organization_id',
      { organization_id: MISPLACED },
      'connection_credentials_organization_id_uuid',
    ],
    ['a non-uuid connection_id', { connection_id: 'conn_1' }, 'connection_credentials_connection_id_uuid'],
    ['a misplaced dash in connection_id', { connection_id: MISPLACED }, 'connection_credentials_connection_id_uuid'],
    ['a non-uuid created_by', { created_by: 'user_1' }, 'connection_credentials_created_by_uuid'],
    ['a misplaced dash in created_by', { created_by: MISPLACED }, 'connection_credentials_created_by_uuid'],
    [
      'a timestamp without milliseconds',
      { created_at: '2026-12-01T09:00:00Z' },
      'connection_credentials_created_at_timestamp',
    ],
    ['a timestamp that is not one', { created_at: 'yesterday' }, 'connection_credentials_created_at_timestamp'],
    ['an empty sealed', { sealed: '' }, 'connection_credentials_sealed'],
    ['key_version 0', { key_version: 0 }, 'connection_credentials_key_version'],
  ])('refuses %s, by name', async (_label, over, check) => {
    expect((await insert(row(over))) ?? 'accepted').toContain(check)
  })

  it.each(['id', 'created_at', 'organization_id', 'created_by', 'connection_id', 'sealed', 'key_version'])(
    'refuses a null %s',
    async (column) => {
      expect((await insert(row({ [column]: null }))) ?? 'accepted').toMatch(/NOT NULL/)
    },
  )

  it('has no foreign key and no trigger: the connection, organisation and principal live in the other database', async () => {
    expect(await all(control, "select * from pragma_foreign_key_list('connection_credentials')")).toEqual([])
    expect(
      await all(
        control,
        "select name from sqlite_master where type = 'trigger' and tbl_name = 'connection_credentials'",
      ),
    ).toEqual([])
  })

  it('has one index, on (organization_id, connection_id, created_at, id) in that order', async () => {
    const indexes = (
      await all<{ name: string }>(
        control,
        "select name from pragma_index_list('connection_credentials') where origin = 'c'",
      )
    ).map((i) => i.name)
    expect(indexes).toEqual(['idx_connection_credentials_connection'])
    expect(
      (
        await all<{ name: string }>(
          control,
          "select name from pragma_index_info('idx_connection_credentials_connection') order by seqno",
        )
      ).map((c) => c.name),
    ).toEqual(['organization_id', 'connection_id', 'created_at', 'id'])
  })

  it('leaves the CRM database with its own table, unchanged', async () => {
    expect(await columns(crm)).toEqual([
      'id TEXT not null pk',
      'organization_id TEXT not null',
      'created_by TEXT not null',
      'created_at TEXT not null',
      'connection_id TEXT not null',
      'refresh_token_ciphertext TEXT not null',
      'key_version INTEGER not null',
    ])
    expect(
      (await all<{ table: string }>(crm, 'select "table" from pragma_foreign_key_list(\'connection_credentials\')'))
        .map((f) => f.table)
        .sort(),
    ).toEqual(['connections', 'connections', 'organizations', 'principals'])
    expect(
      (
        await all<{ name: string }>(
          crm,
          "select name from pragma_index_info('idx_connection_credentials_connection') order by seqno",
        )
      ).map((c) => c.name),
    ).toEqual(['organization_id', 'connection_id', 'created_at'])
  })
})
