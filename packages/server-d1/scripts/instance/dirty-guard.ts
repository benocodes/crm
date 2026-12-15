// The dirty-tree guard of the CLI's deploying commands ([[OPS1044]] D8, after `cargo publish --allow-dirty`): a folder inside a git work tree with anything uncommitted under it (untracked files included, ignored ones not) is refused
// before any remote read, unless `--allow-dirty`. Not checked: a folder outside git, a machine with no `git`, any `--dry-run`, and a Workers Build (`WORKERS_CI`: the install may write a lockfile). Committed but unpushed work is fine: no remote is read.
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import crossSpawn from 'cross-spawn'
import { SETTINGS_FILE } from './settings.js'
import { InstanceRefusal, type InstanceDeps } from './types.js'

/** The one read of git, faked in tests: the paths `git status --porcelain` lists under `folder`, or `null` when the folder is not checked (no git work tree, or no `git`). */
export interface DirtyPorts {
  gitStatus(folder: string, env: Record<string, string | undefined>): string[] | null
}

export const ALLOW_DIRTY = '--allow-dirty'
/** At most this many paths are listed. */
export const LISTED = 10

/** `git status --porcelain` under the folder: untracked files listed one by one (`-uall`), ignored ones left out; each path as git prints it (relative to the repository's top). */
export function realGitStatus(folder: string, env: Record<string, string | undefined>): string[] | null {
  const inside = crossSpawn.sync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: folder, encoding: 'utf8', env })
  if (inside.error || inside.status !== 0 || String(inside.stdout).trim() !== 'true') return null
  const r = crossSpawn.sync('git', ['status', '--porcelain', '--untracked-files=all', '--', '.'], {
    cwd: folder,
    encoding: 'utf8',
    env,
  })
  if (r.error || r.status !== 0) return null
  return String(r.stdout)
    .split('\n')
    .filter((l) => l.length > 3)
    .map((l) => l.slice(3))
}

/** The instance folder a command runs for: the nearest `vibase.json` at or above the cwd, else the cwd (a Deploy-button clone has none). */
export function guardedFolder(cwd: string): string {
  let dir = resolve(cwd)
  for (;;) {
    if (existsSync(join(dir, SETTINGS_FILE))) return dir
    const parent = dirname(dir)
    if (parent === dir) return resolve(cwd)
    dir = parent
  }
}

/** The commands whose folder is checked, besides `automations deploy` and `automations remove`. */
const GUARDED: Record<string, true | undefined> = {
  deploy: true,
  upgrade: true,
  redeploy: true,
  setup: true,
  'change-host': true,
  'button-install': true,
}

/** The `automations` verbs that change the instance. */
const AUTOMATION_VERBS: Record<string, true | undefined> = { deploy: true, remove: true }

/** Whether `vibase-server <command> <args>` is one of the eight the guard covers: `automations` only with `deploy` or `remove`. */
export function isGuarded(command: string, args: string[]): boolean {
  if (command === 'automations') return args[0] !== undefined && AUTOMATION_VERBS[args[0]] === true
  return GUARDED[command] === true
}

/** The refusal's words; the paths are listed (at most `LISTED`), the rest counted. */
export function dirtyRefusal(command: string, paths: string[]): string {
  const shown = paths.slice(0, LISTED)
  const more = paths.length - shown.length
  return [
    `${command}: this folder has uncommitted changes (${paths.length} path${paths.length === 1 ? '' : 's'}):`,
    ...shown.map((p) => `  ${p}`),
    ...(more > 0 ? [`  and ${more} more`] : []),
    'commit and push, or deploy this exact state with --allow-dirty',
  ].join('\n')
}

/**
 * The guard for one command: returns the arguments without `--allow-dirty` (so no parser meets it), or throws the refusal (exit 2) before anything is read remotely.
 * A command the guard does not cover gets its arguments back untouched, so `--allow-dirty` stays an unknown option there.
 */
export function checkDirty(
  command: string,
  args: string[],
  deps: Pick<InstanceDeps, 'cwd' | 'env'> & Partial<DirtyPorts>,
): string[] {
  if (!isGuarded(command, args)) return args
  const allowed = args.includes(ALLOW_DIRTY)
  const rest = args.filter((a) => a !== ALLOW_DIRTY)
  if (allowed || args.includes('--dry-run') || deps.env.WORKERS_CI) return rest
  const paths = (deps.gitStatus ?? realGitStatus)(guardedFolder(deps.cwd), deps.env)
  if (paths !== null && paths.length > 0)
    throw new InstanceRefusal(
      dirtyRefusal(`vibase-server ${[command, ...(command === 'automations' ? [args[0]!] : [])].join(' ')}`, paths),
    )
  return rest
}
