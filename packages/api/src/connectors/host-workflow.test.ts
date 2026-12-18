import { describe, expect, it } from 'vitest'
import { ConnectorHostError, connectorWorkflowBinding, createConnectorHost, type ConnectorHostPorts } from './host.js'

// CHN1072 group 3 (1072.6, D15): `host.workflow(name)` answers the binding of a Workflow the calling connector declared, `workflow_unknown` for any other name, `workflow_unavailable` for a declared one whose binding
// is missing from the env. It reads no database.
const ports: ConnectorHostPorts = {
  settings: async () => ({}),
  credential: async () => null,
  storeCredential: async () => undefined,
}
class Flow {}
const mine = { id: 'my-co', provider: { id: 'p' }, workflows: { 'sync-all': Flow } }
const theirs = { id: 'theirs', provider: { id: 'q' }, workflows: { backfill: Flow } }
const binding = {
  created: [] as unknown[],
  create: async (o: unknown) => void binding.created.push(o),
  get: async () => ({}),
}
const hostFor = (
  c: typeof mine | typeof theirs | { id: string; provider: { id: string } },
  env: Record<string, unknown>,
) =>
  createConnectorHost(
    {
      binding: {} as never,
      organizationId: 'o',
      objects: {} as never,
      streams: {} as never,
      clock: () => new Date(),
      newId: () => 'id',
      randomBytes: (n) => new Uint8Array(n),
      ports,
      workflowBinding: (id, key) => env[connectorWorkflowBinding(id, key)],
    },
    c,
  )
const code = (f: () => unknown): string => {
  try {
    f()
  } catch (e) {
    if (e instanceof ConnectorHostError) return e.code
    throw e
  }
  return 'no refusal'
}

describe('connectorWorkflowBinding', () => {
  it('upper-cases the id and the key and turns - into _', () => {
    expect(connectorWorkflowBinding('my-co', 'sync-all')).toBe('CONNECTOR_MY_CO_SYNC_ALL')
  })
})

describe('host.workflow', () => {
  const env = { CONNECTOR_MY_CO_SYNC_ALL: binding, CONNECTOR_THEIRS_BACKFILL: binding }
  it('a name the connector declared answers the env binding: a create reaches it', async () => {
    const wf = hostFor(mine, env).workflow('sync-all') as typeof binding
    await wf.create({ id: 'r1' })
    expect(binding.created).toEqual([{ id: 'r1' }])
  })
  it('an undeclared name, and another connector’s name, are workflow_unknown', () => {
    expect(code(() => hostFor(mine, env).workflow('nope'))).toBe('workflow_unknown')
    expect(code(() => hostFor(mine, env).workflow('backfill'))).toBe('workflow_unknown')
    expect(code(() => hostFor({ id: 'plain', provider: { id: 'p' } }, env).workflow('sync-all'))).toBe(
      'workflow_unknown',
    )
  })
  it('a declared name whose binding is missing from the env is workflow_unavailable', () => {
    expect(code(() => hostFor(mine, {}).workflow('sync-all'))).toBe('workflow_unavailable')
  })
})
