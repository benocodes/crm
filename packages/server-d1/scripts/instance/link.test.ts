// `vibase-server link` ([[OPS732]] D1 to D7, D11): a fake Cloudflare API, a fake `/health` and a fake wrangler that answers the two marker reads. Every run through `link()` also asserts the two
// properties that hold for every run: only GETs and the two marker `SELECT`s reach the world, and no secret value reaches the output.
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { CONTROL_MARKER_SQL, MARKER_SQL } from '../setup/commands.js'
import { runLink } from './link.js'
import { PROCEED_PROMPT } from './prompt.js'
import { initSettingsText, loadSettings, parseSettings } from './settings.js'
import { runStatus } from './status.js'
import { runRedeploy } from './upgrade.js'
import { ACCOUNT, cleanup, CONTROL_UUID, mkTmp, TOKEN, UUID, validSettings, type WorldOptions } from './test-kit.js'
import {
  AUTH_SECRET,
  BASE_CRONS,
  bindingsWith,
  CREDENTIALS_KEY,
  HEALTH,
  json,
  loadHealth,
  ORG,
  plain,
  world,
  type LinkWorld,
  type Sim,
} from './link-kit.js'
import { sha256 } from './schema-file-kit.js'

afterEach(cleanup)
beforeAll(loadHealth, 60_000)

/** The two invariants of every `link` run. */
function invariants(w: LinkWorld, from: { fetch: number; wrangler: number }) {
  for (const c of w.fetchCalls.slice(from.fetch)) expect((c.init?.method ?? 'GET').toUpperCase(), c.url).toBe('GET')
  for (const c of w.wrangler.slice(from.wrangler)) {
    expect(c.args.slice(0, 2)).toEqual(['d1', 'execute'])
    expect(c.args.slice(3, 6)).toEqual(['--remote', '--json', '--command'])
    expect([`DB ${MARKER_SQL}`, `CONTROL_DB ${CONTROL_MARKER_SQL}`]).toContain(`${c.args[2]} ${c.args[6]}`)
    expect(c.args.slice(7, 8)).toEqual(['-c'])
    expect(c.args).toHaveLength(9)
  }
  expect(w.openD1Calls).toEqual([])
  const text = w.all()
  for (const v of [TOKEN, ACCOUNT, AUTH_SECRET, CREDENTIALS_KEY, 'env-token-OTHER-1111']) expect(text).not.toContain(v)
  // The generated config of the marker reads is gone.
  expect(readdirSync(w.tmpRoot)).toEqual([])
}

async function link(w: LinkWorld, argv: string[] = ['--worker', 'vb-demo']): Promise<number> {
  const from = { fetch: w.fetchCalls.length, wrangler: w.wrangler.length }
  const code = await runLink(argv, w.deps)
  invariants(w, from)
  return code
}

/** Every file under the world's config directory and the extra directories, with its bytes and mode. */
function snapshot(...dirs: string[]): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (d: string) => {
    if (!existsSync(d)) return
    for (const n of readdirSync(d).sort()) {
      const p = join(d, n)
      const st = statSync(p)
      if (st.isDirectory()) walk(p)
      else out[p] = `${(st.mode & 0o777).toString(8)}:${readFileSync(p, 'utf8')}`
    }
  }
  for (const d of dirs) walk(d)
  return out
}

const written = (w: LinkWorld, path = w.defaultSettings) =>
  JSON.parse(readFileSync(path, 'utf8')) as Record<string, any>

const EXPECTED_RECORD = {
  env: 'demo',
  worker: 'vb-demo',
  api_host: 'api.demo.invalid',
  d1: { name: 'recorded-crm', id: UUID },
  control_d1: { name: 'recorded-control', id: CONTROL_UUID },
  r2_bucket: 'recorded-bodies',
  workflow: { name: 'recorded-sync' },
  // [[CORE931]] P2: the default live Worker has no JOBS binding (a Worker from before it): the record derives vb-jobs-<env>.
  jobs_workflow: { name: 'vb-jobs-demo' },
  vars: { AUTH_PROVIDER: 'better-auth', PUBLIC_BASE_URL: 'https://api.demo.invalid' },
  repo_notice: true,
}

describe('the record (D3)', () => {
  it('is exactly the bindings, the database names, the bucket, the workflow, the non-blank vars without VERSION and COMMIT, and the host', async () => {
    const w = world()
    expect(await link(w), w.all()).toBe(0)
    expect(written(w)).toEqual(EXPECTED_RECORD)
  })

  it('takes jobs_workflow from the live Worker JOBS binding when it has one (CORE931 P2)', async () => {
    const w = world({
      bindings: bindingsWith(
        [],
        [{ type: 'workflow', name: 'JOBS', workflow_name: 'recorded-jobs', class_name: 'JobWorkflow' }],
      ),
    })
    expect(await link(w), w.all()).toBe(0)
    expect(written(w)).toEqual({ ...EXPECTED_RECORD, jobs_workflow: { name: 'recorded-jobs' } })
  })

  it('parses with the settings parser and the loader of status and redeploy takes it unchanged', async () => {
    const w = world()
    expect(await link(w), w.all()).toBe(0)
    const text = readFileSync(w.defaultSettings, 'utf8')
    expect(parseSettings(text, w.defaultSettings)).toEqual(EXPECTED_RECORD)
    expect(loadSettings(w.defaultSettings)).toEqual(EXPECTED_RECORD)
    w.out.length = 0
    expect(await runStatus([], w.deps), w.all()).toBe(0)
    expect(w.out.join('\n')).toContain('worker vb-demo')
    expect(await runRedeploy(['--dry-run'], w.deps), w.all()).toBe(0)
    expect(readFileSync(w.defaultSettings, 'utf8')).toBe(text)
  })

  it('the marker reads run through a generated config built from the record', async () => {
    const w = world()
    expect(await link(w)).toBe(0)
    expect(w.wrangler).toHaveLength(2)
    for (const c of w.wrangler) {
      const config = JSON.parse(c.configText!)
      expect(config.name).toBe('vb-demo')
      expect(config.d1_databases.map((d: any) => [d.binding, d.database_name, d.database_id])).toEqual([
        ['DB', 'recorded-crm', UUID],
        ['CONTROL_DB', 'recorded-control', CONTROL_UUID],
      ])
      expect(c.env.CLOUDFLARE_API_TOKEN).toBe(TOKEN)
      expect(c.configText).not.toContain(TOKEN)
    }
  })

  it('reads /health once', async () => {
    const w = world()
    expect(await link(w)).toBe(0)
    expect(w.fetchUrls.filter((u) => u.endsWith('/health'))).toEqual(['https://api.demo.invalid/health'])
  })
})

describe('the host (D3)', () => {
  const noBaseUrl = () => bindingsWith(['PUBLIC_BASE_URL'])
  const withBaseUrl = (url: string) => bindingsWith(['PUBLIC_BASE_URL'], [plain('PUBLIC_BASE_URL', url)])

  it('PUBLIC_BASE_URL picks its host among several custom domains', async () => {
    const w = world({ domains: ['other.demo.invalid', 'api.demo.invalid'] })
    expect(await link(w), w.all()).toBe(0)
    expect(written(w).api_host).toBe('api.demo.invalid')
    expect(written(w)).not.toHaveProperty('workers_dev')
  })
  it('with no PUBLIC_BASE_URL, the one custom domain is the host; a disabled workers.dev is not a candidate', async () => {
    const w = world({ bindings: noBaseUrl(), workersDev: false })
    expect(await link(w), w.all()).toBe(0)
    expect(written(w).api_host).toBe('api.demo.invalid')
    expect(written(w)).not.toHaveProperty('workers_dev')
    expect(w.fetchUrls.some((u) => u.endsWith('/workers/subdomain') && !u.includes('/scripts/'))).toBe(false)
  })
  it('with no PUBLIC_BASE_URL, an enabled workers.dev alone is the host and workers_dev is recorded', async () => {
    const w = world({ bindings: noBaseUrl(), domains: [], workersDev: true })
    expect(await link(w), w.all()).toBe(0)
    expect(written(w).api_host).toBe('vb-demo.acme.workers.dev')
    expect(written(w).workers_dev).toBe(true)
  })
  it('a custom PUBLIC_BASE_URL with workers.dev enabled too (a moved instance) records both', async () => {
    const w = world({ workersDev: true })
    expect(await link(w), w.all()).toBe(0)
    expect(written(w).api_host).toBe('api.demo.invalid')
    expect(written(w).workers_dev).toBe(true)
  })
  it('a workers.dev PUBLIC_BASE_URL is accepted when the subdomain is enabled', async () => {
    const w = world({
      bindings: withBaseUrl('https://vb-demo.acme.workers.dev'),
      domains: [],
      workersDev: true,
    })
    expect(await link(w), w.all()).toBe(0)
    expect(written(w).api_host).toBe('vb-demo.acme.workers.dev')
  })
  it('the summary says the host', async () => {
    const w = world()
    await link(w)
    expect(w.out.join('\n')).toContain('host: api.demo.invalid')
  })
})

describe('the env (D4)', () => {
  const marker = (auth_provider: string, auth_org_id: string) => ({
    organization_id: ORG,
    auth_provider,
    auth_org_id,
    organizations: 1,
  })
  it.each(['better-auth', 'none'])(
    '%s: the env is the marker’s auth_org_id, and --env equal to it is accepted',
    async (p) => {
      for (const extra of [[], ['--env', 'demo']]) {
        const w = world({ crmMarker: marker(p, 'demo') })
        expect(await link(w, ['--worker', 'vb-demo', ...extra]), w.all()).toBe(0)
        expect(written(w).env).toBe('demo')
        expect(w.out.join('\n')).toContain('env: demo (from the deployment marker)')
      }
    },
  )
  it("clerk: --env names the env; the default secrets path follows it, and vibase.json is the current folder's", async () => {
    const w = world({ crmMarker: marker('clerk', 'https://clerk.example.com') })
    expect(await link(w, ['--worker', 'vb-demo', '--env', 'acme']), w.all()).toBe(0)
    expect(written(w).env).toBe('acme')
    expect(existsSync(join(w.instances, 'acme.json'))).toBe(false)
    expect(existsSync(join(w.instances, 'acme.env'))).toBe(true)
    expect(w.out.join('\n')).toContain('env: acme (from --env')
  })
})

interface Refusal {
  name: string
  sim?: () => Partial<Sim>
  world?: () => WorldOptions
  /** Files put in place before the run. */
  /** Returns the extra arguments, if any. */
  arrange?: (w: LinkWorld) => string[] | undefined
  err: RegExp[]
  worker?: string
}

const schemaFile = (content: string, name = 'schema.json'): string => {
  const p = join(mkTmp('ops732-schema-'), name)
  writeFileSync(p, content)
  return p
}
const DECLARED = `${JSON.stringify({ version: 1, define: { projects__c: { label: 'Projects', fields: { code: { kind: 'text' } } } } }, null, 2)}\n`
const REFORMATTED = JSON.stringify(JSON.parse(DECLARED))
const EMPTY = '{"version":1,"define":{}}\n'
const liveDigest = (text = DECLARED) => ({ schema: { digest: sha256(text), objects: ['projects__c'] } })
const brokenLive = { schema: { digest: sha256(DECLARED), error: 'schema_invalid' } }

const put = (path: string, text: string, mode = 0o600): undefined => {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, text)
  chmodSync(path, mode)
}
const NO_ENV = { processEnv: { CLOUDFLARE_ACCOUNT_ID: undefined, CLOUDFLARE_API_TOKEN: undefined } }
const markerRow = (over: Record<string, unknown>) => ({
  organization_id: ORG,
  auth_provider: 'better-auth',
  auth_org_id: 'demo',
  organizations: 1,
  ...over,
})

const REFUSALS: Refusal[] = [
  {
    name: 'D1: a full record exists at the default path',
    arrange: (w) => put(w.defaultSettings, JSON.stringify(validSettings()), 0o644),
    err: [/vibase\.json already exists/, /run it in a folder without a vibase\.json/],
  },
  {
    name: 'D1: an init-written settings file exists',
    arrange: (w) =>
      put(w.defaultSettings, initSettingsText({ env: 'demo', api_host: 'api.demo.invalid', auth: 'better-auth' })),
    err: [/vibase\.json already exists/],
  },
  {
    name: 'D4: --schema names a file and a different vibase.schema.json is already in the folder',
    arrange: (w) => {
      put(join(w.folder, 'vibase.schema.json'), '{"version":1,"define":{}}\n')
      return ['--schema', schemaFile(DECLARED)]
    },
    sim: () => ({ healthOver: liveDigest() }),
    err: [/vibase\.schema\.json already exists with other content/],
  },
  {
    name: "--settings is gone (the instance file is the folder's vibase.json)",
    arrange: () => ['--settings', '/x/vibase.json'],
    err: [/Unknown option '--settings'/],
  },
  { name: 'D1: --worker vb is reserved', worker: 'vb', err: [/--worker vb is reserved/] },
  { name: 'D1: a worker that is not a script name', worker: 'a/b', err: [/--worker a\/b is not a Worker name/] },
  { name: 'D5: the Worker does not exist (10007)', sim: () => ({ bindings: null }), err: [/no Worker vb-demo/] },
  ...(['DB', 'CONTROL_DB', 'BODIES', 'GMAIL_SYNC', 'VERSION'] as const).map(
    (b): Refusal => ({
      name: `D5: no ${b} binding`,
      sim: () => ({ bindings: bindingsWith([b]) }),
      err: [new RegExp(`vb-demo is not a Vibase Worker: it has no [^\\n]*\\b${b}\\b`)],
    }),
  ),
  {
    name: 'D5: DB is not a d1 binding',
    sim: () => ({ bindings: bindingsWith(['DB'], [plain('DB', 'x')]) }),
    err: [/not a Vibase Worker/, /\bDB\b/],
  },
  {
    name: 'D5: /health does not resolve',
    sim: () => ({
      health: () => {
        throw new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } })
      },
    }),
    err: [/cannot resolve api\.demo\.invalid from this machine \(DNS\)/],
  },
  {
    name: 'D5: /health gives no answer',
    sim: () => ({
      health: () => {
        throw new TypeError('connection reset')
      },
    }),
    err: [/cannot reach https:\/\/api\.demo\.invalid\/health: connection reset/],
  },
  {
    name: 'D5: /health answers 503',
    sim: () => ({ health: () => json(503, { status: 'unavailable' }) }),
    err: [/\/health answered 503/],
  },
  {
    name: 'D5: /health has no version',
    sim: () => ({ health: () => json(200, { status: 'ok' }) }),
    err: [/no version/],
  },
  {
    name: 'D5: no CRM marker row',
    sim: () => ({ crmMarker: null }),
    err: [/not initialised/, /deployment/, /vibase-server setup/],
  },
  {
    name: 'D5: the CRM database is not migrated',
    sim: () => ({ crmMarker: 'no-table' }),
    err: [/not initialised/, /vibase-server setup/],
  },
  {
    name: 'D5: no control marker row',
    sim: () => ({ controlMarker: null }),
    err: [/not initialised/, /control_deployment/, /vibase-server setup/],
  },
  {
    name: 'D5: the control database is not migrated',
    sim: () => ({ controlMarker: 'no-table' }),
    err: [/not initialised/, /control_deployment/],
  },
  {
    name: 'D5: the markers name two organisations',
    sim: () => ({ controlMarker: { organization_id: 'another-organisation' } }),
    err: [new RegExp(ORG), /another-organisation/],
  },
  {
    name: 'D5: the marker reads fail (the token is masked)',
    sim: () => ({ markerFails: true }),
    err: [/wrangler d1 execute failed \(exit 1; the token needs Account \/ D1 \/ Edit\)/, /\*\*\*/],
  },
  {
    name: 'D3: PUBLIC_BASE_URL’s host is not attached',
    sim: () => ({ domains: ['other.demo.invalid'] }),
    err: [/api\.demo\.invalid/, /other\.demo\.invalid/, /PUBLIC_BASE_URL/],
  },
  {
    name: 'D3: PUBLIC_BASE_URL is a workers.dev host and workers.dev is disabled',
    sim: () => ({
      bindings: bindingsWith(['PUBLIC_BASE_URL'], [plain('PUBLIC_BASE_URL', 'https://vb-demo.acme.workers.dev')]),
      domains: [],
      workersDev: false,
    }),
    err: [/PUBLIC_BASE_URL/, /candidates: none/],
  },
  {
    name: 'D3: PUBLIC_BASE_URL is not a URL',
    sim: () => ({ bindings: bindingsWith(['PUBLIC_BASE_URL'], [plain('PUBLIC_BASE_URL', 'api.demo.invalid')]) }),
    err: [/PUBLIC_BASE_URL/, /not a URL/],
  },
  {
    name: 'D3: two custom domains and no PUBLIC_BASE_URL',
    sim: () => ({ bindings: bindingsWith(['PUBLIC_BASE_URL']), domains: ['a.demo.invalid', 'b.demo.invalid'] }),
    err: [/a\.demo\.invalid, b\.demo\.invalid/],
  },
  {
    name: 'D3: a custom domain and workers.dev and no PUBLIC_BASE_URL',
    sim: () => ({ bindings: bindingsWith(['PUBLIC_BASE_URL']), workersDev: true }),
    err: [/api\.demo\.invalid, vb-demo\.acme\.workers\.dev/],
  },
  {
    name: 'D3: no host at all',
    sim: () => ({ bindings: bindingsWith(['PUBLIC_BASE_URL']), domains: [], workersDev: false }),
    err: [/candidates: none/],
  },
  {
    name: 'D3: zone routes, named',
    sim: () => ({ routes: [{ id: 'r1', pattern: 'demo.invalid/api/*' }] }),
    err: [/zone routes/, /demo\.invalid\/api\/\*/],
  },
  { name: 'D4: --env differs from the marker', worker: 'vb-demo --env other', err: [/--env other/, /demo/] },
  {
    name: 'D4: clerk without --env',
    sim: () => ({ crmMarker: markerRow({ auth_provider: 'clerk', auth_org_id: 'https://clerk.example.com' }) }),
    err: [/clerk/, /pass --env <name>/],
  },
  {
    name: 'D4: the marker’s env fails the pattern',
    sim: () => ({ crmMarker: markerRow({ auth_org_id: 'My_Org' }) }),
    err: [/My_Org/, /lower-case letters, digits and dashes/],
  },
  { name: 'D4: --env fails the pattern', worker: 'vb-demo --env My_Org', err: [/--env My_Org/] },
  {
    name: 'D4: an auth provider this package does not know',
    sim: () => ({ crmMarker: markerRow({ auth_provider: 'saml' }) }),
    err: [/saml/],
  },
  {
    name: 'D2: no credentials anywhere, no path known',
    world: () => NO_ENV,
    err: [/CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN/, /--secrets-file/],
  },
  {
    name: 'D2: no credentials, --secrets-file names no file',
    world: () => NO_ENV,
    arrange: (w) => ['--secrets-file', join(w.instances, 'nope.env')],
    err: [/CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN/, /nope\.env/],
  },
  {
    name: 'D2: a secrets file without the token',
    world: () => NO_ENV,
    arrange: (w) => {
      put(w.defaultSecrets, `CLOUDFLARE_ACCOUNT_ID=${ACCOUNT}\nAUTH_SECRET=${AUTH_SECRET}\n`)
      return ['--env', 'demo']
    },
    err: [/CLOUDFLARE_API_TOKEN is not set/],
  },
  {
    name: 'D2: the default secrets file, found after the env is known, is readable by others',
    arrange: (w) => put(w.defaultSecrets, `AUTH_SECRET=${AUTH_SECRET}\n`, 0o644),
    err: [/demo\.env is accessible by group or others/],
  },
  ...[401, 403].map(
    (status): Refusal => ({
      name: `D5: the Cloudflare API answers ${status}`,
      sim: () => ({ apiStatus: [{ match: 'scripts/vb-demo/settings', status }] }),
      err: [new RegExp(`HTTP ${status}`), /Account \/ Workers Scripts \/ Edit/],
    }),
  ),
  {
    name: 'D5: the token cannot read the D1 database',
    sim: () => ({ apiStatus: [{ match: 'd1/database/', status: 403 }] }),
    err: [/HTTP 403/, /Account \/ D1 \/ Edit/],
  },
  ...['workers/domains', 'vb-demo/subdomain', 'vb-demo/routes', 'vb-demo/schedules'].map(
    (match): Refusal => ({
      name: `D5: a failed read of ${match}`,
      sim: () => ({ apiStatus: [{ match, status: 403 }] }),
      err: [/HTTP 403/, /Workers Scripts/],
    }),
  ),
  {
    name: 'D5: the token cannot read the account’s workers.dev subdomain',
    sim: () => ({ workersDev: true, apiStatus: [{ match: 'workers/subdomain', status: 403 }] }),
    err: [/Workers Scripts/, /HTTP 403/],
  },
  {
    name: 'D5: a Cloudflare read fails with another status',
    sim: () => ({ apiStatus: [{ match: 'vb-demo/schedules', status: 500 }] }),
    err: [/the Cloudflare API: cron schedules read failed: HTTP 500/],
  },
  {
    name: 'D5: the Cloudflare API gives no answer (the token is masked)',
    sim: () => ({
      apiThrows: `socket hang up with ${TOKEN}`,
    }),
    err: [/cannot reach the Cloudflare API: socket hang up with \*\*\*/],
  },
  {
    name: 'D3: a zone routes answer that is not a list is never read as no routes',
    sim: () => ({ routes: null as never }),
    err: [/zone routes read failed: HTTP 200/],
  },
  {
    name: 'D6: live none and a non-empty --schema file',
    arrange: () => ['--schema', schemaFile(DECLARED)],
    err: [/the live Worker carries no schema file/, /redeploy --schema/],
  },
  {
    name: 'D6: a live digest and no --schema',
    sim: () => ({ healthOver: liveDigest() }),
    err: [new RegExp(sha256(DECLARED)), /projects__c/, /pass --schema <path>/],
  },
  {
    name: 'D6: a digest mismatch',
    sim: () => ({ healthOver: liveDigest(`${DECLARED} `) }),
    arrange: () => ['--schema', schemaFile(DECLARED)],
    err: [/does not match/, new RegExp(sha256(`${DECLARED} `)), /bytes/],
  },
  {
    name: 'D6: a reformatted copy of the live file',
    sim: () => ({ healthOver: liveDigest() }),
    arrange: () => ['--schema', schemaFile(REFORMATTED)],
    err: [/does not match/, /bytes/, /reformatted/],
  },
  {
    name: 'D6: an empty file against a live digest',
    sim: () => ({ healthOver: liveDigest() }),
    arrange: () => ['--schema', schemaFile(EMPTY)],
    err: [/does not match/],
  },
  {
    name: 'D6: the live file could not be loaded, and --schema',
    sim: () => ({ healthOver: brokenLive }),
    arrange: () => ['--schema', schemaFile(DECLARED)],
    err: [/could not load/, /without --schema/],
  },
  {
    name: 'D6: an invalid --schema file',
    arrange: () => ['--schema', schemaFile('{"version":9}')],
    err: [/schema\.json: /],
  },
  {
    name: 'a value the settings parser refuses (one database bound twice)',
    sim: () => ({
      bindings: bindingsWith(['CONTROL_DB'], [{ type: 'd1', name: 'CONTROL_DB', database_id: UUID }]),
    }),
    err: [/control_d1\.id equals d1\.id/],
  },
]

describe('refusals: exit 2, nothing written, under a real run and --dry-run', () => {
  const rows = REFUSALS.flatMap((r) => [
    { ...r, mode: 'real', extra: [] as string[] },
    { ...r, mode: 'dry run', extra: ['--dry-run'] },
  ])
  it.each(rows)('$name ($mode)', async (c) => {
    const w = world(c.sim?.() ?? {}, { terminal: true, answers: ['y'], ...(c.world?.() ?? {}) })
    const added = c.arrange?.(w) ?? []
    const before = snapshot(w.config, w.folder)
    const argv = ['--worker', ...(c.worker ?? 'vb-demo').split(' '), ...added, ...c.extra]
    expect(await link(w, argv), w.all()).toBe(2)
    for (const re of c.err) expect(w.err.join('\n')).toMatch(re)
    expect(w.err.join('\n')).toMatch(/^vibase-server link: /)
    expect(w.asked).toEqual([])
    expect(snapshot(w.config, w.folder)).toEqual(before)
  })

  it('arguments: --worker is required and an unknown flag is refused, before any read', async () => {
    for (const argv of [[], ['--worker', 'vb-demo', '--token', 'x']]) {
      const w = world()
      expect(await link(w, argv)).toBe(2)
      expect(w.err.join('\n')).toMatch(/--worker|--token/)
      expect(w.fetchUrls).toEqual([])
    }
  })
  it('an existing settings file at a path known from the flags is refused before any read', async () => {
    for (const flags of [['--env', 'demo'], []]) {
      const w = world()
      put(w.defaultSettings, 'kept')
      expect(await link(w, ['--worker', 'vb-demo', ...flags])).toBe(2)
      expect(w.fetchUrls).toEqual([])
      expect(w.wrangler).toEqual([])
    }
  })
  it('a package directory with no release.json is refused before any read', async () => {
    const w = world()
    expect(await link({ ...w, deps: { ...w.deps, packageDir: mkTmp() } })).toBe(2)
    expect(w.err.join('\n')).toMatch(/no release\.json/)
    expect(w.fetchUrls).toEqual([])
  })
})

describe('the schema, accepted cells (D6)', () => {
  it('live none and no --schema: no schema recorded', async () => {
    const w = world()
    expect(await link(w), w.all()).toBe(0)
    expect(written(w)).not.toHaveProperty('schema')
    expect(w.out.join('\n')).toContain('schema: none')
  })
  it('live none and a file that declares nothing: copied into the folder as vibase.schema.json (DX956 D4)', async () => {
    const w = world()
    const p = schemaFile(EMPTY)
    expect(await link(w, ['--worker', 'vb-demo', '--schema', p]), w.all()).toBe(0)
    expect(written(w)).not.toHaveProperty('schema')
    expect(readFileSync(w.schemaPath, 'utf8')).toBe(readFileSync(p, 'utf8'))
  })
  it('a live digest and the byte-equal file: copied byte for byte into the folder, also when passed relative', async () => {
    const w = world({ healthOver: liveDigest() })
    const p = schemaFile(DECLARED)
    const rel = relative(process.cwd(), p)
    expect(rel.startsWith('/')).toBe(false)
    expect(await link(w, ['--worker', 'vb-demo', '--schema', rel]), w.all()).toBe(0)
    expect(written(w)).not.toHaveProperty('schema')
    expect(readFileSync(w.schemaPath).equals(readFileSync(p))).toBe(true)
    expect(loadSettings(w.defaultSettings)).not.toHaveProperty('schema')
    expect(w.out.join('\n')).toContain(`schema: ${sha256(DECLARED)}`)
  })
  it('a live file the Worker could not load and no --schema: nothing recorded, and the note says what must follow', async () => {
    const w = world({ healthOver: brokenLive })
    expect(await link(w), w.all()).toBe(0)
    expect(written(w)).not.toHaveProperty('schema')
    expect(w.out.join('\n')).toMatch(/next redeploy --schema <path> must attach a valid file/)
  })
})

const FILE_TEXT = `# my instance\nCLOUDFLARE_ACCOUNT_ID=${ACCOUNT}\nCLOUDFLARE_API_TOKEN=${TOKEN}\nAUTH_SECRET=${AUTH_SECRET}\nCREDENTIALS_KEY=${CREDENTIALS_KEY}\n`
const bearer = (w: LinkWorld) => [
  ...new Set(
    w.fetchCalls
      .filter((c) => c.url.startsWith('https://api.cloudflare.com/'))
      .map((c) => (c.init!.headers as Record<string, string>).authorization),
  ),
]

describe('credentials and secrets (D2, D7)', () => {
  it('with no secrets file, writes one at mode 600 holding a comment line and exactly the two Cloudflare values', async () => {
    const w = world()
    const mask = process.umask(0o022)
    try {
      expect(await link(w), w.all()).toBe(0)
    } finally {
      process.umask(mask)
    }
    expect(statSync(w.defaultSecrets).mode & 0o777).toBe(0o600)
    const lines = readFileSync(w.defaultSecrets, 'utf8').split('\n')
    expect(lines).toHaveLength(4)
    expect(lines[0]).toMatch(/^# /)
    expect(lines.slice(1)).toEqual([`CLOUDFLARE_ACCOUNT_ID=${ACCOUNT}`, `CLOUDFLARE_API_TOKEN=${TOKEN}`, ''])
    expect(w.out.join('\n')).toContain(`will write ${w.defaultSecrets} (mode 600)`)
  })

  it('--secrets-file names where the new file goes', async () => {
    const w = world()
    const p = join(mkTmp(), 'sub', 'x.env')
    expect(await link(w, ['--worker', 'vb-demo', '--secrets-file', p]), w.all()).toBe(0)
    expect(statSync(p).mode & 0o777).toBe(0o600)
    expect(existsSync(w.defaultSecrets)).toBe(false)
  })

  it.each([
    ['--secrets-file', (w: LinkWorld) => ['--secrets-file', w.defaultSecrets]],
    ['--env', () => ['--env', 'demo']],
  ])('an existing file named by %s supplies the credentials and stays byte-identical', async (_n, flags) => {
    const w = world({}, NO_ENV)
    put(w.defaultSecrets, FILE_TEXT)
    expect(await link(w, ['--worker', 'vb-demo', ...flags(w)]), w.all()).toBe(0)
    expect(readFileSync(w.defaultSecrets, 'utf8')).toBe(FILE_TEXT)
    expect(bearer(w)).toEqual([`Bearer ${TOKEN}`])
    expect(w.wrangler[0]!.env.CLOUDFLARE_API_TOKEN).toBe(TOKEN)
    expect(w.out.join('\n')).toContain(`secrets file: ${w.defaultSecrets} exists and is left as it is`)
  })

  it('the environment comes before the file, and the default file found afterwards is left as it is', async () => {
    const w = world(
      {},
      { processEnv: { CLOUDFLARE_ACCOUNT_ID: ACCOUNT, CLOUDFLARE_API_TOKEN: 'env-token-OTHER-1111' } },
    )
    put(w.defaultSecrets, FILE_TEXT)
    expect(await link(w), w.all()).toBe(0)
    expect(bearer(w)).toEqual(['Bearer env-token-OTHER-1111'])
    expect(w.wrangler[0]!.env.CLOUDFLARE_API_TOKEN).toBe('env-token-OTHER-1111')
    expect(readFileSync(w.defaultSecrets, 'utf8')).toBe(FILE_TEXT)
  })

  it('prints the Worker’s secret names, and calls nothing that touches a secret', async () => {
    const w = world()
    expect(await link(w), w.all()).toBe(0)
    expect(w.out.join('\n')).toContain('secrets on the Worker: AUTH_SECRET, CREDENTIALS_KEY')
    expect(w.wrangler.some((c) => c.args.includes('secret') || c.args[0] === 'deploy')).toBe(false)
  })
})

describe('the question and the writes (D1)', () => {
  it('asks proceed? once, before anything is written', async () => {
    const w = world({}, { terminal: true, answers: ['y'] })
    const ask = w.deps.question.ask.bind(w.deps.question)
    const atQuestion: boolean[] = []
    w.deps.question.ask = (prompt) => {
      atQuestion.push(existsSync(w.defaultSettings) || existsSync(w.defaultSecrets))
      return ask(prompt)
    }
    expect(await link(w), w.all()).toBe(0)
    expect(w.asked.map((a) => a.prompt)).toEqual([PROCEED_PROMPT])
    expect(atQuestion).toEqual([false])
    expect(existsSync(w.defaultSettings)).toBe(true)
  })
  it('declined: exit 0 and nothing written', async () => {
    const w = world({}, { terminal: true, answers: ['n'] })
    expect(await link(w), w.all()).toBe(0)
    expect(w.asked).toHaveLength(1)
    expect(snapshot(w.config, w.folder)).toEqual({})
    expect(w.out.join('\n')).toContain('aborted: nothing was changed')
    expect(w.out.join('\n')).not.toContain('next:')
  })
  it.each([
    ['--yes', ['--yes'], true],
    ['-y', ['-y'], true],
    ['no terminal', [], false],
  ])('%s skips the question', async (_n, extra, terminal) => {
    const w = world({}, { terminal, answers: [] })
    expect(await link(w, ['--worker', 'vb-demo', ...extra]), w.all()).toBe(0)
    expect(w.asked).toEqual([])
    expect(existsSync(w.defaultSettings)).toBe(true)
  })
  it('--dry-run never asks, prints the summary and both files it would write, and writes nothing', async () => {
    const w = world({}, { terminal: true, answers: [] })
    expect(await link(w, ['--worker', 'vb-demo', '--dry-run']), w.all()).toBe(0)
    expect(w.asked).toEqual([])
    expect(snapshot(w.config)).toEqual({})
    const out = w.out.join('\n')
    expect(out).toContain(`will write ${w.defaultSettings}`)
    expect(out).toContain(`will write ${w.defaultSecrets} (mode 600)`)
    expect(out).toContain('host: api.demo.invalid')
    expect(out).toContain('dry run: nothing was written')
  })
  it('the secrets write fails: exit 3 naming it, and no settings file', async () => {
    const w = world()
    const blocker = join(mkTmp(), 'a-file')
    writeFileSync(blocker, '')
    const p = join(blocker, 'x.env')
    expect(await link(w, ['--worker', 'vb-demo', '--secrets-file', p]), w.all()).toBe(3)
    expect(w.err.join('\n')).toContain(`could not write ${p}`)
    expect(existsSync(w.defaultSettings)).toBe(false)
  })
  it('the settings write fails after the secrets file: exit 3 naming it', async () => {
    const w = world()
    // vibase.json is written into the current folder: a folder that is not one makes the write fail.
    const blocker = join(mkTmp(), 'a-file')
    writeFileSync(blocker, '')
    const broken = { ...w, deps: { ...w.deps, cwd: join(blocker, 'folder') } } as LinkWorld
    expect(await link(broken), w.all()).toBe(3)
    expect(w.err.join('\n')).toContain(`could not write ${join(blocker, 'folder', 'vibase.json')}`)
    expect(w.out.join('\n')).toContain(`wrote ${w.defaultSecrets}`)
  })
  it.each([
    ['settings', (w: LinkWorld) => w.defaultSettings],
    ['secrets', (w: LinkWorld) => w.defaultSecrets],
  ])('a %s file that appears while the question waits is not overwritten: exit 3 naming it', async (_n, path) => {
    const w = world({}, { terminal: true, answers: ['y'] })
    const ask = w.deps.question.ask.bind(w.deps.question)
    w.deps.question.ask = (prompt) => {
      put(path(w), 'someone else’s file')
      return ask(prompt)
    }
    expect(await link(w), w.all()).toBe(3)
    expect(w.err.join('\n')).toContain(`could not write ${path(w)}`)
    expect(w.err.join('\n')).not.toMatch(/\binit\b/)
    if (_n === 'secrets') expect(w.err.join('\n')).toContain('(link never overwrites a file)')
    expect(readFileSync(path(w), 'utf8')).toBe('someone else’s file')
    expect(readdirSync(w.instances).filter((n) => n.endsWith('.tmp'))).toEqual([])
  })
})

describe('the output (D5, D11)', () => {
  it('names everything it found, in D11’s order, then the files and the next steps', async () => {
    const w = world({ healthOver: { commit: 'feedface' } })
    expect(await link(w), w.all()).toBe(0)
    const out = w.out.join('\n')
    const order = [
      'worker: vb-demo',
      'host: api.demo.invalid',
      `database: recorded-crm (${UUID})`,
      `control database: recorded-control (${CONTROL_UUID})`,
      'bucket: recorded-bodies',
      'workflow: recorded-sync',
      'jobs workflow: vb-jobs-demo',
      'env: demo (from the deployment marker)',
      'auth_provider: better-auth',
      'vars: AUTH_PROVIDER, PUBLIC_BASE_URL',
      'secrets on the Worker: AUTH_SECRET, CREDENTIALS_KEY',
      'live: version 0.1.0, commit feedface; package: vibase-server/0.1.0 (abc1234)',
      'migrations: current (2 applied, 2 expected)',
      'schema: none',
      'repo_notice: recorded; the first upgrade or redeploy that passes prints a one-time note about a connected Git repository',
      `will write ${w.defaultSettings}`,
      `will write ${w.defaultSecrets}`,
      `wrote ${w.defaultSecrets} (mode 600)`,
      `wrote ${w.defaultSettings}`,
      'next:',
      '  vibase-server status',
      '  vibase-server upgrade',
    ]
    // migrations come from the captured health body of a real Worker: its counts are its own.
    const m = HEALTH.migrations as { status: string; applied: number; expected: number }
    order[12] = `migrations: ${m.status} (${m.applied} applied, ${m.expected} expected)`
    let at = -1
    for (const line of order) {
      const i = out.indexOf(line, at + 1)
      expect(i, line).toBeGreaterThan(at)
      at = i
    }
    expect(out).toContain('redeploy')
    expect(out).not.toMatch(/disconnect/i)
    expect(out).not.toContain('https://api.demo.invalid\n  PUBLIC')
  })
  it('the next steps carry the secrets path when it is not the default', async () => {
    const w = world()
    const dir = mkTmp()
    const argv = ['--worker', 'vb-demo', '--secrets-file', join(dir, 's.env')]
    expect(await link(w, argv), w.all()).toBe(0)
    expect(w.out.join('\n')).toContain(`vibase-server status --secrets-file ${join(dir, 's.env')}`)
  })
  it('a live Worker newer than the package is written, with the note', async () => {
    const w = world({ healthOver: { version: '9.9.9' } })
    expect(await link(w), w.all()).toBe(0)
    expect(w.out.join('\n')).toMatch(/note: .*`upgrade` will refuse until the package is at least 9\.9\.9/)
    expect(existsSync(w.defaultSettings)).toBe(true)
  })
  it.each(['0.0.9', '0.1.0', 'dev'])('a live version %s has no such note', async (version) => {
    const w = world({ healthOver: { version } })
    expect(await link(w), w.all()).toBe(0)
    expect(w.out.join('\n')).not.toMatch(/will refuse/)
  })
  it('the same crons in another order: no cron note', async () => {
    const w = world({ crons: [...BASE_CRONS].reverse() })
    expect(await link(w), w.all()).toBe(0)
    expect(w.out.join('\n')).not.toMatch(/cron/i)
  })
  it.each([
    ['another cron', ['0 * * * *', '* * * * *']],
    ['a missing cron', ['* * * * *']],
    ['an extra cron', [...BASE_CRONS, '0 0 * * *']],
    ['none', []],
  ])('a different cron set (%s) prints both as a note, and no cron is recorded', async (_n, crons) => {
    const w = world({ crons })
    expect(await link(w), w.all()).toBe(0)
    const note = w.out.find((l) => /^note: .*cron/.test(l))!
    expect(note).toContain(`live ${crons.length === 0 ? 'none' : crons.join(', ')}`)
    expect(note).toContain(`this package ${BASE_CRONS.join(', ')}`)
    expect(written(w)).not.toHaveProperty('crons')
  })
})
