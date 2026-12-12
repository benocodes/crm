import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createVibaseRegistry } from './operations.js'
import { createApp } from './rest/app.js'
import { openD1Engine, type Engine } from './test/engines.js'
import { projectsDefinition } from './test/custom-objects.js'
import { fakeUserAuthenticator, mintTestUserToken } from './test/user-auth.js'

// [[CORE796]] D6, [[CORE803]] 803.5: a walk over the real registry (every operation `createVibaseRegistry` registers, with a declared custom object), so an operation added later is covered
// without editing it. For each operation, the OpenAPI response schemas the app serves and the MCP `tools/list` output schemas name no `organization_id`, but for the operations whose subject is the organisation.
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

/** [[CORE803]] 803.5: the operations whose subject is the organisation itself, the only ones that may answer `organization_id`: the caller's own account read and the organisation reads. */
const ORGANISATION_SUBJECT = new Set<string>(['me.get'])

const toolName = (op: string) => op.replace('.', '_')

describe('no operation answers organization_id but the organisation reads: the served OpenAPI documents and MCP tools/list', () => {
  it("no event of the api document's webhooks section names it ([[DX990]] D1)", async () => {
    const doc = (await (await app.request('/api/v1/openapi.json')).json()) as any
    const entries = Object.entries<any>(doc.webhooks ?? {})
    expect(entries.map(([type]) => type)).toEqual(expect.arrayContaining(['contact.updated', 'projects__c.created']))
    for (const [type, item] of entries) expect(mentions(item, doc.components.schemas), type).toEqual([])
  })

  it('walks every registered operation, custom object and control operations included', () => {
    const names = registry.operations().map((o) => o.name)
    expect(names).toContain('projects__c.list')
    expect(names).toEqual(
      expect.arrayContaining(['contacts.list', 'action_requests.list', 'api_keys.list', 'webhooks.list', 'me.get']),
    )
    expect(registry.operations().length).toBeGreaterThan(100)
  })

  it('the organisation-subject operations exist, and each really answers it (the allow-list is not stale)', async () => {
    const docs = await Promise.all(
      ['/api/v1/openapi.json', '/meta/v1/openapi.json'].map(async (p) => (await app.request(p)).json() as Promise<any>),
    )
    for (const name of ORGANISATION_SUBJECT) {
      const hits = docs.flatMap((doc) =>
        Object.values<any>(doc.paths ?? {}).flatMap((item) =>
          Object.values<any>(item)
            .filter((m) => m?.operationId === name)
            .flatMap((m) => mentions(m.responses, doc.components?.schemas ?? {})),
        ),
      )
      expect(hits.length, name).toBeGreaterThan(0)
    }
  })

  it('the OpenAPI response schemas of every operation', async () => {
    const docs = await Promise.all(
      ['/api/v1/openapi.json', '/meta/v1/openapi.json'].map(async (p) => (await app.request(p)).json() as Promise<any>),
    )
    const offending: string[] = []
    let walked = 0
    for (const op of registry.operations()) {
      if (ORGANISATION_SUBJECT.has(op.name)) continue
      for (const doc of docs)
        for (const item of Object.values<any>(doc.paths ?? {}))
          for (const m of Object.values<any>(item)) {
            if (m?.operationId !== op.name) continue
            walked++
            const hits = mentions(m.responses, doc.components?.schemas ?? {})
            if (hits.length > 0) offending.push(`${op.name}: ${hits.join(', ')}`)
          }
    }
    expect(walked).toBeGreaterThan(100)
    expect(offending).toEqual([])
  })

  it('the MCP output schemas of every operation', async () => {
    const tools = (await rpc('tools/list')).result.tools as { name: string; outputSchema?: unknown }[]
    const offending: string[] = []
    let walked = 0
    for (const op of registry.operations()) {
      if (ORGANISATION_SUBJECT.has(op.name)) continue
      for (const t of tools.filter((x) => x.name === toolName(op.name))) {
        walked++
        const hits = mentions(t.outputSchema, {})
        if (hits.length > 0) offending.push(`${t.name}: ${hits.join(', ')}`)
      }
    }
    expect(walked).toBeGreaterThan(100)
    expect(offending).toEqual([])
  })
})
