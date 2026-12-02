import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { openD1Engine, type Engine } from '../test/engines.js'
import { CATALOG } from './catalog.js'

// [[CORE817]] D25: the catalogue's `agents.scopes` text shows the query that finds the agents holding a scope; it must run.
let e: Engine
beforeAll(async () => {
  e = await openD1Engine()
})
afterAll(async () => {
  await e.close()
})
beforeEach(async () => {
  await e.reset()
})

const text = (c: unknown) => (typeof c === 'string' ? c : ((c as { description?: string })?.description ?? ''))

describe('the agents.scopes catalogue query', () => {
  it('prints the json_each query, and it returns exactly the agents holding deals:write', async () => {
    const description = text(CATALOG.tables.agents!.columns.scopes)
    const query = "SELECT a.id FROM agents a, json_each(a.scopes) s WHERE s.value = 'deals:write'"
    expect(description).toContain(query)
    await e.update('agents', e.agentId, { scopes: ['tasks:read', 'deals:write'] })
    const second = await e.insert('principals', { kind: 'agent' })
    await e.insert('agents', { id: second.id, name: 'reader', scopes: ['deals:read'] })
    const run = async () =>
      ((await e.d1!.prepare(query).all()).results as Array<{ id: string }>).map((r) => r.id).sort()
    expect(await run()).toEqual([e.agentId])
    await e.update('agents', second.id as string, { scopes: ['deals:write'] })
    expect(await run()).toEqual([e.agentId, second.id as string].sort())
  })
})
