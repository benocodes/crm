// The real ports of the automation commands ([[DX995]]): the declaration reader, the Worker build and the `vibase` child, over the instance commands' deps.
import type { InstanceDeps } from '../types.js'
import { makeBuilder } from './build.js'
import type { AutomationDeps } from './ports.js'
import { makeReader } from './reader.js'
import { spawnVibase } from './vibase-cli.js'

export function automationDeps(deps: InstanceDeps): AutomationDeps {
  const reader = makeReader(deps)
  return {
    runVibase: spawnVibase,
    declarations: reader.declarations,
    buildWorker: makeBuilder(deps, reader.read),
    ...deps,
  }
}
