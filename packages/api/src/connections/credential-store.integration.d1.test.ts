import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { uuidv7 } from '@vibase/storage'
import { openD1Engine, type Engine } from '../test/engines.js'
import type { NewCredential } from './credential-store.js'

// [[CORE758]] D12, D15 ([[CORE760]] groups 3 and 4): the test kit's port is the real one on a control database built from the control genesis, never a fake, and no write of it
// leaves a `control_audit` row or a CRM event.
let e: Engine
beforeAll(async () => {
  e = await openD1Engine()
})
afterAll(() => e.close())
beforeEach(() => e.reset())

const row = (connectionId: string, at = '2026-12-01T09:00:00.000Z'): NewCredential => ({
  id: uuidv7(),
  connectionId,
  sealed: 'sealed-text',
  keyVersion: 1,
  createdBy: e.userId,
  createdAt: at,
})
const inControl = async <T = Record<string, unknown>>(sql: string) =>
  ((await e.control!.prepare(sql).all()).results ?? []) as T[]

describe("the kit's credential store", () => {
  it('round-trips on the control database, under the organisation of the tenant; the CRM table stays empty', async () => {
    const connection = uuidv7()
    const made = row(connection)
    await e.credentials!.insert(made)
    expect(await e.credentials!.newest(connection)).toEqual({ id: made.id, sealed: 'sealed-text', keyVersion: 1 })
    expect(await inControl('select id, organization_id from connection_credentials')).toEqual([
      { id: made.id, organization_id: e.organizationId },
    ])
    expect(await e.rows('connection_credentials')).toEqual([])
    await e.credentials!.deleteAll(connection)
    expect(await e.credentials!.newest(connection)).toBeNull()
    expect(await inControl('select id from connection_credentials')).toEqual([])
  })

  it('is emptied and bound to the new organisation by reset', async () => {
    const connection = uuidv7()
    await e.credentials!.insert(row(connection))
    const first = e.organizationId
    await e.reset()
    expect(await inControl('select id from connection_credentials')).toEqual([])
    await e.credentials!.insert(row(connection))
    expect(e.organizationId).not.toBe(first)
    expect(await inControl('select organization_id from connection_credentials')).toEqual([
      { organization_id: e.organizationId },
    ])
  })
})

describe('no audit row and no event (D12)', () => {
  const auditRows = () => inControl('select * from control_audit order by id')
  const WRITES = ['insert', 'rotate', 'deleteOthers', 'deleteById', 'deleteAll'] as const

  it.each(WRITES)(
    '%s changes the credentials and leaves control_audit and the CRM events as they were',
    async (write) => {
      const connection = uuidv7()
      const first = row(connection)
      const second = row(connection, '2026-12-01T09:00:01.000Z')
      await e.credentials!.insert(first)
      await e.credentials!.insert(second)
      // One CRM event to count against, so "unchanged" is not just "empty".
      await e.insertTask({ id: uuidv7(), title: 'seed' })
      await e
        .d1!.prepare(
          'insert into events (id, organization_id, type, resource_type, resource_id, actor_id, actor_kind, occurred_at) select ?, organization_id, ?, ?, id, created_by, ?, created_at from tasks',
        )
        .bind(uuidv7(), 'task.created', 'task', 'user')
        .run()
      const audit = await auditRows()
      const events = await e.events()
      expect(events).toHaveLength(1)
      const was = await inControl('select id from connection_credentials order by id')

      const s = e.credentials!
      const call: Record<(typeof WRITES)[number], () => Promise<void>> = {
        insert: () => s.insert(row(connection, '2026-12-01T09:00:02.000Z')),
        rotate: () => s.rotate(row(connection, '2026-12-01T09:00:02.000Z')),
        deleteOthers: () => s.deleteOthers(connection, second.id),
        deleteById: () => s.deleteById(first.id),
        deleteAll: () => s.deleteAll(connection),
      }
      await call[write]()

      expect(await inControl('select id from connection_credentials order by id')).not.toEqual(was)
      expect(await auditRows()).toEqual(audit)
      expect(await e.events()).toEqual(events)
    },
  )
})
