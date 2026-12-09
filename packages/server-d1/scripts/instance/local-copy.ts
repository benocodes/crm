// [[DX956]] D6: every command but `init`, `link` (interim), `button-install`, `help` and `--version` runs only from the instance folder's installed copy of the package. The check
// compares the running package's real path with the real path of `@vibase/server-d1` as the folder's `package.json` resolves it (never the versions alone: the same version at another path is another copy).
import { findInstanceFolder } from './folder.js'
import { readFolderPin, realDir, releaseVersion } from './folder-package.js'
import { InstanceRefusal, type InstanceDeps } from './types.js'

/** The commands that run outside a folder's copy: `init` and `link` create the folder, `button-install` runs in Cloudflare's build. */
export const FOLDERLESS_COMMANDS: readonly string[] = ['init', 'link', 'button-install']

/** Refuses (an `InstanceRefusal`) unless this process is the folder's own copy; no network call, no read of secrets. */
export function requireFolderCopy(command: string, deps: InstanceDeps): void {
  const folder = findInstanceFolder(deps)
  const own = deps.folderPackageDir(folder.dir)
  if (own === null)
    throw new InstanceRefusal(
      `the folder's @vibase/server-d1 is not installed: run npx @vibase/server-d1@${readFolderPin(folder.dir) ?? '<pinned>'} init (it installs and sets up this machine)`,
    )
  if (realDir(own) === realDir(deps.packageDir)) return
  const here = releaseVersion(deps.packageDir) ?? 'unknown version'
  const there = releaseVersion(own) ?? 'unknown version'
  throw new InstanceRefusal(
    `this is not the instance folder's copy of vibase-server (running ${here} from ${realDir(deps.packageDir)}; the folder's is ${there} at ${realDir(own)}): run npx vibase-server ${command}`,
  )
}
