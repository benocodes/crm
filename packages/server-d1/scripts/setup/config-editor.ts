// The `env.<name>` writer of `setup:remote` ([[OPS65]] D9): adds what a JSONC wrangler config lacks, fills the placeholder
// `database_id`, and refuses (a mismatch naming the key) wherever a present value differs. Comments and formatting survive:
// every edit is a `jsonc-parser` `modify` of one path.
import { applyEdits, modify, parse, type JSONPath } from 'jsonc-parser'
import { PLACEHOLDER_DATABASE_ID } from '../remote.js'

export interface DesiredEnv {
  env: string
  workerName: string
  d1Name: string
  /** The database's id, or the placeholder while the database is only planned. */
  d1Id: string
  /** The control-plane database ([[OPS279]]): its `CONTROL_DB` entry is written only when a name is given. */
  controlD1Name?: string
  controlD1Id?: string
  r2Name: string
  apiHost: string
  /** [[OPS308]]: the value of `workers_dev` (default false). True in workers.dev mode, and kept true after a move from it. */
  workersDev?: boolean
  /** [[OPS308]]: `apiHost` is the derived workers.dev host: the block has no `routes`. */
  noRoute?: boolean
  /** [[OPS308]] D14: this run moves the host, so the route and `PUBLIC_BASE_URL` of the record are replaced instead of refused as mismatches. */
  move?: boolean
  corsOrigins: string
  /**
   * The provider's variables: `--auth clerk` ([[OPS65]] D3; `AUTH_CLI_CLIENT_ID` is absent while the CLI application is only planned) or `--auth better-auth`
   * (`AUTH_PROVIDER` and `PUBLIC_BASE_URL` only, [[OPS249]] D2). Absent on `none`.
   */
  authVars?: Record<string, string | undefined>
  /** The Gmail group's public vars ([[OPS150]]); only names from the allow-list ever get here. */
  gmailVars?: Record<string, string>
  /** [[OPS250]] D12: the block of `env.<env>` is replaced as a whole by the desired one (a replaced instance), instead of reconciled against the record. */
  replace?: boolean
  /** [[OPS250]] 250.19: the `GMAIL_SYNC` workflow's name; written only with `replace` (wrangler does not inherit `workflows` into an env). */
  workflowName?: string
  /** [[CORE931]] P2: the `JOBS` workflow's name, written beside `workflowName`. */
  jobsWorkflowName?: string
}
export interface ReconcileResult {
  text: string
  /** Dotted paths the edit added or filled. */
  changed: string[]
  /** Dotted paths whose present value differs from the desired one. */
  mismatches: string[]
}

type Json = Record<string, unknown>
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)

const controlEntry = (d: DesiredEnv): Json => ({
  binding: 'CONTROL_DB',
  database_name: d.controlD1Name,
  database_id: d.controlD1Id ?? PLACEHOLDER_DATABASE_ID,
  migrations_dir: '../storage-d1/control-migrations',
  remote: true,
})

/** The desired block, shaped like `env.smoked1` ([[OPS4]] D10). */
export function desiredBlock(d: DesiredEnv): Json {
  return {
    name: d.workerName,
    workers_dev: d.workersDev === true,
    preview_urls: false,
    ...(d.noRoute ? {} : { routes: [{ pattern: d.apiHost, custom_domain: true }] }),
    observability: { enabled: true },
    d1_databases: [
      {
        binding: 'DB',
        database_name: d.d1Name,
        database_id: d.d1Id,
        migrations_dir: '../storage-d1/migrations',
        remote: true,
      },
      ...(d.controlD1Name ? [controlEntry(d)] : []),
    ],
    r2_buckets: [{ binding: 'BODIES', bucket_name: d.r2Name }],
    // [[CORE931]] P2: JOBS goes wherever GMAIL_SYNC goes (a replace only: wrangler does not inherit `workflows` into an env).
    ...(d.replace && d.workflowName
      ? {
          workflows: [
            { binding: 'GMAIL_SYNC', name: d.workflowName, class_name: 'GmailSyncWorkflow' },
            ...(d.jobsWorkflowName ? [{ binding: 'JOBS', name: d.jobsWorkflowName, class_name: 'JobWorkflow' }] : []),
          ],
        }
      : {}),
    vars: blockVars(d),
  }
}

/** The plain vars the block (and so the settings record) carries: shared with the Deploy-button installer ([[OPS241]] D3), which records what setup records. */
export function blockVars(d: Pick<DesiredEnv, 'authVars' | 'corsOrigins' | 'gmailVars'>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(
      d.authVars
        ? { ...d.authVars, CORS_ALLOWED_ORIGINS: d.corsOrigins, ...d.gmailVars }
        : { AUTH_PROVIDER: '', CORS_ALLOWED_ORIGINS: d.corsOrigins, ...d.gmailVars },
    ).filter(([, v]) => v !== undefined),
  ) as Record<string, string>
}

export function reconcileEnvBlock(text: string, d: DesiredEnv): ReconcileResult {
  const root = parse(text, [], { allowTrailingComma: true }) as unknown
  const current = isObj(root) && isObj(root.env) ? root.env[d.env] : undefined
  const want = desiredBlock(d)
  const edits: { path: JSONPath; value: unknown; label: string; insert?: boolean }[] = []
  const mismatches: string[] = []
  const at = (label: string) => `env.${d.env}.${label}`

  if (current === undefined) {
    edits.push({ path: ['env', d.env], value: want, label: `env.${d.env}` })
  } else if (d.replace) {
    // The old block is the instance being replaced: its value is swapped in place, so every other block and the top level keep their text.
    if (JSON.stringify(current) !== JSON.stringify(want))
      edits.push({ path: ['env', d.env], value: want, label: `env.${d.env}` })
  } else if (!isObj(current)) {
    mismatches.push(`env.${d.env}`)
  } else {
    const scalar = (obj: Json, path: JSONPath, key: string, value: unknown, label: string) => {
      if (!(key in obj)) edits.push({ path: [...path, key], value, label })
      else if (obj[key] !== value) {
        // The one value the command fills in place: a placeholder database_id.
        if (key === 'database_id' && obj[key] === PLACEHOLDER_DATABASE_ID)
          edits.push({ path: [...path, key], value, label })
        else mismatches.push(label)
      }
    }
    scalar(current, ['env', d.env], 'name', d.workerName, at('name'))
    scalar(current, ['env', d.env], 'workers_dev', d.workersDev === true, at('workers_dev'))
    scalar(current, ['env', d.env], 'preview_urls', false, at('preview_urls'))

    if (!('observability' in current))
      edits.push({ path: ['env', d.env, 'observability'], value: { enabled: true }, label: at('observability') })
    else if (!isObj(current.observability)) mismatches.push(at('observability'))
    else scalar(current.observability, ['env', d.env, 'observability'], 'enabled', true, at('observability.enabled'))

    // Keyed lists: the element is found by its key; a list without it is a mismatch, never an append.
    // `append`: an entry the list lacks is added at the end (the control database of an instance that had none, [[OPS279]] P4); otherwise a list without it is a mismatch.
    const keyed = (field: string, key: string, keyValue: string, fields: Json, append = false) => {
      const list = current[field]
      const base: JSONPath = ['env', d.env, field]
      if (list === undefined)
        return void edits.push({ path: base, value: [{ [key]: keyValue, ...fields }], label: at(field) })
      if (!Array.isArray(list)) return void mismatches.push(at(field))
      const idx = list.findIndex((e) => isObj(e) && e[key] === keyValue)
      if (idx < 0)
        return append
          ? void edits.push({
              path: [...base, list.length],
              value: { [key]: keyValue, ...fields },
              label: at(`${field}.${keyValue}`),
              insert: true,
            })
          : void mismatches.push(at(field))
      for (const [k, v] of Object.entries(fields))
        scalar(list[idx] as Json, [...base, idx], k, v, at(`${field}.${keyValue}.${k}`))
    }
    keyed('d1_databases', 'binding', 'DB', {
      database_name: d.d1Name,
      database_id: d.d1Id,
      migrations_dir: '../storage-d1/migrations',
      remote: true,
    })
    if (d.controlD1Name) {
      const { binding: _b, ...fields } = controlEntry(d)
      keyed('d1_databases', 'binding', 'CONTROL_DB', fields, true)
    }
    keyed('r2_buckets', 'binding', 'BODIES', { bucket_name: d.r2Name })

    const routes = current.routes
    const hasRoutes = Array.isArray(routes) && routes.length > 0
    if (d.noRoute) {
      // workers.dev mode has no custom-domain route: a route the record holds is a mismatch (the host would not be what the record says).
      if (routes !== undefined && !(Array.isArray(routes) && routes.length === 0)) mismatches.push(at('routes'))
    } else if (routes === undefined)
      edits.push({ path: ['env', d.env, 'routes'], value: want.routes, label: at('routes') })
    else if (
      !Array.isArray(routes) ||
      !routes.some((r) => isObj(r) && r.pattern === d.apiHost && r.custom_domain === true)
    ) {
      // A move replaces the old route (never keeps it); anything else is a mismatch.
      if (d.move && (hasRoutes || (Array.isArray(routes) && routes.length === 0)))
        edits.push({ path: ['env', d.env, 'routes'], value: want.routes, label: at('routes') })
      else mismatches.push(at('routes'))
    }

    if (!('vars' in current)) edits.push({ path: ['env', d.env, 'vars'], value: want.vars, label: at('vars') })
    else if (!isObj(current.vars)) mismatches.push(at('vars'))
    else {
      const vars = current.vars
      for (const [k, v] of Object.entries(want.vars as Json)) {
        const here = vars[k]
        const label = at(`vars.${k}`)
        if (k === 'CLERK_AUTHORIZED_PARTIES' && typeof v === 'string' && typeof here === 'string') {
          // A union, never a removal ([[UI30]] D7): what an owner added by hand stays, what setup needs is appended.
          const present = here
            .split(',')
            .map((o) => o.trim())
            .filter(Boolean)
          const missing = v.split(',').filter((o) => o !== '' && !present.includes(o))
          if (missing.length > 0)
            edits.push({ path: ['env', d.env, 'vars', k], value: [...present, ...missing].join(','), label })
        } else if (k === 'CLERK_PUBLISHABLE_KEY' && here === '')
          edits.push({ path: ['env', d.env, 'vars', k], value: v, label })
        else if (k === 'PUBLIC_BASE_URL' && d.move && typeof here === 'string' && here !== v)
          edits.push({ path: ['env', d.env, 'vars', k], value: v, label })
        else scalar(vars, ['env', d.env, 'vars'], k, v, label)
      }
    }
  }

  if (mismatches.length > 0) return { text, changed: [], mismatches }
  let out = text
  for (const e of edits)
    out = applyEdits(
      out,
      modify(out, e.path, e.value, {
        formattingOptions: { insertSpaces: true, tabSize: 2, eol: '\n' },
        isArrayInsertion: e.insert,
      }),
    )
  return { text: out, changed: edits.map((e) => e.label), mismatches: [] }
}
