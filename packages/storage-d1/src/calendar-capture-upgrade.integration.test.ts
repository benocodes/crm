import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { D1Like } from './binding.js'
import { readMigrationState } from './migration-state.js'
import { MIGRATIONS } from './migrations-manifest.js'
import {
  MIGRATIONS_DIR,
  buildMigrationPrefix,
  proveUpgrade,
  recordMigrations,
  splitStatements,
  withLocalD1,
} from './test/index.js'

// [[CHN983]] D4, D13, D18 ([[CORE135]] D22): `0008` over a populated database: a live and a disconnected connection at `0007`. It adds the three calendar
// capture settings to `connections`, off on every earlier row, and creates the empty `calendar_sync_state`.
const THROUGH = '0007_calendar_events.sql'
const STEP_NAME = '0008_calendar_capture.sql'
// Empty while the file does not exist, so each case fails on what it asserts.
const step = () => {
  const path = join(MIGRATIONS_DIR, STEP_NAME)
  return existsSync(path) ? readFileSync(path, 'utf-8') : ''
}

const id = (n: number) => `0190b2c4-0000-7000-8000-${n.toString(16).padStart(12, '0')}`
const USER = id(0xb001)
const AT = '2026-10-22T09:00:00.000Z'
const LIVE = id(0x201)
const GONE = id(0x202)
const SETTINGS = ['capture_private_events', 'capture_internal_events', 'capture_events_without_contact'] as const

const SEED = `${readFileSync(new URL('./test/fixtures/upgrade-seed.sql', import.meta.url), 'utf-8')}
INSERT INTO users (id, created_at, updated_at, email, name, auth_provider, auth_subject, email_verified) VALUES ('${USER}', '${AT}', '${AT}', 'u@fixture.test', NULL, NULL, NULL, 1);
INSERT INTO connections (id, provider, identity_id, owner_id, account_id, status, granted_scopes, connected_at, created_by, created_at, updated_at, deleted_at) VALUES
  ('${LIVE}', 'google', '${id(0xe1)}', '${USER}', 'acct-1', 'active', '[]', '${AT}', '${USER}', '${AT}', '${AT}', NULL),
  ('${GONE}', 'google', '${id(0xe1)}', '${USER}', 'acct-2', 'reauth_required', '[]', '${AT}', '${USER}', '${AT}', '${AT}', '${AT}');
`

const rows = async <T = Record<string, unknown>>(d1: D1Like, sql: string) =>
  ((await d1.prepare(sql).all()).results ?? []) as T[]
const apply = async (d1: D1Like, text: string) => {
  const statements = splitStatements(text)
  if (statements.length > 0) await d1.batch(statements.map((s) => d1.prepare(s)))
}
const upgraded = <T>(read: (d1: D1Like) => Promise<T>): Promise<T> =>
  withLocalD1(
    ['DB'],
    async ({ bindings }) => {
      const d1 = bindings.DB!
      await buildMigrationPrefix(d1, MIGRATIONS_DIR, THROUGH)
      await apply(d1, SEED)
      await apply(d1, step())
      return read(d1)
    },
    { migrate: false },
  )
/** The refusal's message, or null when the statement is accepted. */
const refused = (d1: D1Like, sql: string) =>
  d1
    .prepare(sql)
    .run()
    .then(
      () => null,
      (err: Error) => err.message,
    )

const STATE_TIMESTAMPS = [
  'full_sync_at',
  'lease_until',
  'last_started_at',
  'last_success_at',
  'last_error_at',
  'created_at',
] as const
const stateRow = (connectionId: string, over: Record<string, string> = {}) => {
  const row: Record<string, string> = { connection_id: connectionId, created_by: USER, created_at: AT, ...over }
  const columns = Object.keys(row)
  return `INSERT INTO calendar_sync_state (${columns.join(', ')}) VALUES (${columns.map((c) => `'${row[c]}'`).join(', ')})`
}

describe('0008 over a populated database (D18)', () => {
  it('keeps every earlier row, adds the three settings off, and leaves no catalogue problem', async () => {
    const report = await proveUpgrade({
      through: THROUGH,
      seed: SEED,
      step: { name: STEP_NAME, sql: step() },
      touches: ['connections'],
      // `ADD COLUMN` rewrites no row of the tables that name a connection.
      allowEmpty: [
        'action_executions',
        'blocked_senders',
        'calendar_event_sources',
        'connection_capture_labels',
        'connection_purges',
        'connection_sync_cursors',
        'connection_sync_state',
        'connection_watches',
        'message_sources',
        'thread_sources',
      ],
      backfill: { connections: Object.fromEntries(SETTINGS.map((c) => [c, () => 0])) },
    })
    expect(report.compared).toMatchObject({ connections: 2 })
  })

  it('reads all three settings 0 on every existing connection, and on one an older Worker inserts afterwards', async () => {
    await upgraded(async (d1) => {
      await apply(
        d1,
        `INSERT INTO connections (id, provider, identity_id, owner_id, account_id, status, granted_scopes, connected_at, created_by, created_at, updated_at) VALUES ('${id(0x203)}', 'google', '${id(0xe1)}', '${USER}', 'acct-3', 'active', '[]', '${AT}', '${USER}', '${AT}', '${AT}');`,
      )
      const off = { capture_private_events: 0, capture_internal_events: 0, capture_events_without_contact: 0 }
      expect(await rows(d1, `SELECT ${SETTINGS.join(', ')} FROM connections ORDER BY id`)).toEqual([off, off, off])
    })
  })

  it.each(SETTINGS)('%s takes 0 or 1 and refuses 2 and NULL', async (column) => {
    await upgraded(async (d1) => {
      const set = (value: string) => refused(d1, `UPDATE connections SET ${column} = ${value} WHERE id = '${LIVE}'`)
      expect(await set('1')).toBeNull()
      expect(await set('0')).toBeNull()
      expect(await set('2')).toMatch(new RegExp(`connections_${column}`))
      expect(await set('NULL')).toMatch(/NOT NULL/)
    })
  })

  it('creates calendar_sync_state with exactly D13’s columns, STRICT and empty', async () => {
    await upgraded(async (d1) => {
      expect(
        (await rows<{ name: string }>(d1, 'PRAGMA table_info(calendar_sync_state)')).map((c) => c.name).sort(),
      ).toEqual(
        [
          'connection_id',
          'sync_token',
          'page_token',
          'full_sync_at',
          'settings_digest',
          'lease_until',
          'run_id',
          'last_started_at',
          'last_success_at',
          'last_error_code',
          'last_error_at',
          'created_by',
          'created_at',
        ].sort(),
      )
      const [table] = await rows<{ sql: string }>(
        d1,
        "SELECT sql FROM sqlite_master WHERE name = 'calendar_sync_state'",
      )
      expect(table!.sql).toMatch(/\) STRICT$/)
      expect(await rows(d1, 'SELECT * FROM calendar_sync_state')).toEqual([])
    })
  })

  it('holds one row per connection, and refuses an unknown connection_id', async () => {
    await upgraded(async (d1) => {
      expect(await refused(d1, stateRow(LIVE))).toBeNull()
      expect(await refused(d1, stateRow(LIVE))).toMatch(/UNIQUE|PRIMARY KEY/)
      expect(await refused(d1, stateRow(id(0x999)))).toMatch(/FOREIGN KEY/)
    })
  })

  it.each(STATE_TIMESTAMPS)('calendar_sync_state.%s refuses a timestamp that is not canonical UTC', async (column) => {
    await upgraded(async (d1) => {
      for (const bad of ['2026-12-11', '2026-12-11T10:00:00Z', '2026-12-11T10:00:00.000+02:00'])
        expect(await refused(d1, stateRow(GONE, { [column]: bad })), bad).toMatch(
          new RegExp(`calendar_sync_state_${column}_timestamp`),
        )
      expect(await refused(d1, stateRow(LIVE, { [column]: '2026-12-11T10:00:00.000Z' }))).toBeNull()
    })
  })
})

describe('the manifest', () => {
  it('names 0008 with the hash of the file', () => {
    const sha256 = createHash('sha256').update(step()).digest('hex')
    expect(MIGRATIONS.find((m) => m.name === STEP_NAME)).toEqual({ name: STEP_NAME, sha256 })
  })

  it('reads a database without 0008 as behind, and one with it as current', async () => {
    await withLocalD1(
      ['DB'],
      async ({ bindings }) => {
        const d1 = bindings.DB!
        const names = MIGRATIONS.map((m) => m.name)
        const expected = names.slice(0, names.indexOf(STEP_NAME) + 1)
        await buildMigrationPrefix(d1, MIGRATIONS_DIR, THROUGH)
        expect(expected).toContain(STEP_NAME)
        expect((await readMigrationState(d1, expected)).status).toBe('behind')
        await recordMigrations(d1, [STEP_NAME])
        expect((await readMigrationState(d1, expected)).status).toBe('current')
      },
      { migrate: false },
    )
  })
})
