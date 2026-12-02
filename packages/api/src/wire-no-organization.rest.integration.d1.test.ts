import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createVibaseRegistry } from './operations.js'
import { createApp } from './rest/app.js'
import { openD1Engine, type Engine } from './test/engines.js'
import { projectsDefinition } from './test/custom-objects.js'
import { fakeUserAuthenticator, mintTestUserToken } from './test/user-auth.js'

// [[CORE796]] D6, obligation 1: a walk over the real registry (every resource `createVibaseRegistry` registers, with a declared custom object), so a resource added later is covered
// without editing it. For each resource's operations, the OpenAPI response schemas the app serves and the MCP `tools/list` output schemas name no `organization_id`.
const registry = createVibaseRegistry({ definitions: [projectsDefinition()] })
let e: Engine
let app: ReturnType<typeof createApp>
beforeAll(async () => {
  e = await openD1Engine()
  app = createApp({ registry, storage: () => e.binding, userAuthenticator: fakeUserAuthenticator() })
})
afterAll(async () => {
  await e.close()
})

/** Every `organization_id` reachable in a JSON value, `$ref`s into `components.schemas` followed once each. */
const mentions = (v: unknown, components: Record<string, unknown>, seen = new Set<string>()): string[] => {
  if (Array.isArray(v)) return v.flatMap((x) => mentions(x, components, seen))
  if (v === null || typeof v !== 'object')
    return typeof v === 'string' && v === 'organization_id' ? ['required entry'] : []
  const o = v as Record<string, unknown>
  const found: string[] = []
  if (typeof o.$ref === 'string') {
    const name = o.$ref.split('/').pop()!
    if (!seen.has(name)) {
      seen.add(name)
      found.push(...mentions(components[name], components, seen))
    }
  }
  for (const [k, x] of Object.entries(o)) {
    if (k === 'organization_id') found.push('property')
    if (k !== '$ref') found.push(...mentions(x, components, seen))
  }
  return found
}

const rpc = async (method: string, params: unknown = {}) => {
  const token = mintTestUserToken({
    userId: e.userId,
    organizationId: e.organizationId,
    scopes: registry.declaredScopes(),
    kind: 'user',
  })
  const res = await app.request('/mcp', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
  return (await res.json()) as any
}

describe('no resource answers organization_id: the served OpenAPI documents and MCP tools/list', () => {
  it('walks every registered resource, custom object included', () => {
    const names = registry.resources().map((d) => d.name)
    expect(names).toContain('projects__c')
    expect(names).toEqual(
      expect.arrayContaining(['contacts', 'tasks', 'action_requests', 'action_executions', 'memberships', 'agents']),
    )
  })

  it('the OpenAPI response schemas of every resource operation', async () => {
    const docs = await Promise.all(
      ['/api/v1/openapi.json', '/meta/v1/openapi.json'].map(async (p) => (await app.request(p)).json() as Promise<any>),
    )
    const offending: string[] = []
    let walked = 0
    for (const def of registry.resources()) {
      for (const op of registry.operations().filter((o) => o.name.startsWith(`${def.name}.`))) {
        for (const doc of docs)
          for (const item of Object.values<any>(doc.paths ?? {}))
            for (const m of Object.values<any>(item)) {
              if (m?.operationId !== op.name) continue
              walked++
              const hits = mentions(m.responses, doc.components?.schemas ?? {})
              if (hits.length > 0) offending.push(`${op.name}: ${hits.join(', ')}`)
            }
      }
    }
    expect(walked).toBeGreaterThan(50)
    expect(offending).toEqual([])
  })

  it('the MCP output schemas of every resource operation', async () => {
    const tools = (await rpc('tools/list')).result.tools as { name: string; outputSchema?: unknown }[]
    const offending: string[] = []
    let walked = 0
    for (const def of registry.resources()) {
      for (const t of tools.filter((x) => x.name.startsWith(`${def.name}_`))) {
        walked++
        const hits = mentions(t.outputSchema, {})
        if (hits.length > 0) offending.push(`${t.name}: ${hits.join(', ')}`)
      }
    }
    expect(walked).toBeGreaterThan(50)
    expect(offending).toEqual([])
  })
})
