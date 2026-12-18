import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { defineConnector, defineProvider } from '@vibase/connector'
import { createVibaseRegistry } from '../operations.js'
import type { ContractSession, ContractTenant } from '../test/contract.js'
import { d1Backend } from '../test/d1-backend.js'
import { schemaDocument } from './document.js'

// [[CHN1069]] D20 (1066.30, 1069.2): `schema.get` lists the installed connectors; the tool lists do not change with them.
const sandbox = defineProvider({ id: 'sandbox' })
const dms = defineProvider({ id: 'zernio' })
const connectors = [
  defineConnector({
    id: 'sandbox',
    provider: sandbox,
    channels: ['email'],
    capabilities: ['capture', 'send'],
    connect: (async () => ({})) as never,
    inject: (async () => ({})) as never,
  }),
  defineConnector({
    id: 'zernio-mail',
    provider: dms,
    channels: ['email'],
    capabilities: ['send', 'delivery_events'],
    connect: (async () => ({})) as never,
  }),
]

describe('schema.get lists the installed connectors', () => {
  let s: ContractSession
  let t: ContractTenant
  beforeAll(async () => {
    s = await d1Backend().open(createVibaseRegistry({ connectors }))
  })
  afterAll(async () => {
    await s.close()
  })
  beforeEach(async () => {
    t = (await s.reset()).a
  })

  it('answers { id, provider, channels, capabilities, injectable } for each, injectable true only for one declaring inject', async () => {
    const res = await s.call(t, 'agent', ['schema:read'], 'GET', '/meta/v1/schema')
    expect(res.status).toBe(200)
    const body = (await res.json()) as any
    expect(schemaDocument.parse(body).connectors).toEqual([
      { id: 'sandbox', provider: 'sandbox', channels: ['email'], capabilities: ['capture', 'send'], injectable: true },
      {
        id: 'zernio-mail',
        provider: 'zernio',
        channels: ['email'],
        capabilities: ['send', 'delivery_events'],
        injectable: false,
      },
    ])
  })
})

describe('the tool list does not change with the installed list', () => {
  it('registers the same operations with and without connectors', () => {
    const names = (r: ReturnType<typeof createVibaseRegistry>) => r.operations().map((o) => o.name)
    expect(names(createVibaseRegistry({ connectors }))).toEqual(names(createVibaseRegistry()))
    expect(names(createVibaseRegistry())).toContain('connections.create')
  })

  it('declares the same scopes with and without connectors', () => {
    expect(createVibaseRegistry({ connectors }).declaredScopes()).toEqual(createVibaseRegistry().declaredScopes())
  })
})

describe('with nothing installed', () => {
  let s: ContractSession
  let t: ContractTenant
  beforeAll(async () => {
    s = await d1Backend().open(createVibaseRegistry())
  })
  afterAll(async () => {
    await s.close()
  })
  beforeEach(async () => {
    t = (await s.reset()).a
  })
  it('connectors is an empty list, present', async () => {
    const res = await s.call(t, 'agent', ['schema:read'], 'GET', '/meta/v1/schema')
    expect(((await res.json()) as any).connectors).toEqual([])
  })
})
