import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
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

// [[CORE980]] D10 ([[CORE135]] D22): `0007` over a populated database: contacts, identities, mail and a connection at `0006`. It creates the three calendar
// tables, empty, and changes no earlier row or table.
const THROUGH = '0006_job_back_off.sql'
const STEP_NAME = '0007_calendar_events.sql'
const step = () => readFileSync(join(MIGRATIONS_DIR, STEP_NAME), 'utf-8')

const id = (n: number) => `0190b2c4-0000-7000-8000-${n.toString(16).padStart(12, '0')}`
const USER = id(0xb001)
const AT = '2026-10-22T09:00:00.000Z'
const NEW_TABLES = ['calendar_event_attendees', 'calendar_event_sources', 'calendar_events'] as const

const SEED = `${readFileSync(new URL('./test/fixtures/upgrade-seed.sql', import.meta.url), 'utf-8')}
INSERT INTO users (id, created_at, updated_at, email, name, auth_provider, auth_subject, email_verified) VALUES ('${USER}', '${AT}', '${AT}', 'u@fixture.test', NULL, NULL, NULL, 1);
INSERT INTO connections (id, provider, identity_id, owner_id, account_id, status, granted_scopes, connected_at, created_by, created_at, updated_at) VALUES ('${id(0x201)}', 'google', '${id(0xe1)}', '${USER}', 'acct-1', 'active', '[]', '${AT}', '${USER}', '${AT}', '${AT}');
`

const rows = async <T = Record<string, unknown>>(d1: D1Like, sql: string) =>
  ((await d1.prepare(sql).all()).results ?? []) as T[]
const apply = (d1: D1Like, text: string) => d1.batch(splitStatements(text).map((s) => d1.prepare(s)))
const calendarTables = async (d1: D1Like) =>
  (
    await rows<{ name: string }>(
      d1,
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'calendar%' ORDER BY name",
    )
  ).map((r) => r.name)

describe('0007 over a populated database (D22)', () => {
  it('keeps every earlier row and table, and leaves no catalogue problem', async () => {
    const report = await proveUpgrade({
      through: THROUGH,
      seed: SEED,
      step: { name: STEP_NAME, sql: step() },
      touches: [],
    })
    expect(report.compared).toMatchObject({ contacts: 3, identities: 2, connections: 1 })
  })

  it('creates the three tables, STRICT and empty, with earlier rows in place', async () => {
    await withLocalD1(
      ['DB'],
      async ({ bindings }) => {
        const d1 = bindings.DB!
        await buildMigrationPrefix(d1, MIGRATIONS_DIR, THROUGH)
        await apply(d1, SEED)
        expect(await calendarTables(d1)).toEqual([])
        const before = await rows(d1, 'SELECT * FROM identities ORDER BY id')
        await apply(d1, step())
        expect(await calendarTables(d1)).toEqual([...NEW_TABLES])
        for (const t of NEW_TABLES) {
          expect(await rows(d1, `SELECT * FROM ${t}`), t).toEqual([])
          const [{ sql }] = (await rows<{ sql: string }>(d1, `SELECT sql FROM sqlite_master WHERE name = '${t}'`)) as [
            { sql: string },
          ]
          expect(sql, t).toMatch(/\) STRICT$/)
        }
        expect(await rows(d1, 'SELECT * FROM identities ORDER BY id')).toEqual(before)
        expect(await rows(d1, 'PRAGMA foreign_key_check')).toEqual([])
        expect(await rows(d1, 'PRAGMA quick_check')).toEqual([{ quick_check: 'ok' }])
      },
      { migrate: false },
    )
  })
})

describe('the manifest', () => {
  it('names 0007 with the hash of the file', () => {
    const sha256 = createHash('sha256').update(step()).digest('hex')
    expect(MIGRATIONS.find((m) => m.name === STEP_NAME)).toEqual({ name: STEP_NAME, sha256 })
  })

  it('reads a database without 0007 as behind, and one with it as current', async () => {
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
