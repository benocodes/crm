import type { ConnectorDeclaration } from '@vibase/connector'

// [[CHN1070]] 1070.2: the installed list of this isolate. `createInstanceWorker(connectors)` holds it here, and the composition (built lazily by `instance.ts`, whichever handler or Workflow class reaches it first)
// reads it when it is built. A module-level value, not a closure of the `fetch` handler: a Workflow class's `workerFor(this.env)` has no list of its own.
let installed: readonly ConnectorDeclaration[] = []

export const setInstalledConnectors = (list: readonly ConnectorDeclaration[]): void => {
  installed = list
}
export const installedConnectors = (): readonly ConnectorDeclaration[] => installed
