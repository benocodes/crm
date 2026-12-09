// `vibase-server init --from <env>` ([[DX956]] D10): the one-time move of an instance this machine already manages (`instances/<env>.json`) into an empty folder. Local only: no network.
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { envNameProblem } from '../setup/args.js'
import { FOLDER_SCHEMA_FILE } from './folder.js'
import { EMPTY_SCHEMA_FILE, loadSchemaFile } from './schema-file.js'
import { createFileExclusive, instancesDir, parseAnySettings, SETTINGS_FILE } from './settings.js'
import { agentFilesToWrite } from './agent-files.js'
import { folderPackageName, writeFolderBasics, PACKAGE_JSON } from './folder-package.js'
import { EXIT_DONE, installFolder, nextLines, pinFor } from './init-install.js'
import { getPkgManager } from './package-manager.js'
import { confirmProceed, ABORT_LINE } from './prompt.js'
import { InstanceRefusal, type InstanceDeps } from './types.js'

export interface FromRecord {
  /** `vibase.json`'s text: the old record without `version` and `schema`. */
  settingsText: string
  /** `vibase.schema.json`'s content: the named file byte for byte, else the empty declaration. */
  schemaBytes: Buffer | string
  env: string
  source: string
}

/** Reads and judges everything the move needs before anything is written (a refusal here leaves the folder and `<env>.json` as they were). */
export function readFromRecord(fromEnv: string, deps: InstanceDeps): FromRecord {
  const bad = envNameProblem(fromEnv)
  if (bad) throw new InstanceRefusal(`--from ${fromEnv}: ${bad}`)
  const dir = instancesDir(deps.env, deps.homedir)
  const source = join(dir, `${fromEnv}.json`)
  if (!existsSync(source))
    throw new InstanceRefusal(`--from ${fromEnv}: there is no ${source} on this machine: nothing to move`)
  let json: Record<string, unknown>
  try {
    const parsed: unknown = JSON.parse(readFileSync(source, 'utf8'))
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('not an object')
    json = parsed as Record<string, unknown>
  } catch {
    throw new InstanceRefusal(`${source}: not valid JSON (a settings record is one JSON object)`)
  }
  const { version, schema, ...rest } = json
  if (version !== undefined && version !== 1)
    throw new InstanceRefusal(`${source}: version ${JSON.stringify(version)} is not known (only 1)`)
  if (schema !== undefined && (typeof schema !== 'string' || schema === ''))
    throw new InstanceRefusal(`${source}: schema must be the path of a schema file`)
  // The old record's own checks, on what the new file will hold (either shape; `setup` may still add `control_d1`).
  const settingsText = `${JSON.stringify(rest, null, 2)}\n`
  parseAnySettings(settingsText, source, { allowNoControl: true })
  let schemaBytes: Buffer | string = EMPTY_SCHEMA_FILE
  if (schema !== undefined) schemaBytes = loadSchemaFile(resolve(dirname(source), schema)).bytes
  return { settingsText, schemaBytes, env: rest.env as string, source }
}

export async function moveInto(
  v: { package?: string; yes?: boolean },
  fromEnv: string,
  deps: InstanceDeps,
): Promise<number> {
  const rec = readFromRecord(fromEnv, deps)
  const pin = pinFor(deps, v.package)
  const dir = deps.cwd
  const pm = getPkgManager(deps.env.npm_config_user_agent, dir, 'agent')
  const agentFiles = agentFilesToWrite(dir)
  for (const f of [SETTINGS_FILE, FOLDER_SCHEMA_FILE, PACKAGE_JSON, ...agentFiles])
    deps.out(`init: will write ${join(dir, f)}`)
  deps.out(`init: will remove ${rec.source} (the settings move into the folder; ${fromEnv}.env stays)`)
  deps.out(`init: will install with ${pm}`)
  if (!(await confirmProceed(deps, v.yes === true))) {
    deps.out(ABORT_LINE)
    return EXIT_DONE
  }
  const undo: (() => void)[] = []
  try {
    createFileExclusive(join(dir, SETTINGS_FILE), rec.settingsText)
    undo.push(() => rmSync(join(dir, SETTINGS_FILE), { force: true }))
    createFileExclusive(join(dir, FOLDER_SCHEMA_FILE), rec.schemaBytes)
    undo.push(() => rmSync(join(dir, FOLDER_SCHEMA_FILE), { force: true }))
    undo.push(writeFolderBasics(dir, { name: folderPackageName(dir, rec.env), pin, pnpm: pm === 'pnpm' }))
  } catch (e) {
    undo.reverse().forEach((u) => u())
    throw e
  }
  // Last of the writes: the old file goes only once the folder holds everything it carried.
  rmSync(rec.source)
  for (const f of [SETTINGS_FILE, FOLDER_SCHEMA_FILE, '.gitignore', PACKAGE_JSON, ...agentFiles])
    deps.out(`wrote ${join(dir, f)}`)
  deps.out(`removed ${rec.source}; ${fromEnv}.env stays where it is`)
  deps.out(`${SETTINGS_FILE} is new here: commit it`)
  const failed = installFolder(deps, dir, pm)
  if (failed !== null) return failed
  for (const l of nextLines(dir, 'npx vibase-server status')) deps.out(l)
  return EXIT_DONE
}
