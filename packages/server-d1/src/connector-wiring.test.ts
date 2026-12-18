import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineConnector, defineProvider } from '@vibase/connector'
import type { D1WorkerEnv } from './compose.js'

// [[CHN1070]] group 1 (1070.2): the list is held for the isolate. A composition first built by a Workflow class's `workerFor` carries it, and every registry and app a composition builds is handed it
// (the app, the cold app, the rail registry, the declared-scope registry): tool lists are the same with and without it (1069 group 8).
const seen = vi.hoisted(() => ({ registries: [] as unknown[], apps: [] as unknown[] }))
vi.mock('cloudflare:workers', () => ({
  waitUntil: () => {},
  WorkflowEntrypoint: class {
    constructor(
      protected ctx: unknown,
      protected env: unknown,
    ) {}
  },
}))
// Under Node the schema file's JSON import is parsed, not text (the Worker's bundler stages the file as a Text module): a valid empty file stands in for it.
vi.mock('./schema-file-text.js', () => ({ schemaFileText: '{ "version": 1, "define": {} }' }))
vi.mock('@vibase/api', async (importOriginal) => {
  const api = await importOriginal<typeof import('@vibase/api')>()
  return {
    ...api,
    createVibaseRegistry: (o: Record<string, unknown> = {}) => (
      seen.registries.push(o), (api.createVibaseRegistry as (o: unknown) => unknown)(o)
    ),
    createApp: (o: Record<string, unknown> = {}) => (seen.apps.push(o), (api.createApp as (o: unknown) => unknown)(o)),
  }
})

const fixture = defineConnector({
  id: 'fixture',
  provider: defineProvider({ id: 'fixture-co' }),
  channels: ['email'],
  capabilities: ['capture'],
  connect: async (input) => ({ account_id: input.address, capabilities: input.capabilities }),
})
const listed = (o: unknown) => ((o as { connectors?: Array<{ id: string }> }).connectors ?? []).map((c) => c.id)

beforeEach(() => {
  vi.resetModules()
  seen.registries = []
  seen.apps = []
})
afterEach(() => vi.resetModules())

describe('the installed list is held for the isolate (1070.2)', () => {
  it('a composition first built by a Workflow class’s workerFor still carries the list', async () => {
    const core = await import('./core.js')
    core.createInstanceWorker([fixture])
    const { workerFor } = await import('./instance.js')
    // The Workflow path: `workerFor(this.env)` with no list, before any fetch.
    workerFor({ DB: {}, AUTH_PROVIDER: '' } as unknown as D1WorkerEnv)
    expect(seen.registries.length).toBeGreaterThan(0)
    for (const r of seen.registries) expect(listed(r), 'registry').toEqual(['fixture'])
  })

  it('built with no connector, no registry carries one', async () => {
    const core = await import('./core.js')
    core.createInstanceWorker([])
    const { workerFor } = await import('./instance.js')
    workerFor({ DB: {}, AUTH_PROVIDER: '' } as unknown as D1WorkerEnv)
    for (const r of seen.registries) expect(listed(r)).toEqual([])
  })

  it('the cold app (the spec documents before initialisation) is handed the list too', async () => {
    const core = await import('./core.js')
    core.createInstanceWorker([fixture])
    const { workerFor } = await import('./instance.js')
    const stmt = {
      bind: () => stmt,
      first: async () => null,
      all: async () => ({ results: [] }),
      run: async () => ({}),
    }
    const noMarker = { prepare: () => stmt, batch: async () => [] }
    const composed = workerFor({ DB: noMarker, CONTROL_DB: noMarker, AUTH_PROVIDER: '' } as never)
    await composed.fetch(new Request('https://w.test/meta/v1/openapi.json')).catch(() => undefined)
    expect(seen.apps.length).toBeGreaterThan(0)
    for (const a of seen.apps) expect(listed(a), 'app').toEqual(['fixture'])
  })

  it('the app, the rail registry and the declared-scope registry all see the list (an initialised database and one tick)', async () => {
    const kit = await import('./test/kit.js')
    const { RAIL_CRON } = await import('@vibase/api')
    const { MIGRATIONS } = await import('@vibase/storage-d1')
    const { createMigrationTracker, recordMigrations } = await import('@vibase/storage-d1/test')
    const w = await kit.openWorkerD1()
    try {
      await kit.bootstrapD1(
        w.d1,
        { organizationName: 'Acme', agentName: 'bot', authOrgId: 'org_acme' },
        { now: kit.NOW, newId: kit.testId },
      )
      await createMigrationTracker(w.d1)
      await recordMigrations(
        w.d1,
        MIGRATIONS.map((m) => m.name),
      )
      const core = await import('./core.js')
      const worker = core.createInstanceWorker([fixture])
      const env = { DB: w.d1, CONTROL_DB: w.control, AUTH_PROVIDER: '' } as unknown as D1WorkerEnv
      await worker.fetch(new Request('https://w.test/meta/v1/schema'), env, { waitUntil: () => {} } as never)
      await worker.scheduled({ cron: RAIL_CRON, scheduledTime: Date.now() } as never, env)
      expect(seen.apps.length).toBeGreaterThan(0)
      for (const a of seen.apps) expect(listed(a), 'app').toEqual(['fixture'])
      // The declared-scope registry (built with the composition), the rail registry (built by the tick) and any other: all carry it.
      expect(seen.registries.length).toBeGreaterThanOrEqual(2)
      for (const r of seen.registries) expect(listed(r), 'registry').toEqual(['fixture'])
    } finally {
      await w.dispose()
    }
  })
})
