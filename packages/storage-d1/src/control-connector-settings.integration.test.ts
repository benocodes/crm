import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { D1Like } from './binding.js'
import {
  applyConnectorSettings,
  deleteConnectorSettings,
  openControlDb,
  readConnectorSettings,
  type ConnectorSettingsChange,
  type ControlDb,
} from './control-store.js'
import { clearD1, openLocalD1, type LocalD1 } from './test/index.js'

// [[CHN737]] D1, D11 ([[CHN747]] group 2, P1): the control store's connector methods. The store keeps rows as given (it never sees a key); each change is ONE batch with its `control_audit` row.
const ORG = '0190b2c4-0000-7000-8000-000000000001'
const OWNER = '0190b2c4-0000-7000-8000-000000000002'
const OTHER_OWNER = '0190b2c4-0000-7000-8000-000000000003'
const T0 = '2026-12-01T09:00:00.000Z'
const T1 = '2026-12-01T10:00:00.000Z'
// Marked texts, so a value that reaches the audit log is found wherever it is.
const PLAIN_VALUE = 'PLAIN_VALUE_CANARY.apps.googleusercontent.com'
const SEALED_TEXT = 'SEALED_TEXT_CANARY'

let local: LocalD1
let d1: D1Like
let control: ControlDb
beforeAll(async () => {
  local = await openLocalD1(['CONTROL'], { control: ['CONTROL'] })
  d1 = local.bindings.CONTROL!
  control = openControlDb(d1)
})
afterAll(() => local.dispose())
beforeEach(async () => {
  await clearD1(d1)
})

let n = 100
const auditId = () => `0190b2c4-0000-7000-8000-${String(n++).padStart(12, '0')}`
const change = (over: Partial<ConnectorSettingsChange> = {}): ConnectorSettingsChange => ({
  connector: 'gmail',
  organizationId: ORG,
  actorId: OWNER,
  auditId: auditId(),
  now: T0,
  set: [
    { name: 'client_id', value: PLAIN_VALUE, secret: false, keyVersion: null },
    { name: 'client_secret', value: SEALED_TEXT, secret: true, keyVersion: 2 },
  ],
  clear: [],
  ...over,
})
const stored = async () =>
  (await d1.prepare('select * from connector_settings order by connector, name').all()).results as Array<
    Record<string, unknown>
  >
const audit = async () =>
  ((await d1.prepare('select * from control_audit order by id').all()).results as Array<Record<string, string>>).map(
    (r) => ({ ...r, id: r.id!, detail: JSON.parse(r.detail!) as Record<string, string[]> }),
  )

describe('apply', () => {
  it('on an empty table: the rows as given, and one audit row naming settings', async () => {
    const c = change()
    await applyConnectorSettings(control, c)
    expect(await stored()).toEqual([
      {
        connector: 'gmail',
        name: 'client_id',
        value: PLAIN_VALUE,
        secret: 0,
        key_version: null,
        organization_id: ORG,
        updated_at: T0,
        updated_by: OWNER,
      },
      {
        connector: 'gmail',
        name: 'client_secret',
        value: SEALED_TEXT,
        secret: 1,
        key_version: 2,
        organization_id: ORG,
        updated_at: T0,
        updated_by: OWNER,
      },
    ])
    expect(await audit()).toEqual([
      {
        id: c.auditId,
        at: T0,
        actor_id: OWNER,
        action: 'connector_settings.updated',
        target_type: 'connector',
        target_id: 'gmail',
        detail: { set: ['client_id'], cleared: [], secrets_replaced: ['client_secret'] },
      },
    ])
  })

  it('a second write of a name updates it in place: no second row, no UNIQUE error, key_version and attribution moved', async () => {
    await applyConnectorSettings(control, change())
    await applyConnectorSettings(
      control,
      change({
        actorId: OTHER_OWNER,
        now: T1,
        set: [{ name: 'client_secret', value: 'second', secret: true, keyVersion: 3 }],
      }),
    )
    const rows = await stored()
    expect(rows.map((r) => r.name)).toEqual(['client_id', 'client_secret'])
    expect(rows[1]).toMatchObject({
      value: 'second',
      secret: 1,
      key_version: 3,
      updated_at: T1,
      updated_by: OTHER_OWNER,
    })
    expect(rows[0]).toMatchObject({ value: PLAIN_VALUE, updated_at: T0, updated_by: OWNER })
  })

  it('cleared names are deleted, only for this connector, and named in the audit row', async () => {
    await applyConnectorSettings(
      control,
      change({ set: [{ name: 'topic_name', value: 'projects/p/topics/t', secret: false, keyVersion: null }] }),
    )
    await applyConnectorSettings(
      control,
      change({ connector: 'outlook', set: [{ name: 'topic_name', value: 'x', secret: false, keyVersion: null }] }),
    )
    const c = change({ now: T1, set: [], clear: ['topic_name', 'push_subscription'] })
    await applyConnectorSettings(control, c)
    expect((await stored()).map((r) => [r.connector, r.name])).toEqual([['outlook', 'topic_name']])
    expect((await audit()).at(-1)).toMatchObject({
      id: c.auditId,
      detail: { set: [], cleared: ['topic_name', 'push_subscription'], secrets_replaced: [] },
    })
  })

  it('writes exactly one audit row per change, whose detail holds names and never a value or sealed text', async () => {
    await applyConnectorSettings(control, change())
    await applyConnectorSettings(control, change({ now: T1 }))
    const rows = await audit()
    expect(rows).toHaveLength(2)
    const text = JSON.stringify(rows)
    expect(text).not.toContain('CANARY')
    expect(text).not.toContain('googleusercontent')
  })

  it('is one batch: an audit row that cannot be written leaves the settings unchanged', async () => {
    const first = change()
    await applyConnectorSettings(control, first)
    await expect(
      applyConnectorSettings(
        control,
        change({
          auditId: first.auditId,
          now: T1,
          set: [{ name: 'client_id', value: 'new', secret: false, keyVersion: null }],
        }),
      ),
    ).rejects.toThrow(/UNIQUE|constraint/i)
    expect((await stored())[0]).toMatchObject({ value: PLAIN_VALUE, updated_at: T0 })
  })

  it('is one batch: a row the table refuses leaves no audit row', async () => {
    await expect(
      applyConnectorSettings(
        control,
        change({ set: [{ name: 'client_id', value: '', secret: false, keyVersion: null }] }),
      ),
    ).rejects.toThrow(/CHECK/i)
    expect(await audit()).toEqual([])
  })
})

describe('read', () => {
  it('answers one connector’s rows as stored, secrecy and key_version included', async () => {
    await applyConnectorSettings(control, change())
    await applyConnectorSettings(
      control,
      change({ connector: 'outlook', set: [{ name: 'client_id', value: 'o', secret: false, keyVersion: null }] }),
    )
    expect(await readConnectorSettings(control, 'gmail')).toEqual([
      { name: 'client_id', value: PLAIN_VALUE, secret: false, keyVersion: null, updatedAt: T0, updatedBy: OWNER },
      { name: 'client_secret', value: SEALED_TEXT, secret: true, keyVersion: 2, updatedAt: T0, updatedBy: OWNER },
    ])
    expect(await readConnectorSettings(control, 'zernio')).toEqual([])
  })
})

describe('delete', () => {
  it('removes only that connector’s rows and writes its audit row naming them', async () => {
    await applyConnectorSettings(control, change())
    await applyConnectorSettings(
      control,
      change({ connector: 'outlook', set: [{ name: 'client_id', value: 'o', secret: false, keyVersion: null }] }),
    )
    const id = auditId()
    await deleteConnectorSettings(control, { connector: 'gmail', actorId: OTHER_OWNER, auditId: id, now: T1 })
    expect((await stored()).map((r) => r.connector)).toEqual(['outlook'])
    const rows = await audit()
    expect(rows).toHaveLength(3)
    expect(rows.find((r) => r.id === id)).toEqual({
      id,
      at: T1,
      actor_id: OTHER_OWNER,
      action: 'connector_settings.deleted',
      target_type: 'connector',
      target_id: 'gmail',
      detail: { set: [], cleared: ['client_id', 'client_secret'], secrets_replaced: [] },
    })
    expect(JSON.stringify(rows)).not.toContain('CANARY')
  })

  it('with no rows: nothing to remove, and the audit row is still written', async () => {
    await deleteConnectorSettings(control, { connector: 'gmail', actorId: OWNER, auditId: auditId(), now: T0 })
    expect(await stored()).toEqual([])
    expect(await audit()).toMatchObject([
      { action: 'connector_settings.deleted', detail: { set: [], cleared: [], secrets_replaced: [] } },
    ])
  })
})
