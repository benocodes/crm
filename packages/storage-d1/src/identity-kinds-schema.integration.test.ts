import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MIGRATIONS } from './migrations-manifest.js'
import type { D1Like } from './binding.js'
import {
  clearD1,
  createMigrationTracker,
  MIGRATIONS_DIR,
  openLocalD1,
  recordMigrations,
  splitStatements,
  type LocalD1,
} from './test/index.js'
import { readMigrationState } from './migration-state.js'
import { seedDeployment, seedPrincipal } from './test/seed.js'

// [[CORE721]] (D5, D6, D7, D13, D15) as the final schema, which the CRM genesis builds on its own ([[CORE758]] D1, D3): `identity_kinds` seeded with every kind
// (ruling 729.4), and `identities` with the kind key and the email and E.164 phone CHECKs. Every database here is built from the genesis file alone.
// Raw SQL is the permitted exception: the schema test proves what the database refuses, which no operation reaches.
const GENESIS = '0001_genesis.sql'
const PROFILE_KINDS = ['linkedin', 'x', 'github', 'instagram', 'facebook', 'tiktok']
const EIGHT = ['email', 'phone', ...PROFILE_KINDS].sort()
const kindRows = async (d1: D1Like) =>
  (await all<{ kind: string }>(d1, 'SELECT kind FROM identity_kinds ORDER BY kind')).map((r) => r.kind)
const ORG = '0190b2c4-0000-7000-8000-00000000a001'
const USER = '0190b2c4-0000-7000-8000-00000000b001'
const AT = '2026-11-30T09:00:00.000Z'
const id = (n: number) => `0190b2c4-0000-7000-8000-0000000000${String(n).padStart(2, '0')}`
const CONTACT_A = id(1)
const base = { organization_id: ORG, created_at: AT, created_by: USER }
const ident = (n: number, over: Record<string, unknown>) => ({
  id: id(n),
  ...base,
  updated_at: AT,
  kind: 'email',
  value: `a${n}@example.test`,
  contact_id: null,
  own: 0,
  ...over,
})

const sqlOf = (file: string) => readFileSync(join(MIGRATIONS_DIR, file), 'utf-8')
const run = (d1: D1Like, text: string) => d1.batch(splitStatements(text).map((s) => d1.prepare(s)))
const all = async <T = Record<string, unknown>>(d1: D1Like, text: string, ...binds: unknown[]) =>
  ((
    await d1
      .prepare(text)
      .bind(...binds)
      .all()
  ).results ?? []) as T[]
/** A database built from the one-entry manifest and nothing else. */
async function openFromGenesis(name: string): Promise<LocalD1> {
  const local = await openLocalD1([name], { migrate: false })
  await run(local.bindings[name]!, sqlOf(GENESIS))
  return local
}
const insert = (d1: D1Like, table: string, row: Record<string, unknown>) => {
  const cols = Object.keys(row)
  return d1
    .batch([
      d1
        .prepare(
          `INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
        )
        .bind(...Object.values(row)),
    ])
    .then(
      () => null,
      (e: Error) => e.message,
    )
}

// ---------------------------------------------------------------------------------------------------------------------
// The manifest
describe('the CRM manifest is the genesis alone', () => {
  it('has exactly one entry, and a database built from it is behind with an empty tracker and current with the entry recorded', async () => {
    const chain = MIGRATIONS.map((m) => m.name)
    expect(chain).toEqual([GENESIS])
    const local = await openFromGenesis('S')
    try {
      const d1 = local.bindings.S!
      await createMigrationTracker(d1)
      expect((await readMigrationState(d1, chain)).status).toBe('behind')
      await recordMigrations(d1, chain)
      expect((await readMigrationState(d1, chain)).status).toBe('current')
    } finally {
      await local.dispose()
    }
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// The structure
describe('the structure the genesis builds', () => {
  let local: LocalD1
  let d1: D1Like
  beforeAll(async () => {
    local = await openFromGenesis('G')
    d1 = local.bindings.G!
  })
  afterAll(async () => {
    await local.dispose()
  })

  it('identity_kinds: its exact text, and its rows are exactly the eight kinds', async () => {
    const [table] = await all<{ sql: string }>(d1, "SELECT sql FROM sqlite_master WHERE name = 'identity_kinds'")
    expect(table?.sql).toBe('CREATE TABLE identity_kinds (\n  kind TEXT PRIMARY KEY NOT NULL\n) STRICT')
    expect(await kindRows(d1)).toEqual(EIGHT)
  })

  it('identities: the only key on `kind` references identity_kinds, and no CHECK lists the kinds', async () => {
    const keys = await all<{ table: string; from: string }>(d1, 'PRAGMA foreign_key_list(identities)')
    expect(keys.filter((k) => k.from === 'kind').map((k) => k.table)).toEqual(['identity_kinds'])
    const [table] = await all<{ sql: string }>(d1, "SELECT sql FROM sqlite_master WHERE name = 'identities'")
    expect(table!.sql).toContain('CONSTRAINT identities_email_ascii_lower CHECK')
    expect(table!.sql).toContain('CONSTRAINT identities_phone_e164 CHECK')
    expect(table!.sql).not.toContain('CONSTRAINT identities_kind CHECK')
  })

  it('clearD1 leaves every identity_kinds row in place', async () => {
    await seedDeployment(d1, { organizationId: ORG })
    await seedPrincipal(d1, { id: USER, kind: 'user' })
    expect(await insert(d1, 'identities', ident(50, { value: 'x@example.test', own: 1 }))).toBeNull()
    await clearD1(d1)
    expect((await all<{ n: number }>(d1, 'SELECT count(*) AS n FROM identities'))[0]!.n).toBe(0)
    expect(await kindRows(d1)).toEqual(EIGHT)
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// The constraints, both ways (the value-by-value parity with the code's regex is in @vibase/api)
describe('the constraints on the genesis database', () => {
  let local: LocalD1
  let d1: D1Like
  beforeAll(async () => {
    local = await openFromGenesis('M')
    d1 = local.bindings.M!
    await seedDeployment(d1, { organizationId: ORG })
    await seedPrincipal(d1, { id: USER, kind: 'user' })
    expect(await insert(d1, 'contacts', { id: CONTACT_A, ...base, updated_at: AT, name: 'Ann' })).toBeNull()
  })
  afterAll(async () => {
    await local.dispose()
  })
  let n = 100
  const row = (over: Record<string, unknown>) => ({ ...ident(n++ % 100, { contact_id: CONTACT_A }), ...over })

  it('email and phone rows insert', async () => {
    expect(await insert(d1, 'identities', row({ kind: 'email', value: 'ok@example.test' }))).toBeNull()
    expect(await insert(d1, 'identities', row({ kind: 'phone', value: '+14155550100' }))).toBeNull()
  })

  it('a kind with no identity_kinds row (mastodon) is refused by the key', async () => {
    expect(await insert(d1, 'identities', row({ kind: 'mastodon', value: 'ori-ben' }))).toMatch(/FOREIGN KEY/)
  })

  it.each(PROFILE_KINDS)('a %s row inserts, with no value CHECK', async (kind) => {
    expect(await insert(d1, 'identities', row({ kind, value: 'Any Value' }))).toBeNull()
  })

  it('an uppercase email and a non-ASCII email are still refused by identities_email_ascii_lower', async () => {
    expect(await insert(d1, 'identities', row({ value: 'Upper@example.test' }))).toMatch(/identities_email_ascii_lower/)
    expect(await insert(d1, 'identities', row({ value: 'ünï@example.test' }))).toMatch(/identities_email_ascii_lower/)
  })

  it.each([
    ['6 digits', '+123456', false],
    ['7 digits', '+1234567', true],
    ['15 digits', '+123456789012345', true],
    ['16 digits', '+1234567890123456', false],
    ['leading zero after +', '+0123456789', false],
    ['missing +', '14155550100', false],
    ['a space', '+1 4155550100', false],
    ['a letter', '+1415555010a', false],
    ['a second +', '+1415555+100', false],
  ])('identities_phone_e164 on a phone row: %s', async (_name, value, accepted) => {
    const err = await insert(d1, 'identities', row({ kind: 'phone', value }))
    if (accepted) expect(err).toBeNull()
    else expect(err).toMatch(/identities_phone_e164/)
  })

  it('a second live row with the same (kind, value) is refused, and one beside a soft-deleted twin is accepted', async () => {
    const first = row({ value: 'dup@example.test' })
    expect(await insert(d1, 'identities', first)).toBeNull()
    expect(await insert(d1, 'identities', row({ value: 'dup@example.test' }))).toMatch(/UNIQUE/)
    await d1.prepare('UPDATE identities SET deleted_at = ? WHERE id = ?').bind(AT, first.id).run()
    expect(await insert(d1, 'identities', row({ value: 'dup@example.test' }))).toBeNull()
  })

  it('own with a contact is still refused', async () => {
    expect(await insert(d1, 'identities', row({ value: 'own@example.test', own: 1 }))).toMatch(
      /identities_own_has_no_contact/,
    )
  })

  it('deleting an identity_kinds row that a row uses is refused', async () => {
    const refused = await d1.batch([d1.prepare("DELETE FROM identity_kinds WHERE kind = 'email'")]).then(
      () => null,
      (e: Error) => e.message,
    )
    expect(refused).toMatch(/FOREIGN KEY/)
    expect((await all<{ n: number }>(d1, 'SELECT count(*) AS n FROM identity_kinds'))[0]!.n).toBe(8)
  })
})
