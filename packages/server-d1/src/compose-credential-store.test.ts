import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { uuidv7 } from '@vibase/storage'
import { credentialStoreFor } from './compose.js'
import { openWorkerPair, type WorkerPair } from './test/kit.js'
import { namedInSchema } from '@vibase/storage-d1/test'

// [[CORE758]] D8, D15 ([[CORE760]] group 3): the port composition builds from the Worker's bindings writes the control database, never the CRM database beside it.
let w: WorkerPair
beforeAll(async () => {
  w = await openWorkerPair()
})
afterAll(() => w.dispose())
beforeEach(() => w.reset())

const ORG = uuidv7()
const rowsOf = async (d1: WorkerPair['d1']) =>
  ((await d1.prepare('select * from connection_credentials').all()).results ?? []) as Array<Record<string, unknown>>
const env = () => ({ DB: w.d1, CONTROL_DB: w.control })

describe('the composed credential store', () => {
  it('round-trips insert, newest and deleteAll on the control database; there is no CRM table of that name', async () => {
    const store = credentialStoreFor(env(), ORG)
    const connection = uuidv7()
    const id = uuidv7()
    await store.insert({
      id,
      connectionId: connection,
      sealed: 'sealed-text',
      keyVersion: 3,
      createdBy: uuidv7(),
      createdAt: '2026-12-01T09:00:00.000Z',
    })
    expect(await store.newest(connection)).toEqual({ id, sealed: 'sealed-text', keyVersion: 3 })
    expect(await rowsOf(w.control)).toMatchObject([{ id, organization_id: ORG, connection_id: connection }])
    expect(await namedInSchema(w.d1, 'connection_credentials')).toEqual([])
    await store.deleteAll(connection)
    expect(await store.newest(connection)).toBeNull()
    expect(await rowsOf(w.control)).toEqual([])
  })

  it('refuses to be built without the control binding, naming it', () => {
    expect(() => credentialStoreFor({}, ORG)).toThrow('CONTROL_DB')
  })
})
