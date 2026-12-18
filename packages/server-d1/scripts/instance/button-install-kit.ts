// Test support shared by the Deploy button installer's suites ([[OPS241]], [[OPS783]]): the button's clone, the account of the button (two never-migrated databases, a bucket, no Worker, a subdomain) as the setup
// kit's fake wrangler and Cloudflare API, and the snapshot of what a run may touch.
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { WorkerPair } from '../../src/test/kit.js'
import { ALL_MIGRATIONS, setupWorld, type SetupWorld, type Sim } from './setup-kit.js'
import { ACCOUNT, CONTROL_UUID, mkTmp, TOKEN, UUID } from './test-kit.js'

export const WORKER = 'acme-crm'
export const DB_NAME = 'acme-crm-db'
export const CONTROL_NAME = 'acme-crm-control'
export const BUCKET = 'acme-crm-bodies'
export const HOST = `${WORKER}.team.workers.dev`
export const PROGRAM = 'vibase-server button-install: '
export const DECLARED = `${JSON.stringify({ version: 1, define: { projects__c: { label: 'Projects', fields: { code: { kind: 'text' } } } } })}\n`
export const EXTENDED = `${JSON.stringify({ version: 1, define: {}, extend: { contacts: { fields: { tier__c: { kind: 'text' } } } } })}\n`
export const OBJECT_DDL = 'create table "projects__c" ("id" text primary key)'
export const FIELD_DDL = 'alter table "contacts" add column "tier__c" text'
export const OWNER = { owners: 1, applied: [...ALL_MIGRATIONS] }

export interface Entry {
  binding: string
  database_name?: string
  database_id?: string
  bucket_name?: string
}
export interface CloneOpts {
  /** `null`: the config has no `name`. */
  name?: string | null
  db?: Entry | null
  control?: Entry | null
  bodies?: Entry | null
  /** The whole config text, instead of the generated one. */
  text?: string
  /** `false`: no `wrangler.jsonc` at all. */
  write?: boolean
  /** The text of `vibase.schema.json` beside it. */
  schema?: string
}
/** The button's clone: a provisioning manifest (names, and ids when the button wrote them) in its own directory. */
export function mkClone(o: CloneOpts = {}): { dir: string; config: string } {
  const dir = mkTmp('ops241-clone-')
  const config = join(dir, 'wrangler.jsonc')
  const db = o.db === undefined ? { binding: 'DB', database_name: DB_NAME, database_id: UUID } : o.db
  const control =
    o.control === undefined
      ? { binding: 'CONTROL_DB', database_name: CONTROL_NAME, database_id: CONTROL_UUID }
      : o.control
  const bodies = o.bodies === undefined ? { binding: 'BODIES', bucket_name: BUCKET } : o.bodies
  const manifest = {
    ...(o.name === null ? {} : { name: o.name ?? WORKER }),
    d1_databases: [db, control].filter((d) => d !== null),
    r2_buckets: bodies === null ? [] : [bodies],
  }
  if (o.write !== false)
    writeFileSync(config, o.text ?? `// the button's provisioning manifest\n${JSON.stringify(manifest, null, 2)}\n`)
  if (o.schema !== undefined) writeFileSync(join(dir, 'vibase.schema.json'), o.schema)
  return { dir, config }
}

export interface WorldOpts {
  sim?: Partial<Sim>
  env?: Record<string, string | undefined>
  /** The kit's secrets file exists (a run of `setup` needs one to write into). */
  secrets?: boolean
  /** stdin is a terminal: a command that asks would ask. */
  terminal?: boolean
  intercept?: (args: string[]) => { status: number; stdout: string; stderr: string } | undefined
  interceptFetch?: (url: string) => Response | undefined
  /** [[CHN1068]]: the Worker bundle is built by the package's own wrangler (a clone with connectors needs it). */
  bundler?: 'fake' | 'real'
}
/** The account of the button: the two databases and the bucket exist, never migrated, no Worker yet, subdomain `team`. */
export function world(pair: WorkerPair, o: WorldOpts = {}): SetupWorld {
  return setupWorld({
    d1: pair,
    control: pair.control,
    settings: null,
    secretsMode: o.secrets ? 0o600 : null,
    terminal: o.terminal,
    ...(o.bundler === undefined ? {} : { bundler: o.bundler }),
    processEnv: { CLOUDFLARE_ACCOUNT_ID: ACCOUNT, CLOUDFLARE_API_TOKEN: TOKEN, ...o.env },
    intercept: o.intercept ? (args) => o.intercept!(args) : undefined,
    interceptFetch: o.interceptFetch ? (url) => o.interceptFetch!(url) : undefined,
    sim: {
      d1s: [
        { uuid: UUID, name: DB_NAME },
        { uuid: CONTROL_UUID, name: CONTROL_NAME },
      ],
      r2s: [BUCKET],
      ...o.sim,
    },
  })
}
export const release = (s: SetupWorld) =>
  JSON.parse(readFileSync(join(s.w.pkg.dir, 'release.json'), 'utf8')) as { version: string; commit: string }
/** The Worker as the installer's own build left it. */
export const ownBuild = (s: SetupWorld, vars: Record<string, string>): Partial<Sim> => ({
  deployed: { version: release(s).version, commit: release(s).commit },
  deployedVars: vars,
})

/** Every file under the directories: path, mode and hash. `node_modules` is left out: it is the gitignored build cache (the instance Worker's bundle, [[CHN1068]] D6), which no run is held to leave alone. */
export function snapshot(...dirs: string[]): string[] {
  const out: string[] = []
  const walk = (d: string) => {
    if (!existsSync(d)) return
    for (const n of readdirSync(d).sort()) {
      if (n === 'node_modules') continue
      const p = join(d, n)
      const st = statSync(p)
      if (st.isDirectory()) {
        out.push(`${p}/`)
        walk(p)
      } else
        out.push(`${p} ${(st.mode & 0o777).toString(8)} ${createHash('sha256').update(readFileSync(p)).digest('hex')}`)
    }
  }
  for (const d of dirs) walk(d)
  return out
}
export const isRead = (args: string[]): boolean => {
  if (args[0] !== 'd1') return false
  if (args[1] === 'list') return true
  const sql = args[args.indexOf('--command') + 1] ?? ''
  return args[1] === 'execute' && args.includes('--command') && /^select /i.test(sql)
}
