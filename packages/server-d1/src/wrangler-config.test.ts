import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { parse } from 'jsonc-parser'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getPlatformProxy, unstable_readConfig } from 'wrangler'
import { APP_PAGE_PATHS, APP_PREFIX, APP_RUN_WORKER_FIRST } from './app/paths.js'

const CONFIG = fileURLToPath(new URL('../wrangler.jsonc', import.meta.url))
const PLACEHOLDER = '00000000-0000-0000-0000-000000000000'
const CONTROL_PLACEHOLDER = '00000000-0000-0000-0000-000000000001'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

// [[CORE259]] D1, D2: two bindings must be two databases locally. Through wrangler's own local proxy on the real config, a table made via DB is not visible via CONTROL_DB.
describe('the local DB and CONTROL_DB are separate databases', () => {
  it('a write through DB is not visible through CONTROL_DB', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wrangler-local-'))
    const proxy = await getPlatformProxy<{
      DB: { prepare(q: string): { run(): Promise<unknown>; all(): Promise<unknown> } }
      CONTROL_DB: { prepare(q: string): { all(): Promise<unknown> } }
    }>({ configPath: CONFIG, persist: { path: dir }, remoteBindings: false })
    try {
      await proxy.env.DB.prepare('create table only_in_crm (id text)').run()
      await expect(proxy.env.CONTROL_DB.prepare('select * from only_in_crm').all()).rejects.toThrow(/no such table/i)
    } finally {
      await proxy.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('wrangler.jsonc (OPS4 C2)', () => {
  it('the top level is unchanged and local-only', () => {
    const c = unstable_readConfig({ config: CONFIG })
    expect(c.name).toBe('vb')
    // [[CORE259]] D1: the control-plane database beside the CRM one, each with its own migrations directory.
    expect(c.d1_databases).toHaveLength(2)
    expect(c.d1_databases[0]!.binding).toBe('DB')
    expect(c.d1_databases[0]!.database_name).toBe('vb-crm')
    expect(c.d1_databases[0]!.database_id).toBe(PLACEHOLDER)
    expect(c.d1_databases[0]!.migrations_dir).toMatch(/storage-d1\/migrations$/)
    expect(c.d1_databases[1]!.binding).toBe('CONTROL_DB')
    expect(c.d1_databases[1]!.database_name).toBe('vb-control')
    // Its own placeholder: wrangler and Miniflare key a local database's SQLite file by database_id, so a shared id would make DB and CONTROL_DB one database.
    expect(c.d1_databases[1]!.database_id).toBe(CONTROL_PLACEHOLDER)
    expect(c.d1_databases[1]!.database_id).not.toBe(c.d1_databases[0]!.database_id)
    expect(c.d1_databases[1]!.migrations_dir).toMatch(/storage-d1\/control-migrations$/)
    expect(c.routes ?? []).toEqual([])
    expect(c.r2_buckets).toEqual([{ binding: 'BODIES', bucket_name: 'vb-bodies' }])
    expect(c.account_id).toBeUndefined()
  })

  it('env smoked1 has exactly the C2 shape', () => {
    const c = unstable_readConfig({ config: CONFIG, env: 'smoked1' })
    expect(c.name).toBe('vb-smoked1')
    expect(c.workers_dev).toBe(false)
    expect(c.preview_urls).toBe(false)
    expect(c.routes).toEqual([{ pattern: 'api.smoked1.vibase.ai', custom_domain: true }])
    expect(c.observability?.enabled).toBe(true)
    // OPS251: the instance replaced on the vb- names, Better Auth, a control database of its own.
    expect(c.d1_databases).toHaveLength(2)
    const db = c.d1_databases[0]!
    expect(db.binding).toBe('DB')
    expect(db.database_name).toBe('vb-crm-smoked1')
    expect(db.remote).toBe(true)
    expect(db.migrations_dir).toMatch(/storage-d1\/migrations$/)
    expect(db.preview_database_id).toBeUndefined()
    const control = c.d1_databases[1]!
    expect(control.binding).toBe('CONTROL_DB')
    expect(control.database_name).toBe('vb-control-smoked1')
    expect(control.remote).toBe(true)
    expect(control.migrations_dir).toMatch(/storage-d1\/control-migrations$/)
    expect(c.r2_buckets).toEqual([{ binding: 'BODIES', bucket_name: 'vb-bodies-smoked1' }])
    expect(c.vars).toEqual({
      AUTH_PROVIDER: 'better-auth',
      PUBLIC_BASE_URL: 'https://api.smoked1.vibase.ai',
      CORS_ALLOWED_ORIGINS: '',
    })
    expect(c.account_id).toBeUndefined()
  })

  it('smoked1 binds DB and CONTROL_DB (OPS251)', () => {
    const bindings = (env: string) =>
      unstable_readConfig({ config: CONFIG, env }).d1_databases.map((d: { binding: string }) => d.binding)
    expect(bindings('smoked1')).toEqual(['DB', 'CONTROL_DB'])
  })

  it('names no reserved production hostname or environment (D23)', () => {
    const text = readFileSync(CONFIG, 'utf8')
    for (const reserved of ['api.vibase.ai', 'app.vibase.ai', '"production"']) expect(text).not.toContain(reserved)
  })

  it('the smoked1 database id is a uuid', () => {
    const c = unstable_readConfig({ config: CONFIG, env: 'smoked1' })
    const id = c.d1_databases[0]!.database_id
    expect(id).toMatch(UUID)
    expect(id).not.toBe(PLACEHOLDER)
  })
})

// [[UI30]] D2: the connect page's assets, behind the Worker for /connect* only, in every env.
describe('assets (UI30 D2)', () => {
  // Every env the file declares (a fork has its own set; none is assumed), plus the top level.
  const declaredEnvs = Object.keys((parse(readFileSync(CONFIG, 'utf8')) as { env?: object }).env ?? {})
  it.each([undefined, ...declaredEnvs])(
    'env %s binds ASSETS and runs the Worker first for /, /app, /app/*, /assets/* and the auth pages only (UI246 D2, UI504 D4, UI507 P3)',
    (env) => {
      const c = unstable_readConfig({ config: CONFIG, env })
      expect(c.assets?.binding).toBe('ASSETS')
      // Derived from the constants the Worker serves, never a copied list: a page or prefix the Worker serves but `run_worker_first` omits would be answered by the assets binding without the headers.
      expect(c.assets?.run_worker_first).toEqual(['/', '/app', '/app/*', '/assets/*'])
      // [[UI507]] D4 interim, P3: the old app pages and /connect are not listed (an old path reaches the Worker's router and 404s); the new pages are covered by /app/*.
      for (const old of ['/home', '/accounts', '/agents', '/connect', '/connect/*'])
        expect(c.assets?.run_worker_first, old).not.toContain(old)
      // [[UI510]] P2: the final list: no auth page path is listed (they are under /app/*).
      for (const old of ['/sign-in', '/invite', '/reset-password', '/consent', '/device'])
        expect(c.assets?.run_worker_first, old).not.toContain(old)
      // [[UI504]] D3, D4: the static files are under /assets/ and nowhere else, so /ui/* is not listed (an old path reaches the Worker's router).
      expect(c.assets?.run_worker_first).toContain('/assets/*')
      expect(c.assets?.run_worker_first).not.toContain('/ui/*')
      // [[UI460]] D6: the app's root, its page paths and its bundle prefix.
      for (const p of APP_PAGE_PATHS) expect(p.startsWith(`${APP_PREFIX}/`), p).toBe(true)
      expect(c.assets?.run_worker_first).toContain('/')
      expect(c.assets?.run_worker_first).toContain(`${APP_PREFIX}/*`)
      expect(resolve(dirname(CONFIG), c.assets!.directory!)).toMatch(/packages\/server-d1\/dist\/assets$/)
    },
  )
})

// [[UI247]] D1: every list that must equal the constant, read from the real files (the release fixture and the setup fixture are strings and files that stay in step with `wrangler.jsonc` by hand).
describe('every run_worker_first list equals the constants the Worker serves (UI247 D1)', () => {
  const EXPECTED = ['/', '/app', '/app/*', '/assets/*']
  const listIn = (text: string): unknown =>
    (parse(text) as { assets?: { run_worker_first?: unknown } }).assets?.run_worker_first
  it('the derived list is exactly the four entries (UI510 P2)', () => {
    expect([...APP_RUN_WORKER_FIRST]).toEqual(EXPECTED)
  })
  it('wrangler.jsonc lists exactly the four entries', () => {
    expect(listIn(readFileSync(CONFIG, 'utf8'))).toEqual(EXPECTED)
  })
  it("the setup fixture's list", () => {
    expect(
      listIn(
        readFileSync(fileURLToPath(new URL('../scripts/setup/test/wrangler.fixture.jsonc', import.meta.url)), 'utf8'),
      ),
    ).toEqual(EXPECTED)
  })
  it("@vibase/release's fixtures.ts BASE_SOURCE", async () => {
    const { BASE_SOURCE } = await import('../../release/src/fixtures.js')
    expect(listIn(BASE_SOURCE)).toEqual(EXPECTED)
  })
})

// [[CHN141]] D34, D76: the Workflow and the cron are Worker configuration of the instance they run in. `workflows` is not inherited by an env, so each states its own, and `triggers` is (OPS251: the replaced `smoked1` block carries no `triggers` key and runs both crons).
// [[AGT8]] D54: every env also states the per-minute cron of the execution rail and the expiry sweep, beside the 15-minute one.
describe('Gmail sync Workflow and crons (CHN141 D34, D76; AGT8 D54)', () => {
  const CRONS = ['*/15 * * * *', '* * * * *']
  it.each([
    [undefined, 'vb-gmail-sync', 'vb-jobs', CRONS],
    ['smoked1', 'vb-gmail-sync-smoked1', 'vb-jobs-smoked1', CRONS],
  ] as const)('env %s binds GMAIL_SYNC to %s and JOBS to %s with crons %j', (env, name, jobsName, crons) => {
    const c = unstable_readConfig({ config: CONFIG, env })
    expect(c.workflows).toEqual([
      expect.objectContaining({ binding: 'GMAIL_SYNC', name, class_name: 'GmailSyncWorkflow' }),
      // [[CORE931]] D16: each Workflow its own name, found by binding.
      expect.objectContaining({ binding: 'JOBS', name: jobsName, class_name: 'JobWorkflow' }),
    ])
    expect(c.workflows).toHaveLength(2)
    expect(name).not.toBe(jobsName)
    expect(c.triggers?.crons ?? []).toEqual(crons)
  })
  // CORE688 group 5, [[CORE931]] D16: every Workflow the real config records (top level and each env) is bound GMAIL_SYNC or JOBS with a class the bundle exports, and each env holds both.
  it('every recorded Workflow is bound GMAIL_SYNC or JOBS with a class worker.ts exports, in every env', () => {
    const root = parse(readFileSync(CONFIG, 'utf8')) as {
      workflows?: Array<{ binding: string; class_name: string }>
      env?: Record<string, { workflows?: Array<{ binding: string; class_name: string }> }>
    }
    const lists = [root.workflows, ...Object.values(root.env ?? {}).map((e) => e.workflows)]
    expect(lists.length).toBeGreaterThanOrEqual(2)
    const worker = readFileSync(fileURLToPath(new URL('./worker.ts', import.meta.url)), 'utf8')
    for (const list of lists) {
      expect((list ?? []).map((e) => e.binding).sort()).toEqual(['GMAIL_SYNC', 'JOBS'])
      for (const e of list ?? []) expect(worker).toMatch(new RegExp(`export \\{[^}]*\\b${e.class_name}\\b[^}]*\\}`))
    }
  })
  // [[CORE259]]'s lesson wanted `getPlatformProxy` here, but it cannot bind a Workflow (it lists both as "not available in local development" and leaves them out of `env`, checked 2026-12-09): the real
  // file is read through wrangler's own resolver above (`unstable_readConfig`, the parser `wrangler deploy` uses), and the bundle meets the binding in `smoke:worker`'s Miniflare (931 decision).
  it('the Worker entry exports the Workflow classes the bindings name', () => {
    const worker = readFileSync(fileURLToPath(new URL('./worker.ts', import.meta.url)), 'utf8')
    expect(worker).toMatch(/export \{[^}]*GmailSyncWorkflow[^}]*\}/)
    expect(worker).toMatch(/export \{[^}]*JobWorkflow[^}]*\}/)
  })
})

// [[CORE243]] D2: Better Auth's bundle imports `node:*`, so the Worker runs with `nodejs_compat`. It is set at the top level and inherited by every env (`compatibility_flags` is
// an inheritable key), never dropped by an env of its own: a deploy whose bundle has `node:` imports and no flag fails only remotely.
describe('nodejs_compat (CORE243 D2)', () => {
  const declaredEnvs = Object.keys((parse(readFileSync(CONFIG, 'utf8')) as { env?: object }).env ?? {})
  it.each([undefined, ...declaredEnvs])('env %s runs with nodejs_compat', (env) => {
    expect(unstable_readConfig({ config: CONFIG, env }).compatibility_flags).toContain('nodejs_compat')
  })
  it('no env states a compatibility_flags list of its own (so none can leave the flag out)', () => {
    const envs = (parse(readFileSync(CONFIG, 'utf8')) as { env?: Record<string, Record<string, unknown>> }).env ?? {}
    for (const [name, block] of Object.entries(envs)) expect(block.compatibility_flags, name).toBeUndefined()
  })
  it('the comment no longer says there is no nodejs_compat', () => {
    expect(readFileSync(CONFIG, 'utf8')).not.toContain('No nodejs_compat')
  })
})
