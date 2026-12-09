// The package manager `init` installs with ([[DX956]] D5): the one that ran it (`npm_config_user_agent`, as create-next-app's `getPkgManager`, copied with attribution: it is not
// published), else the lockfile present in the folder, else npm. A folder that already has a lockfile (a clone, D9) is installed with that lockfile's manager first: `npx` always says npm.
import { existsSync } from 'node:fs'
import { join } from 'node:path'

export type PackageManager = 'npm' | 'pnpm' | 'yarn' | 'bun'

const LOCKFILES: ReadonlyArray<[string, PackageManager]> = [
  ['package-lock.json', 'npm'],
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
]

export function agentManager(userAgent: string | undefined): PackageManager | null {
  const name = userAgent?.split(' ')[0]?.split('/')[0]
  return name === 'pnpm' || name === 'yarn' || name === 'bun' || name === 'npm' ? name : null
}
export function lockfileManager(dir: string): PackageManager | null {
  return LOCKFILES.find(([f]) => existsSync(join(dir, f)))?.[1] ?? null
}

/** `first`: which source wins when both name one (`agent` for a new folder, `lockfile` for an existing one). */
export function getPkgManager(userAgent: string | undefined, dir: string, first: 'agent' | 'lockfile'): PackageManager {
  const a = agentManager(userAgent)
  const l = lockfileManager(dir)
  return (first === 'agent' ? (a ?? l) : (l ?? a)) ?? 'npm'
}

/** What pnpm needs to run the folder's wrangler: it blocks dependency build scripts by default. */
export const PNPM_BUILT_DEPENDENCIES = ['esbuild', 'workerd']
