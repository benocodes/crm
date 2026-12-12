import { describe, expect, it } from 'vitest'
import { createVibaseRegistry } from '../operations.js'
import { formatScope } from '../scopes.js'
import { fullPath, openApiPath, SURFACES } from '../surfaces.js'
import { coldStorage } from '../test/storage.js'
import { createApp } from './app.js'

// [[DX993]] D1: every tenant and control operation carries `x-vibase-scope`; account operations carry none.
const registry = createVibaseRegistry()
const app = createApp({ storage: coldStorage() })

async function documents(): Promise<Map<string, any>> {
  const byId = new Map<string, any>()
  for (const surface of SURFACES) {
    const res = await app.request(openApiPath(surface))
    expect(res.status).toBe(200)
    const d = (await res.json()) as any
    for (const item of Object.values<any>(d.paths))
      for (const o of Object.values<any>(item)) if (o.operationId) byId.set(o.operationId, o)
  }
  return byId
}

describe('x-vibase-scope in the OpenAPI documents (DX993 D1)', () => {
  it('equals the registry scope of every tenant and control operation, and account operations have none', async () => {
    const docs = await documents()
    let checked = 0
    for (const op of registry.operations()) {
      const entry = docs.get(op.name)
      expect(entry, op.name).toBeDefined()
      if (op.kind === 'account') {
        expect(entry['x-vibase-scope'], op.name).toBeUndefined()
        continue
      }
      const expected = {
        required: op.scope === null ? null : formatScope(op.scope),
        ...(op.kind === 'tenant' && op.alsoScope ? { also: formatScope(op.alsoScope) } : {}),
      }
      expect(entry['x-vibase-scope'], op.name).toEqual(expected)
      checked++
    }
    expect(checked).toBeGreaterThan(100)
  })

  it('pins the named cases: a read, a write, a null scope, an alternative and an account operation', async () => {
    const docs = await documents()
    expect(docs.get('contacts.get')['x-vibase-scope']).toEqual({ required: 'contacts:read' })
    expect(docs.get('identities.get')['x-vibase-scope']).toEqual({ required: 'contacts:read' })
    expect(docs.get('tasks.create')['x-vibase-scope']).toEqual({ required: 'tasks:write' })
    expect(docs.get('action_requests.approve')['x-vibase-scope']).toEqual({ required: null })
    expect(docs.get('blocked_senders.create')['x-vibase-scope']).toEqual({
      required: 'blocked_senders:write',
      also: 'connections:write',
    })
    const account = registry.operations().find((o) => o.kind === 'account')
    expect(account).toBeDefined()
    expect(docs.get(account!.name)['x-vibase-scope']).toBeUndefined()
    expect(fullPath(account!)).toBeTruthy()
  })
})
