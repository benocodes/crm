// `vibase-server init` in a Vibase folder, a fresh clone ([[DX956]] D9): sets up this machine for the instance. Safe to run again.
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { findInstanceFolder, secretsPathFor } from './folder.js'
import { realDir } from './folder-package.js'
import { EXIT_REFUSED, installFolder } from './init-install.js'
import { getPkgManager } from './package-manager.js'
import { createSecretsFile } from './secrets-file.js'
import { emptySecretsText } from './secrets.js'
import { loadAnySettings, SETTINGS_FILE } from './settings.js'
import { runStatus } from './status.js'
import { InstanceRefusal, type InstanceDeps } from './types.js'

const SERVER_ENTRY = join('cli', 'server.js')

/** `argv`: the arguments as given (the hand-over repeats them); `secretsFile`: the `--secrets-file` value. */
export async function setUpThisMachine(
  argv: string[],
  secretsFile: string | undefined,
  deps: InstanceDeps,
): Promise<number> {
  const dir = deps.cwd
  // 1. Not the folder's installed copy: install (the lockfile's manager first), then hand over with the same arguments.
  let copy = deps.folderPackageDir(dir)
  if (copy === null) {
    const failed = installFolder(deps, dir, getPkgManager(deps.env.npm_config_user_agent, dir, 'lockfile'))
    if (failed !== null) return failed
    copy = deps.folderPackageDir(dir)
    if (copy === null)
      throw new InstanceRefusal(
        "the install finished but the folder's @vibase/server-d1 is still not installed: check the folder's package.json",
      )
  }
  if (realDir(copy) !== realDir(deps.packageDir)) {
    const r = deps.spawn(process.execPath, [join(copy, SERVER_ENTRY), 'init', ...argv], { cwd: dir })
    return r.status ?? EXIT_REFUSED
  }
  // 2. The folder's copy: an init-shape record is a folder `setup` has not run in.
  const settingsPath = join(dir, SETTINGS_FILE)
  const parsed = loadAnySettings(settingsPath, { allowNoControl: true })
  if (parsed.kind === 'init')
    throw new InstanceRefusal(
      `not set up yet: run setup on the machine that ran init; its secrets file holds the generated secrets (${parsed.init.env} was only initialised: ${settingsPath})`,
    )
  const settings = parsed.settings
  // 3. No secrets anywhere: the machine file with the two Cloudflare lines empty, and stop. A file that exists is never touched.
  const path = secretsPathFor(findInstanceFolder(deps), settings.env, secretsFile, deps)
  const inEnv = ['CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_API_TOKEN'].every((n) => deps.env[n])
  if (!existsSync(path) && !inEnv) {
    createSecretsFile(path, emptySecretsText(settings.env, settings.api_host))
    deps.out(`wrote ${path} (mode 600)`)
    deps.out(`fill in ${path}, then run npx vibase-server init again`)
    return EXIT_REFUSED
  }
  // 4. The reach checks of `status` (read-only); reachable (at this release or not) is a set-up machine.
  const code = await runStatus(secretsFile === undefined ? [] : ['--secrets-file', secretsFile], deps)
  if (code === 0 || code === 1) {
    deps.out(
      `init: this machine reaches ${settings.env} (https://${settings.api_host}); run npx vibase-server status any time`,
    )
    return 0
  }
  return code
}
