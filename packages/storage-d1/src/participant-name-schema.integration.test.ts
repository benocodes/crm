import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { D1Like } from './binding.js'
import { openLocalD1, type LocalD1 } from './test/index.js'
import { seedDeployment, seedPrincipal } from './test/seed.js'

// [[CORE810]] D17 (810.2): `messages.author` is gone and `interaction_participants.name` holds the display name the channel gave for the
// address, 1 to 500 characters or NULL (as `contacts.name`). Raw inserts are the permitted exception: this proves what the database does.
const ORG = '0190b2c4-0000-7000-8000-00000000a001'
const USER = '0190b2c4-0000-7000-8000-00000000b001'
const AT = '2026-12-02T09:00:00.000Z'
const id = (n: number) => `0190b2c4-0000-7000-8000-0000000000${String(n).padStart(2, '0')}`
const THREAD = id(15)
const MSG = id(16)
const INTER = id(17)
const IDENT = id(18)

let local: LocalD1
let d1: D1Like
beforeAll(async () => {
  local = await openLocalD1(['G'])
  d1 = local.bindings.G!
  await seedDeployment(d1, { organizationId: ORG, provider: 'clerk', externalId: 'org_x' })
  await seedPrincipal(d1, { id: USER, kind: 'user' })
})
afterAll(async () => {
  await local.dispose()
})

const run = (sqlText: string, ...binds: unknown[]) => d1.batch([d1.prepare(sqlText).bind(...binds)])
const refused = (sqlText: string, ...binds: unknown[]) =>
  run(sqlText, ...binds).then(
    () => null,
    (e: Error) => e.message,
  )
const all = async <T = Record<string, unknown>>(sqlText: string, ...binds: unknown[]) =>
  ((
    await d1
      .prepare(sqlText)
      .bind(...binds)
      .all()
  ).results ?? []) as T[]
const participant = (n: number, role: string, name: unknown) =>
  refused(
    `INSERT INTO interaction_participants (id, created_by, created_at, interaction_id, identity_id, role, name) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    id(n),
    USER,
    AT,
    INTER,
    IDENT,
    role,
    name,
  )

describe('senders as participants (D17)', () => {
  it('messages has no author column and no messages_author check', async () => {
    const columns = (await all<{ name: string }>('pragma table_info(messages)')).map((c) => c.name)
    expect(columns).not.toContain('author')
    const names = (await all<{ name: string }>(`select name from sqlite_master where name = 'messages_author'`)).length
    expect(names).toBe(0)
    expect(JSON.stringify(await all(`select sql from sqlite_master where name = 'messages'`))).not.toMatch(/author/)
  })

  it('interaction_participants.name is nullable text: null and 1 to 500 characters are accepted, empty and 501 are refused', async () => {
    const column = (
      await all<{ name: string; notnull: number; type: string }>('pragma table_info(interaction_participants)')
    ).find((c) => c.name === 'name')
    expect(column).toMatchObject({ notnull: 0, type: 'TEXT' })

    await run(
      `INSERT INTO threads (id, created_by, created_at, channel, subject) VALUES (?, ?, ?, 'email', 's')`,
      THREAD,
      USER,
      AT,
    )
    await run(
      `INSERT INTO messages (id, created_by, created_at, thread_id, channel, kind, external_id, occurred_at, preview, content_key, version) VALUES (?, ?, ?, ?, 'email', 'message', 'e1', ?, 'hi', 'orgs/x/', 1)`,
      MSG,
      USER,
      AT,
      THREAD,
      AT,
    )
    await run(
      `INSERT INTO interactions (id, created_by, created_at, kind, channel, direction, occurred_at, thread_id, message_id) VALUES (?, ?, ?, 'message', 'email', 'inbound', ?, ?, ?)`,
      INTER,
      USER,
      AT,
      AT,
      THREAD,
      MSG,
    )
    await run(
      `INSERT INTO identities (id, created_by, created_at, updated_at, kind, value, contact_id, own) VALUES (?, ?, ?, ?, 'email', 'a@example.test', NULL, 0)`,
      IDENT,
      USER,
      AT,
      AT,
    )

    expect(await participant(30, 'from', null)).toBeNull()
    expect(await participant(31, 'to', 'x')).toBeNull()
    expect(await participant(32, 'cc', 'n'.repeat(500))).toBeNull()
    expect(await participant(33, 'bcc', '')).toMatch(/CHECK|constraint/i)
    const long = await refused(
      `INSERT INTO interaction_participants (id, created_by, created_at, interaction_id, identity_id, role, name) VALUES (?, ?, ?, ?, ?, 'bcc', ?)`,
      id(34),
      USER,
      AT,
      INTER,
      IDENT,
      'n'.repeat(501),
    )
    expect(long).toMatch(/CHECK|constraint/i)
    expect(await all(`select role, name from interaction_participants order by role`)).toEqual([
      { role: 'cc', name: 'n'.repeat(500) },
      { role: 'from', name: null },
      { role: 'to', name: 'x' },
    ])
  })
})
