import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineCustomObject, parseSchemaFile } from '@vibase/api'
import { analyseEvents, BUILT_IN_PROFILE, generateFiles } from '@vibase/sdk/emit'
import { beforeAll, describe, expect, it } from 'vitest'
import * as builtIn from '../generated/operations.js'
import * as workspaceFixture from './fixtures/workspace/operations.js'
import { loadDocuments } from './documents.js'
import { type Documents, generateSdk } from './index.js'

// DX990 D6, D8 (DX994): the generator reads the `api` document's `webhooks` section into an event map and an event table.

/** A catalog entry as the server publishes it, reduced to what the analyser reads. */
const entry = (type: string, list?: string) => ({
  post: {
    ...(list ? { 'x-vibase-list': list } : {}),
    requestBody: {
      required: true,
      content: { 'application/json': { schema: { type: 'object', properties: { type: { enum: [type] } } } } },
    },
  },
})
const catalog = (...types: string[]) => ({ webhooks: Object.fromEntries(types.map((t) => [t, entry(t)])) })
const documentsWith = (...types: string[]) => ({ api: { paths: {}, ...catalog(...types) }, meta: { paths: {} } })
/** `types` as `[type, list operation or none]` pairs: a catalog whose entries carry `x-vibase-list` (DX1035 D10). */
const linked = (...pairs: [string, string?][]) => ({
  webhooks: Object.fromEntries(pairs.map(([t, l]) => [t, entry(t, l)])),
})

const profile = {
  header: '// test header\n',
  operationsName: 'workspaceOperations',
  mapName: 'WorkspaceOperations',
  eventsName: 'workspaceEvents',
  eventMapName: 'WorkspaceEvents',
  tableFrom: '@vibase/sdk',
  helpersFrom: '@vibase/sdk',
}
const noTranslation = async () => ''

describe('DX990 D6 the analyser reads the event catalog', () => {
  it('gives each event its type, resource type and action, sorted by type', () => {
    const api = catalog('projects__c.created', 'deal.stage_changed', 'contact.merged')
    expect(analyseEvents(api)).toEqual([
      { type: 'contact.merged', resourceType: 'contact', action: 'merged' },
      { type: 'deal.stage_changed', resourceType: 'deal', action: 'stage_changed' },
      { type: 'projects__c.created', resourceType: 'projects__c', action: 'created' },
    ])
  })

  it('carries x-vibase-list as list, and no list for an entry without it (DX1035 D10)', () => {
    expect(
      analyseEvents(
        linked(['deal.stage_changed', 'deals.list'], ['company.updated', 'companies.list'], ['agent.created']),
      ),
    ).toEqual([
      { type: 'agent.created', resourceType: 'agent', action: 'created' },
      { type: 'company.updated', resourceType: 'company', action: 'updated', list: 'companies.list' },
      { type: 'deal.stage_changed', resourceType: 'deal', action: 'stage_changed', list: 'deals.list' },
    ])
  })

  it.each([[''], [3], [{}]])('refuses an x-vibase-list of %j, naming the key', (value) => {
    const item = entry('deal.created') as any
    item.post['x-vibase-list'] = value
    expect(() => analyseEvents({ webhooks: { 'deal.created': item } })).toThrow(
      'event "deal.created": x-vibase-list must be an operation id',
    )
  })

  it('gives no events, and no refusal, for a document with no webhooks section or an empty one', () => {
    expect(analyseEvents({ paths: {} })).toEqual([])
    expect(analyseEvents({ paths: {}, webhooks: {} })).toEqual([])
  })

  it.each(['Deal.created', 'deal', 'deal.', '.created', 'deal.Created', 'deal.stage.changed', 'deal-x.created'])(
    'refuses the key "%s", naming it',
    (key) => {
      expect(() => analyseEvents(catalog(key))).toThrow(`event "${key}": the key must be <resource>.<action>`)
    },
  )

  it.each([
    ['no post', {}],
    ['no request body', { post: {} }],
    ['a body that is not JSON', { post: { requestBody: { content: { 'text/plain': { schema: {} } } } } }],
    // the map entry indexes `['application/json']`, so another JSON media type would not compile (994.10)
    [
      'only a +json body',
      {
        post: {
          requestBody: {
            content: { 'application/foo+json': entry('deal.created').post.requestBody.content['application/json'] },
          },
        },
      },
    ],
  ])('refuses an entry with %s, naming the key', (_, item) => {
    expect(() => analyseEvents({ webhooks: { 'deal.created': item } })).toThrow(
      'event "deal.created": the entry must be a post with a JSON request body',
    )
  })

  it.each([
    ['another type', ['deal.updated']],
    ['two types', ['deal.created', 'deal.updated']],
    ['no enum', undefined],
  ])('refuses an entry whose body type enum is %s, naming the key', (_, values) => {
    const item = entry('deal.created')
    item.post.requestBody.content['application/json'].schema.properties.type = { enum: values as string[] }
    expect(() => analyseEvents({ webhooks: { 'deal.created': item } })).toThrow(
      `event "deal.created": the body's type must be the enum ["deal.created"]`,
    )
  })
})

const body = (type: string) =>
  `  '${type}': ApiDocument.webhooks['${type}']['post']['requestBody']['content']['application/json']`
const row = (type: string, resourceType: string, action: string, list?: string) =>
  `  '${type}': { resource_type: '${resourceType}', action: '${action}'${list ? `, list: '${list}'` : ''} },`

describe('DX990 D6 the emitted text', () => {
  it('names the map and the table by the profile, one line per event, sorted, each row matching its key', async () => {
    const documents = {
      api: { paths: {}, ...linked(['projects__c.created', 'projects__c.list'], ['deal.stage_changed', 'deals.list']) },
      meta: { paths: {} },
    }
    const files = await generateFiles(documents, profile, noTranslation)
    expect(files.types).toContain(
      `export type WorkspaceEvents = {\n${body('deal.stage_changed')}\n${body('projects__c.created')}\n}\n`,
    )
    expect(files.types).toContain(
      `export type WorkspaceEventsLists = {\n  'deal.stage_changed': 'deals.list'\n  'projects__c.created': 'projects__c.list'\n}\n`,
    )
    expect(files.operations).toContain(
      `export const workspaceEvents: EventTable<WorkspaceEvents, WorkspaceEventsLists> = {\n${row('deal.stage_changed', 'deal', 'stage_changed', 'deals.list')}\n${row('projects__c.created', 'projects__c', 'created', 'projects__c.list')}\n}\n`,
    )
    expect(files.operations).toContain(`import type { EventTable, OperationTable } from '@vibase/sdk'`)
    expect(files.operations).toContain(
      `import type { WorkspaceEvents, WorkspaceEventsLists, WorkspaceOperations } from './types.js'`,
    )
    expect(await generateFiles(documents, profile, noTranslation)).toEqual(files)
  })

  it('writes an empty map and table for a document with no webhooks section', async () => {
    const files = await generateFiles({ api: { paths: {} }, meta: { paths: {} } }, profile, noTranslation)
    expect(files.types).toContain('export type WorkspaceEvents = Record<never, never>\n')
    expect(files.types).toContain('export type WorkspaceEventsLists = Record<never, never>\n')
    expect(files.operations).toContain(
      'export const workspaceEvents: EventTable<WorkspaceEvents, WorkspaceEventsLists> = {}\n',
    )
  })

  it('a document whose entries carry no x-vibase-list (an older instance) generates rows with no list and an empty link map (DX1035 D10)', async () => {
    const files = await generateFiles(documentsWith('deal.created'), profile, noTranslation)
    expect(files.operations).toContain(row('deal.created', 'deal', 'created'))
    expect(files.operations).not.toContain('list:')
    expect(files.types).toContain('export type WorkspaceEventsLists = Record<never, never>\n')
  })

  it('names BuiltInEvents and builtInEvents in the built-in profile', async () => {
    const files = await generateFiles(documentsWith('deal.created'), BUILT_IN_PROFILE, noTranslation)
    expect(files.types).toContain(`export type BuiltInEvents = {\n${body('deal.created')}\n}\n`)
    expect(files.operations).toContain(
      'export const builtInEvents: EventTable<BuiltInEvents, BuiltInEventsLists> = {\n',
    )
    expect(files.operations).toContain(`import type { EventTable, OperationTable } from '../types.js'`)
  })
})

const schemaText = readFileSync(new URL('./fixtures/workspace.schema.json', import.meta.url), 'utf8')
const workspaceDocuments = () => {
  const file = parseSchemaFile(schemaText)
  return loadDocuments({
    definitions: Object.entries(file.objects).map(([key, declaration]) => defineCustomObject(key, declaration)),
    ...(file.extend ? { extend: file.extend } : {}),
  })
}
const published = (documents: Documents) => Object.keys((documents.api as { webhooks: object }).webhooks).sort()
type Table = Record<string, { resource_type: string; action: string; list?: string }>

describe('DX990 D6 the committed tables match the documents', () => {
  let builtInDocuments: Documents
  let ownDocuments: Documents
  beforeAll(async () => {
    builtInDocuments = await loadDocuments()
    ownDocuments = await workspaceDocuments()
  }, 120_000)

  it('builtInEvents links each event type to the list the real api document names, deal.stage_changed and the irregular company.updated among them (DX1035 D10)', () => {
    const table = (builtIn as { builtInEvents?: Table }).builtInEvents ?? {}
    const webhooks = (builtInDocuments.api as { webhooks: Record<string, { post: Record<string, unknown> }> }).webhooks
    expect(table['deal.stage_changed']!.list).toBe('deals.list')
    expect(table['company.updated']!.list).toBe('companies.list')
    let linked = 0
    for (const [type, item] of Object.entries(webhooks)) {
      expect(table[type]!.list, type).toBe(item.post['x-vibase-list'])
      if (item.post['x-vibase-list']) linked++
    }
    expect(linked).toBeGreaterThan(20)
    expect(analyseEvents(builtInDocuments.api).find((e) => e.type === 'company.updated')?.list).toBe('companies.list')
  })

  it("a workspace generation carries a custom object's link, and the fixture holds it", () => {
    const table = (workspaceFixture as { workspaceEvents?: Table }).workspaceEvents ?? {}
    const webhooks = (ownDocuments.api as { webhooks: Record<string, { post: Record<string, unknown> }> }).webhooks
    expect(webhooks['projects__c.created']!.post['x-vibase-list']).toBe('projects__c.list')
    expect(table['projects__c.created']!.list).toBe('projects__c.list')
  })

  it('builtInEvents holds exactly the event types of the api document', () => {
    const table = (builtIn as { builtInEvents?: Table }).builtInEvents ?? {}
    const types = published(builtInDocuments)
    expect(types.length).toBeGreaterThanOrEqual(59)
    expect(Object.keys(table)).toEqual(types)
    for (const [type, { resource_type, action }] of Object.entries(table))
      expect(`${resource_type}.${action}`).toBe(type)
  })

  it("the workspace fixture's table holds the workspace's types, both custom objects' three actions among them", () => {
    const table = (workspaceFixture as { workspaceEvents?: Table }).workspaceEvents ?? {}
    expect(Object.keys(table)).toEqual(published(ownDocuments))
    for (const object of ['projects__c', 'session_recordings__c'])
      for (const action of ['created', 'updated', 'deleted'])
        expect(table[`${object}.${action}`]).toEqual({ resource_type: object, action, list: `${object}.list` })
  })
})

const SDK_DIR = fileURLToPath(new URL('../..', import.meta.url))

/** Typechecks the two generated files with `check.ts` beside them, as a developer's project would; returns tsc's output. */
function typecheck(files: { operations: string; types: string }, check: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'vibase-events-tsc-'))
  mkdirSync(join(dir, 'node_modules/@vibase'), { recursive: true })
  symlinkSync(SDK_DIR, join(dir, 'node_modules/@vibase/sdk'))
  mkdirSync(join(dir, 'vibase'))
  writeFileSync(join(dir, 'vibase/operations.ts'), files.operations)
  writeFileSync(join(dir, 'vibase/types.ts'), files.types)
  writeFileSync(join(dir, 'check.ts'), check)
  writeFileSync(
    join(dir, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'Bundler',
        lib: ['ES2022', 'DOM'],
        strict: true,
        skipLibCheck: true,
        noEmit: true,
        types: [],
      },
      files: ['check.ts'],
    }),
  )
  try {
    execFileSync(process.execPath, [join(SDK_DIR, 'node_modules/typescript/bin/tsc'), '-p', dir], { encoding: 'utf8' })
    return ''
  } catch (e) {
    return String((e as { stdout?: string }).stdout)
      .split('\n')
      .slice(0, 8)
      .join('\n')
  }
}

describe('DX990 D6 an instance older than the catalog', () => {
  it('still generates files that typecheck, with no events: EventTypeOf is never and the table is empty', async () => {
    const documents = (await workspaceDocuments()) as { api: any; meta: any }
    const { webhooks: _webhooks, ...api } = documents.api
    api.components = {
      ...api.components,
      schemas: Object.fromEntries(
        Object.entries(api.components?.schemas ?? {}).filter(([name]) => !name.startsWith('event_image.')),
      ),
    }
    const files = await generateSdk({ api, meta: documents.meta }, profile)
    expect(files.operations).toContain(
      'export const workspaceEvents: EventTable<WorkspaceEvents, WorkspaceEventsLists> = {}\n',
    )
    const output = typecheck(
      files,
      `import { createClient, type EventTable, type EventTypeOf } from '@vibase/sdk'
import { workspaceEvents, workspaceOperations } from './vibase/operations.js'
import type { WorkspaceEvents, WorkspaceEventsLists } from './vibase/types.js'
export const client = createClient({ url: 'https://api.acme.example', auth: 't', operations: workspaceOperations })
type IsNever<T> = [T] extends [never] ? true : false
export const none: IsNever<EventTypeOf<WorkspaceEvents>> = true
export const table: EventTable<WorkspaceEvents, WorkspaceEventsLists> = workspaceEvents
// @ts-expect-error no event type exists
export const type: EventTypeOf<WorkspaceEvents> = 'deal.created'
`,
    )
    expect(output).toBe('')
  }, 180_000)
})
