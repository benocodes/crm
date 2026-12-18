import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineConnector, defineProvider, type CapturedMessage, type ConnectorHost } from '@vibase/connector'
import { fakeR2Bucket } from '@vibase/api/test/objects'
import { nodeStreams } from '@vibase/api/test/streams'
import { MIGRATIONS } from '@vibase/storage-d1'
import { createMigrationTracker, recordMigrations } from '@vibase/storage-d1/test'
import { composeD1Worker, openWorkerPair, type WorkerPair } from './test/kit.js'
import { betterAuthOwner, type BetterAuthOwner } from './test/better-auth-owner.js'

// [[CHN1072]] group 3 (1072.2, D9): a connector Workflow class exported through core's wrapper receives the host bound to its connector as its third argument. `instance.js` is replaced by the composition over a
// real D1 with Node's stream primitives (workerd's exist only in workerd; the real bridge runs in group 9).
vi.mock('cloudflare:workers', () => ({
  waitUntil: () => {},
  WorkflowEntrypoint: class {
    constructor(
      protected ctx: unknown,
      protected env: unknown,
    ) {}
  },
}))
vi.mock('./schema-file-text.js', () => ({ schemaFileText: '{ "version": 1, "define": {} }' }))
let w: WorkerPair
let owner: BetterAuthOwner
let installedList: unknown[] = []
const bucket = fakeR2Bucket()
vi.mock('./instance.js', () => ({
  connectorHost: (env: never, id: string) =>
    composeD1Worker(env, { connectors: installedList as never, streams: nodeStreams() } as never).connectorHost(id),
}))
beforeAll(async () => {
  w = await openWorkerPair()
})
afterAll(() => w.dispose())

const mail = (id: string): CapturedMessage => ({
  provider_message_id: id,
  provider_thread_id: `t-${id}`,
  external_id: `<${id}@flow.test>`,
  in_reply_to: null,
  thread_hints: [],
  occurred_at: '2026-12-01T09:00:00.000Z',
  subject: 'From a Workflow',
  participants: [
    { kind: 'email', value: 'ann@example.test', role: 'from' },
    { kind: 'email', value: 'own@flow.test', role: 'to' },
  ],
  sent_by_connection: false,
  text: 'hello',
  attachments: [],
  original: { bytes: new TextEncoder().encode('raw'), ext: 'eml', content_type: 'message/rfc822' },
})
// A plain class, as the reader's Node child can load it (it has no `cloudflare:workers`): core's wrapper constructs it with the Workflow's own ctx and env and calls its run.
class Flow {
  constructor(
    protected ctx: unknown,
    protected env: Record<string, unknown>,
  ) {}
  async run(event: { payload: { connection: string; message: string } }, _step: unknown, host: ConnectorHost) {
    if (event.payload.message === 'env') return { sawDb: 'DB' in this.env }
    const [own] = await host.connections()
    const target = event.payload.connection === 'own' ? own!.id : event.payload.connection
    return host.capture(target, [mail(event.payload.message)])
  }
}
const make = (id: string) =>
  defineConnector({
    id,
    provider: defineProvider({ id: `${id}-co` }),
    channels: ['email'],
    capabilities: ['capture'],
    connect: async (input) => ({ account_id: input.address, capabilities: input.capabilities }),
    workflows: { flow: Flow as never },
  })
const first = make('first')
const second = make('second')

const rows = async (sql: string) => ((await w.d1.prepare(sql).all()).results ?? []) as Array<Record<string, unknown>>
let core: typeof import('./core.js')
const connectionIds: Record<string, string> = {}
beforeEach(async () => {
  vi.resetModules()
  await w.reset()
  await w.d1.prepare('drop table if exists d1_migrations').run()
  owner = await betterAuthOwner(w)
  await createMigrationTracker(w.d1)
  await recordMigrations(
    w.d1,
    MIGRATIONS.map((m) => m.name),
  )
  installedList = [first, second]
  const worker = composeD1Worker(
    { DB: w.d1, BODIES: bucket, ...owner.env } as never,
    {
      connectors: installedList as never,
      streams: nodeStreams(),
    } as never,
  )
  for (const id of ['first', 'second']) {
    const res = await worker.fetch(
      new Request('https://w.test/meta/v1/connections', {
        method: 'POST',
        headers: { authorization: `Bearer ${await owner.token()}`, 'content-type': 'application/json' },
        body: JSON.stringify({ connector: id, address: `${id}@flow.test` }),
      }),
    )
    expect(res.status, await res.clone().text()).toBe(201)
    connectionIds[id] = ((await res.json()) as { id: string }).id
  }
  core = await import('./core.js')
  core.createInstanceWorker(installedList as never)
})
afterEach(() => vi.resetModules())

const env = () => ({ DB: w.d1, BODIES: bucket, ...owner.env }) as never
const run = (connector: typeof first, payload: Record<string, string>) => {
  const Wrapped = core.connectorWorkflow(connector as never, 'flow') as unknown as new (
    ctx: unknown,
    env: unknown,
  ) => { run(event: unknown, step: unknown): Promise<unknown> }
  return new Wrapped({}, env()).run({ payload, timestamp: new Date(), instanceId: 'i1' }, {})
}

describe('CHN1072 group 3: a wrapped connector Workflow class', () => {
  it('receives a host bound to its connector: its capture lands on that connector’s connection', async () => {
    expect(await run(first, { connection: 'own', message: 'm1' })).toEqual({ captured: 1, existing: 0, skipped: 0 })
    expect(await rows('select connection_id, provider_message_id from message_sources')).toEqual([
      { connection_id: connectionIds.first, provider_message_id: 'm1' },
    ])
  })
  it('the second connector’s class is bound to the second connector, not the first in the list', async () => {
    await run(second, { connection: 'own', message: 'm2' })
    expect(await rows('select connection_id from message_sources')).toEqual([{ connection_id: connectionIds.second }])
  })
  it('a capture on another connector’s connection is refused connection_not_owned', async () => {
    await expect(run(first, { connection: connectionIds.second!, message: 'm3' })).rejects.toMatchObject({
      code: 'connection_not_owned',
    })
    expect(await rows('select 1 from message_sources')).toEqual([])
  })
  it('constructs the connector’s class with the Workflow’s own ctx and env, and returns the connector’s answer', async () => {
    expect(await run(first, { connection: 'own', message: 'env' })).toEqual({ sawDb: true })
  })
})
