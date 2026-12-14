// The real ports of the automation commands ([[DX995]]): the declaration reader, the Worker build and the `vibase` child, over the instance commands' deps.
import { createVibaseRegistry, defineCustomObject, eventTypeNames } from '@vibase/api'
import type { SchemaFileRun } from '../schema-file.js'
import type { InstanceDeps } from '../types.js'
import { makeBuilder } from './build.js'
import type { AutomationDeps } from './ports.js'
import { automationNames, makeReader } from './reader.js'
import { spawnVibase } from './vibase-cli.js'

/** The event types the deployed server will publish: the registry the Worker builds from the run's schema file (`src/schema-file-module.ts`: the objects through `defineCustomObject`, the `extend`), so a custom object's events count ([[DX1016]] 1016.17). */
export function packageEventTypesOf(schema: SchemaFileRun | null): string[] {
  if (schema === null) return eventTypeNames(createVibaseRegistry())
  const keys = Object.keys(schema.objects).sort()
  return eventTypeNames(
    createVibaseRegistry({
      definitions: keys.map((k) => defineCustomObject(k, schema.objects[k]!)),
      extend: schema.extend,
    }),
  )
}

export function automationDeps(deps: InstanceDeps): AutomationDeps {
  const reader = makeReader(deps)
  return {
    runVibase: spawnVibase,
    declarations: reader.declarations,
    buildWorker: makeBuilder(deps, reader.read),
    fileNames: automationNames,
    packageEventTypes: packageEventTypesOf,
    ...deps,
  }
}
