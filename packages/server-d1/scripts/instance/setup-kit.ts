// Test support for `vibase-server setup` ([[OPS232]]): a simulated Cloudflare account behind the instance kit's fake wrangler runner and fake
// fetch, and a real local D1 behind the bootstrap step. The runner records every call (the kit does); here it also answers the way wrangler's
// output looks, and a write changes the state the next read sees. Nothing reaches a network, an account or the repo's wrangler.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { D1Like } from '@vibase/storage-d1'
import type { WorkerD1 } from '../../src/test/kit.js'
import { OWNERS_SQL } from '@vibase/api'
import { OWNER_INVITATIONS_SQL } from '../setup/commands.js'
import { memoryControl } from '../setup/test/world.js'
import { scriptedAnswer, type BetterAuthScript } from '../setup/test/better-auth-answers.js'
import { subdomainResponse, type SubdomainState } from '../setup/test/subdomain-answers.js'
import { ISSUER, PK_TEST, SK_TEST, type FakeClerk } from '../setup/test/clerk-world.js'
import {
  CONTROL_ALL,
  makeWorld,
  NO_TRACKER_JSON,
  noDriftFields,
  SECRETS_TEXT,
  trackerJson,
  type World,
  type WorldOptions,
} from './test-kit.js'
import { initSettingsText } from './settings.js'
import { parseInstanceSetupArgs } from './setup-args.js'
import { runSetup as runSetupInFolder } from './setup.js'
import type { InstanceDeps, OpenD1Options, RunResult } from './types.js'

/**
 * [[DX956]] D11: `setup` takes its instance from the folder's `vibase.json`, which `init` writes first. The suites that run a fresh install by flags keep their argument lists: this stands in for
 * `init` by writing the init-shape file the flags describe (`--env`, default `demo`, is consumed here; `--api-host` or `--workers-dev`, `--auth` and `--owner-email` are also read from the argv and left in it).
 * With neither host flag nothing is written, and `setup` refuses for want of the file.
 */
export function runSetup(argv: string[], deps: InstanceDeps): Promise<number> {
  return runSetupInFolder(seedInit(argv, deps.cwd), deps)
}

/** Writes the init-shape `vibase.json` the flags describe into `cwd` when it has none, and returns the argv without `--env` (also when the file already exists: a second run repeats the flags). */
export function seedInit(argv: string[], cwd: string): string[] {
  const file = join(cwd, 'vibase.json')
  const withoutEnv = (): string[] => argv.flatMap((a, i) => (a === '--env' || argv[i - 1] === '--env' ? [] : [a]))
  if (existsSync(file)) return withoutEnv()
  const flag = (name: string): string | undefined => {
    const i = argv.indexOf(`--${name}`)
    return i >= 0 ? argv[i + 1] : undefined
  }
  const env = flag('env') ?? 'demo'
  const apiHost = flag('api-host')
  const workersDev = argv.includes('--workers-dev')
  const auth = (flag('auth') ?? 'better-auth') as 'better-auth' | 'clerk' | 'none'
  const owner = flag('owner-email') ? { owner_email: flag('owner-email') } : {}
  if (apiHost !== undefined) writeFileSync(file, initSettingsText({ env, api_host: apiHost, auth, ...owner }))
  else if (workersDev) writeFileSync(file, initSettingsText({ env, workers_dev: true, auth, ...owner }))
  return withoutEnv()
}

export const ALL_MIGRATIONS = ['0001_a.sql', '0002_b.sql']
export const API_HOST = 'api.demo.invalid'
export const NONE_ARGS = ['--api-host', API_HOST, '--auth', 'none']
export const CLERK_ARGS = [
  '--auth',
  'clerk',
  '--api-host',
  API_HOST,
  '--owner-email',
  'owner@example.com',
  '--web-origin',
  'https://app.demo.invalid',
]
export const GMAIL_CREDENTIALS_KEY = Buffer.alloc(32, 7).toString('base64')
export const GOOGLE_CLIENT_SECRET = 'gsecret-CANARY-0123456789'
export const OAUTH_STATE_SECRET = 'oauth-state-CANARY-0123456789'
/** A secrets file for `--auth clerk` with the Gmail group: the canary values must never leave the secrets file except as `secret bulk` stdin. */
export const CLERK_SECRETS_TEXT = `${SECRETS_TEXT}CLERK_SECRET_KEY=${SK_TEST}\nCLERK_PUBLISHABLE_KEY=${PK_TEST}\nGOOGLE_CLIENT_ID=gid-123.apps.googleusercontent.com\nGOOGLE_CLIENT_SECRET=${GOOGLE_CLIENT_SECRET}\nOAUTH_STATE_SECRET=${OAUTH_STATE_SECRET}\nCREDENTIALS_KEY=${GMAIL_CREDENTIALS_KEY}\n`
export const CLERK_SECRET_VALUES = [SK_TEST, GOOGLE_CLIENT_SECRET, OAUTH_STATE_SECRET, GMAIL_CREDENTIALS_KEY]

export interface Marker {
  organization_id: string
  auth_provider: string
  auth_org_id: string
  organizations: number
}
export interface Sim {
  d1s: { uuid: string; name: string }[]
  r2s: string[]
  /** `null`: no d1_migrations table, and no `memberships` table either (an unmigrated database). */
  applied: string[] | null
  /** [[OPS745]] DDL that gives the CRM database custom structure (a `__c` table, a `__c` column on a built-in), run over a real SQLite for the schema reads of setup's install-only check. */
  crmDdl?: string[]
  /** The control database's tracker (OPS279); `null`: no table. */
  controlApplied: string[] | null
  failControlApply?: boolean
  /** What `/health` shows; `null`: it does not answer. */
  deployed: { version: string; commit: string | null } | null
  marker: Marker | null
  /** Secret names on the Worker and the last `secret bulk` payload. */
  secrets: string[]
  bulk: Record<string, string>[]
  failDeploy?: boolean
  failApply?: boolean
  /** `secret bulk` fails (exit 1) and puts nothing (OPS249 D3: the partial state after the secrets file was written). */
  failBulk?: boolean
  /** Mirrors of the real databases the synchronous fake wrangler answers owner-state reads from (refreshed by `sync()` and at the end of a bootstrap): live owner memberships, live owner invitations, the control marker. */
  owners: number
  ownerInvitations: { email: string; expires_at: string }[]
  controlOrg: string | null
  /** The secrets file's text at the moment of each `secret bulk` (OPS249 D3: the file is written before the put); `null` when it did not exist. */
  bulkFile: (string | null)[]
  /** A deploy succeeds but `/health` keeps showing what it showed. */
  deployNoop?: boolean
  /** The runner's answer to `secret list` is a failure. */
  clerk?: FakeClerk
  /** `better-auth`: scripted answers for discovery and the RFC 8414 metadata (OPS306); default: the Worker's correct answers. */
  ba?: BetterAuthScript
  zones: string[]
  /** The account's `workers.dev` subdomain (OPS308); `null`: none registered. */
  subdomain: SubdomainState
  denyAll?: boolean
  /** [[OPS496]] The Cloudflare API reads of verify and the deploy skip (decision 496.8's shapes). Default: everything present, at what `deployed` shows, with the recorded vars and the standard secret names. */
  /** The Worker's plain-text vars as deployed; default: the settings file's vars (what a deploy of the record would carry). */
  deployedVars?: Record<string, string>
  /** [[CHN1068]] D10: the digest the last deploy stamped as the `BUNDLE` var, shown by the Worker's settings as the account shows it. */
  deployedBundle?: string
  /** [[OPS960]]: the Worker's configuration fields as deployed, over the no-drift defaults (a dashboard edit): `observability`, `limits`, `compatibility_date`, ... */
  deployedConfig?: Record<string, unknown>
  /** The Worker's `secret_text` names; default: `secrets` plus every name a configuration may manage. */
  apiSecrets?: string[]
  /** The custom domains attached to the Worker; default: the settings file's `api_host`, once deployed. */
  domains?: string[]
  /** The Worker's workers.dev subdomain `enabled`; default true. */
  workersDevEnabled?: boolean
  /** Cloudflare API paths (a substring of the path after `accounts/<id>/`) that answer this status. */
  apiStatus?: { match: string; status: number }[]
  /** Requests to the instance's own host throw this way (a DNS failure, a refusal, a timeout) instead of answering. */
  hostDown?: 'dns' | 'refused' | 'timeout' | 'dns-cause'
  /**
   * [[DX1054]] The account's `vb-automations-<env>` Worker, as the settings read sees it: unset (the default) is a Worker already there with the empty build's digest, which the install front-ends leave alone;
   * `null` is absent (code 10007); `'unreadable'` is a failed read that is not absence (HTTP 500); an object is a Worker with those secrets.
   */
  automations?: null | 'unreadable' | { secrets?: string[]; workflows?: string[] }
  /** Every `wrangler deploy` of the automations Worker (the call has `--name vb-automations-*`), as its argv; the first one makes the Worker exist. */
  automationUploads: string[][]
  /** The upload of the automations Worker fails (exit 1) and creates nothing. */
  failAutomationsDeploy?: boolean
  /** Every bootstrap `openD1` call, with the generated config as it was on disk at that moment. */
  opened: { opts: OpenD1Options; configText: string | null }[]
}

export interface SetupWorld {
  w: World
  sim: Sim
  d1: WorkerD1
  /** The control database behind `CONTROL_DB`: the marker-only memory one, or the real one given as `control`. */
  control: ReturnType<typeof memoryControl>
  /** The settings file's text, or `null`. */
  settings(): string | null
  /** The commands that change something remote, by their wrangler argv. */
  writes(): string[][]
  /** Refreshes the owner-state mirrors from the real databases (after a test seeds a membership or an invitation). */
  sync(): Promise<void>
  rows(): { status: string; step: string; detail: string }[]
}

export const isWrite = (args: string[]): boolean => {
  const j = ` ${args.join(' ')} `
  return (
    j.includes(' d1 create ') ||
    j.includes(' r2 bucket create ') ||
    j.includes(' d1 migrations apply ') ||
    (args[0] === 'deploy' && !args.includes('--dry-run')) ||
    j.includes(' secret bulk ')
  )
}

/** [[OPS745]] `sqlite_master` and `pragma_table_info` as D1 answers them: a real SQLite holding the four extensible built-ins once migrated, then `crmDdl`. */
function answerSchemaRead(sim: Sim, sql: string): unknown[] {
  const db = new DatabaseSync(':memory:')
  try {
    if (sim.applied !== null)
      for (const t of ['contacts', 'companies', 'deals', 'tasks'])
        db.exec(`create table ${t} (id text primary key, name text)`)
    for (const s of sim.crmDdl ?? []) db.exec(s)
    return db.prepare(sql).all()
  } finally {
    db.close()
  }
}

const stripConfig = (args: string[]): string[] => {
  const i = args.indexOf('-c')
  return i < 0 ? args : [...args.slice(0, i), ...args.slice(i + 2)]
}

const markerSql =
  'select organization_id, auth_provider, auth_org_id, (select count(*) from organizations) as organizations from deployment where singleton = 1'
export async function readMarker(d1: WorkerD1['d1']): Promise<Marker | null> {
  const row = await d1
    .prepare(markerSql)
    .first()
    .catch(() => null)
  return row ? (row as unknown as Marker) : null
}

export interface SetupWorldOptions extends Omit<WorldOptions, 'runner' | 'fetch' | 'openD1'> {
  sim?: Partial<Sim>
  d1: WorkerD1
  /** A real, migrated control database (OPS249): bootstrap's `better-auth` path seeds the client and writes invitations in it. Default: a marker-only memory database. */
  control?: D1Like
  /** Runs before the control marker is stored (OPS279), to look at the CRM database at that moment. */
  onControlInsert?: (organizationId: string) => Promise<void>
  /** The organisation the control marker already names (an instance paired before this run). */
  controlMarker?: string
  /** Overrides the runner for some calls: return a result to answer, `undefined` to fall through to the simulation. */
  intercept?: (args: string[], env: Record<string, string>, input?: string) => RunResult | undefined
  /** Overrides a fetch answer; `undefined` falls through. */
  interceptFetch?: (url: string, init?: RequestInit) => Response | undefined
}

export function setupWorld(o: SetupWorldOptions): SetupWorld {
  const sim: Sim = {
    d1s: [],
    r2s: [],
    applied: null,
    controlApplied: null,
    deployed: null,
    marker: null,
    secrets: [],
    bulk: [],
    zones: ['demo.invalid'],
    subdomain: { subdomain: 'team', puts: [] },
    opened: [],
    bulkFile: [],
    owners: 0,
    ownerInvitations: [],
    controlOrg: null,
    automationUploads: [],
    ...o.sim,
  }
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  const control = (o.control ?? memoryControl(o.onControlInsert, o.controlMarker)) as ReturnType<typeof memoryControl>
  const ok = (stdout: string): RunResult => ({ status: 0, stdout, stderr: '' })
  const baCounters = { vibase: 0, metadata: 0 }
  const health = (): Response => {
    if (sim.deployed === null) return new Response('', { status: 522 })
    const status =
      sim.applied === null ? 'unknown' : ALL_MIGRATIONS.every((n) => sim.applied!.includes(n)) ? 'current' : 'behind'
    return json(200, {
      status: 'ok',
      version: sim.deployed.version,
      ...(sim.deployed.commit ? { commit: sim.deployed.commit } : {}),
      initialised: sim.marker !== null,
      migrations: { status },
    })
  }
  let settingsText = (): string => '{}'
  type Rec = { api_host?: string; worker?: string; vars?: Record<string, string> }
  const settingsJson = (): Rec => {
    try {
      const rec = JSON.parse(settingsText()) as Rec
      if (rec.vars) return rec
    } catch {
      // fall through
    }
    // A run with `--settings <elsewhere>`: the generated config of the latest wrangler call carries the same record.
    for (const c of [...world.wrangler].reverse()) {
      if (!c.configText) continue
      const cfg = JSON.parse(c.configText) as {
        name?: string
        vars?: Record<string, string>
        routes?: { pattern?: string }[]
      }
      return { worker: cfg.name, vars: cfg.vars ?? {}, api_host: cfg.routes?.[0]?.pattern }
    }
    return {}
  }
  const settingsHost = (): string => settingsJson().api_host ?? API_HOST
  const hostError = (kind: NonNullable<Sim['hostDown']>): Error => {
    if (kind === 'dns') return new Error('getaddrinfo ENOTFOUND host')
    if (kind === 'dns-cause') return Object.assign(new TypeError('fetch failed'), { cause: { code: 'EAI_AGAIN' } })
    if (kind === 'timeout')
      return Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })
    return Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } })
  }
  const STANDARD_SECRETS = [
    'CLERK_SECRET_KEY',
    'CLERK_JWT_KEY',
    'AUTH_SECRET',
    'AUTH_GOOGLE_CLIENT_ID',
    'AUTH_GOOGLE_CLIENT_SECRET',
    'GOOGLE_CLIENT_ID',
    'GOOGLE_CLIENT_SECRET',
    'OAUTH_STATE_SECRET',
    'CREDENTIALS_KEY',
  ]
  /** The Cloudflare API reads of OPS496, answered from the simulation. `undefined` for any other path. */
  const workerApi = (path: string): Response | undefined => {
    const m = /^accounts\/[^/]+\/(.*)$/.exec(path)
    const rest = m?.[1]
    if (rest === undefined) return undefined
    // [[DX1054]] The automations Worker is its own Worker: its read is answered from `sim.automations`, never as the instance.
    if (/^workers\/scripts\/vb-automations-[^/]+\/settings$/.test(rest)) {
      const a = sim.automations
      if (a === null)
        return json(404, { success: false, errors: [{ code: 10007, message: 'This Worker does not exist.' }] })
      if (a === 'unreadable') return json(500, { success: false, errors: [{ code: 10000, message: 'unavailable' }] })
      const secrets = (a?.secrets ?? []).map((name) => ({ type: 'secret_text', name }))
      return json(200, {
        success: true,
        errors: [],
        result: {
          ...noDriftFields(),
          bindings: [...secrets, { type: 'plain_text', name: 'VIBASE_AUTOMATION_DIGEST', text: 'quiet-empty-build' }],
        },
      })
    }
    const forced = sim.apiStatus?.find((x) => rest.includes(x.match))
    const isWorker = /^(workers\/scripts\/[^/]+\/(settings|subdomain)|workers\/domains|r2\/buckets\/)/.test(rest)
    if (!isWorker) return undefined
    if (forced) return json(forced.status, { success: false, errors: [{ code: 10000, message: 'refused' }] })
    const rec = settingsJson()
    if (rest.endsWith('/settings')) {
      if (sim.deployed === null)
        return json(404, {
          success: false,
          errors: [{ code: 10007, message: 'This Worker does not exist on your account.' }],
          result: null,
        })
      const vars = sim.deployedVars ?? rec.vars ?? {}
      const bindings = [
        { type: 'plain_text', name: 'VERSION', text: sim.deployed.version },
        ...(sim.deployed.commit ? [{ type: 'plain_text', name: 'COMMIT', text: sim.deployed.commit }] : []),
        ...(sim.deployedBundle ? [{ type: 'plain_text', name: 'BUNDLE', text: sim.deployedBundle }] : []),
        ...Object.entries(vars).map(([name, text]) => ({ type: 'plain_text', name, text })),
        { type: 'd1', name: 'DB', id: 'x' },
        ...(sim.apiSecrets ?? [...new Set([...sim.secrets, ...STANDARD_SECRETS])]).map((name) => ({
          type: 'secret_text',
          name,
        })),
      ]
      return json(200, { success: true, errors: [], result: { ...noDriftFields(), ...sim.deployedConfig, bindings } })
    }
    if (rest.startsWith('workers/domains'))
      return json(200, {
        success: true,
        result: (sim.domains ?? (sim.deployed === null ? [] : [rec.api_host ?? API_HOST])).map((hostname) => ({
          hostname,
          service: rec.worker ?? 'w',
        })),
      })
    if (rest.endsWith('/subdomain'))
      return json(200, { success: true, result: { enabled: sim.workersDevEnabled ?? true, previews_enabled: false } })
    const bucket = decodeURIComponent(rest.slice('r2/buckets/'.length))
    return sim.r2s.includes(bucket)
      ? json(200, { success: true, result: { name: bucket } })
      : json(404, { success: false, errors: [{ code: 10006, message: 'The specified bucket does not exist.' }] })
  }
  const world = makeWorld({
    settings: null,
    ownSettings: true,
    ownAutomations: true,
    ...o,
    processEnv: { ...o.processEnv },
    fetch: (url, init) => {
      const over = o.interceptFetch?.(url, init)
      if (over) return over
      if (sim.clerk?.handles(url)) return sim.clerk.handle(url, init)
      if (url.startsWith('https://api.cloudflare.com/client/v4/')) {
        if (sim.denyAll) return json(403, { success: false })
        const path = url.slice('https://api.cloudflare.com/client/v4/'.length)
        const sub = subdomainResponse(path, init, sim.subdomain)
        if (sub) return sub
        const api = workerApi(path)
        if (api) return api
        if (path.startsWith('zones'))
          return json(200, { success: true, result: sim.zones.map((name, i) => ({ id: `z${i}`, name })) })
        return json(200, { success: true, result: [] })
      }
      if (sim.hostDown && url.startsWith(`https://${settingsHost()}/`)) throw hostError(sim.hostDown)
      if (url.endsWith('/health')) return health()
      const scripted = scriptedAnswer(url, sim.ba ?? {}, baCounters)
      if (
        scripted &&
        (sim.ba !== undefined ||
          /"AUTH_PROVIDER":\s*"better-auth"/.test(
            existsSync(world.settingsPath) ? readFileSync(world.settingsPath, 'utf8') : '',
          ))
      )
        return scripted
      if (url.endsWith('/.well-known/vibase'))
        return json(200, {
          auth: sim.clerk
            ? { provider: 'clerk', issuer: ISSUER, cli_client_id: sim.clerk.state.apps[0]?.client_id ?? null }
            : null,
        })
      return json(404, {})
    },
    runner: (args, env, input) => {
      const over = o.intercept?.(args, env, input)
      if (over) return over
      const a = stripConfig(args)
      const has = (...w: string[]) => w.every((x) => a.includes(x))
      if (has('d1', 'list'))
        return ok(
          JSON.stringify(
            sim.d1s.map((d) => ({
              uuid: d.uuid,
              name: d.name,
              created_at: '2026-01-01',
              version: 'production',
              num_tables: 0,
              file_size: 0,
            })),
          ),
        )
      if (has('d1', 'create')) {
        const name = a[a.indexOf('create') + 1]!
        sim.d1s.push({ uuid: `00000000-1111-4222-8333-${String(sim.d1s.length + 1).padStart(12, '0')}`, name })
        return ok(`Successfully created DB '${name}'\n`)
      }
      if (has('r2', 'bucket', 'list'))
        return ok(sim.r2s.map((n) => `name:           ${n}\ncreation_date:  2026-01-01T00:00:00.000Z\n`).join('\n'))
      if (has('r2', 'bucket', 'create')) {
        sim.r2s.push(a[a.indexOf('create') + 1]!)
        return ok('Created bucket\n')
      }
      if (has('d1', 'execute')) {
        const sql = a[a.indexOf('--command') + 1] ?? ''
        if (a[a.indexOf('execute') + 1] === 'CONTROL_DB') {
          if (/d1_migrations/.test(sql))
            return sim.controlApplied === null
              ? { status: 1, stdout: NO_TRACKER_JSON, stderr: '' }
              : ok(trackerJson(sim.controlApplied))
          if (/from control_deployment/.test(sql)) {
            if (sim.controlApplied === null)
              return {
                status: 1,
                stdout: JSON.stringify({ error: { text: 'no such table: control_deployment' } }),
                stderr: '',
              }
            const org = o.control ? sim.controlOrg : control.marker()
            return ok(JSON.stringify([{ results: org ? [{ organization_id: org }] : [], success: true }]))
          }
          // OPS249 D7: the owner state, as the last `sync()` (or the end of a bootstrap) saw it in the real databases.
          if (/from invitations/.test(sql))
            return ok(JSON.stringify([{ results: sim.ownerInvitations, success: true }]))
        }
        if (/sqlite_master|pragma_table_info/.test(sql))
          return ok(JSON.stringify([{ results: answerSchemaRead(sim, sql), success: true }]))
        if (/from memberships/.test(sql))
          return sim.applied === null
            ? { status: 1, stdout: JSON.stringify({ error: { text: 'no such table: memberships' } }), stderr: '' }
            : ok(JSON.stringify([{ results: [{ owners: sim.owners }], success: true }]))
        if (/d1_migrations/.test(sql))
          return sim.applied === null
            ? { status: 1, stdout: NO_TRACKER_JSON, stderr: '' }
            : ok(trackerJson(sim.applied))
        if (/from deployment/.test(sql)) {
          if (sim.applied === null)
            return { status: 1, stdout: JSON.stringify({ error: { text: 'no such table: deployment' } }), stderr: '' }
          return ok(JSON.stringify([{ results: sim.marker ? [sim.marker] : [], success: true }]))
        }
      }
      if (has('d1', 'migrations', 'apply') && a[a.indexOf('apply') + 1] === 'CONTROL_DB') {
        if (sim.failControlApply) return { status: 1, stdout: '', stderr: 'control apply blew up' }
        sim.controlApplied = [...CONTROL_ALL]
        return ok('applied\n')
      }
      if (has('d1', 'migrations', 'apply')) {
        if (sim.failApply) return { status: 1, stdout: '', stderr: 'apply blew up' }
        sim.applied = [...ALL_MIGRATIONS]
        return ok('applied\n')
      }
      // [[DX1054]] The empty build's bundling (`wrangler deploy --dry-run --outdir <dir>`): a bundle of the empty entry, nothing deployed.
      if (a[0] === 'deploy' && a.includes('--dry-run')) {
        const outdir = a[a.indexOf('--outdir') + 1]!
        mkdirSync(outdir, { recursive: true })
        writeFileSync(
          join(outdir, 'index.js'),
          'export default { fetch() { return new Response(null, { status: 404 }) } }\n',
        )
        return ok('bundled\n')
      }
      if (a[0] === 'deploy' && (a[a.indexOf('--name') + 1] ?? '').startsWith('vb-automations-')) {
        sim.automationUploads.push(args)
        if (sim.failAutomationsDeploy) return { status: 1, stdout: '', stderr: 'automations deploy blew up' }
        sim.automations = { secrets: [] }
        return ok('deployed\n')
      }
      if (a[0] === 'deploy') {
        if (sim.failDeploy) return { status: 1, stdout: '', stderr: `deploy blew up ${JSON.stringify(env)}` }
        const v = a.find((x) => x.startsWith('VERSION:'))
        const c = a.find((x) => x.startsWith('COMMIT:'))
        if (!sim.deployNoop) sim.deployedVars = undefined
        if (!sim.deployNoop) sim.deployedBundle = a.find((x) => x.startsWith('BUNDLE:'))?.slice('BUNDLE:'.length)
        if (!sim.deployNoop) sim.deployed = { version: v!.slice('VERSION:'.length), commit: c!.slice('COMMIT:'.length) }
        return ok('deployed\n')
      }
      if (has('secret', 'list'))
        return sim.deployed === null
          ? { status: 1, stdout: '', stderr: 'no such worker' }
          : ok(JSON.stringify(sim.secrets.map((name) => ({ name, type: 'secret_text' }))))
      if (has('secret', 'bulk')) {
        sim.bulkFile.push(existsSync(world.secretsPath) ? readFileSync(world.secretsPath, 'utf8') : null)
        if (sim.failBulk) return { status: 1, stdout: '', stderr: 'bulk blew up' }
        const values = JSON.parse(input ?? '{}') as Record<string, string>
        sim.bulk.push(values)
        for (const n of Object.keys(values)) if (!sim.secrets.includes(n)) sim.secrets.push(n)
        return ok('Success! Uploaded secrets\n')
      }
      return { status: 1, stdout: '', stderr: `unexpected wrangler call ${args.join(' ')}` }
    },
    openD1: async (opts: OpenD1Options) => {
      sim.opened.push({ opts, configText: existsSync(opts.configPath) ? readFileSync(opts.configPath, 'utf8') : null })
      return {
        d1: o.d1.d1,
        control,
        dispose: async () => {
          sim.marker = await readMarker(o.d1.d1)
          if (o.control) await sync()
          else await syncOwners()
        },
      }
    },
  })
  settingsText = () => (existsSync(world.settingsPath) ? readFileSync(world.settingsPath, 'utf8') : '{}')
  const syncOwners = async (): Promise<void> => {
    const owners = (await o.d1.d1
      .prepare(OWNERS_SQL)
      .first()
      .catch(() => null)) as { owners: number } | null
    sim.owners = owners?.owners ?? 0
  }
  const sync = async (): Promise<void> => {
    if (!o.control) return
    await syncOwners()
    sim.ownerInvitations = ((await o.control.prepare(OWNER_INVITATIONS_SQL).all()).results ?? []) as {
      email: string
      expires_at: string
    }[]
    sim.controlOrg =
      (
        (await o.control
          .prepare('select organization_id from control_deployment where singleton = 1')
          .first()
          .catch(() => null)) as { organization_id: string } | null
      )?.organization_id ?? null
  }
  const rows = () =>
    world.out.flatMap((l) => {
      const m = /^(ok|create|update|manual|fail|blocked)\s+(\S+)\s*(.*)$/.exec(l)
      return m ? [{ status: m[1]!, step: m[2]!, detail: m[3]! }] : []
    })
  return {
    w: world,
    sim,
    d1: o.d1,
    control,
    /** The full record `setup` wrote; `null` while there is none: no file, or the init-shape file ([[DX956]]: the folder always holds one first). */
    settings: () => {
      try {
        const text = readFileSync(world.settingsPath, 'utf8')
        return (JSON.parse(text) as { stage?: unknown }).stage === 'init' ? null : text
      } catch {
        return null
      }
    },
    sync,
    writes: () => world.wrangler.map((c) => stripConfig(c.args)).filter(isWrite),
    rows,
  }
}

/** `parseInstanceSetupArgs` for a new instance as `init` would have recorded it from the flags (`--env`, default `demo`, is the file's). */
export function parseNew(argv: string[]): ReturnType<typeof parseInstanceSetupArgs> {
  const flag = (name: string): string | undefined => {
    const i = argv.indexOf(`--${name}`)
    return i >= 0 ? argv[i + 1] : undefined
  }
  const env = flag('env') ?? 'demo'
  const rest = argv.flatMap((a, i) => (a === '--env' || argv[i - 1] === '--env' ? [] : [a]))
  return parseInstanceSetupArgs(rest, env, {
    kind: 'init',
    init: {
      env,
      stage: 'init',
      api_host: flag('api-host') ?? 'api.demo.invalid',
      auth: (flag('auth') ?? 'better-auth') as 'better-auth' | 'clerk' | 'none',
    },
    where: '/s/vibase.json',
  })
}
