// `vibase-server init --worker <name>` ([[DX956]] D10, [[OPS732]] D1 to D7, D11): reads a live Vibase Worker and writes an instance folder for it: `vibase.json` (the full record), `vibase.schema.json` (the `--schema` file, or the empty declaration),
// `.gitignore`, `package.json` and the agent entry-point files through `writeFolderBasics` (the writer every `init` mode uses, 958.7), then installs; and, when it is missing, the machine's secrets file. It changes nothing remote: Cloudflare API GETs, one `/health` GET and the two
// deployment-marker SELECTs through the package's own wrangler on a generated config. `init.ts` has judged the folder (empty) and the flags before this runs.
// Exit 0: written, dry run complete, or declined; 2: refused, nothing written; 3: a write began and failed, or the install did.
import * as fs from 'node:fs'
import { lstatSync, readFileSync } from 'node:fs'
import { FOLDER_SCHEMA_FILE } from './folder.js'
import { folderPackageName, writeFolderBasics, PACKAGE_JSON } from './folder-package.js'
import { agentFilesToWrite } from './agent-files.js'
import { EXIT_DONE, EXIT_FAILED, installFolder, nextLines, pinFor } from './init-install.js'
import { getPkgManager } from './package-manager.js'
import { dirname, join } from 'node:path'
import { parse } from 'jsonc-parser'
import { normaliseInvitationEmail } from '@vibase/api'
import { readRelease, type ReleaseManifest } from '../../../release/src/manifest.js'
import { envNameProblem } from '../setup/args.js'
import { CONTROL_MARKER_SQL, MARKER_SQL, parseControlMarkerOutput, parseMarkerOutput } from '../setup/commands.js'
import { readSubdomain, WORKERS_DEV_SUFFIX } from '../setup/host.js'
import { jobsWorkflowName } from '../setup/names.js'
import type { Credentials } from '../setup/types.js'
import {
  CfApiError,
  readDatabaseName,
  readDomains,
  readSchedules,
  readSubdomainEnabled,
  readWorkerSettings,
  readZoneRoutes,
  type WorkerSettings,
} from './cf-api.js'
import { withGeneratedConfig } from './config.js'
import { childEnv, compareSemver, noReleaseJson, parseSemver } from './gate.js'
import { createSecretsFile } from './secrets-file.js'
import { ABORT_LINE, confirmProceed } from './prompt.js'
import { dnsRefusal, readOnce } from './reach.js'
import {
  liveSchemaFileLine,
  liveSchemaFileOf,
  EMPTY_SCHEMA_FILE,
  loadSchemaFile,
  runDigest,
  schemaFileMatch,
  type LiveSchemaFile,
  type SchemaFileRun,
} from './schema-file.js'
import { shellWord } from './shell-word.js'
import { defaultSecretsPath, loadSecrets, type Secrets } from './secrets.js'
import { createFileExclusive, parseSettings, SETTINGS_FILE } from './settings.js'
import { InstanceRefusal, isRefusal, type InstanceDeps, type InstanceSettings } from './types.js'

const WORKER_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/
const SCRIPTS = 'Account / Workers Scripts / Edit'
const D1 = 'Account / D1 / Edit'

/** A write that began and failed: exit 3, naming the file. */
class WriteFailure extends Error {}

/** What `init --worker` takes ([[DX956]] D10); `init.ts` parses and refuses every other flag. */
export interface WorkerFlags {
  worker: string
  env?: string
  schema?: string
  secretsFile?: string
  package?: string
  dryRun: boolean
  yes: boolean
}

/** The checks on the values, before any read. */
export function judgeWorkerFlags(f: WorkerFlags): void {
  if (!WORKER_NAME.test(f.worker)) throw new InstanceRefusal(`--worker ${f.worker} is not a Worker name`)
  // `resolveTarget` reserves the name of the repository's local-only top level.
  if (f.worker === 'vb') throw new InstanceRefusal('--worker vb is reserved: it names no deployed instance')
  const problem = f.env === undefined ? null : envNameProblem(f.env)
  if (problem) throw new InstanceRefusal(problem)
}

/** True when anything (a file, a link, a dangling link) is at the path. */
function present(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}

/** D2: the two Cloudflare values by `loadSecrets`' rules. `path` is the secrets file when it is known already (a flag, or the env's default). */
function loadCredentials(path: string | undefined, deps: InstanceDeps): Secrets {
  if (path !== undefined && present(path)) return loadSecrets(path, deps.env)
  if (!deps.env.CLOUDFLARE_ACCOUNT_ID || !deps.env.CLOUDFLARE_API_TOKEN)
    throw new InstanceRefusal(
      `set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN in the environment (${
        path === undefined
          ? 'or pass --secrets-file <path>, or --env <name>, naming an existing secrets file'
          : `there is no secrets file at ${path}; init --worker writes it from these two`
      })`,
    )
  // No file to read: `loadSecrets` takes both values from the environment.
  return loadSecrets('', deps.env)
}

/** One Cloudflare read: a refused or failed one names the HTTP status and the permission it needs (D5). */
async function cf<T>(permission: string, secrets: Secrets, read: () => Promise<T>): Promise<T> {
  try {
    return await read()
  } catch (e) {
    if (isRefusal(e)) throw e
    if (e instanceof CfApiError)
      throw new InstanceRefusal(
        e.status === 401 || e.status === 403
          ? `the Cloudflare API refused the credentials: ${e.message} (check CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN; the token needs ${permission})`
          : `the Cloudflare API: ${e.message}`,
      )
    throw new InstanceRefusal(
      `cannot reach the Cloudflare API: ${secrets.redact(e instanceof Error ? e.message : 'request failed')}`,
    )
  }
}

interface Found {
  /** The record without its env, which the markers decide. */
  record: Omit<InstanceSettings, 'env'>
  secretNames: string[]
  crons: string[]
  /** [[DX968]] D5: the live Worker has some email configuration that is not recorded, so the next deploy removes it. */
  emailIncomplete: boolean
}

/** D5: what makes a Worker a Vibase one, as the names it lacks. */
const missingBindings = (w: WorkerSettings): string[] =>
  [
    ['DB (d1)', w.d1.DB],
    ['CONTROL_DB (d1)', w.d1.CONTROL_DB],
    ['BODIES (R2 bucket)', w.r2.BODIES],
    ['GMAIL_SYNC (workflow)', w.workflows.GMAIL_SYNC],
    ['VERSION (var)', w.plain.VERSION],
  ].flatMap(([name, value]) => (value ? [] : [name!]))

/**
 * [[DX968]] D5: the sender the live Worker really sends with: the `EMAIL` binding and a valid `AUTH_EMAIL_FROM`, on Better Auth (the only provider the settings accept one for). A blank var counts as unset,
 * as the Worker reads it. `incomplete`: something is there, and it is not that.
 */
function liveSender(w: WorkerSettings): { from: string } | 'none' | 'incomplete' {
  const binding = w.sendEmail.includes('EMAIL')
  const raw = (w.plain.AUTH_EMAIL_FROM ?? '').trim()
  if (!binding && raw === '') return 'none'
  const from = normaliseInvitationEmail(raw)
  return binding && from !== null && w.plain.AUTH_PROVIDER === 'better-auth' ? { from } : 'incomplete'
}

/** D3 "Host": `PUBLIC_BASE_URL`'s host must be one of the Worker's hosts; without it there must be exactly one. */
function chooseHost(publicBaseUrl: string | undefined, candidates: string[]): string {
  const listed = `candidates: ${candidates.length === 0 ? 'none' : candidates.join(', ')}`
  if (publicBaseUrl === undefined) {
    if (candidates.length === 1) return candidates[0]!
    throw new InstanceRefusal(
      `cannot tell the instance's host: it records no PUBLIC_BASE_URL and does not have exactly one host (${listed})`,
    )
  }
  let host: string
  try {
    host = new URL(publicBaseUrl).host
  } catch {
    throw new InstanceRefusal(`the Worker's PUBLIC_BASE_URL ${publicBaseUrl} is not a URL (${listed})`)
  }
  const match = candidates.find((c) => c.toLowerCase() === host)
  if (match === undefined)
    throw new InstanceRefusal(
      `the Worker's PUBLIC_BASE_URL names ${host}, which is neither a custom domain of the Worker nor its enabled workers.dev host (${listed})`,
    )
  return match
}

/** D3: every read of the Cloudflare API. */
async function readWorker(worker: string, creds: Credentials, secrets: Secrets, deps: InstanceDeps): Promise<Found> {
  const f = deps.fetch
  const live = await cf(SCRIPTS, secrets, () => readWorkerSettings(creds, worker, f))
  if (live === null) throw new InstanceRefusal(`there is no Worker ${worker} in this Cloudflare account`)
  const missing = missingBindings(live)
  if (missing.length > 0) throw new InstanceRefusal(`${worker} is not a Vibase Worker: it has no ${missing.join(', ')}`)
  const database = async (id: string) => ({ name: await cf(D1, secrets, () => readDatabaseName(creds, id, f)), id })
  const d1 = await database(live.d1.DB!)
  const control_d1 = await database(live.d1.CONTROL_DB!)
  const workersDev = await cf(SCRIPTS, secrets, () => readSubdomainEnabled(creds, worker, f))
  const candidates = await cf(SCRIPTS, secrets, () => readDomains(creds, worker, f))
  if (workersDev) {
    const account = await cf(SCRIPTS, secrets, () => readSubdomain(creds, f))
    if (account.kind === 'present') candidates.push(`${worker}.${account.subdomain}${WORKERS_DEV_SUFFIX}`)
  }
  const routes = await cf(SCRIPTS, secrets, () => readZoneRoutes(creds, worker, f))
  if (routes.length > 0)
    throw new InstanceRefusal(
      `${worker} has zone routes (${routes.join(', ')}): the CLI deploys custom domains only, so its next deploy would remove them; replace them with a custom domain first`,
    )
  // `VERSION` and `COMMIT` are stamped by every deploy; a recorded blank would read as a mismatch to `config:write`.
  // `AUTH_EMAIL_FROM` is never a recorded var ([[DX968]] D2, D5): a sender is recorded as `transactional_email`.
  const vars = Object.fromEntries(
    Object.entries(live.plain).filter(
      ([k, v]) => k !== 'VERSION' && k !== 'COMMIT' && k !== 'AUTH_EMAIL_FROM' && v.trim() !== '',
    ),
  )
  const sender = liveSender(live)
  const api_host = chooseHost(vars.PUBLIC_BASE_URL, candidates)
  const crons = await cf(SCRIPTS, secrets, () => readSchedules(creds, worker, f))
  return {
    record: {
      worker,
      api_host,
      ...(workersDev ? { workers_dev: true } : {}),
      d1,
      control_d1,
      r2_bucket: live.r2.BODIES!,
      workflow: { name: live.workflows.GMAIL_SYNC! },
      // [[CORE931]] P2: read from the live Worker's bindings when it has the JOBS Workflow; `recordOf` derives it when it has not.
      ...(live.workflows.JOBS ? { jobs_workflow: { name: live.workflows.JOBS } } : {}),
      vars,
      ...(typeof sender === 'object' ? { transactional_email: sender } : {}),
    },
    secretNames: [...live.secrets].sort(),
    crons,
    emailIncomplete: sender === 'incomplete',
  }
}

/** The record in the order `setup` writes it. */
const recordOf = (env: string, rest: Found['record']): InstanceSettings => ({
  env,
  ...rest,
  jobs_workflow: rest.jobs_workflow ?? { name: jobsWorkflowName(env) },
})

/** D3 "Markers", D5: the two deployment markers, read through a config generated from the candidate record. */
function readMarkers(candidate: InstanceSettings, secrets: Secrets, deps: InstanceDeps) {
  return withGeneratedConfig({ packageDir: deps.packageDir, settings: candidate, tmpRoot: deps.tmpRoot }, (config) => {
    const read = <T>(binding: 'DB' | 'CONTROL_DB', sql: string, parseRows: (stdout: string) => T): T => {
      const r = deps.runWrangler(['d1', 'execute', binding, '--remote', '--json', '--command', sql, '-c', config], {
        cwd: dirname(config),
        env: childEnv(deps, secrets),
      })
      try {
        return parseRows(r.stdout)
      } catch (e) {
        const detail = (r.stderr.trim() || (e instanceof Error ? e.message : '')).slice(-400)
        throw new InstanceRefusal(
          `wrangler d1 execute failed (exit ${r.status ?? 'none'}; the token needs ${D1}): ${secrets.redact(detail)}`,
        )
      }
    }
    const notInitialised = (what: string) =>
      new InstanceRefusal(
        `${candidate.worker} is not initialised: ${what}; vibase-server setup is the command for an instance that is not bootstrapped`,
      )
    const crm = read('DB', MARKER_SQL, parseMarkerOutput)
    if (crm === 'no-table' || crm === null) throw notInitialised('its database has no deployment marker')
    const control = read('CONTROL_DB', CONTROL_MARKER_SQL, parseControlMarkerOutput)
    if (control === 'no-table' || control === null)
      throw notInitialised('its control database has no control_deployment marker')
    if (control.organizationId !== crm.organizationId)
      throw new InstanceRefusal(
        `the two databases belong to different deployments: DB is marked organization ${crm.organizationId}, CONTROL_DB ${control.organizationId}`,
      )
    return crm
  })
}

/** D4: the env's name, and how it was found. */
function resolveEnv(
  marker: { authProvider: string; authOrgId: string },
  flag: string | undefined,
): { env: string; found: string } {
  const { authProvider, authOrgId } = marker
  if (authProvider === 'clerk') {
    if (flag === undefined)
      throw new InstanceRefusal(
        "this is a clerk instance, whose deployment marker holds the issuer, not the env's name: pass --env <name>",
      )
    return { env: flag, found: 'from --env; a clerk marker does not hold it' }
  }
  if (authProvider !== 'better-auth' && authProvider !== 'none')
    throw new InstanceRefusal(
      `the deployment marker names the auth provider ${JSON.stringify(authProvider)}, which this package does not know (better-auth, clerk or none)`,
    )
  const problem = envNameProblem(authOrgId)
  if (problem)
    throw new InstanceRefusal(
      `the deployment marker's auth_org_id is not an env name: ${problem.replace(/^--env /, '')}`,
    )
  if (flag !== undefined && flag !== authOrgId)
    throw new InstanceRefusal(
      `--env ${flag} differs from the deployment marker's env ${authOrgId}: drop --env, or give --env ${authOrgId}`,
    )
  return { env: authOrgId, found: 'from the deployment marker' }
}

interface Health {
  version: string
  commit: string | null
  migrations: string
  schemaFile: LiveSchemaFile
}

/** D3 "/health": one bounded GET. Without it the schema state is unknown, so no answer is a refusal. */
async function readLiveHealth(host: string, deps: InstanceDeps): Promise<Health> {
  const url = `https://${host}/health`
  const r = await readOnce(deps.fetch, url)
  if (!r.answered) throw new InstanceRefusal(r.dns ? dnsRefusal(host) : `cannot reach ${url}: ${r.reason}`)
  if (r.status !== 200) throw new InstanceRefusal(`${url} answered ${r.status}, not 200`)
  const body = (r.body ?? {}) as {
    version?: unknown
    commit?: unknown
    migrations?: { status?: unknown; applied?: unknown; expected?: unknown }
  }
  if (typeof body.version !== 'string')
    throw new InstanceRefusal(`${url} answered with no version: it is not a Vibase health body`)
  const m = body.migrations
  return {
    version: body.version,
    commit: typeof body.commit === 'string' ? body.commit : null,
    migrations:
      typeof m?.status === 'string' ? `${m.status} (${m.applied ?? '?'} applied, ${m.expected ?? '?'} expected)` : '?',
    schemaFile: liveSchemaFileOf(body),
  }
}

/** D6: the table of `/health.schema` against `--schema`. Returns the note a broken live file needs. */
function checkSchema(live: LiveSchemaFile, run: SchemaFileRun | null): string | null {
  const broken = live !== null && 'error' in live
  if (run === null) {
    if (broken)
      return 'the live Worker carries a schema file it could not load: none is recorded, and the next redeploy --schema <path> must attach a valid file'
    if (live !== null)
      throw new InstanceRefusal(
        `the live Worker carries a custom schema (${liveSchemaFileLine(live)}): pass --schema <path> with that file, or the next deploy would drop it`,
      )
    return null
  }
  if (broken)
    throw new InstanceRefusal(
      `the live Worker carries a schema file it could not load (digest ${live.digest}), which no file can be checked against: run init --worker without --schema, then redeploy --schema <path> with a valid file`,
    )
  if (schemaFileMatch(live, runDigest(run))) return null
  if (live === null)
    throw new InstanceRefusal(
      `the live Worker carries no schema file and ${run.path} is not empty: run init --worker without --schema, then add the schema with redeploy --schema <path>`,
    )
  throw new InstanceRefusal(
    `${run.path} does not match the live schema: live digest ${live.digest}, this file ${run.digest}. The digest is of the file's bytes, so a reformatted copy does not match: pass the exact file that was deployed`,
  )
}

/** The cron note ([[OPS732]] D3): the live schedules and this package's, compared as sets; crons are not recorded. */
function cronNote(live: string[], packageDir: string): string | null {
  const base = parse(readFileSync(join(packageDir, 'wrangler.base.jsonc'), 'utf8')) as {
    triggers?: { crons?: string[] }
  }
  const mine = base.triggers?.crons ?? []
  const key = (c: string[]) => JSON.stringify([...new Set(c)].sort())
  if (key(live) === key(mine)) return null
  const list = (c: string[]) => (c.length === 0 ? 'none' : c.join(', '))
  return `the cron schedules differ: live ${list(live)}; this package ${list(mine)}. They are not recorded: the next redeploy or upgrade sets this package's`
}

const newerNote = (live: string, manifest: ReleaseManifest): string | null =>
  parseSemver(live) !== null && parseSemver(manifest.version) !== null && compareSemver(live, manifest.version) > 0
    ? `the live Worker (${live}) is newer than this package (${manifest.version}): \`upgrade\` will refuse until the package is at least ${live}`
    : null

/** D2: the secrets file `link` writes: a comment line and exactly the two Cloudflare values. */
const secretsText = (env: string, s: Secrets): string =>
  `# Cloudflare credentials of the Vibase instance "${env}", written by vibase-server init --worker. Mode 600: keep it private.\nCLOUDFLARE_ACCOUNT_ID=${s.CLOUDFLARE_ACCOUNT_ID}\nCLOUDFLARE_API_TOKEN=${s.CLOUDFLARE_API_TOKEN}\n`

function writing(path: string, secrets: Secrets, write: () => void): void {
  try {
    write()
  } catch (e) {
    throw new WriteFailure(`could not write ${path}: ${secrets.redact(e instanceof Error ? e.message : 'failed')}`)
  }
}

async function initWorker(flags: WorkerFlags, deps: InstanceDeps): Promise<number> {
  judgeWorkerFlags(flags)
  const manifest = readRelease(deps.packageDir)
  if (manifest === null) throw new InstanceRefusal(noReleaseJson(deps.packageDir))
  // `init.ts` has judged the folder: empty, so none of these files exists (an exclusive create still refuses a race).
  const dir = deps.cwd
  const settingsPath = join(dir, SETTINGS_FILE)
  const schemaPath = join(dir, FOLDER_SCHEMA_FILE)
  const secretsAt = (env: string) => flags.secretsFile ?? defaultSecretsPath(deps.env, deps.homedir, env)
  const pin = pinFor(deps, flags.package)
  const schema = flags.schema === undefined ? null : loadSchemaFile(flags.schema)
  const knownSecrets = flags.secretsFile ?? (flags.env === undefined ? undefined : secretsAt(flags.env))
  let secrets = loadCredentials(knownSecrets, deps)
  const creds: Credentials = { accountId: secrets.CLOUDFLARE_ACCOUNT_ID, apiToken: secrets.CLOUDFLARE_API_TOKEN }

  const found = await readWorker(flags.worker, creds, secrets, deps)
  // The env is not known yet; the generated config only uses it in its refusals.
  const marker = readMarkers(recordOf(flags.env ?? flags.worker, found.record), secrets, deps)
  const { env, found: how } = resolveEnv(marker, flags.env)
  const secretsPath = secretsAt(env)
  const keepSecrets = present(secretsPath)
  // A default secrets file found only now is held to the same rules (mode 600); the environment still comes first.
  if (keepSecrets) secrets = loadSecrets(secretsPath, deps.env)

  const health = await readLiveHealth(found.record.api_host, deps)
  const schemaNote = checkSchema(health.schemaFile, schema)
  // [[OPS732]] D10: the instance may be one a connected Git repository deploys; the first deploy that passes says so, once.
  const record = { ...recordOf(env, found.record), repo_notice: true }
  const text = `${JSON.stringify(record, null, 2)}\n`
  // What the other commands will load: a value they would refuse is refused now, before anything is written.
  parseSettings(text, settingsPath)
  const pm = getPkgManager(deps.env.npm_config_user_agent, dir, 'agent')
  const agentFiles = agentFilesToWrite(dir).map((f) => join(dir, f))

  const names = (n: string[]) => (n.length === 0 ? 'none' : n.join(', '))
  deps.out(`worker: ${record.worker}`)
  deps.out(`host: ${record.api_host}`)
  deps.out(`database: ${record.d1.name} (${record.d1.id})`)
  deps.out(`control database: ${record.control_d1!.name} (${record.control_d1!.id})`)
  deps.out(`bucket: ${record.r2_bucket}`)
  deps.out(`workflow: ${record.workflow.name}`)
  deps.out(`jobs workflow: ${record.jobs_workflow!.name}`)
  deps.out(`env: ${env} (${how})`)
  deps.out(`auth_provider: ${marker.authProvider}`)
  deps.out(`vars: ${names(Object.keys(record.vars).sort())}`)
  if (record.transactional_email) deps.out(`transactional email: ${record.transactional_email.from}`)
  deps.out(`secrets on the Worker: ${names(found.secretNames)}`)
  deps.out(
    `live: version ${health.version}, commit ${health.commit ?? 'none'}; package: vibase-server/${manifest.version} (${manifest.commit})`,
  )
  deps.out(`migrations: ${health.migrations}`)
  deps.out(liveSchemaFileLine(health.schemaFile))
  const emailNote = found.emailIncomplete
    ? "the live Worker's email configuration is incomplete (Vibase sends with Better Auth, an EMAIL send_email binding and a bare address in AUTH_EMAIL_FROM): none is recorded, and the next deploy removes it"
    : null
  for (const note of [
    newerNote(health.version, manifest),
    schemaNote,
    cronNote(found.crons, deps.packageDir),
    emailNote,
  ])
    if (note !== null) deps.out(`note: ${note}`)
  deps.out(
    'repo_notice: recorded; the first upgrade or redeploy that passes prints a one-time note about a connected Git repository',
  )
  deps.out(`will write ${settingsPath}`)
  deps.out(
    schema !== null
      ? `will write ${schemaPath} (a copy of ${schema.path})`
      : `will write ${schemaPath} (the empty declaration)`,
  )
  deps.out(`will write ${join(dir, '.gitignore')} (or add its missing lines) and ${join(dir, PACKAGE_JSON)}`)
  for (const f of agentFiles) deps.out(`will write ${f}`)
  deps.out(`will install with ${pm}`)
  deps.out(
    keepSecrets
      ? `secrets file: ${secretsPath} exists and is left as it is`
      : `will write ${secretsPath} (mode 600): CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN`,
  )
  const nextSteps = () => {
    const extra = flags.secretsFile === undefined ? '' : ` --secrets-file ${shellWord(flags.secretsFile)}`
    const lines = nextLines(dir, `npx vibase-server status${extra}`)
    lines.splice(
      2,
      0,
      `  npx vibase-server upgrade${extra}   (or redeploy, to deploy this package's build whatever is live)`,
    )
    for (const l of lines) deps.out(l)
  }
  if (flags.dryRun) {
    deps.out('dry run: nothing was written')
    nextSteps()
    return EXIT_DONE
  }
  if (!(await confirmProceed(deps, flags.yes))) {
    deps.out(ABORT_LINE)
    return EXIT_DONE
  }
  // The machine secrets file, `vibase.json`, `vibase.schema.json`, then `.gitignore`, `package.json` and the agent files (D8's order). A write that fails removes what this run made: a leftover would refuse the rerun.
  const undo: (() => void)[] = []
  try {
    if (!keepSecrets) {
      writing(secretsPath, secrets, () => createSecretsFile(secretsPath, secretsText(env, secrets), undefined, 'init'))
      undo.push(() => fs.rmSync(secretsPath, { force: true }))
    }
    writing(settingsPath, secrets, () => createFileExclusive(settingsPath, text))
    undo.push(() => fs.rmSync(settingsPath, { force: true }))
    writing(schemaPath, secrets, () =>
      createFileExclusive(schemaPath, schema === null ? EMPTY_SCHEMA_FILE : schema.bytes),
    )
    undo.push(() => fs.rmSync(schemaPath, { force: true }))
    writing(dir, secrets, () => {
      undo.push(writeFolderBasics(dir, { name: folderPackageName(dir, env), pin, pnpm: pm === 'pnpm' }))
    })
  } catch (e) {
    undo.reverse().forEach((u) => u())
    throw e
  }
  if (!keepSecrets) deps.out(`wrote ${secretsPath} (mode 600)`)
  for (const f of [settingsPath, schemaPath, join(dir, '.gitignore'), join(dir, PACKAGE_JSON), ...agentFiles])
    deps.out(`wrote ${f}`)
  deps.out(`${SETTINGS_FILE} is new: commit it`)
  const failed = installFolder(deps, dir, pm)
  if (failed !== null) return failed
  nextSteps()
  return EXIT_DONE
}

/** `init --worker`: a refusal propagates to `runInit` (exit 2); a write that began and failed is exit 3. */
export async function runInitWorker(flags: WorkerFlags, deps: InstanceDeps): Promise<number> {
  try {
    return await initWorker(flags, deps)
  } catch (e) {
    if (e instanceof WriteFailure) {
      deps.err(`vibase-server init: ${e.message}`)
      return EXIT_FAILED
    }
    throw e
  }
}
