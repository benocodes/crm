import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { D1Like } from './binding.js'
import { CONTROL_MIGRATIONS } from './control-migrations-manifest.js'
import { readMigrationState } from './migration-state.js'
import {
  CONTROL_MIGRATIONS_DIR,
  applyControlMigrations,
  createMigrationTracker,
  openLocalD1,
  recordMigrations,
  splitStatements,
  type LocalD1,
} from './test/index.js'

// [[CHN737]] D1 ([[CHN747]] group 1): what `connector_settings` refuses, and 0001 to 0002 over a database with rows. Raw inserts are the permitted exception: this proves what the
// database refuses, which no operation reaches.
const ORG = '0190b2c4-0000-7000-8000-000000000001'
const OWNER = '0190b2c4-0000-7000-8000-000000000002'
const AT = '2026-12-01T09:00:00.000Z'
// 36 characters, lower-case hex and dashes only, with a dash out of place.
const MISPLACED = '0190b2c40-000-7000-8000-000000000001'
const NEW = '0002_connector_settings.sql'

let local: LocalD1
let d1: D1Like
beforeAll(async () => {
  local = await openLocalD1(['CONTROL'], { control: ['CONTROL'] })
  d1 = local.bindings.CONTROL!
})
afterAll(() => local.dispose())

const insert = (db: D1Like, table: string, row: Record<string, unknown>): Promise<string | null> => {
  const cols = Object.keys(row)
  return db
    .batch([
      db
        .prepare(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
        .bind(...Object.values(row)),
    ])
    .then(
      () => null,
      (e: Error) => e.message,
    )
}
let n = 0
const plain = (over: Record<string, unknown> = {}) => ({
  connector: 'gmail',
  name: `setting_${n++}`,
  value: 'v',
  secret: 0,
  key_version: null,
  organization_id: ORG,
  updated_at: AT,
  updated_by: OWNER,
  ...over,
})
const sealed = (over: Record<string, unknown> = {}) =>
  plain({ value: 'sealed-text', secret: 1, key_version: 1, ...over })

describe('connector_settings refuses what D1 refuses', () => {
  it('accepts a valid plain row and a valid sealed row', async () => {
    expect(await insert(d1, 'connector_settings', plain())).toBeNull()
    expect(await insert(d1, 'connector_settings', sealed())).toBeNull()
    expect(await insert(d1, 'connector_settings', sealed({ key_version: 7 }))).toBeNull()
    expect(await insert(d1, 'connector_settings', plain({ connector: 'a'.repeat(32) }))).toBeNull()
  })

  it.each([
    [
      'a misplaced dash in organization_id',
      plain({ organization_id: MISPLACED }),
      'connector_settings_organization_id_uuid',
    ],
    ['a misplaced dash in updated_by', plain({ updated_by: MISPLACED }), 'connector_settings_updated_by_uuid'],
    [
      'an upper-case uuid',
      plain({ updated_by: OWNER.replace('0190b2c4', '0190B2C4') }),
      'connector_settings_updated_by_uuid',
    ],
    [
      'a timestamp without milliseconds',
      plain({ updated_at: '2026-12-01T09:00:00Z' }),
      'connector_settings_updated_at_timestamp',
    ],
    ['a timestamp that is not one', plain({ updated_at: 'yesterday' }), 'connector_settings_updated_at_timestamp'],
    ['an empty connector', plain({ connector: '' }), 'connector_settings_connector_length'],
    ['a 33-character connector', plain({ connector: 'a'.repeat(33) }), 'connector_settings_connector_length'],
    ['a connector with a capital', plain({ connector: 'Gmail' }), 'connector_settings_connector_lowercase'],
    ['an empty value', plain({ value: '' }), 'connector_settings_value'],
    ['secret 2', sealed({ secret: 2 }), 'connector_settings_(secret|key_version)'],
    ['secret -1', plain({ secret: -1 }), 'connector_settings_(secret|key_version)'],
    ['a secret without a key_version', sealed({ key_version: null }), 'connector_settings_key_version'],
    ['a secret with key_version 0', sealed({ key_version: 0 }), 'connector_settings_key_version'],
    ['a plain setting with a key_version', plain({ key_version: 1 }), 'connector_settings_key_version'],
  ])('refuses %s, by name', async (_label, row, check) => {
    expect((await insert(d1, 'connector_settings', row)) ?? 'accepted').toMatch(new RegExp(check))
  })

  it.each(['connector', 'name', 'value', 'secret', 'organization_id', 'updated_at', 'updated_by'])(
    'refuses a null %s',
    async (column) => {
      expect((await insert(d1, 'connector_settings', plain({ [column]: null }))) ?? 'accepted').toMatch(/NOT NULL/)
    },
  )

  it('refuses a second row for one (connector, name), and keeps the same name under another connector', async () => {
    expect(await insert(d1, 'connector_settings', plain({ name: 'client_id' }))).toBeNull()
    expect((await insert(d1, 'connector_settings', plain({ name: 'client_id' }))) ?? 'accepted').toMatch(/UNIQUE/)
    expect(await insert(d1, 'connector_settings', plain({ name: 'client_id', connector: 'outlook' }))).toBeNull()
  })

  it('is not append-only: a row changes in place', async () => {
    expect(await insert(d1, 'connector_settings', plain({ name: 'changes' }))).toBeNull()
    await d1.prepare("update connector_settings set value = 'w' where name = 'changes'").run()
    await d1.prepare("delete from connector_settings where name = 'changes'").run()
  })
})

describe('0002 over a database at 0001 with rows', () => {
  let old: LocalD1
  let db: D1Like
  beforeAll(async () => {
    old = await openLocalD1(['CONTROL'], { migrate: false })
    db = old.bindings.CONTROL!
    const genesis = splitStatements(readFileSync(join(CONTROL_MIGRATIONS_DIR, '0001_genesis.sql'), 'utf-8'))
    await db.batch(genesis.map((s) => db.prepare(s)))
    await createMigrationTracker(db)
    await recordMigrations(db, ['0001_genesis.sql'])
  })
  afterAll(() => old.dispose())

  it('migrates to 0002 with the invitation and webhook rows intact, and the manifest lists it', async () => {
    const id = (i: number) => `0190b2c4-0000-7000-8000-${String(i).padStart(12, '0')}`
    expect(
      await insert(db, 'invitations', {
        id: id(10),
        organization_id: ORG,
        email: 'a@example.com',
        role: 'member',
        token_hash: 'h'.repeat(64),
        expires_at: AT,
        created_by: OWNER,
        created_at: AT,
      }),
    ).toBeNull()
    expect(
      await insert(db, 'webhook_subscriptions', {
        id: id(11),
        created_at: AT,
        updated_at: AT,
        organization_id: ORG,
        created_by: OWNER,
        agent_id: id(12),
        url: 'https://example.com/h',
        event_types: '["contact.created"]',
        status: 'active',
      }),
    ).toBeNull()
    expect(
      await insert(db, 'webhook_secrets', {
        id: id(13),
        created_at: AT,
        organization_id: ORG,
        created_by: OWNER,
        subscription_id: id(11),
        sealed: 's',
        key_version: 1,
      }),
    ).toBeNull()
    const rows = async () => ({
      invitations: (await db.prepare('select * from invitations').all()).results,
      subscriptions: (await db.prepare('select * from webhook_subscriptions').all()).results,
      secrets: (await db.prepare('select * from webhook_secrets').all()).results,
    })
    const before = await rows()

    const after0002 = splitStatements(readFileSync(join(CONTROL_MIGRATIONS_DIR, NEW), 'utf-8'))
    await db.batch(after0002.map((s) => db.prepare(s)))
    await recordMigrations(db, [NEW])

    expect(await rows()).toEqual(before)
    expect(CONTROL_MIGRATIONS.map((m) => m.name)).toEqual(['0001_genesis.sql', NEW])
    expect(
      await readMigrationState(
        db,
        CONTROL_MIGRATIONS.map((m) => m.name),
      ),
    ).toMatchObject({ status: 'current' })
    expect(await insert(db, 'connector_settings', plain())).toBeNull()
  })

  it('the harness applies both, in order', async () => {
    const fresh = await openLocalD1(['CONTROL'], { migrate: false })
    try {
      expect(await applyControlMigrations(fresh.bindings.CONTROL!)).toEqual(['0001_genesis.sql', NEW])
    } finally {
      await fresh.dispose()
    }
  })
})
