// `vibase-server button-install [--config <path>] [--dry-run]` ([[OPS241]] D1 to D9): the Deploy to Cloudflare button's installer. It reads the button's clone and the account, builds `setup`'s settings
// record in memory, runs the install-only guard and either refuses (exit 2, nothing written), prints its plan (`--dry-run`) or runs the steps ([[OPS783]]): migrate, bootstrap, deploy, secrets, verify, each resumable.
// Credentials come only from the environment, nothing is asked and no file is written (the generated config of a read is deleted after it). Output holds names and outcomes only, never a secret value.
import { buttonTurnOnEmailLine } from '../setup/verify-better-auth.js'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parseArgs } from 'node:util'
import { parse, type ParseError } from 'jsonc-parser'
import { readRelease } from '../../../release/src/manifest.js'
import { releaseVersion } from './folder-package.js'
import { RESERVED_WORKER_NAME } from '../remote.js'
import { envNameProblem } from '../setup/args.js'
import { betterAuthVars } from '../setup/better-auth.js'
import { parseD1List } from '../setup/commands.js'
import { blockVars } from '../setup/config-editor.js'
import { readSubdomain, WORKERS_DEV_SUFFIX } from '../setup/host.js'
import { jobsWorkflowName, workflowName } from '../setup/names.js'
import type { Credentials } from '../setup/types.js'
import { readWorkerSettings, type WorkerSettings } from './cf-api.js'
import { bootstrapDone, runSteps } from './button-install-steps.js'
import { generatedFileProblem } from './committed-config.js'
import { withGeneratedConfig } from './config.js'
import { OVERRIDES_FILE, type Overrides, parseOverrides } from './overrides.js'
import { childEnv, noReleaseJson } from './gate.js'
import {
  buttonInstallRefusal,
  checkedRead,
  findInstalled,
  foundLines,
  remoteRowsOf,
  type CheckWording,
} from './install-guard.js'
import { isFile, loadSchemaFile, type SqlReader } from './schema-file.js'
import { loadSecrets, type Secrets } from './secrets.js'
import { row } from './setup.js'
import { InstanceRefusal, isRefusal, type InstanceDeps, type InstanceSettings } from './types.js'

const EXIT_DONE = 0
const EXIT_REFUSED = 2
const EXIT_FAILED = 3
const PROGRAM = 'vibase-server button-install'
const USAGE = `usage: ${PROGRAM} [--config <path>] [--dry-run]`
/** A Worker's name is the env: the shape every env has ([[OPS241]] D3). */
const NAME_SHAPE = '^[a-z0-9][a-z0-9-]*$'
const SCHEMA_FILE = 'vibase.schema.json'
/** Cloudflare allows 63 characters in a name; the Workflow's derived name is the longest ([[OPS262]] D5). */
const NAME_LIMIT = 63

/** What a refused read says about itself ([[OPS723]] D2, [[OPS241]] D4): the installer, not `setup`, does not run, and a 401 or 403 names this read's permission. */
const D1_WORDING: CheckWording = { runs: 'the installer', permission: 'Account / D1 / Edit' }
const SCRIPTS_WORDING: CheckWording = { runs: 'the installer', permission: 'Account / Workers Scripts / Edit' }

export interface ButtonArgs {
  /** The clone's `wrangler.jsonc`: read, never written. */
  config: string
  dryRun: boolean
}

export function parseButtonArgs(argv: string[]): ButtonArgs {
  let values: { config?: string; 'dry-run'?: boolean }
  try {
    values = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: { config: { type: 'string' }, 'dry-run': { type: 'boolean' } },
    }).values
  } catch (e) {
    throw new InstanceRefusal(`${e instanceof Error ? e.message : 'bad arguments'}; ${USAGE}`)
  }
  return { config: values.config ?? './wrangler.jsonc', dryRun: values['dry-run'] === true }
}

export type InstallMode = 'first install' | 'resume'

export interface Preflight {
  /** `setup`'s record for this Worker, kept in memory ([[OPS241]] D3). */
  record: InstanceSettings
  mode: InstallMode
  /** [[OPS927]] D11: the clone's `wrangler.overrides.jsonc`, checked; empty when the clone has none (an older template). */
  overrides: Overrides
  /** The credentials this run reads with: the environment's alone (the button), or the folder's rule ([[OPS1044]] D4). */
  secrets: Secrets
  /**
   * [[OPS1044]] D5: only when the caller allowed it (`deploy`): what makes this instance installed (the guard's findings, another build live, or an install of this build that finished), as the lines a plan can name;
   * `null`: an install to run or resume. `button-install` never allows it: it refuses these.
   */
  installed: string[] | null
}

export interface PreflightOptions {
  /** [[OPS1044]] D5: an installed instance is a result, not a refusal; the schema file beside the config is not judged (the installed path applies it). */
  allowInstalled?: boolean
  /** [[OPS1044]] D4: the credentials by the folder's rule, given the Worker's name (it is the env of a clone). Absent: the environment's alone, asked for before anything is read. */
  secrets?: (worker: string) => Secrets
}

interface CloneEntry {
  name: string
  id?: string
}
interface Clone {
  worker: string
  db: CloneEntry
  control: CloneEntry
  bucket: string
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined)
const objects = (v: unknown): Record<string, unknown>[] =>
  Array.isArray(v) ? v.filter((e): e is Record<string, unknown> => typeof e === 'object' && e !== null) : []

/** D2: the clone's provisioning manifest. The read, the binding and the Worker-name refusals come in the spec's order; nothing here reaches the network. */
function readClone(path: string, env: Record<string, string | undefined>): Clone {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (e) {
    throw new InstanceRefusal(`cannot read ${path}: ${e instanceof Error ? e.message : 'failed'}`)
  }
  const errors: ParseError[] = []
  const root = parse(text, errors, { allowTrailingComma: true }) as unknown
  if (errors.length > 0 || typeof root !== 'object' || root === null || Array.isArray(root))
    throw new InstanceRefusal(`cannot read ${path}: it is not a JSONC object`)
  const config = root as Record<string, unknown>
  const missing = (binding: string, what: string) =>
    new InstanceRefusal(`the button did not provision ${binding}: ${path} has no ${what} with that binding`)
  const database = (binding: string): CloneEntry => {
    const entry = objects(config.d1_databases).find((d) => d.binding === binding)
    const name = str(entry?.database_name)
    if (name === undefined) throw missing(binding, 'd1_databases entry (with a database_name)')
    return { name, id: str(entry?.database_id) }
  }
  const db = database('DB')
  const control = database('CONTROL_DB')
  const bucket = str(objects(config.r2_buckets).find((b) => b.binding === 'BODIES')?.bucket_name)
  if (bucket === undefined) throw missing('BODIES', 'r2_buckets entry (with a bucket_name)')

  // The Worker takes the name the person gave the repository on the button's page: Builds' override, else the clone's.
  const worker = str(env.WRANGLER_CI_OVERRIDE_NAME) ?? str(config.name)
  if (worker === undefined)
    throw new InstanceRefusal(`${path} has no name and WRANGLER_CI_OVERRIDE_NAME is not set: the Worker has no name`)
  if (worker === RESERVED_WORKER_NAME)
    throw new InstanceRefusal(
      `the Worker name ${RESERVED_WORKER_NAME} is reserved (it names no instance): rename the repository, which gives the Worker its name`,
    )
  if (envNameProblem(worker) !== null)
    throw new InstanceRefusal(
      `the Worker name ${worker} is not valid: it must match ${NAME_SHAPE} (lower-case letters, digits and dashes): rename the repository, which gives the Worker its name`,
    )
  const derived = workflowName(worker)
  if (derived.length > NAME_LIMIT)
    throw new InstanceRefusal(
      `the Worker name ${worker} is too long: the name derived from it (${derived}) is ${derived.length} characters and Cloudflare allows at most ${NAME_LIMIT}: rename the repository to at most ${NAME_LIMIT - (derived.length - worker.length)} characters`,
    )
  return { worker, db, control, bucket }
}

/** [[OPS927]] D11: a clone config carrying the generated header must still match its checksum; the button's manifest (no header) is not judged. A missing file is `readClone`'s refusal. */
function checkGeneratedConfig(config: string): void {
  if (!existsSync(config)) return
  const problem = generatedFileProblem(readFileSync(config, 'utf8'), config)
  if (problem !== null) throw new InstanceRefusal(problem)
}

/** D2: the schema file beside the config must be the empty declaration (no network): custom-schema templates are not supported yet (241.10). A missing file is empty. */
function checkSchemaFile(config: string): void {
  const path = join(dirname(config), SCHEMA_FILE)
  if (!existsSync(path)) return
  let run: ReturnType<typeof loadSchemaFile>
  try {
    run = loadSchemaFile(path)
  } catch (e) {
    if (isRefusal(e)) throw e
    throw new InstanceRefusal(`${path}: ${e instanceof Error ? e.message : 'not a schema file'}`)
  }
  if (isFile(run))
    throw new InstanceRefusal(
      `${path} declares custom objects or fields: custom-schema templates are not supported yet (the Deploy button installs with an empty schema): empty or delete vibase.schema.json in the repository and push again; a custom schema can be applied with the vibase-server CLI once the instance is linked`,
    )
}

/** [[OPS927]] D11: the overrides file beside the clone's config, read and key-checked with the other local checks, before any network read; absent is empty. */
function readOverrides(config: string): Overrides {
  const path = join(dirname(config), OVERRIDES_FILE)
  if (!existsSync(path)) return {}
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (e) {
    throw new InstanceRefusal(`cannot read ${path}: ${e instanceof Error ? e.message : 'failed'}`)
  }
  return parseOverrides(text, path)
}

/** D2: a database the clone gives no id for is the one of that name in the account (setup's adopt-by-name read). */
function resolveDatabases(clone: Clone, deps: InstanceDeps, secrets: Secrets): { d1: CloneEntry; control: CloneEntry } {
  if (clone.db.id !== undefined && clone.control.id !== undefined) return { d1: clone.db, control: clone.control }
  const r = deps.runWrangler(['d1', 'list', '--json'], { cwd: deps.tmpRoot, env: childEnv(deps, secrets) })
  if (r.status !== 0)
    throw new Error(`exit ${r.status ?? 'none'}: ${secrets.redact((r.stderr.trim() || r.stdout.trim()).slice(-400))}`)
  const inAccount = parseD1List(r.stdout)
  const resolve = (binding: string, d: CloneEntry): CloneEntry => {
    if (d.id !== undefined) return d
    const found = inAccount.find((a) => a.name === d.name)
    if (found === undefined)
      throw new InstanceRefusal(
        `the button did not provision ${binding}: no D1 database named ${d.name} in this account, and the clone gives no database_id`,
      )
    return { name: d.name, id: found.uuid }
  }
  return { d1: resolve('DB', clone.db), control: resolve('CONTROL_DB', clone.control) }
}

/** D4 rule 2 on the live Worker: absent or without `VERSION` is a first install; this build with D3's vars is a resume; anything else is a finding (lines for the refusal's "Found", names only). */
function liveFindings(
  live: WorkerSettings | null,
  own: { version: string; commit: string },
  vars: Record<string, string>,
): { mode: InstallMode; found: string[] } {
  const liveVersion = live?.plain.VERSION
  if (live === null || liveVersion === undefined) return { mode: 'first install', found: [] }
  const liveCommit = live.plain.COMMIT
  const found: string[] = []
  if (liveVersion !== own.version || liveCommit !== own.commit)
    found.push(
      `the live Worker runs version ${liveVersion} (commit ${liveCommit ?? 'none'}); this build is version ${own.version} (commit ${own.commit})`,
    )
  // Only D3's vars are compared, so a var the generated config adds is no finding. A blank D3 var may be left out of the Worker: absent reads as blank.
  const differing = Object.entries(vars)
    .filter(([name, value]) => (live.plain[name] ?? '') !== value)
    .map(([name]) => name)
  if (differing.length > 0) found.push(`the live Worker's vars differ from this installer's: ${differing.join(', ')}`)
  return { mode: 'resume', found }
}

/**
 * D2, D4: every read, every refusal and the install-only guard, in the spec's order; nothing is written, whatever `args.dryRun` says (the flag changes the plan's last line, never a read). Throws `InstanceRefusal`.
 * The local checks (the clone, the Worker's name, the schema file) come before the first network call, so a run with the network down still names them.
 */
export async function preflight(args: ButtonArgs, deps: InstanceDeps, opts: PreflightOptions = {}): Promise<Preflight> {
  let secrets: Secrets | undefined
  if (opts.secrets === undefined) {
    const absent = ['CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_API_TOKEN'].filter((n) => !deps.env[n])
    if (absent.length > 0)
      throw new InstanceRefusal(
        `set ${absent.join(' and ')} in the environment (Workers Builds sets both): nothing is asked and no file is read for them`,
      )
    secrets = loadSecrets('', deps.env)
  }

  // [[OPS927]] D11: a config with the generated header is judged first, before the clone is read and before any network read.
  checkGeneratedConfig(args.config)
  const clone = readClone(args.config, deps.env)
  if (opts.allowInstalled !== true) checkSchemaFile(args.config)
  const overrides = readOverrides(args.config)
  const held: Secrets = secrets ?? opts.secrets!(clone.worker)
  const creds: Credentials = { accountId: held.CLOUDFLARE_ACCOUNT_ID, apiToken: held.CLOUDFLARE_API_TOKEN }

  const { d1, control } = await checkedRead(
    'the D1 database list (wrangler d1 list)',
    () => resolveDatabases(clone, deps, held),
    D1_WORDING,
  )
  const subdomain = await checkedRead(
    'the workers.dev subdomain read',
    () => readSubdomain(creds, deps.fetch),
    SCRIPTS_WORDING,
  )
  if (subdomain.kind === 'none')
    throw new InstanceRefusal(
      'this account has no workers.dev subdomain: register one in the dashboard (Workers & Pages > Overview > Account details > Subdomain); the installer never registers or renames an account subdomain',
    )
  const host = `${clone.worker}.${subdomain.subdomain}${WORKERS_DEV_SUFFIX}`

  // D3: what `setup --workers-dev --auth better-auth` without Gmail records for this env, but for the owner, the schema and the crons.
  const record: InstanceSettings = {
    env: clone.worker,
    worker: clone.worker,
    api_host: host,
    workers_dev: true,
    d1: { name: d1.name, id: d1.id! },
    control_d1: { name: control.name, id: control.id! },
    r2_bucket: clone.bucket,
    workflow: { name: workflowName(clone.worker) },
    jobs_workflow: { name: jobsWorkflowName(clone.worker) },
    // No web or extra origin: the CORS list is empty, as setup's is.
    vars: blockVars({ authVars: betterAuthVars(host), corsOrigins: '' }),
  }

  // D4 rule 1: an owner or a custom schema in the CRM database (a database that was never migrated has neither).
  const readSql: SqlReader = (sql) =>
    withGeneratedConfig({ packageDir: deps.packageDir, settings: record, tmpRoot: deps.tmpRoot, overrides }, (config) =>
      remoteRowsOf(
        deps.runWrangler(['d1', 'execute', 'DB', '--remote', '--json', '--command', sql, '-c', config], {
          cwd: dirname(config),
          env: childEnv(deps, held),
        }),
        held.redact,
      ),
    )
  const installed = await findInstalled(readSql, null, D1_WORDING)
  if (installed !== null && opts.allowInstalled === true)
    return { record, mode: 'resume', overrides, secrets: held, installed: foundLines(installed) }
  if (installed !== null)
    throw new InstanceRefusal(
      buttonInstallRefusal(foundLines(installed), {
        worker: clone.worker,
        host,
        owners: installed.owners,
        version: releaseVersion(deps.packageDir),
      }),
    )

  // D4 rule 2: the live Worker, from the Cloudflare API (never the instance's host).
  const manifest = readRelease(deps.packageDir)
  if (manifest === null) throw new InstanceRefusal(noReleaseJson(deps.packageDir))
  const live = await checkedRead(
    'the Worker read (Cloudflare API: Worker settings)',
    () => readWorkerSettings(creds, clone.worker, deps.fetch),
    SCRIPTS_WORDING,
  )
  const { mode, found } = liveFindings(live, manifest, record.vars)
  if (found.length > 0 && opts.allowInstalled === true)
    return { record, mode, overrides, secrets: held, installed: found }
  if (found.length > 0)
    throw new InstanceRefusal(
      buttonInstallRefusal(found, { worker: clone.worker, host, owners: 0, version: releaseVersion(deps.packageDir) }),
    )
  // [[OPS1044]] D5, 1044.9: an install of this build that has finished (the bootstrap step's own "ok") is an installed instance.
  if (opts.allowInstalled === true && mode === 'resume') {
    const done = await checkedRead(
      'the bootstrap marker read',
      () => bootstrapDone(record, overrides, deps, held),
      D1_WORDING,
    )
    if (done) return { record, mode, overrides, secrets: held, installed: ['the install of this build has finished'] }
  }
  return { record, mode, overrides, secrets: held, installed: null }
}

/** The plan a dry run prints (D9): names and outcomes, never a value. */
export function planLines(p: Preflight, dryRun: boolean, program: string = PROGRAM): string[] {
  const { record } = p
  const resume = p.mode === 'resume'
  return [
    `${program}: ${record.worker} (env ${record.env}): ${p.mode}`,
    `host: ${record.api_host}`,
    `database: ${record.d1.name} (${record.d1.id})`,
    `control database: ${record.control_d1!.name} (${record.control_d1!.id})`,
    `bucket: ${record.r2_bucket}`,
    `workflow: ${record.workflow.name}`,
    `jobs workflow: ${record.jobs_workflow?.name}`,
    `vars: ${Object.keys(record.vars).sort().join(', ')}`,
    resume
      ? "guard: no owner and no custom schema; the live Worker is this installer's own build"
      : 'guard: no owner and no custom schema; no Worker of another build is live',
    'steps:',
    "  migrate    the control database, then the database, with this package's migrations",
    `  bootstrap  the deployment, the organisation ${record.worker} and the control marker; no owner (the claim page invites one)`,
    resume
      ? '  deploy     skipped: the live Worker is already this build'
      : "  deploy     this package's Worker and assets, through the generated config",
    '  secrets    generate the absent AUTH_SECRET, CREDENTIALS_KEY and OAUTH_STATE_SECRET on the Worker, and nowhere else',
    `  verify     /health and /auth/claim at https://${record.api_host}`,
    ...(dryRun ? ['dry run: nothing was written'] : []),
  ]
}

/**
 * The command. Exit 0: done (or the dry run's plan was printed); 2: refused before any write; 3: a step failed (named, no later step run). Everything printed is masked first: the token, the
 * account id and every value generated in this run (names and outcomes only are ever meant to reach it, D9).
 */
export async function runButtonInstall(argv: string[], deps: InstanceDeps): Promise<number> {
  const masks: string[] = []
  const token = deps.env.CLOUDFLARE_API_TOKEN
  const account = deps.env.CLOUDFLARE_ACCOUNT_ID
  // A refusal is built from names; a Cloudflare error body could still echo a value, so the credentials are masked here too.
  const redact = (t: string): string =>
    [token, account, ...masks].reduce<string>((s, v) => (v && v.length >= 4 ? s.split(v).join('***') : s), t)
  const say = (l: string) => deps.out(redact(l))
  let p: Preflight
  let args: ButtonArgs
  try {
    args = parseButtonArgs(argv)
    p = await preflight(args, deps)
  } catch (e) {
    if (!isRefusal(e)) throw e
    deps.err(`${PROGRAM}: ${redact((e as Error).message)}`)
    return EXIT_REFUSED
  }
  for (const line of planLines(p, args.dryRun)) say(line)
  if (args.dryRun) return EXIT_DONE
  return installFrom(p, deps, say, masks, redact, PROGRAM)
}

/**
 * The install steps and what a finished one prints, after a plan: shared with `deploy` ([[OPS1044]] D5), which names itself in `program`. Exit 0: done; 3: a step failed (named; no later step ran).
 */
export async function installFrom(
  p: Preflight,
  deps: InstanceDeps,
  say: (line: string) => void,
  masks: string[],
  redact: (t: string) => string,
  program: string,
): Promise<number> {
  const run = await runSteps(p, deps, say, masks, row)
  if (run.failed !== null) {
    deps.err(`${program}: ${run.failed.step} failed: ${redact(run.failed.detail)}`)
    return EXIT_FAILED
  }
  const host = p.record.api_host
  say(`${program}: done`)
  // [[DX968]] D10: the button installs without email. Before the endings below, so the claim address stays the last line.
  say(buttonTurnOnEmailLine(p.record.worker))
  if (run.claimable === true) {
    // The address alone on the last line: a person reading a build log has to find it and know what it is for.
    say('Vibase is installed. One step is left: open this address and create your owner account.')
    say('Do it now: until there is an owner, anyone who opens the address can become one.')
    say(`https://${host}/app/setup`)
  } else say(`this instance already has an owner: sign in at https://${host}/app/home`)
  return EXIT_DONE
}
