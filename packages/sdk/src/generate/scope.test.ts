import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { analyseDocuments, emitOperations, emitTypes } from '@vibase/sdk/emit'
import { generateWorkspace } from './workspace.js'

// DX993 D2: the generator reads `x-vibase-scope` into the type map only.
const operation = (id: string, scope?: unknown) => ({
  operationId: id,
  tags: ['t'],
  responses: { '200': { description: 'ok', content: { 'application/json': { schema: { type: 'object' } } } } },
  ...(scope === undefined ? {} : { 'x-vibase-scope': scope }),
})
const documents = {
  api: {
    paths: {
      '/api/v1/a': { get: operation('a.get', { required: 'a:read' }) },
      '/api/v1/b': { post: operation('b.create', { required: 'b:write', also: 'c:write' }) },
      '/api/v1/n': { post: operation('n.approve', { required: null }) },
      '/api/v1/o': { get: operation('o.get') },
    },
  },
  meta: { paths: {} },
}
const translate = async () => ''
const profile = {
  header: '',
  operationsName: 'ops',
  mapName: 'Ops',
  eventsName: 'ev',
  eventMapName: 'Ev',
  tableFrom: 'x',
  helpersFrom: 'x',
}

describe('DX993 D2 the generator carries scopes into the map', () => {
  it('emits scope and also_scope per operation, scope null without the extension, and nothing in the runtime table', async () => {
    const ops = analyseDocuments(documents)
    const types = await emitTypes(documents, ops, [], profile, translate)
    const block = (id: string) =>
      types.slice(types.indexOf(`'${id}': {`), types.indexOf('  }', types.indexOf(`'${id}': {`)))
    expect(block('a.get')).toContain(`    scope: 'a:read'\n`)
    expect(block('a.get')).not.toContain('also_scope')
    expect(block('b.create')).toContain(`    scope: 'b:write'\n    also_scope: 'c:write'\n`)
    expect(block('n.approve')).toContain(`    scope: null\n`)
    expect(block('o.get')).toContain(`    scope: null\n`)
    const table = emitOperations(ops, [], profile)
    expect(table).not.toMatch(/scope/)
  })

  it('the built-in map carries identities.get as contacts:read (read from the document, not derived from the name)', () => {
    const types = readFileSync(new URL('../generated/types.ts', import.meta.url), 'utf8')
    const at = types.indexOf(`'identities.get': {`)
    expect(at).toBeGreaterThan(0)
    expect(types.slice(at, types.indexOf('\n  }', at))).toContain(`scope: 'contacts:read'`)
  })
})

describe('DX993 D2 a workspace map carries custom objects scopes', () => {
  it('emits <object>__c:read and :write for the custom object operations', async () => {
    const schema = readFileSync(new URL('./fixtures/workspace.schema.json', import.meta.url), 'utf8')
    const { types } = await generateWorkspace({ source: { schema, name: 'workspace.schema.json' } })
    const block = (id: string) =>
      types.slice(types.indexOf(`'${id}': {`), types.indexOf('\n  }', types.indexOf(`'${id}': {`)))
    expect(block('projects__c.list')).toContain(`scope: 'projects__c:read'`)
    expect(block('projects__c.create')).toContain(`scope: 'projects__c:write'`)
    expect(block('session_recordings__c.get')).toContain(`scope: 'session_recordings__c:read'`)
  }, 120_000)
})
