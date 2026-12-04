import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createVibaseRegistry } from './operations.js'
import type { TenantOperation } from './registry.js'
import { associations } from './associations/definition.js'
import { listItem } from './associations/operations.js'
import { connections } from './resources/connections.js'
import { interactions } from './resources/interactions.js'
import { messages } from './resources/messages.js'
import { threads } from './resources/threads.js'
import { openD1Engine, type Engine } from './test/engines.js'
import {
  ASSOCIATION_RELATIONS,
  CHANNELS,
  CONNECTION_PROVIDERS,
  INTERACTION_KINDS,
  MESSAGE_CATEGORIES,
  MESSAGE_KINDS,
} from './index.js'

// [[CORE773]] D8: one constant per open vocabulary, equal to its reference table's rows on a migrated database, and read by every runtime schema
// over those values.
let e: Engine
beforeAll(async () => {
  e = await openD1Engine()
})
afterAll(() => e.close())

const shape = (record: unknown) => (record as { shape: Record<string, unknown> }).shape
const options = (schema: unknown) => (schema as { options: string[] }).options
const authorizeProvider = () => {
  const op = createVibaseRegistry().get('connections.authorize') as TenantOperation
  return (op.request!.body as any).shape.provider.def.values as string[]
}

const associationRelationBody = () => {
  const op = createVibaseRegistry().get('associations.create') as TenantOperation
  return options((op.request!.body as any).shape.relation.unwrap())
}

const CHANNEL_VALUES = ['email', 'form', 'linkedin', 'x', 'github', 'discord', 'phone', 'video', 'in_person']
const INTERACTION_KIND_VALUES = [
  'message',
  'reaction',
  'meeting',
  'call',
  'dm',
  'follow',
  'connection_request',
  'connection_accepted',
  'comment',
]

const VOCABULARIES = [
  {
    name: 'CHANNELS',
    constant: CHANNELS,
    table: 'channels',
    column: 'channel',
    written: CHANNEL_VALUES,
    schemas: {
      'threads record': () => options(shape(threads.record).channel),
      'threads channel filter': () => options(threads.filters!.channel!.schema),
      'messages record': () => options(shape(messages.record).channel),
      'messages channel filter': () => options(messages.filters!.channel!.schema),
      'interactions record': () => options(shape(interactions.record).channel),
      'interactions channel filter': () => options(interactions.filters!.channel!.schema),
    },
  },
  {
    name: 'MESSAGE_KINDS',
    constant: MESSAGE_KINDS,
    table: 'message_kinds',
    column: 'kind',
    written: ['message', 'reaction'],
    schemas: {
      'messages record': () => options(shape(messages.record).kind),
      'messages kind filter': () => options(messages.filters!.kind!.schema),
    },
  },
  {
    name: 'INTERACTION_KINDS',
    constant: INTERACTION_KINDS,
    table: 'interaction_kinds',
    column: 'kind',
    written: INTERACTION_KIND_VALUES,
    schemas: {
      'interactions record': () => options(shape(interactions.record).kind),
      'interactions kind filter': () => options(interactions.filters!.kind!.schema),
    },
  },
  {
    name: 'CONNECTION_PROVIDERS',
    constant: CONNECTION_PROVIDERS,
    table: 'connection_providers',
    column: 'provider',
    written: ['google'],
    schemas: {
      'connections record': () => options(shape(connections.record).provider),
      'connections.authorize body': authorizeProvider,
    },
  },
  {
    name: 'ASSOCIATION_RELATIONS',
    constant: ASSOCIATION_RELATIONS,
    table: 'association_relations',
    column: 'relation',
    written: ['related_to'],
    schemas: {
      'associations record': () => options(shape(associations.record).relation),
      'associations list item': () => options(listItem.shape.relation),
      'associations.create body': associationRelationBody,
    },
  },
  // [[CORE135]] D13a: no schema reads it until the send rail takes a category (CORE853).
  {
    name: 'MESSAGE_CATEGORIES',
    constant: MESSAGE_CATEGORIES,
    table: 'message_categories',
    column: 'category',
    written: ['outreach', 'service'],
    schemas: {} as Record<string, () => string[]>,
  },
] as const

describe.each(VOCABULARIES)('$name', (v) => {
  it(`equals the ${v.table} rows, in both directions`, async () => {
    const rows = ((await e.d1!.prepare(`SELECT ${v.column} AS value FROM ${v.table}`).all()).results ?? []).map(
      (r) => (r as { value: string }).value,
    )
    expect([...v.constant].sort()).toEqual(rows.sort())
    expect(rows.length).toBeGreaterThan(0)
  })

  it('is the written list', () => {
    expect([...v.constant]).toEqual(v.written)
  })

  it.each(Object.entries(v.schemas as Record<string, () => string[]>))('the %s accepts exactly it', (_name, read) => {
    expect(read()).toEqual([...v.constant])
  })
})

describe('D11: schema.get describes the six vocabulary tables', () => {
  const schema = async (): Promise<any> => {
    const op = createVibaseRegistry().get('schema.get') as TenantOperation
    return (await e.run(await op.prepare(e.env(), { params: {}, query: {}, body: undefined }))).value
  }

  it.each(VOCABULARIES)('$table: its label, description and key column, and no resource', async (v) => {
    const t = (await schema()).tables.find((x: any) => x.name === v.table)
    expect(t).toMatchObject({ resource: null, associable: false })
    expect(t.label).toMatch(/\S/)
    expect(t.description).toMatch(/reference|vocabular|one row per/i)
    expect(t.columns.map((c: any) => [c.name, c.primary_key, Boolean(c.description), c.kind])).toEqual([
      [v.column, true, true, 'text'],
    ])
  })

  it.each([
    ['threads', 'channel', 'channels'],
    ['messages', 'channel', 'channels'],
    ['messages', 'kind', 'message_kinds'],
    ['interactions', 'channel', 'channels'],
    ['interactions', 'kind', 'interaction_kinds'],
    ['connections', 'provider', 'connection_providers'],
    ['associations', 'relation', 'association_relations'],
  ])('%s.%s references %s', async (table, column, target) => {
    const t = (await schema()).tables.find((x: any) => x.name === table)
    expect(t.columns.find((c: any) => c.name === column).references).toEqual({ table: target, column })
  })
})
