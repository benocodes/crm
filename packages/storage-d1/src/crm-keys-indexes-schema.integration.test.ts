import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { D1Like } from './binding.js'
import { openLocalD1, type LocalD1 } from './test/index.js'
import { seedDeployment, seedPrincipal } from './test/seed.js'

// [[CORE798]] (CORE796 cycle 1b, D2/D3/D7): no key and no index of the CRM genesis names `organization_id` ([[CORE799]] then dropped the column itself); a key onto a table is a plain key; the `(organization_id, id)` uniques are gone.
const uid = (n: number) => `0190b2c4-0000-7000-8000-${String(n).padStart(12, '0')}`
const ORG = uid(1)
const USER = uid(2)
const AT = '2026-12-02T09:00:00.000Z'

let local: LocalD1
let d1: D1Like
beforeAll(async () => {
  local = await openLocalD1(['KEYS'])
  d1 = local.bindings.KEYS!
})
afterAll(() => local.dispose())

const all = async <T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T[]> =>
  (
    await d1
      .prepare(sql)
      .bind(...params)
      .all()
  ).results as T[]
const tables = async () =>
  (
    await all<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name <> 'd1_migrations'",
    )
  ).map((r) => r.name)
const run = (sqlText: string, ...binds: unknown[]) =>
  d1.batch([d1.prepare(sqlText).bind(...binds)]).then(
    () => null,
    (e: Error) => e.message,
  )
const insert = (table: string, row: Record<string, unknown>) =>
  run(
    `INSERT INTO ${table} (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row)
      .map(() => '?')
      .join(', ')})`,
    ...Object.values(row),
  )
const must = async (table: string, row: Record<string, unknown>) => expect(await insert(table, row), table).toBeNull()

describe('the live catalogue: keys and indexes (D2, D3)', () => {
  it("no index names organization_id, but the deployment marker's own unique", async () => {
    const found: string[] = []
    for (const t of await tables())
      for (const ix of await all<{ name: string; origin: string }>(`PRAGMA index_list("${t}")`)) {
        const cols = (await all<{ name: string }>(`PRAGMA index_info("${ix.name}")`)).map((c) => c.name)
        if (cols.includes('organization_id')) found.push(`${t}.${ix.name}`)
      }
    expect(found).toEqual(['deployment.sqlite_autoindex_deployment_1'])
  })

  it('the one key onto organizations or the marker is organizations.id -> deployment (organization_id) ([[CORE799]] D1, D4)', async () => {
    const found: string[] = []
    for (const t of await tables()) {
      const groups = new Map<number, { from: string; table: string; to: string }[]>()
      for (const f of await all<{ id: number; from: string; table: string; to: string }>(
        `PRAGMA foreign_key_list("${t}")`,
      ))
        groups.set(f.id, [...(groups.get(f.id) ?? []), f])
      for (const g of groups.values()) {
        const names = g.some((f) => f.from === 'organization_id' || f.to === 'organization_id')
        const onto = g[0]!.table === 'organizations' || g[0]!.table === 'deployment'
        if (!names && !onto) continue
        const marker =
          t === 'organizations' &&
          g.length === 1 &&
          g[0]!.from === 'id' &&
          g[0]!.table === 'deployment' &&
          g[0]!.to === 'organization_id'
        if (!marker) found.push(`${t}: ${g.map((f) => `${f.from}->${f.table}.${f.to}`).join(',')}`)
      }
    }
    expect(found).toEqual([])
  })

  it('no CRM table but deployment has an organization_id column, and no index name says organization (CORE799 799.4)', async () => {
    const withColumn: string[] = []
    for (const t of await tables())
      if ((await all<{ name: string }>(`PRAGMA table_info("${t}")`)).some((c) => c.name === 'organization_id'))
        withColumn.push(t)
    expect(withColumn).toEqual(['deployment'])
    const names = (await all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index'")).map(
      (r) => r.name,
    )
    expect(names.filter((n) => !n.startsWith('sqlite_autoindex_') && /organization/.test(n))).toEqual([])
  })

  it('the (organization_id, id) uniques are gone and the renamed indexes carry their short names', async () => {
    const names = (await all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index'")).map(
      (r) => r.name,
    )
    expect(names.filter((n) => /_organization_id_id$/.test(n))).toEqual([])
    for (const n of [
      'idx_contacts_company_id',
      'idx_contacts_owner_id',
      'idx_companies_owner_id',
      'idx_deals_pipeline_id',
      'idx_deals_stage_id',
      'idx_deals_owner_id',
      'idx_deals_company_id',
      'idx_memberships_live_unique',
      'idx_associations_live_unique',
      'idx_messages_external_id_unique',
      'idx_action_requests_status', // 799.2: the five idx_action_*_organization_* names lost the word
    ])
      expect(names, n).toContain(n)
    expect(names).not.toContain('idx_memberships_user_id')
    expect(names).not.toContain('idx_contacts_organization_id_company_id')
  })

  it("the keys are plain; interactions_message_fk and messages' unique are the (id, thread_id) pair", async () => {
    const fk = async (t: string, name: string) =>
      (await all<{ from: string; table: string; to: string }>(`PRAGMA foreign_key_list("${t}")`))
        .filter((f) => f.from === name)
        .map((f) => `${f.table}.${f.to}`)
    expect(await fk('contacts', 'company_id')).toEqual(['companies.id'])
    expect(await fk('contacts', 'merged_into_id')).toEqual(['contacts.id'])
    expect(await fk('action_requests', 'superseded_by_id')).toEqual(['action_requests.id'])
    expect(await fk('interactions', 'message_id')).toEqual(['messages.id'])
    expect(await fk('interactions', 'thread_id')).toEqual(['messages.thread_id', 'threads.id'])
    const unique = await all<{ name: string; origin: string }>('PRAGMA index_list(messages)')
    const pairs = []
    for (const ix of unique.filter((i) => i.origin === 'u'))
      pairs.push((await all<{ name: string }>(`PRAGMA index_info("${ix.name}")`)).map((c) => c.name).join(','))
    expect(pairs).toContain('id,thread_id')
  })
})

describe('refusals still hold on the plain keys', () => {
  const base = { created_by: USER, created_at: AT }
  const T1 = uid(10)
  const T2 = uid(11)
  const M1 = uid(12)
  const M2 = uid(13)
  const message = (id: string, thread: string, ext: string) => ({
    id,
    ...base,
    thread_id: thread,
    channel: 'email',
    kind: 'message',
    external_id: ext,
    author: '{}',
    occurred_at: AT,
    preview: '',
    content_key: 'c',
    version: 1,
  })
  const interaction = (id: string, thread: string, messageId: string) => ({
    id,
    ...base,
    kind: 'message',
    channel: 'email',
    direction: 'inbound',
    occurred_at: AT,
    thread_id: thread,
    message_id: messageId,
  })
  beforeAll(async () => {
    await seedDeployment(d1, { organizationId: ORG })
    await seedPrincipal(d1, { id: USER, kind: 'user' })
    await must('threads', { id: T1, ...base, channel: 'email' })
    await must('threads', { id: T2, ...base, channel: 'email' })
    await must('messages', message(M1, T1, 'm1'))
    await must('messages', message(M2, T2, 'm2'))
  })

  it('a dangling reference is refused on a plain key', async () => {
    expect(await insert('contacts', { id: uid(20), ...base, updated_at: AT, company_id: uid(999) })).toMatch(
      /FOREIGN KEY constraint failed/,
    )
  })

  it('an interaction on a message from another thread is refused by interactions_message_fk; its own thread is accepted', async () => {
    expect(await insert('interactions', interaction(uid(30), T2, M1))).toMatch(/FOREIGN KEY constraint failed/)
    await must('interactions', interaction(uid(31), T1, M1))
  })
})

describe('one live membership per user (D7)', () => {
  const membership = (n: number, userId: string) => ({
    id: uid(n),
    created_by: USER,
    created_at: AT,
    updated_at: AT,
    user_id: userId,
    role: 'member',
  })
  const count = async () => (await all<{ n: number }>('SELECT count(*) AS n FROM memberships'))[0]!.n
  const OTHER = uid(41)

  it('with no membership rows an insert succeeds, a second live one is refused, and a new one follows a soft delete', async () => {
    await seedPrincipal(d1, { id: OTHER, kind: 'user' })
    expect(await count()).toBe(0)
    await must('memberships', membership(50, OTHER))
    expect(await insert('memberships', membership(51, OTHER))).toMatch(/UNIQUE/i)
    await d1.prepare('UPDATE memberships SET deleted_at = ? WHERE id = ?').bind(AT, uid(50)).run()
    await must('memberships', membership(52, OTHER))
  })

  it('the live-membership read plans on idx_memberships_live_unique', async () => {
    const plan = (
      await all<{ detail: string }>(
        'EXPLAIN QUERY PLAN SELECT id FROM memberships WHERE user_id = ? AND deleted_at IS NULL',
        OTHER,
      )
    )
      .map((r) => r.detail)
      .join(' | ')
    expect(plan).toContain('idx_memberships_live_unique')
  })
})
