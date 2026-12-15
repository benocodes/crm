// The Cloudflare API reads of `vibase-server setup` ([[OPS496]] D1, D4, P1) and `link` ([[OPS732]] D3): the Worker's settings, custom domains, workers.dev subdomain, zone routes and cron
// schedules, a D1 database's name and the R2 bucket, over the injected `fetch` and the secrets file's account id and token. Read-only, and never a request to the instance's own host. Shapes were probed read-only on `smoked1` (decision 496.8).
import type { Credentials } from '../setup/types.js'

const CF = 'https://api.cloudflare.com/client/v4/'

/** A refused or failed read: `status` is the HTTP status, so a detail can say `HTTP 403`. */
export class CfApiError extends Error {
  constructor(
    readonly what: string,
    readonly status: number,
  ) {
    super(`${what} read failed: HTTP ${status}`)
  }
}

/** The Worker as its settings show it: its plain-text bindings, the names of its secrets and email bindings, and what its D1, R2 and Workflow bindings point at, by binding name. */
export interface WorkerSettings {
  plain: Record<string, string>
  secrets: string[]
  d1: Record<string, string>
  r2: Record<string, string>
  workflows: Record<string, string>
  /** [[DX968]] D5: the names of its `send_email` bindings. */
  sendEmail: string[]
  /** [[OPS960]] D8: the non-binding settings the drift rule compares, normalised (see `normaliseSetting`): a field the API fills with its own default is absent. */
  config: LiveConfig
}

/** The keys of a Worker's configuration that drift is read for ([[OPS960]] D8): the overridable ones and the Vibase-owned `compatibility_*` and `placement`. `vars` are the plain-text bindings, read as `plain`. */
export const LIVE_CONFIG_KEYS = [
  'observability',
  'logpush',
  'tail_consumers',
  'limits',
  'compatibility_date',
  'compatibility_flags',
  'placement',
] as const
export type LiveConfigKey = (typeof LIVE_CONFIG_KEYS)[number]
export type LiveConfig = Partial<Record<LiveConfigKey, unknown>>

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** What the settings API fills into `observability` when it was not asked for (probed on `smoked1`, 2026-12-09): dropped, so `{ enabled: true }` is what a config of `{ enabled: true }` reads back as. */
function pruneObservability(o: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(o)) {
    if (k === 'head_sampling_rate' && v === 1) continue
    if (k === 'redact_query_string' && v === false) continue
    if (k === 'persist' && v === true) continue
    if (k === 'invocation_logs' && v === true) continue
    if ((k === 'logs' || k === 'traces') && isRecord(v)) {
      // `logs.enabled` follows the parent and `traces` is off, unless set otherwise.
      const inner = pruneObservability(v)
      if (inner.enabled === (k === 'logs' ? o.enabled : false)) delete inner.enabled
      if (Object.keys(inner).length > 0) out[k] = inner
      continue
    }
    out[k] = v
  }
  return out
}

/**
 * The value of one configuration key as the drift rule compares it: `undefined` is "unset", and covers what the settings API answers for a key nothing set (`placement: {}`, `logpush: false`,
 * `tail_consumers: []`, the fields of `observability` it fills in). A generated or committed config goes through the same function, so the two sides are compared in one form.
 */
export function normaliseSetting(key: string, value: unknown): unknown {
  if (value === undefined || value === null) return undefined
  if (key === 'observability' && isRecord(value)) {
    // Disabled reads back from the API as null (probed on smoked1 after a deploy of `{ enabled: false }`), so a disabled config and an unset one are the same value.
    const pruned = pruneObservability(value)
    return pruned.enabled === false && Object.keys(pruned).length === 1 ? undefined : pruned
  }
  if (key === 'logpush') return value === false ? undefined : value
  if (Array.isArray(value)) return value.length === 0 ? undefined : value
  if (isRecord(value)) return Object.keys(value).length === 0 ? undefined : value
  return value
}

async function get(creds: Credentials, path: string, f: typeof fetch): Promise<{ status: number; body: any }> {
  const res = await f(`${CF}accounts/${creds.accountId}/${path}`, {
    headers: { authorization: `Bearer ${creds.apiToken}`, accept: 'application/json' },
    signal: AbortSignal.timeout(15_000),
  })
  let body: any = null
  try {
    body = await res.json()
  } catch {
    body = null
  }
  return { status: res.status, body }
}

/** [[DX1054]] 1054.13: `GET accounts/{account_id}/workflows/{workflow_name}`: 404 is "no such Workflow"; 400 is one that exists with no deployed version. Read before a delete, so "already gone" never rests on wrangler's wording. */
export async function workflowExists(creds: Credentials, name: string, f: typeof fetch): Promise<boolean> {
  const { status } = await get(creds, `workflows/${encodeURIComponent(name)}`, f)
  if (status === 404) return false
  if (status === 200 || status === 400) return true
  throw new CfApiError('Workflow', status)
}

const hasCode = (body: any, code: number): boolean =>
  Array.isArray(body?.errors) && body.errors.some((e: { code?: unknown }) => e?.code === code)

/** The Worker's settings, or `null` when the script does not exist (code 10007). */
export async function readWorkerSettings(
  creds: Credentials,
  worker: string,
  f: typeof fetch,
): Promise<WorkerSettings | null> {
  const { status, body } = await get(creds, `workers/scripts/${worker}/settings`, f)
  if (hasCode(body, 10007)) return null
  if (status !== 200 || body?.success === false) throw new CfApiError('Worker settings', status)
  const bindings: Record<string, unknown>[] = body?.result?.bindings ?? []
  const out: WorkerSettings = {
    plain: {},
    secrets: [],
    d1: {},
    r2: {},
    workflows: {},
    sendEmail: [],
    config: {},
  }
  const result = (body?.result ?? {}) as Record<string, unknown>
  for (const k of LIVE_CONFIG_KEYS) {
    const v = normaliseSetting(k, result[k])
    if (v !== undefined) out.config[k] = v
  }
  for (const b of bindings) {
    const name = b.name
    if (typeof name !== 'string') continue
    if (b.type === 'plain_text' && typeof b.text === 'string') out.plain[name] = b.text
    if (b.type === 'secret_text') out.secrets.push(name)
    if (b.type === 'send_email') out.sendEmail.push(name)
    // A D1 binding's id: `database_id`, or the older `id` it replaced.
    const target = (map: Record<string, string>, v: unknown) => {
      if (typeof v === 'string' && v !== '') map[name] = v
    }
    if (b.type === 'd1') target(out.d1, b.database_id ?? b.id)
    if (b.type === 'r2_bucket') target(out.r2, b.bucket_name)
    if (b.type === 'workflow') target(out.workflows, b.workflow_name)
  }
  return out
}

/** The name of the D1 database with this id ([[OPS732]] D3): the binding carries only the id. */
export async function readDatabaseName(creds: Credentials, id: string, f: typeof fetch): Promise<string> {
  const { status, body } = await get(creds, `d1/database/${encodeURIComponent(id)}`, f)
  const name = body?.result?.name
  if (status !== 200 || typeof name !== 'string' || name === '') throw new CfApiError('D1 database', status)
  return name
}

/** The Worker's zone routes, each by its pattern (an entry with none is shown whole, so it still counts). Custom domains are not routes. An unreadable answer is an error, never "no routes". */
export async function readZoneRoutes(creds: Credentials, worker: string, f: typeof fetch): Promise<string[]> {
  const { status, body } = await get(creds, `workers/scripts/${worker}/routes`, f)
  if (status !== 200 || !Array.isArray(body?.result)) throw new CfApiError('zone routes', status)
  return (body.result as { pattern?: unknown }[]).map((r) =>
    typeof r?.pattern === 'string' ? r.pattern : JSON.stringify(r),
  )
}

/** The Worker's cron expressions. */
export async function readSchedules(creds: Credentials, worker: string, f: typeof fetch): Promise<string[]> {
  const { status, body } = await get(creds, `workers/scripts/${worker}/schedules`, f)
  const schedules = body?.result?.schedules
  if (status !== 200 || !Array.isArray(schedules)) throw new CfApiError('cron schedules', status)
  return (schedules as { cron?: unknown }[]).flatMap((s) => (typeof s?.cron === 'string' ? [s.cron] : []))
}

/** The custom-domain hostnames attached to the Worker. */
export async function readDomains(creds: Credentials, worker: string, f: typeof fetch): Promise<string[]> {
  const { status, body } = await get(creds, `workers/domains?service=${encodeURIComponent(worker)}`, f)
  if (status !== 200) throw new CfApiError('custom domains', status)
  return ((body?.result ?? []) as { hostname?: unknown }[]).flatMap((d) =>
    typeof d.hostname === 'string' ? [d.hostname] : [],
  )
}

/** Whether the Worker's workers.dev subdomain is enabled. */
export async function readSubdomainEnabled(creds: Credentials, worker: string, f: typeof fetch): Promise<boolean> {
  const { status, body } = await get(creds, `workers/scripts/${worker}/subdomain`, f)
  if (status !== 200) throw new CfApiError('workers.dev subdomain', status)
  return body?.result?.enabled === true
}

/** Whether the R2 bucket exists (a 404 is absent). */
export async function readBucket(creds: Credentials, bucket: string, f: typeof fetch): Promise<boolean> {
  const { status, body } = await get(creds, `r2/buckets/${encodeURIComponent(bucket)}`, f)
  if (status === 404) return false
  if (status !== 200) throw new CfApiError('R2 bucket', status)
  return typeof body?.result?.name === 'string'
}
