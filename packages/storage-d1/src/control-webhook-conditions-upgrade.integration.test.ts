import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { D1Like } from './binding.js'
import {
  createWebhookSubscription,
  getWebhookSubscription,
  openControlDb,
  updateWebhookSubscription,
} from './control-store.js'
import { CONTROL_MIGRATIONS } from './control-migrations-manifest.js'
import { readMigrationState } from './migration-state.js'
import {
  CONTROL_MIGRATIONS_DIR,
  buildMigrationPrefix,
  proveUpgrade,
  recordMigrations,
  splitStatements,
  withLocalD1,
} from './test/index.js'

// [[API1032]] D7: control migration `0002` over a control database populated at genesis. It adds `webhook_subscriptions.conditions` (NULL on every row) with a
// `json_valid` CHECK. The seed is raw SQL at genesis, never the new store code: the rows exist before the column does.
const THROUGH = '0001_genesis.sql'
const STEP_NAME = '0002_webhook_conditions.sql'
const step = () => readFileSync(join(CONTROL_MIGRATIONS_DIR, STEP_NAME), 'utf-8')

const id = (n: number) => `0190b2c4-0000-7000-8000-${n.toString(16).padStart(12, '0')}`
const AT = '2026-12-01T09:00:00.000Z'
const SUBS = [id(0x51), id(0x52)]
const AGENT = id(0xa1)
const USER = id(0xb1)

const SEED = `
INSERT INTO webhook_subscriptions (id, agent_id, url, event_types, status, created_by, created_at, updated_at, deleted_at) VALUES
  ('${SUBS[0]}', '${AGENT}', 'https://example.com/a', '["interaction.created"]', 'active', '${USER}', '${AT}', '${AT}', NULL),
  ('${SUBS[1]}', '${AGENT}', 'https://example.com/b', '["deal.updated","task.created"]', 'paused', '${USER}', '${AT}', '${AT}', '${AT}');
INSERT INTO webhook_secrets (id, subscription_id, sealed, key_version, created_by, created_at) VALUES
  ('${id(0x61)}', '${SUBS[0]}', 'sealed-1', 1, '${USER}', '${AT}');
INSERT INTO webhook_dispatch_state (subscription_id, cursor_event_id, last_dispatched_at, last_success_at, created_by, created_at) VALUES
  ('${SUBS[0]}', '${id(0x71)}', NULL, NULL, '${USER}', '${AT}');
INSERT INTO webhook_deliveries (id, subscription_id, event_id, event_type, status, attempts, next_attempt_at, created_by, created_at) VALUES
  ('${id(0x81)}', '${SUBS[0]}', '${id(0x72)}', 'interaction.created', 'pending', 0, '${AT}', '${USER}', '${AT}');
`

const options = (sql: string) => ({
  database: 'control' as const,
  through: THROUGH,
  seed: SEED,
  step: { name: STEP_NAME, sql },
  touches: ['webhook_subscriptions'],
  backfill: { webhook_subscriptions: { conditions: () => null } },
})

const rows = async <T = Record<string, unknown>>(d1: D1Like, sql: string) =>
  ((await d1.prepare(sql).all()).results ?? []) as T[]

const upgraded = async <T>(read: (d1: D1Like) => Promise<T>): Promise<T> =>
  withLocalD1(
    ['DB'],
    async ({ bindings }) => {
      const d1 = bindings.DB!
      await buildMigrationPrefix(d1, CONTROL_MIGRATIONS_DIR, THROUGH)
      await d1.batch(splitStatements(SEED).map((s) => d1.prepare(s)))
      await d1.batch(splitStatements(step()).map((s) => d1.prepare(s)))
      return read(d1)
    },
    { migrate: false },
  )

describe('control 0002 over a populated control database (D7)', () => {
  it('keeps every subscription, secret, state and delivery, and every earlier subscription reads as no conditions', async () => {
    const report = await proveUpgrade(options(step()))
    expect(report.compared).toMatchObject({ webhook_subscriptions: 2, webhook_deliveries: 1 })
  })

  it('an upgraded row reads through the control store with no conditions, and the store round-trips new ones', async () => {
    await upgraded(async (d1) => {
      const c = openControlDb(d1)
      expect(await getWebhookSubscription(c, { id: SUBS[0]! })).toMatchObject({ id: SUBS[0], conditions: null })
      const made = {
        id: id(0x53),
        secretId: id(0x62),
        auditId: id(0x91),
        actorId: USER,
        agentId: AGENT,
        url: 'https://example.com/c',
        eventTypes: ['interaction.created'],
        sealed: 's',
        keyVersion: 1,
        cursorEventId: id(0x73),
        maxLivePerAgent: 10,
        now: AT,
      }
      const conditions = { where: { direction: 'inbound' }, becomes: { stage_id: ['in.(a,b)', 'not.eq.c'] } }
      expect(await createWebhookSubscription(c, { ...made, conditions })).toBe('created')
      expect(await getWebhookSubscription(c, { id: made.id })).toMatchObject({ conditions })
      expect((await rows(d1, `select conditions from webhook_subscriptions where id = '${made.id}'`))[0]).toEqual({
        conditions: JSON.stringify(conditions),
      })
      // an update sets and clears it
      const later = '2026-12-01T10:00:00.000Z'
      expect(
        await updateWebhookSubscription(c, {
          id: made.id,
          auditId: id(0x92),
          actorId: USER,
          now: later,
          expectedUpdatedAt: AT,
          conditions: { where: { direction: 'outbound' } },
        }),
      ).toBe('updated')
      expect((await getWebhookSubscription(c, { id: made.id }))!.conditions).toEqual({
        where: { direction: 'outbound' },
      })
      expect(
        await updateWebhookSubscription(c, {
          id: made.id,
          auditId: id(0x93),
          actorId: USER,
          now: '2026-12-01T11:00:00.000Z',
          expectedUpdatedAt: later,
          conditions: null,
        }),
      ).toBe('updated')
      expect((await getWebhookSubscription(c, { id: made.id }))!.conditions).toBeNull()
      expect((await rows(d1, `select conditions from webhook_subscriptions where id = '${made.id}'`))[0]).toEqual({
        conditions: null,
      })
    })
  })

  it('the CHECK refuses text that is not JSON and accepts NULL and JSON', async () => {
    await upgraded(async (d1) => {
      const set = (v: string | null) =>
        d1
          .prepare('UPDATE webhook_subscriptions SET conditions = ? WHERE id = ?')
          .bind(v, SUBS[0])
          .run()
          .then(
            () => null,
            (err: Error) => err.message,
          )
      expect(await set('{not json')).toMatch(/webhook_subscriptions_conditions/)
      expect(await set('{"where":{"a":"b"}}')).toBeNull()
      expect(await set(null)).toBeNull()
      expect(await rows(d1, 'PRAGMA foreign_key_check')).toEqual([])
      expect(await rows(d1, 'PRAGMA quick_check')).toEqual([{ quick_check: 'ok' }])
    })
  })
})

describe('the control manifest (D7)', () => {
  it('lists 0002 after genesis, and reads a control database without it as behind and with it as current', async () => {
    const names = CONTROL_MIGRATIONS.map((m) => m.name)
    expect(names).toEqual([THROUGH, STEP_NAME])
    await withLocalD1(
      ['DB'],
      async ({ bindings }) => {
        const d1 = bindings.DB!
        await buildMigrationPrefix(d1, CONTROL_MIGRATIONS_DIR, THROUGH)
        expect((await readMigrationState(d1, names)).status).toBe('behind')
        await recordMigrations(d1, [STEP_NAME])
        expect((await readMigrationState(d1, names)).status).toBe('current')
      },
      { migrate: false },
    )
  })
})
