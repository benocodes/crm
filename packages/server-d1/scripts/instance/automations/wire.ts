// The real ports of the automation commands ([[DX995]]): the declaration reader, the Worker build and the `vibase` child, over the instance commands' deps.
import { createVibaseRegistry, defineCustomObject, eventTypeNames } from '@vibase/api'
import type { SchemaFileRun } from '../schema-file.js'
import type { InstanceDeps } from '../types.js'
import { makeSharedBuilder } from './build-shared.js'
import type { AutomationDeps } from './ports.js'
import { automationNames, makeReader } from './reader.js'
import crossSpawn from 'cross-spawn'
import { placeAutomations } from './placement.js'
import { deployKeys } from './deploy-key.js'
import { vibaseRunner } from './vibase-cli.js'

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

/** `git rev-parse HEAD` in the folder: `null` outside a repository, with no commit, or with no git ([[AGT1043]] D6). */
export function gitHead(folderDir: string): string | null {
  const r = crossSpawn.sync('git', ['rev-parse', 'HEAD'], { cwd: folderDir, encoding: 'utf8' })
  const sha = r.status === 0 ? String(r.stdout ?? '').trim() : ''
  return /^[0-9a-f]{40,64}$/.test(sha) ? sha : null
}

export function automationDeps(deps: InstanceDeps): AutomationDeps {
  const reader = makeReader(deps)
  return {
    runVibase: vibaseRunner(deps.packageDir),
    openDeployKeys: (o) => deployKeys(deps, o),
    gitHead,
    declarations: reader.declarations,
    buildShared: makeSharedBuilder(deps, reader.read),
    place: placeAutomations,
    fileNames: automationNames,
    packageEventTypes: packageEventTypesOf,
    ...deps,
  }
}
