import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { usage } from './errors.js'

/** The instance file's name ([[DX956]] D1). Reimplemented here: the client cannot import the server package ([[DX957]] D1). */
export const INSTANCE_FILE = 'vibase.json'

/** The server package's own rule for `api_host`: a bare host, no scheme, port or path. */
const BARE_HOST = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/i

/** What the client reads of the instance file: `api_host` and `env` (`stage` only to refuse an init file). Nothing else is read or echoed. */
export interface FolderInstance {
  /** Absolute path of the file, named by every refusal. */
  path: string
  /** `https://<api_host>`, not yet through `serverOrigin`. */
  server: string
  /** The file's `env` when it is a string; whether it is a valid profile name is judged by the caller. */
  env?: string
}

/** D1: `vibase.json` in `cwd`, else each parent up to the root; the nearest wins. */
export function findInstanceFile(cwd: string): string | undefined {
  let dir = resolve(cwd)
  for (;;) {
    const p = join(dir, INSTANCE_FILE)
    if (existsSync(p)) return p
    const parent = dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
}

/** D1, D4: the folder's instance, or `undefined` when no file is found; a bad file is refused (exit 2) naming its path and never echoing its contents. */
export function readFolderInstance(cwd: string): FolderInstance | undefined {
  const path = findInstanceFile(cwd)
  if (path === undefined) return undefined
  const invalid = (problem: string) =>
    usage(`${path} is not a usable instance file: ${problem}`, 'instance_file_invalid')
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    throw invalid('it is not readable JSON')
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw invalid('it must be a JSON object')
  const o = raw as Record<string, unknown>
  if (o.stage !== undefined)
    throw usage(`${path} is not set up yet: run npx vibase-server setup`, 'instance_not_set_up')
  if (typeof o.api_host !== 'string' || !BARE_HOST.test(o.api_host))
    throw invalid('api_host must be a bare host such as crm.example.com (no scheme, port or path)')
  return { path, server: `https://${o.api_host}`, ...(typeof o.env === 'string' ? { env: o.env } : {}) }
}
