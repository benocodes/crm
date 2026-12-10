// The fake Cloudflare account, `/health` and wrangler of the `link` suites ([[OPS732]]), shared with the button installer's hand-off test ([[OPS241]]): a Worker whose settings, databases, domains, subdomain and
// markers are scripted by a `Sim`, behind the instance kit's world.
import { join } from 'node:path'
import { CONTROL_MARKER_SQL, MARKER_SQL } from '../setup/commands.js'
import {
  ACCOUNT,
  bindingOf,
  captureHealthBody,
  instanceKeysListed,
  CONTROL_ALL,
  CONTROL_UUID,
  makeWorld,
  PKG_COMMIT,
  TOKEN,
  trackerJson,
  UUID,
  type World,
  type WorldOptions,
} from './test-kit.js'
import type { RunResult } from './types.js'

/** The captured `/health` body; set by `loadHealth()` in a `beforeAll`. */
export let HEALTH: Record<string, any>
export async function loadHealth(): Promise<void> {
  HEALTH = await captureHealthBody()
}

export const ORG = '01a222c7-a1ae-7367-874a-d20da57a01a6'
export const AUTH_SECRET = 'file-auth-secret-VALUE-0000000000000000'
export const CREDENTIALS_KEY = 'file-credentials-key-VALUE-000000000000'
export const BASE_CRONS = ['*/15 * * * *', '* * * * *']

export type Binding = Record<string, unknown>
export interface Sim {
  /** `null`: no such script (code 10007). */
  bindings: Binding[] | null
  dbNames: Record<string, string>
  domains: string[]
  workersDev: boolean
  accountSubdomain: string | null
  routes: Record<string, unknown>[]
  crons: string[]
  /** HTTP status by API path fragment, answered instead of the read. */
  apiStatus: { match: string; status: number }[]
  /** Every Cloudflare API read throws this. */
  apiThrows?: string
  /** `undefined`: the captured health body at the package's version. */
  health?: () => Response
  healthOver: Record<string, unknown>
  crmMarker: Record<string, unknown> | null | 'no-table'
  controlMarker: Record<string, unknown> | null | 'no-table'
  markerFails?: boolean
  /** The Worker's name; the fake answers its paths (default `vb-demo`). */
  worker?: string
}

export const plain = (name: string, text: string): Binding => ({ type: 'plain_text', name, text })
export const secret = (name: string): Binding => ({ type: 'secret_text', name })
export const DEFAULT_BINDINGS = (): Binding[] => [
  { type: 'd1', name: 'DB', id: UUID, database_id: UUID },
  { type: 'd1', name: 'CONTROL_DB', database_id: CONTROL_UUID },
  { type: 'r2_bucket', name: 'BODIES', bucket_name: 'recorded-bodies' },
  { type: 'workflow', name: 'GMAIL_SYNC', workflow_name: 'recorded-sync', class_name: 'GmailSyncWorkflow' },
  { type: 'assets', name: 'ASSETS' },
  { type: 'ratelimit', name: 'FORM_LIMITER' },
  plain('AUTH_PROVIDER', 'better-auth'),
  plain('PUBLIC_BASE_URL', 'https://api.demo.invalid'),
  plain('CORS_ALLOWED_ORIGINS', ''),
  plain('GMAIL_TOPIC_NAME', '   '),
  plain('VERSION', '0.1.0'),
  plain('COMMIT', PKG_COMMIT),
  secret('AUTH_SECRET'),
  secret('CREDENTIALS_KEY'),
]

export const sim = (over: Partial<Sim> = {}): Sim => ({
  bindings: DEFAULT_BINDINGS(),
  dbNames: { [UUID]: 'recorded-crm', [CONTROL_UUID]: 'recorded-control' },
  domains: ['api.demo.invalid'],
  workersDev: false,
  accountSubdomain: 'acme',
  routes: [],
  crons: [...BASE_CRONS],
  apiStatus: [],
  healthOver: {},
  crmMarker: { organization_id: ORG, auth_provider: 'better-auth', auth_org_id: 'demo', organizations: 1 },
  controlMarker: { organization_id: ORG },
  ...over,
})

/** The default bindings without the named ones, plus `add`. */
export const bindingsWith = (without: string[], add: Binding[] = []): Binding[] => [
  ...DEFAULT_BINDINGS().filter((b) => !without.includes(b.name as string)),
  ...add,
]

export const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
export const ok = (result: unknown) => json(200, { success: true, errors: [], result })

export function apiAnswer(s: Sim, path: string): Response {
  const worker = s.worker ?? 'vb-demo'
  const forced = s.apiStatus.find((f) => path.includes(f.match))
  if (forced) return json(forced.status, { success: false, errors: [{ code: 10000, message: 'Authentication error' }] })
  if (path === `workers/scripts/${worker}/settings`)
    return s.bindings === null
      ? json(404, { success: false, errors: [{ code: 10007, message: 'This Worker does not exist' }] })
      : ok({ bindings: s.bindings })
  if (/^workers\/scripts\/[^/]+\/settings$/.test(path))
    return json(404, { success: false, errors: [{ code: 10007, message: 'This Worker does not exist' }] })
  const db = /^d1\/database\/(.+)$/.exec(path)
  if (db) return ok({ uuid: db[1], name: s.dbNames[db[1]!] })
  if (path === `workers/domains?service=${worker}`) return ok(s.domains.map((hostname) => ({ hostname })))
  if (path === `workers/scripts/${worker}/subdomain`) return ok({ enabled: s.workersDev })
  if (path === 'workers/subdomain')
    return s.accountSubdomain === null ? json(404, { success: false }) : ok({ subdomain: s.accountSubdomain })
  if (path === `workers/scripts/${worker}/routes`) return ok(s.routes)
  if (path === `workers/scripts/${worker}/schedules`) return ok({ schedules: s.crons.map((cron) => ({ cron })) })
  return json(500, { success: false, errors: [{ code: 1, message: `unexpected API path ${path}` }] })
}

export const markerJson = (row: Record<string, unknown> | null | 'no-table'): string =>
  row === 'no-table'
    ? JSON.stringify({ error: { text: 'query failed', notes: [{ text: 'no such table: deployment: SQLITE_ERROR' }] } })
    : JSON.stringify([{ results: row === null ? [] : [row], success: true, meta: {} }])

export interface LinkWorld extends World {
  sim: Sim
  /** `<tmp>/vibase/instances`: where the default paths are. */
  instances: string
  defaultSettings: string
  defaultSecrets: string
}

export function world(over: Partial<Sim> = {}, o: WorldOptions = {}): LinkWorld {
  const s = sim(over)
  const w = makeWorld({
    settings: null,
    secretsMode: null,
    ownSettings: true,
    processEnv: { CLOUDFLARE_ACCOUNT_ID: ACCOUNT, CLOUDFLARE_API_TOKEN: TOKEN },
    ...o,
    fetch: (url) => {
      if (url.startsWith('https://api.cloudflare.com/')) {
        if (s.apiThrows) throw new TypeError(s.apiThrows)
        return apiAnswer(s, url.replace(/^.*\/accounts\/[^/]+\//, ''))
      }
      if (new URL(url).pathname === '/health')
        return s.health ? s.health() : json(200, { ...HEALTH, version: '0.1.0', ...s.healthOver })
      return json(401, { error: { code: 'unauthorized', message: 'unauthorized' } })
    },
    runner: (args): RunResult => {
      const listed = instanceKeysListed(args)
      if (listed) return listed
      const sql = args[args.indexOf('--command') + 1]
      if (sql === 'select name from d1_migrations')
        return {
          status: 0,
          stdout: trackerJson(bindingOf(args) === 'CONTROL_DB' ? CONTROL_ALL : ['0001_a.sql', '0002_b.sql']),
          stderr: '',
        }
      if (s.markerFails)
        return { status: 1, stdout: 'not json', stderr: `Authentication error [code: 10000] token ${TOKEN}` }
      if (bindingOf(args) === 'DB' && sql === MARKER_SQL)
        return { status: 0, stdout: markerJson(s.crmMarker), stderr: '' }
      if (bindingOf(args) === 'CONTROL_DB' && sql === CONTROL_MARKER_SQL)
        return { status: 0, stdout: markerJson(s.controlMarker), stderr: '' }
      return { status: 1, stdout: '', stderr: 'unexpected wrangler call' }
    },
  })
  const instances = join(w.config, 'vibase', 'instances')
  return Object.assign(w, {
    sim: s,
    instances,
    defaultSettings: w.settingsPath,
    defaultSecrets: join(instances, 'demo.env'),
  })
}
