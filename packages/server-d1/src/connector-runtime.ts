import { routeEvent } from '@vibase/connector'
import {
  createConnectorHost,
  type ConnectorHostApi,
  type ConnectorHostPorts,
  type ConnectorIngressDeps,
  type InstalledConnector,
  type BuiltIns,
  type ObjectStore,
  type StreamPrimitives,
} from '@vibase/api'
import type { D1Binding } from '@vibase/storage'

// [[CHN1070]] D15, D18: what the composition hands the ingress route: the installed list, the kit's routing function and a host factory bound to one connector. The settings and credential ports come from the
// composition (it holds the control store and the sealing key); nothing here names either.
export interface ConnectorRuntimeDeps {
  binding: D1Binding
  connectors: readonly InstalledConnector[]
  ports: ConnectorHostPorts
  objects: ObjectStore
  /** The stream primitives, or a function that makes them when a host is built: workerd's exist only in workerd, so a composition built under Node passes the function and never calls it ([[CHN1071]]). */
  streams: StreamPrimitives | (() => StreamPrimitives)
  clock: () => Date
  newId: () => string
  randomBytes: (n: number) => Uint8Array
  builtIns?: BuiltIns
  /** [[CHN1072]] 1072.6: the env's Workflow binding of a connector's declared key, for `host.workflow`. */
  workflowBinding?: (connectorId: string, key: string) => unknown
}

/** [[CHN1071]]: the host bound to one connector, for the ingress, `messages.inject`, the `disconnected` call and the connector transport: one factory, so every path a connector is called by hands it the same host. */
export function connectorHostFactory(d: ConnectorRuntimeDeps): (connector: InstalledConnector) => ConnectorHostApi {
  return (connector) =>
    createConnectorHost(
      {
        binding: d.binding,
        organizationId: d.binding.organizationId,
        objects: d.objects,
        streams: typeof d.streams === 'function' ? d.streams() : d.streams,
        clock: d.clock,
        newId: d.newId,
        randomBytes: d.randomBytes,
        ...(d.builtIns ? { builtIns: d.builtIns } : {}),
        ports: d.ports,
        ...(d.workflowBinding ? { workflowBinding: d.workflowBinding } : {}),
      },
      connector,
    )
}

export function connectorIngressDeps(d: ConnectorRuntimeDeps): ConnectorIngressDeps {
  return {
    connectors: d.connectors,
    route: (list, event) => routeEvent(list as never, event as never) as InstalledConnector | undefined,
    settings: d.ports.settings,
    hostFor: connectorHostFactory(d),
  }
}
