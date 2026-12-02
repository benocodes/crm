import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { compileOperation, type PreparedOperation } from '@vibase/storage'
import type { TenantOperation } from '../registry.js'
import { createVibaseRegistry } from '../operations.js'
import { ScopeSet } from '../scopes.js'
import { openD1Engine, type Engine } from '../test/engines.js'

// CORE813 D18 (813.2): the real D1 plan of `tasks.list` for "my open tasks by due date" and "open tasks by due date" searches the new indexes, in both orders.
let e: Engine
let planOf: (query: Record<string, string>) => Promise<string>
beforeAll(async () => {
  e = await openD1Engine()
  const registry = createVibaseRegistry()
  const env = e.env({ scopes: ScopeSet.parse(registry.declaredScopes()) })
  planOf = async (query) => {
    const op = registry.get('tasks.list') as TenantOperation
    const read = compileOperation(
      (await op.prepare(env, { query, params: {}, body: undefined })) as PreparedOperation<unknown>,
      'd1',
    ).reads[0]!
    const rows = (
      await e
        .d1!.prepare(`EXPLAIN QUERY PLAN ${read.sql}`)
        .bind(...read.parameters)
        .all()
    ).results as Array<{ detail: string }>
    return rows.map((r) => r.detail).join(' ; ')
  }
})
afterAll(async () => {
  await e?.close()
})

const ME = '0190b2c4-0000-7000-8000-00000000b001'
describe.each(['asc', 'desc'])('tasks.list sorted by due_at, order %s', (order) => {
  it('assignee_id eq and status eq search idx_tasks_assignee_id_status_due_at', async () => {
    const plan = await planOf({ assignee_id: `eq.${ME}`, status: 'eq.open', sort: 'due_at', order })
    console.info(`PLAN assignee+status ${order}: ${plan}`)
    expect(plan).toContain('USING INDEX idx_tasks_assignee_id_status_due_at')
    expect(plan).not.toContain('USE TEMP B-TREE FOR ORDER BY')
  })
  it('status eq searches idx_tasks_status_due_at', async () => {
    const plan = await planOf({ status: 'eq.open', sort: 'due_at', order })
    console.info(`PLAN status ${order}: ${plan}`)
    expect(plan).toContain('USING INDEX idx_tasks_status_due_at')
    expect(plan).not.toContain('USE TEMP B-TREE FOR ORDER BY')
  })
})
