// Test support for the real reader and the real Worker build ([[DX995]]): an instance folder on disk whose `node_modules` resolves the workspace
// `@vibase/automation`, the package's own wrangler (the real bundler, no network) and a real `node` child. Nothing here reaches a network.
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { realDeps } from '../main.js'
import type { InstanceDeps } from '../types.js'
import type { AutomationDeps } from './ports.js'
import { automationDeps } from './wire.js'

export const SERVER_PACKAGE = fileURLToPath(new URL('../../..', import.meta.url))
const HELPER_PACKAGE = fileURLToPath(new URL('../../../../automation', import.meta.url))

/** The smallest valid automation: the default export and the one class. */
export const VALID = `import { Automation, defineAutomation } from '@vibase/automation'
const automation = defineAutomation({ on: ['contact.created'], scopes: ['contacts:read', 'events:read'] })
export default automation
export class Probe extends Automation<typeof automation> {
  async run() {
    return 1
  }
}
`

const dirs: string[] = []
export const cleanupFolders = () => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
}

export interface RealFolder {
  dir: string
  deps: InstanceDeps
  out: string[]
  err: string[]
}

/** Puts `files` (paths under `automations/`) into `dir`, and links the workspace `@vibase/automation` into its `node_modules` unless `helper` is false. */
export function populate(dir: string, files: Record<string, string>, helper = true): void {
  if (helper) {
    mkdirSync(join(dir, 'node_modules', '@vibase'), { recursive: true })
    symlinkSync(HELPER_PACKAGE, join(dir, 'node_modules', '@vibase', 'automation'), 'dir')
  }
  for (const [path, text] of Object.entries(files)) {
    const full = join(dir, 'automations', path)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, text)
  }
}

/** `files` are paths under `automations/`; `helper: false` leaves `@vibase/automation` out of `node_modules`. */
export function realFolder(
  files: Record<string, string>,
  o: { helper?: boolean; env?: Record<string, string | undefined> } = {},
): RealFolder {
  const dir = mkdtempSync(join(tmpdir(), 'dx995-'))
  dirs.push(dir)
  writeFileSync(join(dir, 'package.json'), '{"name":"folder","private":true,"type":"module"}\n')
  populate(dir, files, o.helper !== false)
  const out: string[] = []
  const err: string[] = []
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, ...o.env }
  const deps = {
    ...realDeps({ stdout: (t) => void out.push(t), stderr: (t) => void err.push(t), env }, SERVER_PACKAGE),
    cwd: dir,
  }
  return { dir, deps, out, err }
}

/** The package's own wrangler, as the real commands run it. */
export const realWrangler = () =>
  realDeps(
    { stdout: () => {}, stderr: () => {}, env: { PATH: process.env.PATH, HOME: process.env.HOME } },
    SERVER_PACKAGE,
  ).runWrangler

/** The real reader and build over a fake world's folder: the world's `vibase` and deploy wrangler stay fake, the bundling is the package's own wrangler. */
export function withRealPorts(
  w: { deps: AutomationDeps; world: { folder: string } },
  files: Record<string, string>,
  o: { helper?: boolean } = {},
): void {
  populate(w.world.folder, files, o.helper !== false)
  const { declarations: _d, buildShared: _b, runVibase: _v, ...instance } = w.deps
  const ports = automationDeps({ ...instance, runWrangler: realWrangler(), packageDir: SERVER_PACKAGE })
  w.deps.declarations = ports.declarations
  w.deps.buildShared = ports.buildShared
  w.deps.fileNames = ports.fileNames
}

/** Every file under `dir` outside `node_modules/.cache/vibase`, relative: the folder's file list. */
export function listFolder(dir: string): string[] {
  const walk = (d: string): string[] =>
    readdirSync(d).flatMap((n) => {
      const full = join(d, n)
      const rel = full.slice(dir.length + 1)
      if (rel === join('node_modules', '.cache')) return []
      if (rel === join('node_modules', '@vibase')) return [rel]
      return statSync(full).isDirectory() ? walk(full) : [rel]
    })
  return walk(dir).sort()
}
