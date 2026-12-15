// The instance settings file ([[OPS210]] D9, [[OPS231]]): public values only, validated with errors that name the key or the path.
import { linkSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { normaliseInvitationEmail } from '@vibase/api'
import { CONTROL_PLACEHOLDER_DATABASE_ID, PLACEHOLDER_DATABASE_ID } from '../remote.js'
import { apiHostProblem, authProblem, emailProblem, envNameProblem } from '../setup/args.js'
import type { AuthProvider } from '../setup/better-auth.js'
import { isWorkersDevHost } from '../setup/host.js'
import { InstanceRefusal, type InitSettings, type InstanceSettings, type TransactionalEmail } from './types.js'

/** The config root of the vibase CLI: `$XDG_CONFIG_HOME`, else `~/.config`. */
export const configRoot = (env: Record<string, string | undefined>, homedir: string): string =>
  env.XDG_CONFIG_HOME ? env.XDG_CONFIG_HOME : join(homedir, '.config')
export const instancesDir = (env: Record<string, string | undefined>, homedir: string): string =>
  join(configRoot(env, homedir), 'vibase', 'instances')

/** [[DX956]] D1, D2: the instance file, `vibase.json`, in the instance folder. */
export const SETTINGS_FILE = 'vibase.json'
/** [[DX956]] D2: what every command that rewrites the file ends with. */
export const COMMIT_LINE = `${SETTINGS_FILE} changed: commit it`

const KEYS = [
  'env',
  'worker',
  'api_host',
  'workers_dev',
  'd1',
  'control_d1',
  'r2_bucket',
  'workflow',
  'jobs_workflow',
  'vars',
  'crons',
  'stage',
  'auth',
  'owner_email',
  'repo_notice',
  'transactional_email',
]
/** The full record's closed key list: the keys before OPS501 plus `owner_email`; `stage` and `auth` belong to the init shape alone. */
const FULL_KEYS = KEYS.filter((k) => k !== 'stage' && k !== 'auth')
/** [[OPS501]] D1: the keys of the init-written shape; every other key belongs to the full record. */
const INIT_KEYS = ['env', 'stage', 'api_host', 'workers_dev', 'auth', 'owner_email', 'transactional_email']
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const BARE_HOST = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/i

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

export type ParsedSettings = { kind: 'full'; settings: InstanceSettings } | { kind: 'init'; init: InitSettings }

/** [[OPS501]] D5: what every command but `setup` and `init` says about a file that only records init's choices. */
export const notSetUpYet = (envName: string, path: string): string =>
  `${envName} is not set up yet (${path} was written by init): run vibase-server setup`

/** The settings file in either shape: the full record (below), or the init-written one ([[OPS501]] D1). A mixture of the two is refused naming the key. */
export function parseAnySettings(text: string, path: string, opts: { allowNoControl?: boolean } = {}): ParsedSettings {
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    throw new InstanceRefusal(`${path}: not valid JSON`)
  }
  if (isObject(json) && json.stage !== undefined) return { kind: 'init', init: parseInit(json, path) }
  return { kind: 'full', settings: parseFull(text, path, opts) }
}

/** [[DX956]] D2: the file names its own instance; an unusable name is refused like any key. */
function envOf(json: Record<string, unknown>, fail: (message: string) => never): string {
  const env = typeof json.env === 'string' ? json.env : ''
  if (envNameProblem(env) !== null)
    fail(`env ${JSON.stringify(json.env)} must be lower-case letters, digits and dashes only`)
  return env
}

/** [[DX968]] D2: one source for the sender. The var is checked before anything else about `vars`, so both shapes say where the value goes. */
function refuseSenderVar(json: Record<string, unknown>, fail: (message: string) => never): void {
  if (isObject(json.vars) && json.vars.AUTH_EMAIL_FROM !== undefined)
    fail('vars.AUTH_EMAIL_FROM is Vibase-owned: set transactional_email.from')
}

/** [[DX968]] D1: the optional sender, judged by the Worker's own address rule ([[CORE248]] D2), so a value the Worker would refuse never deploys. */
function transactionalEmailOf(
  value: unknown,
  auth: unknown,
  fail: (message: string) => never,
): TransactionalEmail | undefined {
  if (value === undefined) return undefined
  if (!isObject(value)) return fail('transactional_email must be an object with from')
  for (const k of Object.keys(value)) if (k !== 'from') fail(`unknown key "transactional_email.${k}"`)
  if (auth !== 'better-auth')
    fail('transactional_email: transactional email is sent by Better Auth sign-in; on Clerk, Clerk sends its own mail')
  const from = typeof value.from === 'string' ? normaliseInvitationEmail(value.from) : null
  if (from === null) return fail('transactional_email.from must be a bare email address such as invites@example.com')
  return { from }
}

/**
 * [[OPS1044]] D3 (1044.25): a Deploy-button clone's own `vibase.json`, read in memory (a clone is never written to): no key at all, or only `transactional_email` (a Better Auth sender). A key of init's file is refused naming
 * `setup`; any other key is refused naming the key. A button clone is always Better Auth, so the sender is judged by the Worker's own address rule.
 */
export function parseCloneSettings(text: string, path: string): { transactional_email?: TransactionalEmail } {
  const fail = (message: string): never => {
    throw new InstanceRefusal(`${path}: ${message}`)
  }
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    return fail('not valid JSON')
  }
  if (!isObject(json)) return fail('must be a JSON object')
  const keys = Object.keys(json)
  const init = keys.find((k) => INIT_KEYS.includes(k) && k !== 'transactional_email')
  if (init !== undefined)
    return fail(
      `"${init}" is a key of the file vibase-server init writes: this folder is not a Deploy-button clone. Run vibase-server setup in it to install the instance, then deploy`,
    )
  const other = keys.find((k) => k !== 'transactional_email')
  if (other !== undefined)
    return fail(
      `unknown key "${other}": a Deploy-button clone's vibase.json holds only transactional_email (every other setting comes from wrangler.jsonc and the account)`,
    )
  const transactional_email = transactionalEmailOf(json.transactional_email, 'better-auth', fail)
  return transactional_email ? { transactional_email } : {}
}

function parseInit(json: Record<string, unknown>, path: string): InitSettings {
  const fail = (message: string): never => {
    throw new InstanceRefusal(`${path}: ${message}`)
  }
  refuseSenderVar(json, fail)
  for (const k of Object.keys(json)) if (!KEYS.includes(k)) fail(`unknown key "${k}"`)
  if (json.stage !== 'init') fail(`stage ${JSON.stringify(json.stage)} is not known (only "init")`)
  for (const k of Object.keys(json))
    if (!INIT_KEYS.includes(k))
      fail(`"${k}" is not allowed with stage "init" (an init-written file has only ${INIT_KEYS.join(', ')})`)
  const envName = envOf(json, fail)
  // [[DX956]] D2 (extension): a workers.dev instance records the flag, never a host (it is derived at setup).
  let api_host: string | undefined
  if (json.workers_dev !== undefined) {
    if (json.workers_dev !== true) fail('workers_dev must be true or absent')
    if (json.api_host !== undefined)
      fail('api_host is not allowed with workers_dev (the host is derived from the account)')
  } else {
    api_host = typeof json.api_host === 'string' ? json.api_host : ''
    const hostProblem = apiHostProblem(api_host)
    if (hostProblem) fail(`api_host: ${hostProblem.replace(/^--api-host /, '')}`)
  }
  const auth = typeof json.auth === 'string' ? json.auth : ''
  const authIssue = authProblem(auth)
  if (authIssue) fail(`auth: ${authIssue.replace(/^--auth /, '')}`)
  let owner_email: string | undefined
  if (json.owner_email !== undefined) {
    const e = typeof json.owner_email === 'string' ? json.owner_email : ''
    const problem = emailProblem(e, 'owner_email')
    if (problem) fail(problem)
    owner_email = e
  }
  const transactional_email = transactionalEmailOf(json.transactional_email, auth, fail)
  return {
    env: envName,
    stage: 'init',
    ...(api_host === undefined ? { workers_dev: true as const } : { api_host }),
    auth: auth as AuthProvider,
    ...(owner_email ? { owner_email } : {}),
    ...(transactional_email ? { transactional_email } : {}),
  }
}

/**
 * [[CORE326]] P5: `control_d1` is required (every instance has a control-plane database). `vibase-server setup` is the one command that still loads settings without it (`allowNoControl`),
 * because it is what records the control database.
 */
export function parseSettings(text: string, path: string, opts: { allowNoControl?: boolean } = {}): InstanceSettings {
  const parsed = parseAnySettings(text, path, opts)
  if (parsed.kind === 'init') throw new InstanceRefusal(notSetUpYet(parsed.init.env, path))
  return parsed.settings
}

function parseFull(text: string, path: string, opts: { allowNoControl?: boolean } = {}): InstanceSettings {
  const fail = (message: string): never => {
    throw new InstanceRefusal(`${path}: ${message}`)
  }
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    return fail('not valid JSON')
  }
  if (!isObject(json)) return fail('must be a JSON object')
  for (const k of Object.keys(json)) if (!FULL_KEYS.includes(k)) fail(`unknown key "${k}"`)
  const envName = envOf(json, fail)
  const str = (v: unknown, key: string): string =>
    typeof v === 'string' && v !== '' ? v : fail(`${key} must be a non-empty string`)
  const worker = str(json.worker, 'worker')
  const api_host = str(json.api_host, 'api_host')
  if (!BARE_HOST.test(api_host)) fail('api_host must be a bare host such as crm.example.com (no scheme, port or path)')
  // [[OPS308]] D12: `workers_dev` is a flag, absent meaning false (a custom-domain record stays as it was); a host under workers.dev needs it on.
  if (json.workers_dev !== undefined && typeof json.workers_dev !== 'boolean') fail('workers_dev must be true or false')
  const workers_dev = json.workers_dev === true
  if (isWorkersDevHost(api_host) && !workers_dev) fail('api_host is a workers.dev host but workers_dev is not true')
  const r2_bucket = str(json.r2_bucket, 'r2_bucket')
  if (!isObject(json.d1)) return fail('d1 must be an object with name and id')
  for (const k of Object.keys(json.d1)) if (k !== 'name' && k !== 'id') fail(`unknown key "d1.${k}"`)
  const d1 = { name: str(json.d1.name, 'd1.name'), id: str(json.d1.id, 'd1.id') }
  if (d1.id === PLACEHOLDER_DATABASE_ID) fail('d1.id is the local placeholder: use the id of the real database')
  if (!UUID.test(d1.id)) fail('d1.id must be a UUID')
  let control_d1: { name: string; id: string } | undefined
  if (json.control_d1 !== undefined) {
    if (!isObject(json.control_d1)) return fail('control_d1 must be an object with name and id')
    for (const k of Object.keys(json.control_d1)) if (k !== 'name' && k !== 'id') fail(`unknown key "control_d1.${k}"`)
    control_d1 = { name: str(json.control_d1.name, 'control_d1.name'), id: str(json.control_d1.id, 'control_d1.id') }
    if (control_d1.id === PLACEHOLDER_DATABASE_ID || control_d1.id === CONTROL_PLACEHOLDER_DATABASE_ID)
      fail('control_d1.id is a local placeholder: use the id of the real control database')
    if (!UUID.test(control_d1.id)) fail('control_d1.id must be a UUID')
    if (control_d1.id === d1.id) fail('control_d1.id equals d1.id: the control plane is its own database')
    if (control_d1.name === d1.name) fail('control_d1.name equals d1.name: the control plane is its own database')
  }
  if (!isObject(json.workflow)) return fail('workflow must be an object with name')
  for (const k of Object.keys(json.workflow)) if (k !== 'name') fail(`unknown key "workflow.${k}"`)
  const workflow = { name: str(json.workflow.name, 'workflow.name') }
  // [[CORE931]] P3: absent in every record written before this field; present, it is checked as `workflow` is.
  let jobs_workflow: { name: string } | undefined
  if (json.jobs_workflow !== undefined) {
    if (!isObject(json.jobs_workflow)) return fail('jobs_workflow must be an object with name')
    for (const k of Object.keys(json.jobs_workflow)) if (k !== 'name') fail(`unknown key "jobs_workflow.${k}"`)
    jobs_workflow = { name: str(json.jobs_workflow.name, 'jobs_workflow.name') }
  }
  if (!isObject(json.vars)) return fail('vars must be an object of strings')
  refuseSenderVar(json, fail)
  const vars: Record<string, string> = {}
  for (const [k, v] of Object.entries(json.vars)) {
    if (typeof v !== 'string') fail(`vars.${k} must be a string`)
    vars[k] = v as string
  }
  // [[CORE326]] P5 (the general case of [[OPS275]] P2): a Worker answers 500 on every non-health request without its control database, in every auth mode ([[CORE259]] D6).
  if (!control_d1 && !opts.allowNoControl)
    fail(
      `control_d1 is missing: every instance needs its control-plane database (name and id); run vibase-server setup to add it`,
    )
  const out: InstanceSettings = {
    env: envName,
    worker,
    api_host,
    ...(workers_dev ? { workers_dev } : {}),
    d1,
    ...(control_d1 ? { control_d1 } : {}),
    r2_bucket,
    workflow,
    ...(jobs_workflow ? { jobs_workflow } : {}),
    vars,
  }
  if (json.crons !== undefined) {
    if (!Array.isArray(json.crons) || json.crons.some((c) => typeof c !== 'string' || c === ''))
      fail('crons must be a list of cron expressions')
    out.crons = json.crons as string[]
  }
  if (json.owner_email !== undefined) {
    const problem =
      typeof json.owner_email === 'string'
        ? emailProblem(json.owner_email, 'owner_email')
        : 'owner_email must be a string'
    if (problem) fail(problem)
    out.owner_email = json.owner_email as string
  }
  const transactional_email = transactionalEmailOf(json.transactional_email, vars.AUTH_PROVIDER, fail)
  if (transactional_email) out.transactional_email = transactional_email
  // [[OPS732]] D10: `link` records it; the first `upgrade` or `redeploy` that passes prints the disconnect notice and removes it.
  if (json.repo_notice !== undefined) {
    if (typeof json.repo_notice !== 'boolean') fail('repo_notice must be true or false')
    out.repo_notice = json.repo_notice as boolean
  }
  return out
}

export function loadSettings(path: string, opts: { allowNoControl?: boolean } = {}): InstanceSettings {
  const parsed = loadAnySettings(path, opts)
  if (parsed.kind === 'init') throw new InstanceRefusal(notSetUpYet(parsed.init.env, path))
  return parsed.settings
}

/** `loadSettings` for the two commands that know the init-written shape: `setup` and `init`. */
export function loadAnySettings(path: string, opts: { allowNoControl?: boolean } = {}): ParsedSettings {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    throw new InstanceRefusal(`cannot read ${path}`)
  }
  return parseAnySettings(text, path, opts)
}

/** [[OPS501]] D2: the init file's text, pretty JSON; `owner_email` absent when init had none. */
export const initSettingsText = (i: Omit<InitSettings, 'stage'>): string =>
  `${JSON.stringify(
    {
      env: i.env,
      stage: 'init',
      ...(i.workers_dev ? { workers_dev: true } : { api_host: i.api_host }),
      auth: i.auth,
      ...(i.owner_email ? { owner_email: i.owner_email } : {}),
      ...(i.transactional_email ? { transactional_email: i.transactional_email } : {}),
    },
    null,
    2,
  )}\n`

/** Replaces the file atomically: a temp file in the same directory, then a rename, so a failed write never leaves half a file. */
export function writeFileAtomic(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = `${path}.${process.pid}.tmp`
  try {
    writeFileSync(tmp, text)
    renameSync(tmp, path)
  } catch (e) {
    rmSync(tmp, { force: true })
    throw e
  }
}

/** [[OPS732]] D1: creates the file atomically and only if nothing is at the path: the temp file is hard-linked into place, which fails where a rename would overwrite. */
export function createFileExclusive(path: string, text: string | Uint8Array): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = `${path}.${process.pid}.tmp`
  try {
    writeFileSync(tmp, text)
    linkSync(tmp, path)
  } finally {
    rmSync(tmp, { force: true })
  }
}

/** [[OPS723]] D6, P1: records a host move in an existing settings file (an atomic replace), changing no key but `api_host` and `vars`. */
export function recordHostMove(settingsPath: string, apiHost: string, vars: Record<string, string>): void {
  const json = JSON.parse(readFileSync(settingsPath, 'utf8')) as Record<string, unknown>
  writeFileAtomic(
    settingsPath,
    `${JSON.stringify({ ...json, api_host: apiHost, vars }, null, 2)}
`,
  )
}

/** [[CORE931]] P2: records the derived `JOBS` Workflow name in a settings file that lacks one (an atomic replace), changing no other key; a recorded name is kept. */
export function recordJobsWorkflow(settingsPath: string, name: string): void {
  const json = JSON.parse(readFileSync(settingsPath, 'utf8')) as Record<string, unknown>
  if (json.jobs_workflow !== undefined) return
  writeFileAtomic(settingsPath, `${JSON.stringify({ ...json, jobs_workflow: { name } }, null, 2)}\n`)
}

/** [[OPS732]] D10: removes `repo_notice` from the settings file (an atomic replace), changing no other key. */
export function clearRepoNotice(settingsPath: string): void {
  const { repo_notice: _shown, ...rest } = JSON.parse(readFileSync(settingsPath, 'utf8')) as Record<string, unknown>
  writeFileAtomic(settingsPath, `${JSON.stringify(rest, null, 2)}\n`)
}
