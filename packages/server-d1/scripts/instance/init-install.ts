// The pieces `init`'s modes share ([[DX956]] D5, D8): the pin, the install, the git hint.
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { releaseVersion } from './folder-package.js'
import type { PackageManager } from './package-manager.js'
import { InstanceRefusal, type InstanceDeps } from './types.js'

export const EXIT_DONE = 0
export const EXIT_REFUSED = 2
/** A step failed after a write began (the install): the folder's files are there, `init` again finishes the job. */
export const EXIT_FAILED = 3

/** D5: `--package <spec>` verbatim, else the exact version of the copy that runs `init`. */
export function pinFor(deps: InstanceDeps, packageFlag: string | undefined): string {
  if (packageFlag !== undefined) {
    if (packageFlag.trim() === '')
      throw new InstanceRefusal('--package needs a value: a version, or a path or URL to a package')
    return packageFlag
  }
  const v = releaseVersion(deps.packageDir)
  if (v === null)
    throw new InstanceRefusal(
      `cannot read the release of ${deps.packageDir}: init pins the version that runs it (or pass --package <spec>)`,
    )
  return v
}

/** Installs the folder's dependencies with the package manager; a failure is said once and is `EXIT_FAILED`. `null`: installed. */
export function installFolder(deps: InstanceDeps, dir: string, pm: PackageManager): number | null {
  deps.out(`init: installing with ${pm} install`)
  const r = deps.spawn(pm, ['install'], { cwd: dir })
  if (r.status === 0) return null
  deps.err(
    `vibase-server init: ${pm} install failed (exit ${r.status ?? 'none'}); the folder's files are written: fix the install, then run init again in this folder`,
  )
  return EXIT_FAILED
}

/** True when `dir` or a parent holds a `.git`. */
export function inGitRepository(dir: string): boolean {
  for (let d = dir; ; d = dirname(d)) {
    if (existsSync(join(d, '.git'))) return true
    if (dirname(d) === d) return false
  }
}

/** The commit the guard of the deploying commands asks for ([[OPS1044]] D8, 1044.26): the files `init` wrote are untracked until it is made. */
export const INIT_COMMIT_LINE =
  '  git add -A && git commit -m "Vibase instance folder"   (the deploying commands refuse a folder with uncommitted files, so commit it first)'

/** The closing lines of a mode that wrote a folder: `git init` when there is no repository (`init` never runs git), the commit, then the next commands (`first`, and `then`). */
export function nextLines(dir: string, first: string, then: string[] = []): string[] {
  return [
    'next:',
    ...(inGitRepository(dir) ? [] : ['  git init   (this folder is not a git repository; init never runs git)']),
    INIT_COMMIT_LINE,
    `  ${first}`,
    ...then,
  ]
}
