// The instance folder ([[DX956]] D1, D3, D4, D12): the nearest `vibase.json` at or above the folder a command runs in. The folder holds the instance's record and its schema file;
// secrets are read from `--secrets-file`, the folder's `.env` when it exists, else the machine's `instances/<env>.env`. Nothing here reads `instances/<env>.json`.
import { existsSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { defaultSecretsPath } from './secrets.js'
import { instancesDir, SETTINGS_FILE } from './settings.js'
import { loadSchemaFile, type SchemaFileRun } from './schema-file.js'
import { readRelease } from '../../../release/src/manifest.js'
import { InstanceRefusal, type InstanceDeps } from './types.js'

/** The schema file's name in the instance folder (D4). */
export const FOLDER_SCHEMA_FILE = 'vibase.schema.json'
/** The owner's optional secrets file in the instance folder (D3). */
export const FOLDER_ENV_FILE = '.env'

export interface InstanceFolder {
  /** Absolute. */
  dir: string
  settingsPath: string
  schemaPath: string
}

const folderAt = (dir: string): InstanceFolder => ({
  dir,
  settingsPath: join(dir, SETTINGS_FILE),
  schemaPath: join(dir, FOLDER_SCHEMA_FILE),
})

/** D12: the old machine layout's instances, by env, for the pointer a refusal carries. Unreadable or absent: none. */
function oldInstances(deps: Pick<InstanceDeps, 'env' | 'homedir'>): string[] {
  try {
    return readdirSync(instancesDir(deps.env, deps.homedir))
      .filter((f) => f.endsWith('.json'))
      .map((f) => f.slice(0, -'.json'.length))
      .sort()
  } catch {
    return []
  }
}

export const NO_FOLDER = `no ${SETTINGS_FILE} in this folder or above: cd into the instance's folder, or create one with vibase-server init`

/** D1: the current folder, else each parent up to the filesystem root; the first holding `vibase.json` is the instance folder. */
export function findInstanceFolder(
  deps: Pick<InstanceDeps, 'cwd' | 'env' | 'homedir'> & { packageDir?: string },
): InstanceFolder {
  let dir = resolve(deps.cwd)
  for (;;) {
    if (existsSync(join(dir, SETTINGS_FILE))) return folderAt(dir)
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  const old = oldInstances(deps)
  const version = (deps.packageDir === undefined ? null : readRelease(deps.packageDir))?.version ?? '<version>'
  // D12: a pointer, not compatibility: nothing reads the old file.
  throw new InstanceRefusal(
    [
      NO_FOLDER,
      ...old.map(
        (env) => `${env}: mkdir <folder> && cd <folder> && npx @vibase/server-d1@${version} init --from ${env}`,
      ),
    ].join('\n'),
  )
}

/** D3: `--secrets-file` when given, else the folder's `.env` when it exists, else the machine's file for `envName`. One path: the files are never merged. */
export function secretsPathFor(
  folder: InstanceFolder,
  envName: string,
  flag: string | undefined,
  deps: Pick<InstanceDeps, 'env' | 'homedir'>,
): string {
  if (flag !== undefined) return flag
  const own = join(folder.dir, FOLDER_ENV_FILE)
  return existsSync(own) ? own : defaultSecretsPath(deps.env, deps.homedir, envName)
}

/** D4: the folder's schema file, validated; a missing file reads as none (the guards judge what none means). */
export function folderSchemaRun(folder: InstanceFolder): SchemaFileRun | null {
  return existsSync(folder.schemaPath) ? loadSchemaFile(folder.schemaPath) : null
}
