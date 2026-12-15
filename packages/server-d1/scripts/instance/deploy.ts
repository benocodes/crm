// `vibase-server deploy [--dry-run] [--yes] [--prune] [--adopt-drift | --discard-drift] [--secrets-file <path>]` ([[OPS1044]] C1): the one reconciling command. It makes the instance match the folder it runs in: a button clone with nothing
// live is installed (`button-install`'s steps), an installed instance runs `upgrade`'s runner with its refusals kept (and the server half still runs on a current build when the schema file or the Worker's settings changed, the instance keys the
// Worker lacks are generated into the Worker when there is no secrets file, and the automations reconcile with the run's own deploy key). In a Workers Build (`WORKERS_CI`) it never asks, reads its credentials from the environment, and on a branch that is not the
// production branch prints the plan and deploys nothing. Nothing is ever written to a button clone.
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import crossSpawn from 'cross-spawn'
import { installFrom, planLines, preflight, type Preflight } from './button-install.js'
import { CfApiError, readWorkerSettings } from './cf-api.js'
import type { AutomationDeps } from './automations/ports.js'
import { FOLDER_SCHEMA_FILE, secretsPathFor, type InstanceFolder } from './folder.js'
import { ABORT_LINE, confirmProceed } from './prompt.js'
import { loadSecrets, type Secrets } from './secrets.js'
import { loadSettings, SETTINGS_FILE } from './settings.js'
import { InstanceRefusal, isRefusal, type InstanceDeps } from './types.js'
import { checkDriftFlags } from './worker-drift.js'
import { runDeployInstalled } from './upgrade.js'

export const EXIT_DONE = 0
export const EXIT_REFUSED = 2
export const EXIT_FAILED = 3
const PROGRAM = 'vibase-server deploy'
export const DEPLOY_USAGE = `usage: ${PROGRAM} [--dry-run] [--yes] [--prune] [--adopt-drift | --discard-drift] [--secrets-file <path>]`
/** [[OPS1044]] D6: the variable that names the production branch in a build, ahead of the repository's default branch. */
export const PRODUCTION_BRANCH_VARIABLE = 'VIBASE_PRODUCTION_BRANCH'

/** The one port that reaches outside the folder and the account: the repository's default branch (`git ls-remote --symref origin HEAD`), `null` when it cannot be read. Tests fake it. */
export interface DeployPorts {
  defaultBranch(cwd: string): string | null
}
export type DeployDeps = (InstanceDeps | AutomationDeps) & Partial<DeployPorts>

/** `git ls-remote --symref origin HEAD`: the line `ref: refs/heads/<name>	HEAD`. */
export function realDefaultBranch(cwd: string): string | null {
  const r = crossSpawn.sync('git', ['ls-remote', '--symref', 'origin', 'HEAD'], { cwd, encoding: 'utf8' })
  if (r.status !== 0) return null
  const m = /^ref:\s+refs\/heads\/(\S+)\s+HEAD$/m.exec(String(r.stdout ?? ''))
  return m?.[1] ?? null
}

interface DeployArgs {
  dryRun: boolean
  yes: boolean
  secretsFile?: string
  adopt: boolean
  discard: boolean
}

export function parseDeployArgs(argv: string[]): DeployArgs {
  let values: Record<string, string | boolean | undefined>
  try {
    values = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: {
        'dry-run': { type: 'boolean' },
        yes: { type: 'boolean', short: 'y' },
        prune: { type: 'boolean' },
        'adopt-drift': { type: 'boolean' },
        'discard-drift': { type: 'boolean' },
        'secrets-file': { type: 'string' },
      },
    }).values
  } catch (e) {
    throw new InstanceRefusal(`${e instanceof Error ? e.message : 'bad arguments'}; ${DEPLOY_USAGE}`)
  }
  const adopt = values['adopt-drift'] === true
  const discard = values['discard-drift'] === true
  checkDriftFlags(adopt, discard, DEPLOY_USAGE)
  return {
    dryRun: values['dry-run'] === true,
    yes: values.yes === true,
    secretsFile: values['secrets-file'] as string | undefined,
    adopt,
    discard,
  }
}

/** D2: the nearest `vibase.json` at or above the folder, or `null` (a button clone has none). */
function nearestRecord(cwd: string): string | null {
  let dir = resolve(cwd)
  for (;;) {
    const at = join(dir, SETTINGS_FILE)
    if (existsSync(at)) return at
    const parent = dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

/** True when `path` is a record `setup` wrote (a worker and its database), not `init`'s file nor anything else. */
function isFullRecord(path: string): boolean {
  try {
    const j = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown> | null
    return (
      typeof j === 'object' &&
      j !== null &&
      j.stage !== 'init' &&
      typeof j.worker === 'string' &&
      typeof j.d1 === 'object' &&
      j.d1 !== null
    )
  } catch {
    return false
  }
}

/** True when `deploy` runs from an instance folder (a `vibase.json` here or above): then, as for every command of the folder, only the folder's own installed copy runs it. */
export const hasInstanceFolder = (cwd: string): boolean => nearestRecord(cwd) !== null

/** D6: the build's branch against the production branch; refuses (exit 2) when either cannot be learnt. */
function branchVerdict(
  deps: InstanceDeps,
  ports: Partial<DeployPorts>,
): { branch: string; production: string; other: boolean } {
  const named = deps.env[PRODUCTION_BRANCH_VARIABLE]?.trim()
  const production = named || (ports.defaultBranch ?? realDefaultBranch)(deps.cwd)
  if (!production)
    throw new InstanceRefusal(
      `cannot tell which branch is the production branch (the repository's default branch could not be read): set ${PRODUCTION_BRANCH_VARIABLE} in the build's variables`,
    )
  const branch = deps.env.WORKERS_CI_BRANCH?.trim()
  if (!branch)
    throw new InstanceRefusal(
      `cannot tell which branch is building (WORKERS_CI_BRANCH is not set): nothing was deployed`,
    )
  return { branch, production, other: branch !== production }
}
export const otherBranchLine = (branch: string, production: string): string =>
  `${branch} is not the production branch (${production}): nothing was deployed. Turn off preview builds in the Worker's Builds settings to stop these checks.`

/** D2, D5: a CLI folder with no live instance is refused naming `setup`. */
async function requireLive(secrets: Secrets, worker: string, deps: InstanceDeps): Promise<void> {
  let live
  try {
    live = await readWorkerSettings(
      { accountId: secrets.CLOUDFLARE_ACCOUNT_ID, apiToken: secrets.CLOUDFLARE_API_TOKEN },
      worker,
      deps.fetch,
    )
  } catch (e) {
    if (!(e instanceof CfApiError)) throw e
    throw new InstanceRefusal(
      `cannot read the Worker ${worker} (HTTP ${e.status}): check the Cloudflare token's access`,
    )
  }
  if (live === null)
    throw new InstanceRefusal(
      `no live instance: the Worker ${worker} is not installed in this account. vibase-server deploy deploys an installed instance; install it first with vibase-server setup`,
    )
}

/** The whole command. Exit 0: done, nothing to do, a dry run or declined; 2: refused before any change (also a build on another branch: nothing deployed); 3: failed after a change began. */
export async function runDeployCommand(argv: string[], instanceDeps: DeployDeps): Promise<number> {
  const deps = instanceDeps as InstanceDeps
  const ports = instanceDeps as Partial<DeployPorts>
  const build = Boolean(deps.env.WORKERS_CI)
  let verdict: ReturnType<typeof branchVerdict> | null = null
  try {
    const args = parseDeployArgs(argv)
    verdict = build ? branchVerdict(deps, ports) : null
    // D6: another branch is exactly `--dry-run`, then the line and exit 2.
    const dryRun = args.dryRun || verdict?.other === true
    const code = await route(args, dryRun, build, argv, deps)
    if (verdict?.other === true) {
      deps.out(otherBranchLine(verdict.branch, verdict.production))
      return EXIT_REFUSED
    }
    return code
  } catch (e) {
    if (!isRefusal(e)) throw e
    deps.err(`${PROGRAM}: ${(e as Error).message}`)
    if (verdict?.other === true) deps.out(otherBranchLine(verdict.branch, verdict.production))
    return EXIT_REFUSED
  }
}

async function route(
  args: DeployArgs,
  dryRun: boolean,
  build: boolean,
  argv: string[],
  deps: InstanceDeps,
): Promise<number> {
  // What the installed path is handed: the person's flags, plus the dry run another branch makes.
  const forwarded = dryRun && !argv.includes('--dry-run') ? [...argv, '--dry-run'] : argv
  const record = nearestRecord(deps.cwd)
  if (record !== null) {
    // A CLI folder: a full `vibase.json` is read as for `upgrade` (D2); anything else is refused naming `setup`.
    if (!isFullRecord(record))
      throw new InstanceRefusal(
        `${record} is not the full record of an installed instance (it is init's file, or holds something else): run vibase-server setup in this folder to install it, then deploy`,
      )
    const folder: InstanceFolder = {
      dir: dirname(record),
      settingsPath: record,
      schemaPath: join(dirname(record), FOLDER_SCHEMA_FILE),
    }
    const settings = loadSettings(record)
    const secrets = build
      ? loadSecrets('', deps.env)
      : loadSecrets(secretsPathFor(folder, settings.env, args.secretsFile, deps), deps.env)
    await requireLive(secrets, settings.worker, deps)
    return runDeployInstalled(forwarded, deps, { build, keysToWorker: build })
  }

  // A button clone: no `vibase.json`; its record is built in memory from `wrangler.jsonc` and the account, and nothing is written to it.
  const dir = resolve(deps.cwd)
  const folder: InstanceFolder = {
    dir,
    settingsPath: join(dir, SETTINGS_FILE),
    schemaPath: join(dir, FOLDER_SCHEMA_FILE),
  }
  const p = await preflight({ config: join(dir, 'wrangler.jsonc'), dryRun }, deps, {
    allowInstalled: true,
    ...(build
      ? {}
      : { secrets: (worker: string) => loadSecrets(secretsPathFor(folder, worker, args.secretsFile, deps), deps.env) }),
  })
  const masks: string[] = []
  const redact = (t: string): string => masks.reduce((s, v) => s.split(v).join('***'), p.secrets.redact(t))
  if (p.installed === null) {
    for (const l of planLines(p, dryRun, PROGRAM)) deps.out(redact(l))
    if (dryRun) return EXIT_DONE
    if (!(await confirmProceed(deps, args.yes || build))) {
      deps.out(ABORT_LINE)
      return EXIT_DONE
    }
    const code = await installFrom(p, deps, (l) => deps.out(redact(l)), masks, redact, PROGRAM)
    if (code !== EXIT_DONE) return code
  }
  return runDeployInstalled(p.installed === null ? [...forwarded, '--yes'] : forwarded, deps, {
    build,
    keysToWorker: true,
    instance: inMemory(p, folder),
  })
}

/** D2: the record of a clone as the runner's gate takes it: the folder (for its schema file and automations), the in-memory settings and the credentials this run resolved. */
const inMemory = (p: Preflight, folder: InstanceFolder) => ({
  folder,
  settings: p.record,
  secrets: p.secrets,
  overrides: p.overrides,
})
