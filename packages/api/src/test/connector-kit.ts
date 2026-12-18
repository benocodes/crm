// Test-only ([[CHN1071]]). The action kit with connectors installed: the real host (real pipeline, in-memory object store), the registry that carries `messages.inject`, the routing transport for connector sends and a runner
// over them. Fixture connectors are plain objects of the shape `InstalledConnector` asks for.
import { uuidv7 } from '@vibase/storage'
import { createConnectorHost, type ConnectorHostApi } from '../connectors/host.js'
import { connectorTransport } from '../connectors/transport.js'
import type { InstalledConnector } from '../connections/installed.js'
import type { TransportRegistry } from '../executions/transport.js'
import { runDueExecutions, type RailDeps } from '../executions/runner.js'
import { memoryObjectStore, type ObjectStore } from '../objects/store.js'
import { createVibaseRegistry } from '../operations.js'
import { openActionKit, type ActionKit } from './action-kit.js'
import { nodeStreams } from './streams.js'

export interface ConnectorKit extends ActionKit {
  objects: ObjectStore & { list(prefix: string): Promise<string[]> }
  connectors: InstalledConnector[]
  hostFor: (c: InstalledConnector) => ConnectorHostApi
  deps: RailDeps
  runDue(): Promise<{ attempted: number }>
  /** A connection of `connector` to `address`, made through `connections.create` as the kit's owner; answers its id. */
  connect(connector: InstalledConnector, address: string, capabilities?: string[]): Promise<string>
}

export async function openConnectorKit(
  opts: { connectors: InstalledConnector[]; now?: Date; extraTransports?: TransportRegistry } = { connectors: [] },
): Promise<ConnectorKit> {
  const objects = memoryObjectStore() as ConnectorKit['objects']
  const ports = {
    settings: async () => ({}),
    credential: async () => null,
    storeCredential: async () => undefined,
  }
  const holder: { k?: ActionKit } = {}
  const k = () => holder.k!
  const hostFor = (c: InstalledConnector) =>
    createConnectorHost(
      {
        binding: k().binding,
        organizationId: k().organizationId,
        objects,
        streams: nodeStreams(),
        clock: () => k().now(),
        newId: () => uuidv7(k().now()),
        randomBytes: (n) => crypto.getRandomValues(new Uint8Array(n)),
        ports,
      },
      c,
    )
  const registry = createVibaseRegistry({ connectors: opts.connectors, connectorHost: hostFor })
  const transports: TransportRegistry = {
    ...opts.extraTransports,
    connector: {
      resolve: async () =>
        connectorTransport({
          binding: k().binding,
          organizationId: k().organizationId,
          connectors: opts.connectors,
          hostFor,
          objects,
        }),
    },
  }
  const base = await openActionKit({
    ...(opts.now ? { now: opts.now } : {}),
    registry,
    objects,
    executions: { transports, start: () => undefined },
  })
  holder.k = base
  const deps: RailDeps = {
    get binding() {
      return base.binding
    },
    registry,
    transports,
    clock: () => base.now(),
    newId: () => uuidv7(base.now()),
  }
  const kit = Object.create(base, {
    objects: { value: objects },
    connectors: { value: opts.connectors },
    hostFor: { value: hostFor },
    deps: { value: deps },
    runDue: { value: () => runDueExecutions(deps) },
    connect: {
      value: async (connector: InstalledConnector, address: string, capabilities?: string[]) => {
        const out = await base.call(base.owner, 'POST', '/meta/v1/connections', {
          connector: connector.id,
          address,
          ...(capabilities ? { capabilities } : {}),
        })
        if (out.status !== 201)
          throw new Error(`connections.create answered ${out.status}: ${JSON.stringify(out.body)}`)
        return out.body.id as string
      },
    },
  })
  return kit as ConnectorKit
}
