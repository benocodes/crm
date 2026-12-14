import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { D1Like } from './binding.js'
import {
  MIGRATIONS_DIR,
  applyMigrations,
  buildMigrationPrefix,
  proveUpgrade,
  splitStatements,
  withLocalD1,
} from './test/index.js'

// [[CHN1013]] D4, D12a ([[CORE135]] D22): `0009` over a populated database at `0008`. It folds `connection_sync_state` and `connection_sync_cursors` (released
// mail tables) into `connection_sync_streams`, one `'mail'` row for every connection that had a row in either, and drops them and any
// `calendar_sync_state` an earlier, unreleased `0008` left behind.
const THROUGH = '0008_calendar_capture.sql'
const STEP_NAME = '0009_connection_sync_streams.sql'
// Empty while the file does not exist, so each case fails on what it asserts.
const step = () => {
  const path = join(MIGRATIONS_DIR, STEP_NAME)
  return existsSync(path) ? readFileSync(path, 'utf-8') : ''
}
/** `main`'s `0008` as it was before this change: it created `calendar_sync_state`. Kept as a fixture, not a second migration file. */
const OLD_0008 = readFileSync(new URL('./test/fixtures/old-0008-calendar-capture.sql', import.meta.url), 'utf-8')

const id = (n: number) => `0190b2c4-0000-7000-8000-${n.toString(16).padStart(12, '0')}`
const USER = id(0xb001)
const T0 = '2026-10-22T09:00:00.000Z'
const T1 = '2026-11-01T10:00:00.000Z'
const T2 = '2026-11-02T11:00:00.000Z'
const LIVE = id(0x201)
const GONE = id(0x202)
const STATE_ONLY = id(0x203)
const CURSOR_ONLY = id(0x204)

const connection = (cid: string, n: number, deleted: boolean) =>
  `('${cid}', 'google', '${id(0xe1)}', '${USER}', 'acct-${n}', '${deleted ? 'reauth_required' : 'active'}', '[]', '${T0}', '${USER}', '${T0}', '${T0}', ${deleted ? `'${T0}'` : 'NULL'})`
const BASE = `${readFileSync(new URL('./test/fixtures/upgrade-seed.sql', import.meta.url), 'utf-8')}
INSERT INTO users (id, created_at, updated_at, email, name, auth_provider, auth_subject, email_verified) VALUES ('${USER}', '${T0}', '${T0}', 'u@fixture.test', NULL, NULL, NULL, 1);
INSERT INTO connections (id, provider, identity_id, owner_id, account_id, status, granted_scopes, connected_at, created_by, created_at, updated_at, deleted_at) VALUES
  ${[connection(LIVE, 1, false), connection(GONE, 2, true), connection(STATE_ONLY, 3, false), connection(CURSOR_ONLY, 4, false)].join(',\n  ')};
`
// The released mail tables: a live and a disconnected connection with both rows, one with only a state row, one with only a cursor row.
const MAIL = `
INSERT INTO connection_sync_state (connection_id, sync_requested_at, lease_until, run_id, last_success_at, last_error_code, last_error_at, created_by, created_at) VALUES
  ('${LIVE}', '${T2}', '${T2}', 'run-1', '${T1}', 'x', '${T1}', '${USER}', '${T1}'),
  ('${GONE}', NULL, NULL, NULL, NULL, 'invalid_grant', '${T2}', '${USER}', '${T1}'),
  ('${STATE_ONLY}', '${T1}', NULL, NULL, '${T1}', NULL, NULL, '${USER}', '${T2}');
INSERT INTO connection_sync_cursors (connection_id, cursor, page_token, last_synced_at, created_by, created_at) VALUES
  ('${LIVE}', '1001', 'page-1', '${T2}', '${USER}', '${T2}'),
  ('${GONE}', '2002', NULL, NULL, '${USER}', '${T2}'),
  ('${CURSOR_ONLY}', '4004', 'page-4', '${T1}', '${USER}', '${T0}');
`
const SEED = BASE + MAIL
// A database that applied the old `0008` also holds calendar rows, which nothing reads once the table is gone.
const CALENDAR_ROWS = `
INSERT INTO calendar_sync_state (connection_id, sync_token, page_token, full_sync_at, settings_digest, lease_until, run_id, last_started_at, last_success_at, last_error_code, last_error_at, created_by, created_at) VALUES
  ('${LIVE}', 's.1.1', NULL, '${T1}', 'digest', NULL, NULL, '${T1}', '${T1}', NULL, NULL, '${USER}', '${T1}'),
  ('${GONE}', NULL, NULL, NULL, NULL, '${T2}', 'cal-run', '${T2}', NULL, 'calendar_scope_missing', '${T2}', '${USER}', '${T1}');
`

const rows = async <T = Record<string, unknown>>(d1: D1Like, sql: string) =>
  ((await d1.prepare(sql).all()).results ?? []) as T[]
const apply = async (d1: D1Like, text: string) => {
  const statements = splitStatements(text)
  if (statements.length > 0) await d1.batch(statements.map((s) => d1.prepare(s)))
}
const upgraded = <T>(read: (d1: D1Like) => Promise<T>, sql = step()): Promise<T> =>
  withLocalD1(
    ['DB'],
    async ({ bindings }) => {
      const d1 = bindings.DB!
      await buildMigrationPrefix(d1, MIGRATIONS_DIR, THROUGH)
      await apply(d1, SEED)
      await apply(d1, sql)
      return read(d1)
    },
    { migrate: false },
  )
const refused = (d1: D1Like, sql: string) =>
  d1
    .prepare(sql)
    .run()
    .then(
      () => null,
      (err: Error) => err.message,
    )
const tables = async (d1: D1Like) =>
  (await rows<{ name: string }>(d1, "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name"))
    .map((r) => r.name)
    .filter((n) => n !== 'd1_migrations')
const streamsSql = async (d1: D1Like) =>
  (await rows<{ sql: string }>(d1, "SELECT sql FROM sqlite_master WHERE name = 'connection_sync_streams'"))[0]?.sql
const NO_CALENDAR_OR_MAIL_TABLES = ['calendar_sync_state', 'connection_sync_cursors', 'connection_sync_state']

const nulls = {
  full_sync_at: null,
  settings_digest: null,
  last_started_at: null,
}
const MAIL_ROWS = [
  {
    connection_id: LIVE,
    stream: 'mail',
    cursor: '1001',
    page_token: 'page-1',
    last_synced_at: T2,
    sync_requested_at: T2,
    lease_until: T2,
    run_id: 'run-1',
    last_success_at: T1,
    last_error_code: 'x',
    last_error_at: T1,
    created_by: USER,
    created_at: T1, // from the state row, not the cursor row (T2)
    ...nulls,
  },
  {
    connection_id: GONE,
    stream: 'mail',
    cursor: '2002',
    page_token: null,
    last_synced_at: null,
    sync_requested_at: null,
    lease_until: null,
    run_id: null,
    last_success_at: null,
    last_error_code: 'invalid_grant',
    last_error_at: T2,
    created_by: USER,
    created_at: T1,
    ...nulls,
  },
  {
    connection_id: STATE_ONLY,
    stream: 'mail',
    cursor: null, // no cursor row: the mail run's "connection has no cursor" refusal still applies
    page_token: null,
    last_synced_at: null,
    sync_requested_at: T1,
    lease_until: null,
    run_id: null,
    last_success_at: T1,
    last_error_code: null,
    last_error_at: null,
    created_by: USER,
    created_at: T2,
    ...nulls,
  },
  {
    connection_id: CURSOR_ONLY,
    stream: 'mail',
    cursor: '4004',
    page_token: 'page-4',
    last_synced_at: T1,
    sync_requested_at: null,
    lease_until: null,
    run_id: null,
    last_success_at: null,
    last_error_code: null,
    last_error_at: null,
    created_by: USER, // from the cursor row, as the state row is missing
    created_at: T0,
    ...nulls,
  },
]
const byConnection = (a: Record<string, unknown>, b: Record<string, unknown>) =>
  String(a.connection_id).localeCompare(String(b.connection_id))

describe('0009 over a populated database (D4, D12a)', () => {
  it('keeps every earlier row, drops the two mail tables, and leaves no catalogue problem', async () => {
    const report = await proveUpgrade({
      through: THROUGH,
      seed: SEED,
      step: { name: STEP_NAME, sql: step() },
      touches: [],
      drops: ['connection_sync_cursors', 'connection_sync_state'],
    })
    expect(report.compared).toMatchObject({ connections: 4, connection_sync_state: 3, connection_sync_cursors: 3 })
  })

  it('turns the union of both tables into exactly one mail row per connection, every value kept', async () => {
    const got = await upgraded((d1) => rows(d1, 'SELECT * FROM connection_sync_streams'))
    expect([...got].sort(byConnection)).toEqual([...MAIL_ROWS].sort(byConnection))
  })

  it('drops the three old tables on a database populated from the released schema', async () => {
    const names = await upgraded(tables)
    for (const gone of NO_CALENDAR_OR_MAIL_TABLES) expect(names).not.toContain(gone)
    expect(names).toContain('connection_sync_streams')
  })

  it('creates the table with its key, its connection key, STRICT, a free-text stream and a nullable cursor', async () => {
    await upgraded(async (d1) => {
      expect(
        (await rows<{ name: string; pk: number }>(d1, 'PRAGMA table_info(connection_sync_streams)'))
          .filter((c) => c.pk > 0)
          .sort((a, b) => a.pk - b.pk)
          .map((c) => c.name),
      ).toEqual(['connection_id', 'stream'])
      expect(await streamsSql(d1)).toMatch(/\) STRICT$/)
      const key = { created_by: USER, created_at: T0 }
      const insert = (over: Record<string, string | null>) => {
        const row = { connection_id: LIVE, stream: 'contacts', ...key, ...over }
        const columns = Object.keys(row)
        return `INSERT INTO connection_sync_streams (${columns.join(', ')}) VALUES (${columns.map((c) => (row[c as keyof typeof row] === null ? 'NULL' : `'${row[c as keyof typeof row]}'`)).join(', ')})`
      }
      // A third stream value is a row, not a migration (ruling 1013.2), and its cursor may be empty until its first token.
      expect(await refused(d1, insert({}))).toBeNull()
      expect(await refused(d1, insert({}))).toMatch(/UNIQUE|PRIMARY KEY/)
      expect(await refused(d1, insert({ stream: 'calendar:work@example.test' }))).toBeNull()
      expect(await refused(d1, insert({ connection_id: id(0x999) }))).toMatch(/FOREIGN KEY/)
      expect(await refused(d1, insert({ stream: ' mail' }))).toMatch(/connection_sync_streams_stream/)
      expect(await refused(d1, insert({ stream: '' }))).toMatch(/connection_sync_streams_stream/)
      expect(await refused(d1, insert({ stream: 'a', cursor: '' }))).toMatch(/connection_sync_streams_cursor/)
      for (const column of [
        'full_sync_at',
        'lease_until',
        'last_started_at',
        'last_success_at',
        'last_error_at',
        'last_synced_at',
        'sync_requested_at',
      ])
        expect(await refused(d1, insert({ stream: `t-${column}`, [column]: '2026-12-11' })), column).toMatch(
          new RegExp(`connection_sync_streams_${column}_timestamp`),
        )
    })
  })
})

describe('a database that applied the old 0008 converges on the same schema (D4, D5)', () => {
  const converged = () =>
    withLocalD1(
      ['DB'],
      async ({ bindings }) => {
        const d1 = bindings.DB!
        await buildMigrationPrefix(d1, MIGRATIONS_DIR, '0007_calendar_events.sql')
        await apply(d1, OLD_0008)
        await apply(d1, SEED)
        await apply(d1, CALENDAR_ROWS)
        expect(await tables(d1)).toContain('calendar_sync_state') // the starting point is what smoked1 holds
        await apply(d1, step())
        return {
          names: await tables(d1),
          sql: await streamsSql(d1),
          mail: await rows(d1, 'SELECT * FROM connection_sync_streams'),
        }
      },
      { migrate: false },
    )

  it('drops calendar_sync_state with its rows, copies the mail rows, and writes no calendar row', async () => {
    const { names, mail } = await converged()
    for (const gone of NO_CALENDAR_OR_MAIL_TABLES) expect(names).not.toContain(gone)
    expect([...mail].sort(byConnection)).toEqual([...MAIL_ROWS].sort(byConnection))
  })

  it('holds the same tables and the same connection_sync_streams text as a database built from the tree', async () => {
    const old = await converged()
    const fresh = await withLocalD1(
      ['DB'],
      async ({ bindings }) => {
        const d1 = bindings.DB!
        await applyMigrations(d1)
        return {
          names: await tables(d1),
          sql: await streamsSql(d1),
          empty: await rows(d1, 'SELECT * FROM connection_sync_streams'),
        }
      },
      { migrate: false },
    )
    expect(old.names).toEqual(fresh.names)
    expect(old.sql).toBe(fresh.sql)
    expect(fresh.sql).toBeDefined()
    expect(fresh.empty).toEqual([])
    for (const gone of NO_CALENDAR_OR_MAIL_TABLES) expect(fresh.names).not.toContain(gone)
  })

  it('runs over a database that never had calendar_sync_state (the IF EXISTS drop is a no-op)', async () => {
    const names = await upgraded(tables)
    expect(names).not.toContain('calendar_sync_state')
  })
})
