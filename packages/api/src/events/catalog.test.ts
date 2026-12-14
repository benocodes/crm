import { beforeAll, describe, expect, it } from 'vitest'
import { createVibaseRegistry } from '../operations.js'
import { eventTypeNames } from './catalog.js'
import { createApp } from '../rest/app.js'
import { EXPECTED_CATALOG, EXPECTED_TYPES, workspaceRegistry } from '../test/event-catalog-kit.js'
import { coldStorage } from '../test/storage.js'
import { fakeUserAuthenticator } from '../test/user-auth.js'

// [[DX990]] D1-D4: the event catalog on the registry, and how the `api` OpenAPI document publishes it.
const registry = workspaceRegistry()
const app = createApp({ storage: coldStorage(), registry, userAuthenticator: fakeUserAuthenticator() })
let api: any
let meta: any
beforeAll(async () => {
  api = await (await app.request('/api/v1/openapi.json')).json()
  meta = await (await app.request('/meta/v1/openapi.json')).json()
})

const REF = (resource: string) => ({ $ref: `#/components/schemas/event_image.${resource}` })
const NULL = { type: 'null' }
const bodyOf = (type: string) => api.webhooks[type].post.requestBody.content['application/json'].schema
const image = (resource: string) => api.components.schemas[`event_image.${resource}`]
/** The members of a nullable schema, whichever union keyword the generator writes. */
const members = (schema: any): any[] => schema.anyOf ?? schema.oneOf ?? [schema]

describe('the catalog on the registry (D2)', () => {
  it("eventTypeNames is exactly the keys of the document's webhooks map ([[DX1016]])", () => {
    expect(eventTypeNames(registry).sort()).toEqual(Object.keys(api.webhooks).sort())
    expect(eventTypeNames(registry)).toContain('contact.created')
  })

  it('lists, for each visible resource type, the actions its writers emit', () => {
    expect(Object.fromEntries([...registry.eventCatalog()].map(([k, v]) => [k, [...v]]))).toEqual(EXPECTED_CATALOG)
  })

  it('leaves the invisible types out, and has no custom object without a schema file', () => {
    const catalog = registry.eventCatalog()
    expect(registry.eventTypes().has('action_request')).toBe(true)
    expect(catalog.has('action_request')).toBe(false)
    expect(catalog.has('action_execution')).toBe(false)
    expect(createVibaseRegistry().eventCatalog().has('projects__c')).toBe(false)
    expect(createVibaseRegistry().eventCatalog().get('deal')).toContain('stage_changed')
  })
})

describe('the image schemas (D3)', () => {
  it('there is one component per catalogued resource type', () => {
    expect(
      Object.keys(api.components.schemas)
        .filter((n) => n.startsWith('event_image.'))
        .sort(),
    ).toEqual(
      Object.keys(EXPECTED_CATALOG)
        .map((r) => `event_image.${r}`)
        .sort(),
    )
  })

  it.each([
    ['deal', ['status']],
    ['contact', ['last_contacted_at', 'last_interacted_at']],
    ['connection', ['last_synced_at', 'syncing', 'disconnected_at']],
    ['erasure', ['failure']],
  ])('%s has no derived field', (resource, derived) => {
    const properties = Object.keys(image(resource).properties)
    expect(properties).toContain('id')
    for (const field of derived) expect(properties).not.toContain(field)
  })

  it.each([
    ['connection', ['capture_labels', 'blocked_senders']],
    ['message', ['attachments']],
    ['interaction', ['participants']],
    ['calendar_event', ['attendees', 'sources']],
    ['form', ['allowed_origins']],
  ])('%s has its embeds', (resource, embeds) => {
    for (const field of embeds) expect(image(resource).properties[field].type).toBe('array')
  })

  it("message's content fields are optional and the rest of its columns are not", () => {
    const required: string[] = image('message').required
    expect(Object.keys(image('message').properties)).toEqual(expect.arrayContaining(['preview', 'attachments']))
    expect(required).not.toContain('preview')
    expect(required).not.toContain('attachments')
    expect(required).toEqual(expect.arrayContaining(['id', 'thread_id']))
  })

  /** The record's own property, as `get` answers it: what the image must agree with. */
  const recordProperty = (path: string, field: string) =>
    api.paths[`/api/v1/${path}/{id}`].get.responses['200'].content['application/json'].schema.properties[field]

  it("a custom object's image carries its fields with their types", () => {
    const p = image('projects__c').properties
    expect(p.name.type).toBe('string')
    expect(p.budget.type).toEqual(['number', 'null'])
    expect(JSON.stringify(p.active)).toContain('boolean')
    for (const field of ['name', 'budget', 'active', 'stage'])
      expect(p[field], field).toEqual(recordProperty('projects__c', field))
    expect(image('projects__c').required).toEqual(expect.arrayContaining(['id', 'name', 'budget', 'active', 'stage']))
  })

  it("a built-in's image carries the schema file's __c fields with their types", () => {
    for (const [resource, path] of [
      ['contact', 'contacts'],
      ['deal', 'deals'],
    ] as const) {
      expect(image(resource).properties.tier__c).toEqual(recordProperty(path, 'tier__c'))
      expect(image(resource).properties.tier__c.type).toEqual(['string', 'null'])
      expect(image(resource).required).toContain('tier__c')
    }
    expect(image('contact').properties.seats__c.type).toEqual(['number', 'null'])
  })

  it.each(['association', 'organization'])('%s is untyped: an object with any properties', (resource) => {
    expect(image(resource)).toEqual({ type: 'object', additionalProperties: {} })
  })

  it('every entry has the envelope of its own type', () => {
    for (const type of EXPECTED_TYPES) {
      const [resource] = type.split('.')
      const schema = bodyOf(type)
      expect(schema.type, type).toBe('object')
      expect(schema.required.sort(), type).toEqual(
        ['actor_id', 'after', 'before', 'created_at', 'id', 'resource_id', 'resource_type', 'type'].sort(),
      )
      expect(schema.properties.type.enum, type).toEqual([type])
      expect(schema.properties.resource_type.enum, type).toEqual([resource])
      for (const field of ['id', 'resource_id', 'actor_id'])
        expect(schema.properties[field].format, `${type} ${field}`).toBe('uuid')
      expect(schema.properties.created_at, type).toEqual({ type: 'string' })
    }
  })
})

describe('nullability by action (D4)', () => {
  it('holds on every entry of the document', () => {
    const types = Object.keys(api.webhooks)
    expect(types.length).toBe(EXPECTED_TYPES.length)
    for (const type of types) {
      const [resource, action] = type.split('.') as [string, string]
      const { before, after } = bodyOf(type).properties
      const nullable = [REF(resource), NULL]
      if (action === 'created') {
        expect(before, type).toEqual(NULL)
        expect(after, type).toEqual(REF(resource))
      } else if (action === 'deleted') {
        expect(members(before), type).toEqual(nullable)
        expect(after, type).toEqual(NULL)
      } else {
        expect(members(before), type).toEqual(nullable)
        expect(after, type).toEqual(REF(resource))
      }
    }
  })
})

describe('the webhooks section (D1)', () => {
  it('has one post per catalogued type, keyed by the type, with a summary and no operationId', () => {
    expect(Object.keys(api.webhooks).sort()).toEqual(EXPECTED_TYPES)
    for (const [type, item] of Object.entries<any>(api.webhooks)) {
      expect(Object.keys(item), type).toEqual(['post'])
      expect(item.post.operationId, type).toBeUndefined()
      expect(item.post.summary, type).toMatch(/\S/)
      expect(item.post.summary, type).not.toContain('\n')
      expect(item.post.requestBody.required, type).toBe(true)
      expect(JSON.stringify(item), type).toContain(`#/components/schemas/event_image.${type.split('.')[0]}"`)
    }
    expect(api.webhooks['deal.stage_changed'].post.summary).toContain('deals.move_stage')
    expect(api.webhooks['contact.merged'].post.summary).toContain('contacts.merge')
  })

  it('leaves the paths and the operation ids as they were: every api operation, nothing else', () => {
    const ids = Object.values<any>(api.paths)
      .flatMap((item) => Object.values<any>(item))
      .map((op) => op.operationId)
      .sort()
    expect(ids).toEqual(
      registry
        .operations()
        .filter((o) => o.surface === 'api')
        .map((o) => o.name)
        .sort(),
    )
  })

  it('is not in the meta document, and neither are the image components', () => {
    expect(Object.keys(meta.webhooks ?? {})).toEqual([])
    expect(Object.keys(meta.components.schemas ?? {}).filter((n) => n.startsWith('event_image.'))).toEqual([])
    expect(JSON.stringify(meta)).not.toContain('event_image')
  })
})
