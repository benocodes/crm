// The instance folder's own files ([[DX956]] D5, D8): `package.json` (the exact pin), `.gitignore`, and the folder's installed copy of `@vibase/server-d1` ([[DX956]] D6).
import { existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, join } from 'node:path'
import validatePackageName from 'validate-npm-package-name'
import { readRelease } from '../../../release/src/manifest.js'
import { createFileExclusive, SETTINGS_FILE } from './settings.js'
import { PNPM_BUILT_DEPENDENCIES } from './package-manager.js'
import { writeAgentFiles } from './agent-files.js'

export const SERVER_PACKAGE = '@vibase/server-d1'
export const PACKAGE_JSON = 'package.json'
/** [[DX958]] D4: the `skills` CLI the folder's `prepare` runs, at an exact version (npm 2026-12-09; bumped like any dependency). */
export const SKILLS_VERSION = '1.10.1'
/** [[DX958]] D4, 958.19: every install copies the skills the pinned server package ships into the folder: `.agents/skills/` (Codex and the other `.agents` agents) and `.claude/skills/` (Claude Code), and writes `skills-lock.json`.
 * `--no-frozen-lockfile`: with `CI` set, `skills` defaults to a frozen lockfile, and a new folder has none, so init's install failed in CI (the v0.6.0 release check). */
export const SKILLS_PREPARE = 'skills sync -a claude-code -a codex --copy -y --no-frozen-lockfile'
/** What the folder keeps out of git: the owner's secrets, the installed packages, wrangler's local state. */
export const GITIGNORE_LINES = ['.env', 'node_modules/', '.wrangler/']

/** The package name for the folder: its own name when npm accepts it for a new package, else `vibase-<env>`. */
export function folderPackageName(dir: string, env: string): string {
  const own = basename(dir)
  return validatePackageName(own).validForNewPackages ? own : `vibase-${env}`
}

export function packageJsonText(o: { name: string; pin: string; pnpm: boolean }): string {
  return `${JSON.stringify(
    {
      name: o.name,
      private: true,
      engines: { node: '>=22' },
      scripts: { prepare: SKILLS_PREPARE },
      dependencies: { [SERVER_PACKAGE]: o.pin },
      devDependencies: { skills: SKILLS_VERSION },
      ...(o.pnpm ? { pnpm: { onlyBuiltDependencies: PNPM_BUILT_DEPENDENCIES } } : {}),
    },
    null,
    2,
  )}\n`
}

const normal = (l: string) => l.trim().replace(/^\//, '').replace(/\/$/, '')

/** The `.gitignore` text with the missing lines appended (the whole file when there is none); `null`: nothing to add. */
export function gitignoreWith(existing: string | null): string | null {
  if (existing === null) return `${GITIGNORE_LINES.join('\n')}\n`
  const have = new Set(existing.split(/\r?\n/).map(normal))
  const missing = GITIGNORE_LINES.filter((l) => !have.has(normal(l)))
  if (missing.length === 0) return null
  return `${existing}${existing === '' || existing.endsWith('\n') ? '' : '\n'}${missing.join('\n')}\n`
}

/** The pin the folder's `package.json` holds for `@vibase/server-d1`, or `null` (no file, no such dependency). */
export function readFolderPin(dir: string): string | null {
  try {
    const p = JSON.parse(readFileSync(join(dir, PACKAGE_JSON), 'utf8')) as {
      dependencies?: Record<string, unknown>
      devDependencies?: Record<string, unknown>
    }
    const v = p.dependencies?.[SERVER_PACKAGE] ?? p.devDependencies?.[SERVER_PACKAGE]
    return typeof v === 'string' ? v : null
  } catch {
    return null
  }
}

/** [[DX956]] D7: a Vibase folder is `vibase.json` beside a `package.json` that depends on the server package. */
export const isVibaseFolder = (dir: string): boolean =>
  existsSync(join(dir, SETTINGS_FILE)) && readFolderPin(dir) !== null

/** The real path of a directory (a symlinked install resolves to its target); a path that does not exist stays as given. */
export function realDir(p: string): string {
  try {
    return realpathSync(p)
  } catch {
    return p
  }
}

/** [[DX956]] D6: the real directory of `@vibase/server-d1` as the folder's `package.json` resolves it, `null` when it is not installed. */
export function resolveFolderPackage(folderDir: string): string | null {
  try {
    const pkgJson = createRequire(join(folderDir, PACKAGE_JSON)).resolve(`${SERVER_PACKAGE}/package.json`)
    return realDir(dirname(pkgJson))
  } catch {
    return null
  }
}

export const releaseVersion = (packageDir: string): string | null => readRelease(packageDir)?.version ?? null

/** Writes `package.json`, `.gitignore` and the agent files ([[DX958]] D5) of a new folder; returns what undoes the writes (a failed run leaves no half-made folder). */
export function writeFolderBasics(dir: string, o: { name: string; pin: string; pnpm: boolean }): () => void {
  const undo: (() => void)[] = []
  const undoAll = () => undo.reverse().forEach((u) => u())
  try {
    const ignorePath = join(dir, '.gitignore')
    const had = existsSync(ignorePath) ? readFileSync(ignorePath, 'utf8') : null
    const next = gitignoreWith(had)
    if (next !== null) {
      if (had === null) createFileExclusive(ignorePath, next)
      else writeFileSync(ignorePath, next)
      undo.push(() => (had === null ? rmSync(ignorePath, { force: true }) : writeFileSync(ignorePath, had)))
    }
    const pkgPath = join(dir, PACKAGE_JSON)
    createFileExclusive(pkgPath, packageJsonText(o))
    undo.push(() => rmSync(pkgPath, { force: true }))
    undo.push(writeAgentFiles(dir))
  } catch (e) {
    undoAll()
    throw e
  }
  return undoAll
}
