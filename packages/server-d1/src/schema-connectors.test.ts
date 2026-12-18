import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineConnector, defineProvider } from '@vibase/connector'
import { uuidv7 } from '@vibase/storage'
import { MIGRATIONS } from '@vibase/storage-d1'
import { createMigrationTracker, recordMigrations } from '@vibase/storage-d1/test'
import { openWorkerPair, type WorkerPair, composeD1Worker } from './test/kit.js'
import { betterAuthOwner, type BetterAuthOwner } from './test/better-auth-owner.js'

// [[CHN1070]] group 1 (1069.2): the installed list reaches the registry the production D1 composition builds. [[CHN1069]]'s dormant pin ("the production composition answers `connectors: []`") is rewritten to the two
// states: a composition with no connector answers `[]` and `404 connector_not_installed`; one handed a fixture connector lists it and reaches its `connect`, through the real Worker and the real routes.
let w: WorkerPair
let owner: BetterAuthOwner
beforeAll(async () => {
  w = await openWorkerPair()
})
afterAll(() => w.dispose())
beforeEach(async () => {
  await w.reset()
  await w.d1.prepare('drop table if exists d1_migrations').run()
  owner = await betterAuthOwner(w)
  await createMigrationTracker(w.d1)
  await recordMigrations(
    w.d1,
    MIGRATIONS.map((m) => m.name),
  )
  connect.mockClear()
})

const connect = vi.fn(async (input: { address: string; capabilities: readonly string[] }) => ({
  account_id: input.address,
  capabilities: input.capabilities,
}))
const fixture = defineConnector({
  id: 'fixture',
  provider: defineProvider({ id: 'fixture-co' }),
  channels: ['email'],
  capabilities: ['capture', 'send'],
  connect: connect as never,
})

const call = async (connectors: readonly (typeof fixture)[] | undefined, path: string, body?: unknown) =>
  composeD1Worker({ DB: w.d1, ...owner.env }, connectors === undefined ? {} : { connectors }).fetch(
    new Request(`https://w.test${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${await owner.token()}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  )

describe('the production composition and the installed list (1069.2)', () => {
  it('with no connector: schema.get answers connectors: [] and connections.create answers 404 connector_not_installed', async () => {
    for (const list of [undefined, []] as const) {
      const schema = await call(list, '/meta/v1/schema')
      expect(schema.status).toBe(200)
      expect(((await schema.json()) as { connectors: unknown }).connectors).toEqual([])
      const created = await call(list, '/meta/v1/connections', { connector: 'fixture', address: 'ann@x.test' })
      expect(created.status).toBe(404)
      expect(await created.json()).toMatchObject({ error: { code: 'connector_not_installed' } })
    }
    expect(connect).not.toHaveBeenCalled()
  })

  it('with a fixture connector: schema.get lists it and connections.create reaches its connect', async () => {
    const schema = await call([fixture], '/meta/v1/schema')
    expect(((await schema.json()) as { connectors: unknown }).connectors).toEqual([
      {
        id: 'fixture',
        provider: 'fixture-co',
        channels: ['email'],
        capabilities: ['capture', 'send'],
        injectable: false,
      },
    ])
    const created = await call([fixture], '/meta/v1/connections', { connector: 'fixture', address: 'ann@x.test' })
    expect(created.status).toBe(201)
    expect(await created.json()).toMatchObject({
      provider: 'fixture-co',
      connector: 'fixture',
      account_id: 'ann@x.test',
    })
    expect(connect).toHaveBeenCalledWith({ address: 'ann@x.test', capabilities: ['capture', 'send'] })
  })
})
