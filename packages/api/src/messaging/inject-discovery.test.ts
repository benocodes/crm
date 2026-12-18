import { describe, expect, it } from 'vitest'
import sandbox from '@vibase/connector-sandbox'
import { deriveTools } from '../mcp/tools.js'
import { createVibaseRegistry } from '../operations.js'
import { createApp } from '../rest/app.js'
import { coldStorage } from '../test/storage.js'

// [[CHN1071]] D19 (group 8): `messages.inject` is in every registry, whether or not a connector is installed, and the descriptions of the shapes this cycle moved read the new text.
describe('messages.inject is part of every surface', () => {
  const without = createVibaseRegistry()
  const withSandbox = createVibaseRegistry({ connectors: [sandbox] })
  it.each([
    ['no connector installed', without],
    ['the sandbox installed', withSandbox],
  ])('is registered, not proposable, agents allowed (%s)', (_name, registry) => {
    const op = registry.get('messages.inject')!
    expect(op).toBeDefined()
    expect(op).toMatchObject({
      kind: 'tenant',
      surface: 'api',
      method: 'post',
      path: '/messages/inject',
      scope: { resource: 'messages', action: 'write' },
      proposal: { eligible: false },
    })
  })
  it('the MCP tool list holds it, the same with and without a connector', () => {
    const names = (r: typeof without) => deriveTools(r).map((e) => e.tool.name)
    expect(names(without)).toContain('messages_inject')
    expect(names(withSandbox)).toEqual(names(without))
  })
  it('the OpenAPI document of the api surface lists POST /api/v1/messages/inject', async () => {
    const app = createApp({ storage: coldStorage(), connectors: [] })
    const doc = (await (await app.request('/api/v1/openapi.json')).json()) as { paths: Record<string, any> }
    expect(doc.paths['/api/v1/messages/inject']?.post).toBeDefined()
    expect(doc.paths['/api/v1/messages/inject'].post.responses['201']).toBeDefined()
  })
  it('the new texts: connection_purges names the provider id, messages.send is no longer Gmail only', () => {
    const send = without.get('messages.send')!
    expect(send.description).toContain('connector')
    const purges = without.get('connection_purges.list')!
    expect(JSON.stringify(purges.response)).not.toContain('"enum":["google"]')
  })
})
