// [[OPS241]] cycle 1: the Deploy button's installer, its front half and dormant. The reads (the clone's config, the account's subdomain, the databases, the live Worker), every refusal before a write, the
// install-only guard and the in-memory record. Every case runs against the setup kit's fake wrangler and fake Cloudflare API and a real local pair of D1s; the command is not registered in `main.ts`.
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { openWorkerPair, type WorkerPair } from '../../src/test/kit.js'
import { bootstrapD1 } from '../../src/bootstrap-d1.js'
import { openControlDb } from '@vibase/storage-d1'
import { runInstance, INSTANCE_HELP } from './main.js'
import { type ButtonArgs, planLines, preflight, runButtonInstall, parseButtonArgs } from './button-install.js'
import { ALL_MIGRATIONS, isWrite, setupWorld, type SetupWorld, type Sim } from './setup-kit.js'
import { runSetup } from './setup.js'
import { ACCOUNT, cleanup, CONTROL_UUID, mkTmp, TOKEN, UUID } from './test-kit.js'
import { InstanceRefusal } from './types.js'

let pair: WorkerPair
beforeAll(async () => {
  pair = await openWorkerPair()
}, 60_000)
afterAll(async () => {
  await pair.dispose()
})
afterEach(async () => {
  cleanup()
  await pair.reset()
})

const WORKER = 'acme-crm'
const DB_NAME = 'acme-crm-db'
const CONTROL_NAME = 'acme-crm-control'
const BUCKET = 'acme-crm-bodies'
const HOST = `${WORKER}.team.workers.dev`
const PROGRAM = 'vibase-server button-install: '
const DECLARED = `${JSON.stringify({ version: 1, define: { projects__c: { label: 'Projects', fields: { code: { kind: 'text' } } } } })}\n`
const EXTENDED = `${JSON.stringify({ version: 1, define: {}, extend: { contacts: { fields: { tier__c: { kind: 'text' } } } } })}\n`
const OBJECT_DDL = 'create table "projects__c" ("id" text primary key)'
const FIELD_DDL = 'alter table "contacts" add column "tier__c" text'
const OWNER = { owners: 1, applied: [...ALL_MIGRATIONS] }

interface Entry {
  binding: string
  database_name?: string
  database_id?: string
  bucket_name?: string
}
interface CloneOpts {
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
function mkClone(o: CloneOpts = {}): { dir: string; config: string } {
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

interface WorldOpts {
  sim?: Partial<Sim>
  env?: Record<string, string | undefined>
  /** The kit's secrets file exists (a run of `setup` needs one to write into). */
  secrets?: boolean
  intercept?: (args: string[]) => { status: number; stdout: string; stderr: string } | undefined
  interceptFetch?: (url: string) => Response | undefined
}
/** The account of the button: the two databases and the bucket exist, never migrated, no Worker yet, subdomain `team`. */
function world(o: WorldOpts = {}): SetupWorld {
  return setupWorld({
    d1: pair,
    control: pair.control,
    settings: null,
    secretsMode: o.secrets ? 0o600 : null,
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
const release = (s: SetupWorld) =>
  JSON.parse(readFileSync(join(s.w.pkg.dir, 'release.json'), 'utf8')) as { version: string; commit: string }
/** The Worker as the installer's own build left it. */
const ownBuild = (s: SetupWorld, vars: Record<string, string>): Partial<Sim> => ({
  deployed: { version: release(s).version, commit: release(s).commit },
  deployedVars: vars,
})

/** Every file under the directories: path, mode and hash. */
function snapshot(...dirs: string[]): string[] {
  const out: string[] = []
  const walk = (d: string) => {
    if (!existsSync(d)) return
    for (const n of readdirSync(d).sort()) {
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
const isRead = (args: string[]): boolean => {
  if (args[0] !== 'd1') return false
  if (args[1] === 'list') return true
  const sql = args[args.indexOf('--command') + 1] ?? ''
  return args[1] === 'execute' && args.includes('--command') && /^select /i.test(sql)
}
/** What the world looked like before the run: the clone, the config and home directories, the generated-config directory. */
const watch = (s: SetupWorld, clone: { dir: string }) => () =>
  snapshot(clone.dir, s.w.config, s.w.deps.homedir, s.w.tmpRoot)
/** Exit 2's promise (D5): no wrangler write, no non-GET request, no file created or changed, and nothing was asked. */
function nothingWritten(s: SetupWorld, before: string[], after: string[]): void {
  for (const c of s.w.wrangler) {
    expect(isWrite(c.args), c.args.join(' ')).toBe(false)
    expect(isRead(c.args), c.args.join(' ')).toBe(true)
  }
  expect(s.w.fetchCalls.filter((c) => (c.init?.method ?? 'GET') !== 'GET')).toEqual([])
  expect(s.w.fetchUrls.filter((u) => u.startsWith(`https://${HOST}`))).toEqual([])
  expect(s.sim.subdomain.puts).toEqual([])
  expect(s.sim.bulk).toEqual([])
  expect(s.sim.opened).toEqual([])
  expect(s.w.asked).toEqual([])
  expect(after).toEqual(before)
}
const noSecrets = (s: SetupWorld) => {
  for (const v of [TOKEN, ACCOUNT]) expect(s.w.all()).not.toContain(v)
}
const argvOf = (config: string, dry: boolean) => ['--config', config, ...(dry ? ['--dry-run'] : [])]

interface Row {
  name: string
  clone?: CloneOpts
  world?: (s: () => SetupWorld) => WorldOpts
  needle: string | RegExp
  notNeedle?: RegExp
}
const OWN_VARS = async (): Promise<Record<string, string>> => {
  const s = world()
  return (await preflight({ config: mkClone().config, dryRun: true }, s.w.deps)).record.vars
}

/** Every refusal, in the order of its group: refused (exit 2) with the dry-run flag and without it, and nothing written. */
const ROWS: Row[] = [
  {
    name: 'no CLOUDFLARE_API_TOKEN',
    world: () => ({ env: { CLOUDFLARE_API_TOKEN: undefined } }),
    needle: 'CLOUDFLARE_API_TOKEN',
  },
  {
    name: 'no CLOUDFLARE_ACCOUNT_ID',
    world: () => ({ env: { CLOUDFLARE_ACCOUNT_ID: undefined } }),
    needle: 'CLOUDFLARE_ACCOUNT_ID',
  },
  { name: 'a config that does not exist', clone: { write: false }, needle: 'wrangler.jsonc' },
  { name: 'a config that does not parse', clone: { text: '{ "name": ' }, needle: 'wrangler.jsonc' },
  { name: 'no DB binding', clone: { db: null }, needle: 'did not provision DB' },
  { name: 'no CONTROL_DB binding', clone: { control: null }, needle: 'did not provision CONTROL_DB' },
  { name: 'no BODIES binding', clone: { bodies: null }, needle: 'did not provision BODIES' },
  {
    name: 'a DB with no id that does not exist by name',
    clone: { db: { binding: 'DB', database_name: 'nowhere-db' } },
    needle: 'did not provision DB',
  },
  {
    name: 'a CONTROL_DB with no id that does not exist by name',
    clone: { control: { binding: 'CONTROL_DB', database_name: 'nowhere-control' } },
    needle: 'did not provision CONTROL_DB',
  },
  { name: 'the Worker name vb', clone: { name: 'vb' }, needle: 'reserved' },
  { name: 'a Worker name that fails the shape', clone: { name: 'Acme_CRM' }, needle: '^[a-z0-9][a-z0-9-]*$' },
  { name: 'a Worker name that makes the workflow name too long', clone: { name: 'a'.repeat(55) }, needle: '63' },
  {
    name: 'an override name that is vb',
    world: () => ({ env: { WRANGLER_CI_OVERRIDE_NAME: 'vb' } }),
    needle: 'reserved',
  },
  { name: 'no config name and no override', clone: { name: null }, needle: 'name' },
  {
    name: 'no workers.dev subdomain',
    world: () => ({ sim: { subdomain: { subdomain: null, puts: [] } } }),
    needle: 'workers.dev subdomain',
  },
  {
    name: 'a subdomain read the token may not make (403)',
    world: () => ({ sim: { subdomain: { subdomain: 'team', puts: [], denied: true } } }),
    needle: 'HTTP 403',
  },
  {
    name: 'a custom object in the schema file',
    clone: { schema: DECLARED },
    needle: /not supported yet[\s\S]*empty or delete vibase\.schema\.json[\s\S]*push again/,
    notNeedle: /vibase-server (redeploy|setup|upgrade)/,
  },
  {
    name: 'an extension field in the schema file',
    clone: { schema: EXTENDED },
    needle: /not supported yet[\s\S]*empty or delete vibase\.schema\.json[\s\S]*push again/,
    notNeedle: /vibase-server (redeploy|setup|upgrade)/,
  },
  { name: 'a schema file that does not parse', clone: { schema: '{"version":' }, needle: 'vibase.schema.json' },
  { name: 'an owner', world: () => ({ sim: OWNER }), needle: 'an owner (1 live owner membership)' },
  {
    name: 'a custom object',
    world: () => ({ sim: { applied: [...ALL_MIGRATIONS], crmDdl: [OBJECT_DDL] } }),
    needle: 'custom objects: projects__c',
  },
  {
    name: 'a __c field on a built-in',
    world: () => ({ sim: { applied: [...ALL_MIGRATIONS], crmDdl: [FIELD_DDL] } }),
    needle: 'custom fields: contacts.tier__c',
  },
  {
    name: 'a Worker of another VERSION',
    world: (s) => ({ sim: { ...ownBuild(s(), {}), deployed: { version: '9.9.9', commit: 'abc1234' } } }),
    needle: '9.9.9',
  },
  {
    name: 'a Worker of another COMMIT',
    world: (s) => ({ sim: { ...ownBuild(s(), {}), deployed: { version: release(s()).version, commit: 'deadbee' } } }),
    needle: 'deadbee',
  },
  {
    name: 'a Worker whose AUTH_PROVIDER differs from D3',
    world: () => ({
      sim: { deployed: { version: '0.1.0', commit: 'abc1234' }, deployedVars: { AUTH_PROVIDER: 'none' } },
    }),
    needle: 'AUTH_PROVIDER',
  },
  {
    name: 'a Worker whose PUBLIC_BASE_URL differs from D3 (a change-host)',
    world: () => ({
      sim: {
        deployed: { version: '0.1.0', commit: 'abc1234' },
        deployedVars: { AUTH_PROVIDER: 'better-auth', PUBLIC_BASE_URL: 'https://api.elsewhere.example' },
      },
    }),
    needle: 'PUBLIC_BASE_URL',
  },
  {
    name: 'a Worker read refused with 401',
    world: () => ({ sim: { apiStatus: [{ match: '/settings', status: 401 }] } }),
    needle: /cannot check[\s\S]*HTTP 401[\s\S]*Workers Scripts/,
  },
  {
    name: 'a Worker read refused with 403',
    world: () => ({ sim: { apiStatus: [{ match: '/settings', status: 403 }] } }),
    needle: /cannot check[\s\S]*HTTP 403[\s\S]*Workers Scripts/,
  },
  {
    name: 'a database read that fails',
    world: () => ({
      intercept: (args) =>
        args[0] === 'd1' && args[1] === 'execute'
          ? { status: 1, stdout: '', stderr: 'Authentication error [code: 10000] (HTTP 403)' }
          : undefined,
    }),
    needle: /cannot check[\s\S]*DB: memberships[\s\S]*HTTP 401 or 403/,
  },
]

describe('1. every refusal before a write (matrix: with and without --dry-run)', () => {
  for (const dry of [true, false])
    describe(dry ? 'with --dry-run' : 'without it', () => {
      it.each(ROWS)('$name: exit 2, the program named, nothing written, no secret printed', async (row) => {
        // `world` of a row may need the package manifest, which only a world has: a first world answers for it.
        const first = world()
        const s = world(row.world?.(() => first) ?? {})
        const clone = mkClone(row.clone)
        const read = watch(s, clone)
        const before = read()
        const code = await runButtonInstall(argvOf(clone.config, dry), s.w.deps)
        expect(code, s.w.all()).toBe(2)
        expect(s.w.err.join('\n')).toMatch(new RegExp(`^${PROGRAM}`))
        expect(s.w.err.join('\n')).toMatch(row.needle)
        if (row.notNeedle) expect(s.w.err.join('\n')).not.toMatch(row.notNeedle)
        nothingWritten(s, before, read())
        noSecrets(s)
      })
    })

  describe('the order (a case with two faults names the earlier)', () => {
    const run = async (s: SetupWorld, clone: { config: string }) => {
      expect(await runButtonInstall(argvOf(clone.config, true), s.w.deps), s.w.all()).toBe(2)
      return s.w.err.join('\n')
    }
    it('a missing Cloudflare variable before an unreadable config', async () => {
      const s = world({ env: { CLOUDFLARE_API_TOKEN: undefined } })
      expect(await run(s, mkClone({ write: false }))).toContain('CLOUDFLARE_API_TOKEN')
    })
    it('an unreadable config before a missing binding', async () => {
      const s = world()
      expect(await run(s, mkClone({ text: '{ "name": ' }))).toContain('wrangler.jsonc')
    })
    it('a missing binding before the reserved name', async () => {
      const s = world()
      expect(await run(s, mkClone({ db: null, name: 'vb' }))).toContain('did not provision DB')
    })
    it('the reserved name before a non-empty schema file and a missing subdomain', async () => {
      const s = world({ sim: { subdomain: { subdomain: null, puts: [] } } })
      expect(await run(s, mkClone({ name: 'vb', schema: DECLARED }))).toContain('reserved')
    })
    it('the schema file before the network: with every call failing, it is still the refusal', async () => {
      const s = world({
        sim: { denyAll: true, ...OWNER },
        intercept: () => ({ status: 1, stdout: '', stderr: 'the network is down' }),
      })
      const text = await run(s, mkClone({ schema: DECLARED }))
      expect(text).toContain('not supported yet')
      expect(s.w.fetchUrls).toEqual([])
      expect(s.w.wrangler).toEqual([])
    })
    it('the subdomain before the guard: an owner behind a missing subdomain is not read', async () => {
      const s = world({ sim: { ...OWNER, subdomain: { subdomain: null, puts: [] } } })
      const text = await run(s, mkClone())
      expect(text).toContain('workers.dev subdomain')
      expect(text).not.toContain('owner')
      expect(s.w.wrangler.filter((c) => c.args.includes('--command'))).toEqual([])
    })
    it('the owner or custom schema (rule 1) before the live Worker (rule 2): the Worker is not read', async () => {
      const s = world({ sim: { ...OWNER, deployed: { version: '9.9.9', commit: 'deadbee' } } })
      const text = await run(s, mkClone())
      expect(text).toContain('an owner')
      expect(text).not.toContain('9.9.9')
      expect(s.w.fetchUrls.filter((u) => u.includes('/settings'))).toEqual([])
    })
  })
})

describe('2. the guard admits exactly the spec cases', () => {
  const dry = async (s: SetupWorld, clone = mkClone()) =>
    preflight({ config: clone.config, dryRun: true }, s.w.deps).then((p) => ({ p, clone }))

  it('a never-migrated database (no tables) and no Worker: a first install', async () => {
    const s = world()
    const { p } = await dry(s)
    expect(p.mode).toBe('first install')
  })
  it('a pending owner invitation is not an owner', async () => {
    const s = world({ sim: { applied: [...ALL_MIGRATIONS] } })
    await bootstrapD1(
      pair.d1,
      {
        organizationName: WORKER,
        authProvider: 'better-auth',
        authOrgId: WORKER,
        publicBaseUrl: `https://${HOST}`,
        ownerEmail: 'owner@example.com',
      },
      { control: openControlDb(pair.control) },
    )
    await s.sync()
    expect(s.sim.owners).toBe(0)
    expect(s.sim.ownerInvitations).toHaveLength(1)
    expect((await dry(s)).p.mode).toBe('first install')
  })
  it('a Worker with no VERSION var (no Vibase command deployed it) is a first install', async () => {
    const s = world({
      sim: { deployed: { version: '0.1.0', commit: 'abc1234' } },
      interceptFetch: (url) =>
        url.endsWith(`/workers/scripts/${WORKER}/settings`)
          ? new Response(
              JSON.stringify({
                success: true,
                errors: [],
                result: { bindings: [{ type: 'plain_text', name: 'X', text: 'y' }] },
              }),
              { status: 200 },
            )
          : undefined,
    })
    expect((await dry(s)).p.mode).toBe('first install')
  })
  it("the installer's own build (this package's version and commit, D3's vars) is a resume, also with an extra var D3 does not set", async () => {
    const vars = await OWN_VARS()
    const s = world()
    s.sim.deployed = { version: release(s).version, commit: release(s).commit }
    s.sim.deployedVars = { ...vars, CORS_ALLOWED_ORIGINS: '', EXTRA_FROM_THE_GENERATED_CONFIG: 'https://x.example' }
    expect((await dry(s)).p.mode).toBe('resume')
  })
  it('the same, when Cloudflare leaves a blank D3 var out of the Worker', async () => {
    const vars = await OWN_VARS()
    const blank = Object.entries(vars).filter(([, v]) => v === '')
    expect(blank.length).toBeGreaterThan(0)
    const s = world()
    s.sim.deployed = { version: release(s).version, commit: release(s).commit }
    s.sim.deployedVars = Object.fromEntries(Object.entries(vars).filter(([, v]) => v !== ''))
    expect((await dry(s)).p.mode).toBe('resume')
  })
  it.each([
    ['a first install', undefined],
    ['a resume', true],
  ])('the dry-run plan states which it found: %s', async (_n, resume) => {
    const vars = await OWN_VARS()
    const s = world()
    if (resume) Object.assign(s.sim, ownBuild(s, vars))
    const clone = mkClone()
    expect(await runButtonInstall(argvOf(clone.config, true), s.w.deps), s.w.all()).toBe(0)
    const out = s.w.out.join('\n')
    expect(out).toContain(resume ? 'resume' : 'first install')
    expect(out).not.toContain(resume ? 'first install' : 'resume')
    expect(out).toContain('dry run: nothing was written')
  })
  it('a resume skips the deploy in the plan; a first install deploys', async () => {
    const vars = await OWN_VARS()
    const first = world()
    const c1 = mkClone()
    await runButtonInstall(argvOf(c1.config, true), first.w.deps)
    expect(first.w.out.join('\n')).toMatch(/deploy/)
    expect(first.w.out.join('\n')).not.toMatch(/deploy.*skip/i)
    const again = world()
    Object.assign(again.sim, ownBuild(again, vars))
    await runButtonInstall(argvOf(mkClone().config, true), again.w.deps)
    expect(again.w.out.join('\n')).toMatch(/deploy.*skip/i)
  })
  it('the guard reads with the same calls whatever the dry-run flag says', async () => {
    const calls = async (dryRun: boolean) => {
      const s = world()
      await preflight({ config: mkClone().config, dryRun }, s.w.deps)
      return [s.w.wrangler.map((c) => c.args.filter((a) => a !== '-c' && !a.includes('ops231'))), s.w.fetchUrls]
    }
    expect(await calls(true)).toEqual(await calls(false))
  })
})

describe('the arguments (D1)', () => {
  it('--config defaults to ./wrangler.jsonc and --dry-run is off', () => {
    expect(parseButtonArgs([])).toEqual({ config: './wrangler.jsonc', dryRun: false })
  })
  it('--config and --dry-run', () => {
    expect(parseButtonArgs(['--config', '/x/w.jsonc', '--dry-run'])).toEqual({ config: '/x/w.jsonc', dryRun: true })
  })
  it('an unknown flag, a positional or --yes is refused (it never asks), naming the usage', () => {
    for (const bad of [['--yes'], ['--env', 'x'], ['extra']])
      expect(() => parseButtonArgs(bad), bad.join(' ')).toThrow(InstanceRefusal)
    expect(() => parseButtonArgs(['--yes'])).toThrow(/usage: vibase-server button-install/)
  })
})

describe("3. the record equals setup's (D2, D3)", () => {
  const D1_SETUP_ARGS = [
    '--env',
    WORKER,
    '--workers-dev',
    '--owner-email',
    'owner@example.com',
    '--worker-name',
    WORKER,
    '--d1-name',
    DB_NAME,
    '--control-d1-name',
    CONTROL_NAME,
    '--r2-name',
    BUCKET,
  ]
  it('for the same Worker, resources and host: setup --workers-dev --auth better-auth without Gmail writes what the installer holds, but for the owner', async () => {
    const setup = world({ secrets: true })
    const paths = ['--settings', setup.w.settingsPath, '--secrets-file', setup.w.secretsPath]
    expect(await runSetup([...D1_SETUP_ARGS, ...paths, '--yes'], setup.w.deps), setup.w.all()).toBe(0)
    const written = JSON.parse(setup.settings()!) as Record<string, unknown>
    expect(written.owner_email).toBe('owner@example.com')
    const { owner_email: _owner, ...setups } = written

    const installer = world()
    const { record } = await preflight({ config: mkClone().config, dryRun: true }, installer.w.deps)
    expect(record).toEqual(setups)
    expect(record.workflow.name).toBe(`vb-gmail-sync-${WORKER}`)
    expect(record).not.toHaveProperty('owner_email')
    expect(record).not.toHaveProperty('schema')
    expect(record).not.toHaveProperty('crons')
    expect(record.workers_dev).toBe(true)
    expect(record.api_host).toBe(HOST)
  })

  it("the Worker name is WRANGLER_CI_OVERRIDE_NAME over the clone's name, and the env, host and workflow follow it", async () => {
    const s = world({ env: { WRANGLER_CI_OVERRIDE_NAME: 'renamed-crm' } })
    const { record } = await preflight({ config: mkClone().config, dryRun: true }, s.w.deps)
    expect(record.worker).toBe('renamed-crm')
    expect(record.env).toBe('renamed-crm')
    expect(record.api_host).toBe('renamed-crm.team.workers.dev')
    expect(record.workflow.name).toBe('vb-gmail-sync-renamed-crm')
    expect(record.vars.PUBLIC_BASE_URL).toBe('https://renamed-crm.team.workers.dev')
  })
  it("with no override the clone's name is the Worker", async () => {
    const s = world()
    expect(
      (await preflight({ config: mkClone({ name: 'from-clone' }).config, dryRun: true }, s.w.deps)).record.worker,
    ).toBe('from-clone')
  })

  it("a database id is the clone's; with none it is the database of that name in the account", async () => {
    const s = world()
    const withIds = (await preflight({ config: mkClone().config, dryRun: true }, s.w.deps)).record
    expect(withIds.d1).toEqual({ name: DB_NAME, id: UUID })
    expect(s.w.wrangler.filter((c) => c.args[0] === 'd1' && c.args[1] === 'list')).toEqual([])

    const byName = world()
    const clone = mkClone({
      db: { binding: 'DB', database_name: DB_NAME },
      control: { binding: 'CONTROL_DB', database_name: CONTROL_NAME },
    })
    const record = (await preflight({ config: clone.config, dryRun: true }, byName.w.deps)).record
    expect(record.d1).toEqual({ name: DB_NAME, id: UUID })
    expect(record.control_d1).toEqual({ name: CONTROL_NAME, id: CONTROL_UUID })
    expect(byName.w.wrangler.filter((c) => c.args[0] === 'd1' && c.args[1] === 'list').length).toBeGreaterThan(0)
  })
  it('the id the clone carries is not looked up: a different one in the account does not change the record', async () => {
    const s = world({
      sim: {
        d1s: [
          { uuid: '00000000-0000-4000-8000-000000000009', name: DB_NAME },
          { uuid: CONTROL_UUID, name: CONTROL_NAME },
        ],
      },
    })
    expect((await preflight({ config: mkClone().config, dryRun: true }, s.w.deps)).record.d1.id).toBe(UUID)
  })
  it("the bucket is the clone's BODIES bucket_name", async () => {
    const s = world({ sim: { r2s: ['other-bodies'] } })
    const clone = mkClone({ bodies: { binding: 'BODIES', bucket_name: 'other-bodies' } })
    expect((await preflight({ config: clone.config, dryRun: true }, s.w.deps)).record.r2_bucket).toBe('other-bodies')
  })
})

describe('5. no secret, no file, still dormant', () => {
  it('a dry run and a refusal print no token and no account id, and leave the clone, home and temp directories as they were', async () => {
    for (const row of [{}, { sim: OWNER }]) {
      const s = world(row)
      const clone = mkClone()
      const read = watch(s, clone)
      const before = read()
      const code = await runButtonInstall(argvOf(clone.config, true), s.w.deps)
      expect(code, s.w.all()).toBe(Object.keys(row).length === 0 ? 0 : 2)
      noSecrets(s)
      expect(read()).toEqual(before)
      expect(readdirSync(s.w.tmpRoot)).toEqual([])
      expect(s.w.wrangler.every((c) => c.configPath === null || !existsSync(c.configPath))).toBe(true)
    }
  })
  it('with no --config the clone is ./wrangler.jsonc of the working directory, and a run in an empty directory with an empty home creates nothing', async () => {
    const empty = mkTmp('ops241-empty-')
    const s = world()
    const here = process.cwd()
    const home = snapshot(s.w.config, s.w.deps.homedir)
    process.chdir(empty)
    try {
      expect(await runButtonInstall([], s.w.deps), s.w.all()).toBe(2)
      expect(s.w.err.join('\n')).toMatch(/cannot read .*wrangler\.jsonc/)
      expect(await runButtonInstall(['--dry-run'], s.w.deps)).toBe(2)
    } finally {
      process.chdir(here)
    }
    expect(snapshot(empty)).toEqual([])
    expect(snapshot(s.w.config, s.w.deps.homedir)).toEqual(home)
    expect(readdirSync(s.w.tmpRoot)).toEqual([])
  })
  it('vibase-server button-install is still an unknown command (this test is meant to break: OPS783 registers it and deletes it)', async () => {
    const out: string[] = []
    const err: string[] = []
    const code = await runInstance(['button-install', '--dry-run'], {
      stdout: (t) => void out.push(t),
      stderr: (t) => void err.push(t),
      env: {},
    })
    expect(code).toBe(2)
    expect(err.join('')).toContain('unknown command "button-install"')
    expect(INSTANCE_HELP).not.toContain('button-install')
  })
})

describe('the plan printer', () => {
  it('names the host, the resources and the steps, with no value of a var', async () => {
    const s = world()
    const p = await preflight({ config: mkClone().config, dryRun: true } satisfies ButtonArgs, s.w.deps)
    const text = planLines(p, true).join('\n')
    expect(text).toContain(HOST)
    expect(text).toContain(DB_NAME)
    expect(text).toContain(CONTROL_NAME)
    expect(text).toContain(BUCKET)
    expect(text).toContain('AUTH_PROVIDER')
    expect(text).not.toContain('better-auth')
    for (const step of ['migrate', 'bootstrap', 'deploy', 'secrets', 'verify']) expect(text).toContain(step)
  })
})
