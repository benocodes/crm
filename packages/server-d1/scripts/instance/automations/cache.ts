// Where an automation's generated files live and what the folder must hold to build one ([[DX992]] D11, [[DX991]] D9).
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parse } from 'jsonc-parser'
import { InstanceRefusal } from '../types.js'

/** D11: never committed; module resolution from the folder reaches the folder's `node_modules`. */
export const cacheDir = (folderDir: string, name: string): string =>
  join(folderDir, 'node_modules', '.cache', 'vibase', 'automations', name)

export const HELPER = '@vibase/automation'
export const HELPER_MISSING = `${HELPER} is not installed in this folder: run \`npm install ${HELPER}\` (or your package manager's equivalent), then deploy again`

/** The helper is installed when some `node_modules` at or above the folder holds it (a workspace link counts). */
export function requireHelper(folderDir: string): void {
  for (let dir = folderDir; ; dir = dirname(dir)) {
    if (existsSync(join(dir, 'node_modules', '@vibase', 'automation', 'package.json'))) return
    if (dirname(dir) === dir) throw new InstanceRefusal(HELPER_MISSING)
  }
}

/** The package's own base config (the release's `wrangler.base.jsonc`; the repo's `wrangler.jsonc` in a source checkout) is where `compatibility_date` comes from. */
export function baseCompatibilityDate(packageDir: string): string {
  for (const file of ['wrangler.base.jsonc', 'wrangler.jsonc']) {
    const path = join(packageDir, file)
    if (!existsSync(path)) continue
    const date = (parse(readFileSync(path, 'utf8')) as { compatibility_date?: unknown }).compatibility_date
    if (typeof date === 'string') return date
  }
  throw new InstanceRefusal(
    `the package at ${packageDir} has no base wrangler config with a compatibility_date: reinstall it`,
  )
}

/** The version of this vibase-server, which is the version of `@vibase/automation` it reads. */
export function serverVersion(packageDir: string): string {
  try {
    return String((JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')) as { version?: unknown }).version)
  } catch {
    return 'latest'
  }
}

/** DX1051 D6: the shared automations Worker's build folder, beside the per-automation ones, never committed. */
export const sharedCacheDir = (folderDir: string, worker?: string): string =>
  join(
    folderDir,
    'node_modules',
    '.cache',
    'vibase',
    worker === undefined ? 'automations-worker' : `automations-worker-${worker}`,
  )
