import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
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

// [[CORE721]] cycle 1 (D5, D6, D7, D13, D15): migration 0002 creates `identity_kinds`, rebuilds `identities` with the key and the E.164 phone CHECK behind a guard on existing phone rows.
// Groups 1 to 4 of the charter. Raw SQL is the permitted exception: the schema test proves what the database refuses, which no operation reaches.
const GENESIS = '0001_genesis.sql'
const NEXT = '0002_identity_kinds.sql'
// [[CORE726]] (D15's second half): 0003 only inserts the six profile kinds' rows.
const PROFILES = '0003_profile_identity_kinds.sql'
const PROFILE_KINDS = ['linkedin', 'x', 'github', 'instagram', 'facebook', 'tiktok']
const EIGHT = ['email', 'phone', ...PROFILE_KINDS].sort()
const kindRows = async (d1: D1Like) =>
  (await all<{ kind: string }>(d1, 'SELECT kind FROM identity_kinds ORDER BY kind')).map((r) => r.kind)
const ORG = '0190b2c4-0000-7000-8000-00000000a001'
const USER = '0190b2c4-0000-7000-8000-00000000b001'
const AT = '2026-11-30T09:00:00.000Z'
const id = (n: number) => `0190b2c4-0000-7000-8000-0000000000${String(n).padStart(2, '0')}`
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
// Group 1: the chain is genesis + 0002
describe('group 1: the manifest chain', () => {
  it('lists 0002 after genesis with the file sha256, genesis unchanged, and the state is behind for a genesis-only database, current for a migrated one', async () => {
    expect(MIGRATIONS.map((m) => m.name)).toEqual([GENESIS, NEXT, PROFILES])
    const chain = MIGRATIONS.slice(0, 2).map((m) => m.name)
    expect(MIGRATIONS[1]!.sha256).toBe(
      createHash('sha256')
        .update(readFileSync(join(MIGRATIONS_DIR, NEXT)))
        .digest('hex'),
    )
    const local = await openLocalD1(['S'], { migrate: false })
    try {
      const d1 = local.bindings.S!
      await run(d1, sqlOf(GENESIS))
      await createMigrationTracker(d1)
      await recordMigrations(d1, [GENESIS])
      expect((await readMigrationState(d1, chain)).status).toBe('behind')
      await run(d1, sqlOf(NEXT))
      await recordMigrations(d1, [NEXT])
      expect((await readMigrationState(d1, chain)).status).toBe('current')
    } finally {
      await local.dispose()
    }
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// Group 2: over data, both outcomes of the guard
interface Snapshot {
  master: unknown
  rows: Record<string, unknown[]>
  tracker: unknown[]
}
async function snapshot(d1: D1Like): Promise<Snapshot> {
  const master = await all<{ type: string; name: string; sql: string | null }>(
    d1,
    "SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY type, name",
  )
  const rows: Record<string, unknown[]> = {}
  for (const t of master.filter((m) => m.type === 'table'))
    rows[t.name] = (await all(d1, `SELECT * FROM "${t.name}"`)).sort((a, b) =>
      JSON.stringify(a).localeCompare(JSON.stringify(b)),
    )
  return { master, rows, tracker: rows.d1_migrations ?? [] }
}

const CONTACT_A = id(1)
const CONTACT_B = id(2)
const OWN = id(10)
const ATTACHED = id(11)
const PHONE_ATTACHED = id(14)
const CONN = id(30)
const THREAD = id(31)
const MSG = id(32)
const INTER = id(33)
const PART = id(34)
const PART_PHONE = id(35)

/** A genesis database holding every state the rebuild must carry, with participants and a connection referencing identities. */
async function seedGenesis(d1: D1Like, opts: { badPhone: boolean }): Promise<void> {
  await run(d1, sqlOf(GENESIS))
  await createMigrationTracker(d1)
  await recordMigrations(d1, [GENESIS])
  await seedDeployment(d1, { organizationId: ORG, provider: 'clerk', externalId: 'org_x' })
  await seedPrincipal(d1, { id: USER, kind: 'user' })
  const rows: Array<[string, Record<string, unknown>]> = [
    ['contacts', { id: CONTACT_A, ...base, updated_at: AT, name: 'Ann' }],
    ['contacts', { id: CONTACT_B, ...base, updated_at: AT, name: 'Bob' }],
    ['identities', ident(10, { value: 'me@example.test', own: 1 })],
    ['identities', ident(11, { value: 'ann@example.test', contact_id: CONTACT_A })],
    ['identities', ident(12, { value: 'gone@example.test', contact_id: CONTACT_A, deleted_at: AT })],
    ['identities', ident(13, { value: 'nobody@example.test' })],
    ['identities', ident(14, { kind: 'phone', value: '+14155550100', contact_id: CONTACT_B })],
    ['identities', ident(15, { kind: 'phone', value: '+442071234567' })],
    ['identities', ident(16, { kind: 'phone', value: '+14155550199', contact_id: CONTACT_B, deleted_at: AT })],
    [
      'connections',
      {
        id: CONN,
        ...base,
        updated_at: AT,
        provider: 'google',
        account_id: 'sub-1',
        identity_id: OWN,
        owner_id: USER,
        status: 'active',
        granted_scopes: '["openid"]',
        connected_at: AT,
      },
    ],
    ['threads', { id: THREAD, ...base, channel: 'email', subject: 's' }],
    [
      'messages',
      {
        id: MSG,
        ...base,
        thread_id: THREAD,
        channel: 'email',
        kind: 'message',
        external_id: 'm@y',
        in_reply_to: null,
        author: '{"user_id":"u"}',
        occurred_at: AT,
        preview: 'hi',
        content_key: 'orgs/x/',
        version: 1,
        retracted_at: null,
      },
    ],
    [
      'interactions',
      {
        id: INTER,
        ...base,
        kind: 'message',
        channel: 'email',
        direction: 'inbound',
        occurred_at: AT,
        thread_id: THREAD,
        message_id: MSG,
      },
    ],
    ['interaction_participants', { id: PART, ...base, interaction_id: INTER, identity_id: ATTACHED, role: 'from' }],
    [
      'interaction_participants',
      { id: PART_PHONE, ...base, interaction_id: INTER, identity_id: PHONE_ATTACHED, role: 'to' },
    ],
  ]
  if (opts.badPhone)
    rows.push(['identities', ident(17, { kind: 'phone', value: '0415 555 0100', contact_id: CONTACT_A })])
  for (const [table, row] of rows) expect(await insert(d1, table, row)).toBeNull()
}

describe('group 2: 0002 over data', () => {
  let local: LocalD1
  beforeAll(async () => {
    local = await openLocalD1(['OK', 'BAD'], { migrate: false })
  })
  afterAll(async () => {
    await local.dispose()
  })

  it('conforming phones: every identities row is equal column for column, participant and connection rows are untouched, foreign_key_check is empty and no side table is left', async () => {
    const d1 = local.bindings.OK!
    await seedGenesis(d1, { badPhone: false })
    const before = await snapshot(d1)
    await run(d1, sqlOf(NEXT))
    const after = await snapshot(d1)
    expect(after.rows.identities).toEqual(before.rows.identities)
    expect(after.rows.identities).toHaveLength(7)
    for (const t of ['interaction_participants', 'connections', 'contacts', 'interactions', 'messages', 'threads'])
      expect(after.rows[t], t).toEqual(before.rows[t])
    expect(await all(d1, 'PRAGMA foreign_key_check')).toEqual([])
    const names = (after.master as { name: string }[]).map((m) => m.name)
    const old = (before.master as { name: string }[]).map((m) => m.name)
    expect(names.filter((n) => !old.includes(n))).toEqual(['identity_kinds'])
    expect(old.filter((n) => !names.includes(n))).toEqual([])
    // the children still resolve their parent through the composite key
    const joined = await all<{ n: number }>(
      d1,
      'SELECT count(*) AS n FROM interaction_participants p JOIN identities i ON i.organization_id = p.organization_id AND i.id = p.identity_id',
    )
    expect(joined[0]!.n).toBe(2)
  })

  it('one phone row outside E.164: refused with unit_assertion_holds at the guard (not at the copy); schema, rows and d1_migrations are exactly as before and no identity_kinds table exists', async () => {
    const d1 = local.bindings.BAD!
    await seedGenesis(d1, { badPhone: true })
    const before = await snapshot(d1)
    const refused = await run(d1, sqlOf(NEXT)).then(
      () => null,
      (e: Error) => e.message,
    )
    expect(refused, '0002 must be refused').not.toBeNull()
    expect(refused).toContain('unit_assertion_holds')
    expect(refused).not.toContain('identities_phone_e164')
    const after = await snapshot(d1)
    expect(after).toEqual(before)
    expect((after.master as { name: string }[]).map((m) => m.name)).not.toContain('identity_kinds')
    expect(after.tracker).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// [[CORE726]] group 1: 0003 alone, over a database at 0002 holding the rows and references seeded above
describe('CORE726: 0003 over data', () => {
  let local: LocalD1
  let d1: D1Like
  beforeAll(async () => {
    local = await openLocalD1(['P'], { migrate: false })
    d1 = local.bindings.P!
    await seedGenesis(d1, { badPhone: false })
    await run(d1, sqlOf(NEXT))
    await recordMigrations(d1, [NEXT])
  })
  afterAll(async () => {
    await local.dispose()
  })
  // attached to a live contact, so the kind key is the only thing that can refuse it
  const profile = () => ident(60, { kind: 'linkedin', value: 'ann-example', contact_id: CONTACT_A })

  it('before 0003 a linkedin row is refused by identities_kind_fk, the only key a row with a live contact can break', async () => {
    const keys = await all<{ table: string; from: string }>(d1, 'PRAGMA foreign_key_list(identities)')
    expect(keys.filter((k) => k.from === 'kind').map((k) => k.table)).toEqual(['identity_kinds'])
    expect(await insert(d1, 'identities', profile())).toMatch(/FOREIGN KEY/)
    expect(await insert(d1, 'identities', { ...profile(), kind: 'email', value: 'ann2@example.test' })).toBeNull()
  })

  it('0003 alone: every row of every other table and the schema are unchanged, foreign_key_check is empty, identity_kinds holds exactly the eight and a linkedin row then inserts', async () => {
    const lower = MIGRATIONS.slice(0, 3).map((m) => m.name)
    expect(lower).toEqual([GENESIS, NEXT, PROFILES])
    expect((await readMigrationState(d1, lower)).status).toBe('behind')
    const before = await snapshot(d1)
    await run(d1, sqlOf(PROFILES))
    await recordMigrations(d1, [PROFILES])
    const after = await snapshot(d1)
    expect(after.master).toEqual(before.master)
    expect(after.rows.identities!.length).toBeGreaterThanOrEqual(7)
    for (const t of Object.keys(before.rows).filter((t) => t !== 'identity_kinds' && t !== 'd1_migrations'))
      expect(after.rows[t], t).toEqual(before.rows[t])
    expect(await all(d1, 'PRAGMA foreign_key_check')).toEqual([])
    expect(await kindRows(d1)).toEqual(EIGHT)
    expect((await readMigrationState(d1, lower)).status).toBe('current')
    expect(await insert(d1, 'identities', { ...profile(), id: id(61) })).toBeNull()
  })

  it('0003 is insert-only: one INSERT into identity_kinds and nothing else', () => {
    const statements = splitStatements(sqlOf(PROFILES))
    expect(statements).toHaveLength(1)
    expect(statements[0]).toMatch(/^\s*(--[^\n]*\n\s*)*INSERT INTO identity_kinds \(kind\) VALUES/)
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// Group 3: the structure, pinned by sqlite_master.sql
describe('group 3: the structure is exactly what was meant', () => {
  let genesisDb: LocalD1
  let migrated: LocalD1
  let genesis: Record<string, string>
  let now: Record<string, string>
  const textsOf = async (d1: D1Like) =>
    Object.fromEntries(
      (
        await all<{ name: string; sql: string }>(
          d1,
          "SELECT name, sql FROM sqlite_master WHERE name IN ('identity_kinds', 'identities', 'idx_identities_organization_id_id', 'idx_identities_address_unique', 'idx_identities_contact_id')",
        )
      ).map((r) => [r.name, r.sql]),
    )
  beforeAll(async () => {
    genesisDb = await openLocalD1(['G'], { migrate: false })
    await run(genesisDb.bindings.G!, sqlOf(GENESIS))
    genesis = await textsOf(genesisDb.bindings.G!)
    migrated = await openLocalD1(['M'])
    now = await textsOf(migrated.bindings.M!)
  })
  afterAll(async () => {
    await genesisDb.dispose()
    await migrated.dispose()
  })

  it('identity_kinds: its exact text, and its rows are exactly the eight kinds', async () => {
    expect(now.identity_kinds).toBe('CREATE TABLE identity_kinds (\n  kind TEXT PRIMARY KEY NOT NULL\n) STRICT')
    expect(await kindRows(migrated.bindings.M!)).toEqual(EIGHT)
  })

  it('identities: differs from genesis only by identities_kind removed and identities_kind_fk and identities_phone_e164 added', () => {
    const kindCheck = "  CONSTRAINT identities_kind CHECK (kind IN ('email', 'phone')),\n"
    const emailCheck = /( {2}CONSTRAINT identities_email_ascii_lower CHECK .*\),\n)/
    const contactFk =
      '  CONSTRAINT identities_contact_fk FOREIGN KEY (organization_id, contact_id) REFERENCES contacts (organization_id, id)\n'
    const g = genesis.identities!
    expect(g).toContain(kindCheck)
    expect(g).toContain(contactFk)
    const phone =
      "  CONSTRAINT identities_phone_e164 CHECK (kind <> 'phone' OR (value GLOB '+[1-9]*' AND substr(value, 2) NOT GLOB '*[^0-9]*' AND length(value) BETWEEN 8 AND 16)),\n"
    const expected = g
      .replace(kindCheck, '')
      .replace(emailCheck, `$1${phone}`)
      .replace(
        contactFk,
        `${contactFk.trimEnd()},\n  CONSTRAINT identities_kind_fk FOREIGN KEY (kind) REFERENCES identity_kinds (kind)\n`,
      )
    expect(now.identities).toBe(expected)
    expect(now.identities).not.toBe(g)
  })

  it.each(['idx_identities_organization_id_id', 'idx_identities_address_unique', 'idx_identities_contact_id'])(
    '%s equals its genesis text',
    (name) => {
      expect(genesis[name]).toBeTruthy()
      expect(now[name]).toBe(genesis[name])
    },
  )

  it('clearD1 leaves every identity_kinds row in place', async () => {
    const d1 = migrated.bindings.M!
    await seedDeployment(d1, { organizationId: ORG })
    await seedPrincipal(d1, { id: USER, kind: 'user' })
    expect(await insert(d1, 'identities', ident(50, { value: 'x@example.test', own: 1 }))).toBeNull()
    await clearD1(d1)
    expect((await all<{ n: number }>(d1, 'SELECT count(*) AS n FROM identities'))[0]!.n).toBe(0)
    expect(await kindRows(d1)).toEqual(EIGHT)
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// Group 4: the constraints, both ways (the value-by-value parity with the code's regex is in @vibase/api)
describe('group 4: the constraints on the migrated database', () => {
  let local: LocalD1
  let d1: D1Like
  beforeAll(async () => {
    local = await openLocalD1(['M'])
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
