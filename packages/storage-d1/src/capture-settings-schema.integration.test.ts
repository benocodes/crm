import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { D1Like } from './binding.js'
import { openLocalD1, type LocalD1 } from './test/index.js'
import { seedDeployment, seedPrincipal } from './test/seed.js'

// [[CHN406]] D1, D2, D8, D12, D14: the capture-settings tables and the constraints each holds whatever writes it, over a live and a soft-deleted connection seeded in beforeAll.
// The raw inserts are the permitted exception (the schema test proves what the database refuses, which no operation reaches).
const ORG = '0190b2c4-0000-7000-8000-00000000a001'
const USER = '0190b2c4-0000-7000-8000-00000000b001'
const AT = '2026-11-17T09:00:00.000Z'
const id = (n: number) => `0190b2c4-0000-7000-8000-0000000000${String(n).padStart(2, '0')}`
const IDENT = id(10)
const LIVE = id(11)
const DELETED = id(12)

let local: LocalD1
let d1: D1Like
beforeAll(async () => {
  local = await openLocalD1(['G'])
  d1 = local.bindings.G!
  await seedDeployment(d1, { organizationId: ORG, provider: 'clerk', externalId: 'org_x' })
  await seedPrincipal(d1, { id: USER, kind: 'user' })
  expect(
    await insert('identities', {
      id: IDENT,
      ...base,
      created_by: USER,
      updated_at: AT,
      kind: 'email',
      value: 'ann@example.test',
      contact_id: null,
      own: 1,
    }),
  ).toBeNull()
  expect(await insert('connections', conn({ id: LIVE, account_id: 'sub-live' }))).toBeNull()
  expect(await insert('connections', conn({ id: DELETED, account_id: 'sub-gone', deleted_at: AT }))).toBeNull()
})
afterAll(async () => {
  await local.dispose()
})

const insert = (table: string, row: Record<string, unknown>) => {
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
const base = { created_at: AT }
const conn = (over: Record<string, unknown>) => ({
  ...base,
  created_by: USER,
  updated_at: AT,
  provider: 'google',
  identity_id: IDENT,
  owner_id: USER,
  status: 'active',
  granted_scopes: '["openid"]',
  connected_at: AT,
  ...over,
})
const label = (over: Record<string, unknown> = {}) => ({
  id: id(40),
  ...base,
  connection_id: LIVE,
  label_id: 'Label_1',
  ...over,
})
const blocked = (over: Record<string, unknown> = {}) => ({
  id: id(50),
  ...base,
  connection_id: LIVE,
  kind: 'domain',
  value: 'spam.example',
  ...over,
})
const workspace = (over: Record<string, unknown> = {}) => ({
  id: id(60),
  ...base,
  created_by: USER,
  updated_at: AT,
  kind: 'domain',
  value: 'spam.example',
  ...over,
})

describe('the capture-settings constraints hold whatever writes (one drift case per constraint)', () => {
  it('connections refuses a third contact_creation value and a non-0/1 flag; updates are held too', async () => {
    const mk = (over: Record<string, unknown>) => conn({ id: id(20), account_id: 'sub-x', ...over })
    expect(await insert('connections', mk({ contact_creation: 'everyone' }))).toMatch(/CHECK/)
    expect(await insert('connections', mk({ exclude_group_addresses: 2 }))).toMatch(/CHECK/)
    expect(await insert('connections', mk({ exclude_personal_domains: -1 }))).toMatch(/CHECK/)
    expect(await insert('connections', mk({ contact_creation: 'none', exclude_group_addresses: 1 }))).toBeNull()
    const upd = (s: string) =>
      d1
        .prepare(`update connections set ${s} where id = ?`)
        .bind(LIVE)
        .run()
        .then(
          () => null,
          (e: Error) => e.message,
        )
    expect(await upd("contact_creation = 'bogus'")).toMatch(/CHECK/)
    expect(await upd('exclude_personal_domains = 5')).toMatch(/CHECK/)
  })

  it('connection_capture_labels: shape, uniqueness and the composite foreign key', async () => {
    expect(await insert('connection_capture_labels', label({ label_id: 'Label_9' }))).toBeNull()
    expect(await insert('connection_capture_labels', label({ id: id(41), label_id: 'Label_9' }))).toMatch(/UNIQUE/)
    expect(await insert('connection_capture_labels', label({ id: id(42), label_id: '' }))).toMatch(/CHECK/)
    expect(await insert('connection_capture_labels', label({ id: id(42), label_id: 'has space' }))).toMatch(/CHECK/)
    expect(await insert('connection_capture_labels', label({ id: id(42), label_id: 'x'.repeat(101) }))).toMatch(/CHECK/)
    expect(await insert('connection_capture_labels', label({ id: id(42), connection_id: id(99) }))).toMatch(
      /FOREIGN KEY/,
    )
    expect(await insert('connection_capture_labels', label({ id: 'not-a-uuid', label_id: 'L3' }))).toMatch(/CHECK/)
  })

  it('connection_blocked_senders is gone: a mailbox entry is a blocked_senders row with a connection_id', async () => {
    expect(await insert('connection_blocked_senders', blocked())).toMatch(/no such table/)
    const tables = (await d1.prepare("select name from sqlite_master where type = 'table'").all()).results as Array<{
      name: string
    }>
    expect(tables.map((t) => t.name)).not.toContain('connection_blocked_senders')
  })

  it('blocked_senders.connection_id: refuses an unknown connection; one live row per (scope, kind, value) for null, A and B; a lifted row frees its slot', async () => {
    const OTHER = id(13)
    expect(await insert('connections', conn({ id: OTHER, account_id: 'sub-other' }))).toBeNull()
    const row = (n: number, over: Record<string, unknown> = {}) =>
      workspace({ id: id(n), value: 'scoped.example', ...over })
    expect(await insert('blocked_senders', row(70, { connection_id: id(99) }))).toMatch(/FOREIGN KEY/)
    expect(await insert('blocked_senders', row(71))).toBeNull()
    expect(await insert('blocked_senders', row(72, { connection_id: LIVE }))).toBeNull()
    expect(await insert('blocked_senders', row(73, { connection_id: OTHER }))).toBeNull()
    for (const [n, scope] of [
      [74, null],
      [75, LIVE],
      [76, OTHER],
    ] as const)
      expect(await insert('blocked_senders', row(n, { connection_id: scope })), String(scope)).toMatch(/UNIQUE/)
    await d1.prepare('update blocked_senders set deleted_at = ? where id = ?').bind(AT, id(72)).run()
    expect(await insert('blocked_senders', row(77, { connection_id: LIVE }))).toBeNull()
  })

  it('blocked_senders: the same shape checks, one live (organisation, kind, value), a soft-deleted twin accepted', async () => {
    expect(await insert('blocked_senders', workspace())).toBeNull()
    expect(await insert('blocked_senders', workspace({ id: id(61) }))).toMatch(/UNIQUE/)
    expect(await insert('blocked_senders', workspace({ id: id(62), deleted_at: AT }))).toBeNull()
    expect(await insert('blocked_senders', workspace({ id: id(63), deleted_at: AT }))).toBeNull()
    // once the live one is soft-deleted, a new live one may exist
    await d1.prepare('update blocked_senders set deleted_at = ? where id = ?').bind(AT, id(60)).run()
    expect(await insert('blocked_senders', workspace({ id: id(64) }))).toBeNull()
    expect(await insert('blocked_senders', workspace({ id: id(65), kind: 'host', value: 'x.example' }))).toMatch(
      /CHECK/,
    )
    expect(await insert('blocked_senders', workspace({ id: id(65), value: 'UPPER.example' }))).toMatch(/CHECK/)
    expect(await insert('blocked_senders', workspace({ id: id(65), kind: 'address', value: 'noat' }))).toMatch(/CHECK/)
    expect(await insert('blocked_senders', workspace({ id: id(65), kind: 'domain', value: 'a@b.example' }))).toMatch(
      /CHECK/,
    )
    expect(await insert('blocked_senders', workspace({ id: id(65), created_by: id(97), value: 'z.example' }))).toMatch(
      /FOREIGN KEY/,
    )
  })
})
