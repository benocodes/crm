import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { compileOperation, type PreparedOperation } from '@vibase/storage'
import { ScopeSet } from '../scopes.js'
import { createVibaseRegistry } from '../operations.js'
import type { TenantOperation } from '../registry.js'
import { openD1Engine, type Engine } from '../test/engines.js'
import { readStableFeed } from './feed.js'

// [[CORE773]] D12: a feed read narrowed by type reads `idx_events_type_seq` instead of walking the whole log in `seq` order. The plan is SQLite's,
// for the statement the feed compiles: nothing here restates the query.
const registry = createVibaseRegistry()
let e: Engine
beforeAll(async () => {
  e = await openD1Engine()
})
afterAll(async () => {
  await e.close()
})

const planOf = async (prepared: PreparedOperation<unknown>) => {
  const read = compileOperation(prepared, 'd1').reads[0]!
  const rows = (
    await e
      .d1!.prepare(`EXPLAIN QUERY PLAN ${read.sql}`)
      .bind(...read.parameters)
      .all()
  ).results as Array<{ detail: string }>
  return rows.map((r) => r.detail)
}
const AFTER = '0190b2c4-0000-7000-8000-00000000c001'
const READABLE = ['task', 'contact', 'deal']

describe('D12: a type filter reads idx_events_type_seq', () => {
  it.each([
    ['one type', { types: ['deal.stage_changed'], after: null }],
    ['one type after a cursor', { types: ['deal.stage_changed'], after: AFTER }],
    ['several types (type in (...))', { types: ['deal.stage_changed', 'deal.created'], after: null }],
    ['several types after a cursor', { types: ['deal.stage_changed', 'deal.created'], after: AFTER }],
  ])('the feed read: %s', async (_name, filter) => {
    const plan = await planOf(readStableFeed({ readable: READABLE, limit: 50, ...filter }))
    expect(plan.join('\n')).toMatch(/SEARCH events USING INDEX idx_events_type_seq \(type=\?/)
  })

  it('events.list?type= reads it too', async () => {
    const op = registry.get('events.list') as TenantOperation
    const env = e.env({ scopes: ScopeSet.parse(registry.declaredScopes()) })
    const prepared = await op.prepare(env as never, {
      query: { type: 'deal.stage_changed' },
      params: {},
      body: undefined,
    })
    expect((await planOf(prepared as PreparedOperation<unknown>)).join('\n')).toMatch(
      /SEARCH events USING INDEX idx_events_type_seq \(type=\?/,
    )
  })
})
