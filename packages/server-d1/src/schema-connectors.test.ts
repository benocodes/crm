import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { uuidv7 } from '@vibase/storage'
import { MIGRATIONS } from '@vibase/storage-d1'
import { createMigrationTracker, recordMigrations } from '@vibase/storage-d1/test'
import { bootstrapD1, NOW, openWorkerD1, type WorkerD1, composeD1Worker } from './test/kit.js'

// [[CHN1069]] D20 (1069.2, obligation 8): the registry the production D1 composition builds today lists no connectors, through the real Worker and the real route:
// the installed list reaches `@vibase/api` only once [[CHN1070]] wires it, so on a deployed instance `connections.create` and `schema.get`'s connectors are dormant.
let w: WorkerD1
beforeAll(async () => {
  w = await openWorkerD1()
})
afterAll(() => w.dispose())
beforeEach(async () => {
  await w.reset()
  await w.d1.prepare('drop table if exists d1_migrations').run()
})

describe('the production composition (no installed connectors reach the registry)', () => {
  it('GET /meta/v1/schema answers connectors: []', async () => {
    const r = await bootstrapD1(
      w.d1,
      { organizationName: 'Acme', agentName: 'bot', authOrgId: 'org_acme' },
      { now: NOW, newId: () => uuidv7(NOW) },
    )
    await createMigrationTracker(w.d1)
    await recordMigrations(
      w.d1,
      MIGRATIONS.map((m) => m.name),
    )
    const res = await composeD1Worker({ DB: w.d1, AUTH_PROVIDER: '' }).fetch(
      new Request('https://w.test/meta/v1/schema', { headers: { authorization: `Bearer ${r.key}` } }),
    )
    expect(res.status).toBe(200)
    expect(((await res.json()) as { connectors: unknown }).connectors).toEqual([])
  })
})
