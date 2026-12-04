import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { D1Like } from './binding.js'
import { clearD1, openLocalD1, type LocalD1 } from './test/index.js'
import { seedDeployment, seedPrincipal } from './test/seed.js'

// [[CORE773]] D7, D9, D10, D11 and [[CORE135]] D16: the five open vocabularies here are reference tables shaped like `identity_kinds`, and the constraints that stay a CHECK
// still do. Every database here is built from the whole migration chain. Raw SQL is the permitted exception: the schema test proves what the database
// refuses, which no operation reaches.
const ORG = '0190b2c4-0000-7000-8000-00000000a001'
const USER = '0190b2c4-0000-7000-8000-00000000b001'
const AT = '2026-12-01T09:00:00.000Z'
const id = (n: number) => `0190b2c4-0000-7000-8000-${String(n).padStart(12, '0')}`
const base = { created_by: USER, created_at: AT }

/** Per table: its key column, the rows the migrations seed, and every column that references it with the key's name. Written out, not read from the code. */
const VOCABULARIES = [
  {
    table: 'channels',
    column: 'channel',
    rows: ['discord', 'email', 'form', 'github', 'in_person', 'linkedin', 'phone', 'video', 'x'],
    used: 'email',
    references: [
      { table: 'threads', column: 'channel', key: 'threads_channel_fk', dropped: 'threads_channel' },
      { table: 'messages', column: 'channel', key: 'messages_channel_fk', dropped: 'messages_channel' },
      { table: 'interactions', column: 'channel', key: 'interactions_channel_fk', dropped: 'interactions_channel' },
    ],
  },
  {
    table: 'message_kinds',
    column: 'kind',
    rows: ['message', 'reaction'],
    used: 'message',
    references: [{ table: 'messages', column: 'kind', key: 'messages_kind_fk', dropped: 'messages_kind' }],
  },
  {
    table: 'interaction_kinds',
    column: 'kind',
    rows: [
      'call',
      'comment',
      'connection_accepted',
      'connection_request',
      'dm',
      'follow',
      'meeting',
      'message',
      'reaction',
    ],
    used: 'message',
    references: [{ table: 'interactions', column: 'kind', key: 'interactions_kind_fk', dropped: 'interactions_kind' }],
  },
  {
    table: 'connection_providers',
    column: 'provider',
    rows: ['google'],
    used: 'google',
    references: [
      { table: 'connections', column: 'provider', key: 'connections_provider_fk', dropped: 'connections_provider' },
    ],
  },
  {
    table: 'association_relations',
    column: 'relation',
    rows: ['related_to'],
    used: 'related_to',
    references: [
      { table: 'associations', column: 'relation', key: 'associations_relation_fk', dropped: 'associations_relation' },
    ],
  },
] as const
type Reference = (typeof VOCABULARIES)[number]['references'][number]
const REFERENCES: readonly Reference[] = VOCABULARIES.flatMap((v): readonly Reference[] => v.references)

let local: LocalD1
let d1: D1Like
beforeAll(async () => {
  local = await openLocalD1(['G'])
  d1 = local.bindings.G!
})
afterAll(async () => {
  await local.dispose()
})

const all = async <T = Record<string, unknown>>(text: string, ...binds: unknown[]) =>
  ((
    await d1
      .prepare(text)
      .bind(...binds)
      .all()
  ).results ?? []) as T[]
const attempt = (text: string, ...binds: unknown[]) =>
  d1
    .batch([d1.prepare(text).bind(...binds)])
    .then(() => null)
    .catch((e: Error) => e.message)
const insert = (table: string, row: Record<string, unknown>) => {
  const cols = Object.keys(row)
  return attempt(
    `INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
    ...Object.values(row),
  )
}
const rowsOf = async (table: string, column: string) =>
  (await all<{ v: string }>(`SELECT ${column} AS v FROM ${table} ORDER BY 1`)).map((r) => r.v)
const tableSql = async (name: string) =>
  (await all<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?", name))[0]?.sql

let seq = 100
const next = () => id(seq++)
const OWN_IDENTITY = id(1)
const THREAD = id(2)
const MESSAGE = id(3)

/** One valid row of each referencing table, over a thread and a message that already exist. */
const rowFor: Record<string, () => Record<string, unknown>> = {
  threads: () => ({ id: next(), ...base, channel: 'email', subject: null }),
  messages: () => {
    const n = seq
    return {
      id: next(),
      ...base,
      thread_id: THREAD,
      channel: 'email',
      kind: 'message',
      external_id: `m${n}@x`,
      occurred_at: AT,
      preview: 'p',
      content_key: 'k',
      version: 1,
    }
  },
  interactions: () => ({
    id: next(),
    ...base,
    kind: 'message',
    channel: 'email',
    direction: 'inbound',
    occurred_at: AT,
    thread_id: THREAD,
    message_id: MESSAGE,
  }),
  connections: () => {
    const n = seq
    return {
      id: next(),
      ...base,
      updated_at: AT,
      provider: 'google',
      account_id: `sub-${n}`,
      identity_id: OWN_IDENTITY,
      owner_id: USER,
      status: 'active',
      granted_scopes: '[]',
      connected_at: AT,
    }
  },
  associations: () => ({
    id: next(),
    ...base,
    updated_at: AT,
    a_type: 'contacts',
    a_id: id(900),
    b_type: 'tasks',
    b_id: next(),
    relation: 'related_to',
  }),
}

async function seed() {
  await clearD1(d1)
  await seedDeployment(d1, { organizationId: ORG })
  await seedPrincipal(d1, { id: USER, kind: 'user' })
  expect(
    await insert('identities', {
      id: OWN_IDENTITY,
      ...base,
      updated_at: AT,
      kind: 'email',
      value: 'me@example.test',
      contact_id: null,
      own: 1,
    }),
  ).toBeNull()
  expect(await insert('threads', { ...rowFor.threads!(), id: THREAD })).toBeNull()
  expect(await insert('messages', { ...rowFor.messages!(), id: MESSAGE })).toBeNull()
}

describe.each(VOCABULARIES)('D7: $table is a vocabulary shaped like identity_kinds', (v) => {
  it('its exact text', async () => {
    expect(await tableSql(v.table)).toBe(`CREATE TABLE ${v.table} (\n  ${v.column} TEXT PRIMARY KEY NOT NULL\n) STRICT`)
  })

  it('its rows are exactly the seeded values', async () => {
    expect(await rowsOf(v.table, v.column)).toEqual([...v.rows])
  })

  it.each<Reference>([...v.references])(
    'referencing key $key: the only key on the column is $key, and no CHECK lists the values',
    async (r) => {
      const keys = await all<{ table: string; from: string; to: string; id: number }>(
        `PRAGMA foreign_key_list(${r.table})`,
      )
      const onColumn = keys.filter((k) => k.from === r.column)
      expect(onColumn.map((k) => [k.table, k.to])).toEqual([[v.table, v.column]])
      expect(keys.filter((k) => k.id === onColumn[0]!.id)).toHaveLength(1)
      const text = (await tableSql(r.table))!
      expect(text).toContain(`CONSTRAINT ${r.key} FOREIGN KEY (${r.column}) REFERENCES ${v.table} (${v.column})`)
      expect(text).not.toMatch(new RegExp(`CONSTRAINT ${r.dropped} CHECK`))
      expect(text).not.toMatch(new RegExp(`CHECK \\(${r.column} IN \\(`))
    },
  )

  it.each<Reference>([...v.references])(
    'referencing key $key: an unknown value is refused by the key, a known one inserts',
    async (r) => {
      await seed()
      // SQLite's foreign key refusal names no constraint; the same row with a seeded value inserting shows only `column` is at fault, and the
      // test above pins that the one key on it is `r.key`.
      const row = rowFor[r.table]!()
      expect(await insert(r.table, { ...row, [r.column]: 'whatsapp' })).toMatch(/FOREIGN KEY constraint failed/)
      for (const value of v.rows) {
        // one interaction per message, and no interaction is ever deleted: each value starts from a fresh database
        if (r.table === 'interactions') await seed()
        expect(await insert(r.table, { ...rowFor[r.table]!(), [r.column]: value }), value).toBeNull()
      }
    },
  )

  it('a row in use cannot be deleted', async () => {
    await seed()
    expect(await insert('interactions', rowFor.interactions!())).toBeNull()
    expect(await insert('connections', rowFor.connections!())).toBeNull()
    expect(await insert('associations', rowFor.associations!())).toBeNull()
    expect(await attempt(`DELETE FROM ${v.table} WHERE ${v.column} = ?`, v.used)).toMatch(/FOREIGN KEY/)
    expect(await rowsOf(v.table, v.column)).toEqual([...v.rows])
  })

  it('clearD1 leaves its rows in place', async () => {
    await seed()
    await clearD1(d1)
    expect(await all('SELECT id FROM threads')).toEqual([])
    expect(await rowsOf(v.table, v.column)).toEqual([...v.rows])
  })
})

describe('D7: the seven dropped CHECKs are seven keys', () => {
  it('covers seven referencing columns', () => {
    expect(REFERENCES.map((r) => `${r.table}.${r.column}`).sort()).toEqual([
      'associations.relation',
      'connections.provider',
      'interactions.channel',
      'interactions.kind',
      'messages.channel',
      'messages.kind',
      'threads.channel',
    ])
  })
})

describe('D9, D10: the constraints that stay', () => {
  beforeEach(seed)

  it.each(['message', 'reaction'])(
    'interactions_kind_pointers refuses a %s interaction with no message',
    async (kind) => {
      expect(await insert('interactions', { ...rowFor.interactions!(), kind, message_id: null })).toMatch(
        /interactions_kind_pointers/,
      )
      expect(await insert('interactions', { ...rowFor.interactions!(), kind, thread_id: null })).toMatch(
        /interactions_kind_pointers/,
      )
    },
  )

  it('interactions_kind_pointers admits a newly inserted kind with neither a message nor a thread', async () => {
    // test-only vocabulary row, removed again: a future kind (a call) is an INSERT and needs no pointers
    expect(await insert('interaction_kinds', { kind: 'call_test_only' })).toBeNull()
    try {
      expect(
        await insert('interactions', {
          ...rowFor.interactions!(),
          kind: 'call_test_only',
          message_id: null,
          thread_id: null,
        }),
      ).toBeNull()
    } finally {
      // no interaction is ever deleted: a fresh database, which keeps the reference rows, then the test row goes
      await clearD1(d1)
      await d1.prepare("DELETE FROM interaction_kinds WHERE kind = 'call_test_only'").run()
    }
  })

  it('interactions.direction still refuses an unknown value', async () => {
    expect(await insert('interactions', { ...rowFor.interactions!(), direction: 'sideways' })).toMatch(
      /CHECK constraint failed: interactions_direction/,
    )
  })
})
