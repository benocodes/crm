// The release manifest `release.json` ([[OPS210]] D4): which version, commit, wrangler and migrations a server package is. It carries no file checksums
// and nothing verifies the installed files (user ruling 2026-11-29, #210): npm checks the tarball it downloads.
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'

export interface ReleaseManifest {
  name: string
  version: string
  commit: string
  built_at: string
  wrangler: string
  compatibility_date: string
  node: string
  migrations: { name: string; sha256: string }[]
  /** The control-plane database's compiled migrations ([[OPS260]] D14), shipped under `control-migrations/` and applied to `CONTROL_DB`; their own list, their own tracker. */
  control_migrations: { name: string; sha256: string }[]
}
export interface ManifestInput {
  /** The published package name, `@vibase/server-d1` ([[OPS240]] D4). */
  name: string
  version: string
  commit: string
  builtAt: string
  wrangler: string
  compatibilityDate: string
  node: string
  migrations: readonly { name: string; sha256: string }[]
  controlMigrations: readonly { name: string; sha256: string }[]
}

export const sha256 = (bytes: Uint8Array | string): string => createHash('sha256').update(bytes).digest('hex')

/** Every file under `dir`, as sorted posix paths relative to it. */
export function listFiles(dir: string): string[] {
  const out: string[] = []
  const walk = (rel: string) => {
    for (const e of readdirSync(join(dir, rel), { withFileTypes: true })) {
      const r = rel === '' ? e.name : `${rel}/${e.name}`
      if (e.isDirectory()) walk(r)
      else out.push(r)
    }
  }
  walk('')
  return out.sort()
}

export function buildReleaseManifest(i: ManifestInput): ReleaseManifest {
  return {
    name: i.name,
    version: i.version,
    commit: i.commit,
    built_at: i.builtAt,
    wrangler: i.wrangler,
    compatibility_date: i.compatibilityDate,
    node: i.node,
    migrations: i.migrations.map((m) => ({ name: m.name, sha256: m.sha256 })),
    control_migrations: i.controlMigrations.map((m) => ({ name: m.name, sha256: m.sha256 })),
  }
}

/** The `release.json` of the package in `dir`, or null when `dir` has none (it is not a built server package). */
export function readRelease(dir: string): ReleaseManifest | null {
  const path = join(dir, 'release.json')
  return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as ReleaseManifest) : null
}
