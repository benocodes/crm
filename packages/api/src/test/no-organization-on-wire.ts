import { it, expect } from 'vitest'
import { z } from 'zod'
import { crudActions } from '../resources/define.js'
import { fullPath } from '../surfaces.js'
import { resourcePath } from '../resources/define.js'
import type { ContractCheck } from './contract.js'

// [[CORE796]] D6: no record, and no stored event snapshot, carries `organization_id`. The check runs over every registered resource of a contract
// suite (a resource added later is covered without editing it).
const KEY = 'organization_id'

/** Every path (key chain) at which `organization_id` occurs anywhere in a JSON value. */
export function organizationKeysIn(value: unknown, path = '$'): string[] {
  if (Array.isArray(value)) return value.flatMap((v, i) => organizationKeysIn(v, `${path}[${i}]`))
  if (value !== null && typeof value === 'object')
    return Object.entries(value).flatMap(([k, v]) => [
      ...(k === KEY ? [`${path}.${k}`] : []),
      ...organizationKeysIn(v, `${path}.${k}`),
    ])
  return []
}

export const noOrganizationOnWire: ContractCheck = (def, fixture, env) => {
  it(`${def.name}: a record on REST and in its events carries no organization_id; its output schemas have none`, async () => {
    const e = env()
    const { id } = await e.make(e.a, def, fixture)
    const one = await e.read(e.a, def, id)
    expect(organizationKeysIn(one), 'GET record').toEqual([])
    const ops = crudActions(def)
    if (ops.includes('list')) {
      const res = await e.call(e.a, 'user', 'full', 'GET', fullPath({ surface: def.surface, path: resourcePath(def) }))
      expect(organizationKeysIn(await res.json()), 'list response').toEqual([])
    }
    if (ops.includes('get')) {
      // The same record over MCP: `<name>.get` as the tool `<name>_get`, read from `structuredContent`.
      const res = await e.call(e.a, 'user', 'full', 'POST', '/mcp', {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: `${def.name}_get`, arguments: { id } },
      })
      const rpc = (await res.json()) as any
      expect(rpc.result?.isError, JSON.stringify(rpc)).not.toBe(true)
      expect(rpc.result.structuredContent, 'MCP structuredContent').toMatchObject({ id })
      expect(organizationKeysIn(rpc.result.structuredContent), 'MCP get').toEqual([])
    }
    for (const ev of await e.eventsOf(id)) {
      expect(organizationKeysIn(ev.before), `${ev.type} before`).toEqual([])
      expect(organizationKeysIn(ev.after), `${ev.type} after`).toEqual([])
    }
    expect(Object.keys(def.record.shape)).not.toContain(KEY)
    expect(JSON.stringify(z.toJSONSchema(def.record as z.ZodType, { unrepresentable: 'any' }))).not.toContain(KEY)
  })
}
