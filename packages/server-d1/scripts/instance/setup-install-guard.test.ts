// [[OPS745]] ([[OPS723]] D1 to D5, D9): `vibase-server setup` installs, and resumes an unfinished install. It refuses, before any write, an instance with an owner or a custom schema, and one it cannot check.
// Every case runs against the setup kit's fake wrangler and fake fetch and a real local D1; the schema reads are answered by a real SQLite.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { ISSUER, PK_TEST } from '../setup/test/clerk-world.js'
import { makeClerk } from '../setup/test/clerk-world.js'
import { openWorkerD1, type WorkerD1 } from '../../src/test/kit.js'
import { runChangeHost } from './change-host.js'
import { findInstalled } from './install-guard.js'
import { INSTANCE_HELP } from './main.js'
import { runOwnerReset } from './owner-reset.js'
import {
  ALL_MIGRATIONS,
  API_HOST,
  CLERK_ARGS,
  CLERK_SECRETS_TEXT,
  NONE_ARGS,
  setupWorld,
  type SetupWorld,
  type SetupWorldOptions,
  type Sim,
} from './setup-kit.js'
import { runSetup } from './setup-kit.js'
import { ext, putFolderSchema } from './schema-file-kit.js'
import { runStatus } from './status.js'
import { CONTROL_ALL, CONTROL_UUID, cleanup, controlSettings, noControlSettings, UUID } from './test-kit.js'
import { runRedeploy, runUpgrade } from './upgrade.js'

let d1: WorkerD1
beforeAll(async () => {
  d1 = await openWorkerD1()
}, 60_000)
afterAll(async () => {
  await d1.dispose()
})
afterEach(async () => {
  cleanup()
  await d1.reset()
})

const world = (o: Partial<SetupWorldOptions> = {}): SetupWorld =>
  setupWorld({ d1, terminal: true, answers: ['y', 'y', 'y', 'y'], ...o })
const run = (s: SetupWorld, argv: string[]) => runSetup(argv, s.w.deps)

const OBJECT_DDL = 'create table "projects__c" ("id" text primary key)'
const FIELD_DDL = 'alter table "contacts" add column "tier__c" text'
const APP_PAGE = `https://${API_HOST}/app/accounts`

type Provider = 'better-auth' | 'clerk' | 'none'
const VARS: Record<Provider, Record<string, string>> = {
  'better-auth': { AUTH_PROVIDER: 'better-auth', PUBLIC_BASE_URL: `https://${API_HOST}` },
  clerk: {
    AUTH_PROVIDER: 'clerk',
    CLERK_ISSUER: ISSUER,
    CLERK_PUBLISHABLE_KEY: PK_TEST,
    CLERK_AUTHORIZED_PARTIES: `https://${API_HOST},https://app.demo.invalid`,
    AUTH_CLI_CLIENT_ID: 'cli-client',
  },
  none: { AUTH_PROVIDER: '' },
}
const ARGS: Record<Provider, string[]> = {
  'better-auth': [],
  clerk: CLERK_ARGS,
  none: NONE_ARGS,
}

/** A migrated, deployed instance of `controlSettings`' names, with whatever the case adds. */
const migrated = (over: Partial<Sim> = {}): Partial<Sim> => ({
  d1s: [
    { uuid: UUID, name: 'vault-demo' },
    { uuid: CONTROL_UUID, name: 'ctl-recorded-name' },
  ],
  r2s: ['vault-demo-bodies'],
  applied: [...ALL_MIGRATIONS],
  controlApplied: [...CONTROL_ALL],
  deployed: { version: '0.1.0', commit: 'abc1234' },
  ...over,
})

interface Case {
  provider: Provider
  owners?: number
  ddl?: string[]
  /** [[DX956]] D4: the instance folder's `vibase.schema.json` declares custom objects. */
  schema?: true
}
const schemaPathOf = (s: SetupWorld): string => join(s.w.folder, 'vibase.schema.json')
const finishedWorld = (c: Case, o: Partial<SetupWorldOptions> = {}): SetupWorld => {
  const s = world({
    controlMarker: 'org-1',
    sim: migrated({
      owners: c.owners ?? 0,
      crmDdl: c.ddl ?? [],
      ...(c.provider === 'clerk' ? { clerk: makeClerk() } : {}),
    }),
    settings: controlSettings({ vars: VARS[c.provider] }),
    ...(c.provider === 'clerk' ? { secretsText: CLERK_SECRETS_TEXT } : {}),
    ...o,
  })
  if (c.schema) putFolderSchema(s.w.folder, ext.a())
  return s
}

const files = (s: SetupWorld) => ({ settings: s.settings(), secrets: readFileSync(s.w.secretsPath, 'utf8') })
const isRead = (args: string[]): boolean => {
  if (args[0] !== 'd1') return false
  if (args[1] === 'list') return true
  const sql = args[args.indexOf('--command') + 1] ?? ''
  return args[1] === 'execute' && args[2] === 'DB' && args.includes('--command') && /^select /i.test(sql)
}
/** P4: exit 2, and nothing but reads. */
function nothingWritten(s: SetupWorld, code: number, before: ReturnType<typeof files>): void {
  expect(code, s.w.all()).toBe(2)
  expect(s.w.err.join('\n')).toMatch(/^vibase-server setup: /)
  for (const c of s.w.wrangler) expect(isRead(c.args), c.args.join(' ')).toBe(true)
  expect(s.w.fetchCalls.filter((c) => (c.init?.method ?? 'GET') !== 'GET')).toEqual([])
  expect(s.w.fetchUrls.filter((u) => u.startsWith(`https://${API_HOST}`))).toEqual([])
  expect(files(s)).toEqual(before)
  expect(s.sim.subdomain.puts).toEqual([])
  expect(s.w.asked).toEqual([])
  expect(s.sim.opened).toEqual([])
  expect(s.sim.bulk).toEqual([])
  // The header and the step list come after the check: nothing is planned for a refused run.
  expect(s.w.out.filter((l) => l.startsWith('steps: '))).toEqual([])
}

describe('D1, D3: a finished instance is refused, and nothing is written', () => {
  const FINDINGS: [string, Case, RegExp][] = [
    ['an owner on better-auth (accepted invitation)', { provider: 'better-auth', owners: 1 }, /an owner \(1 /],
    ['an owner on clerk', { provider: 'clerk', owners: 1 }, /an owner \(1 /],
    ["an owner on --auth none (the operator's)", { provider: 'none', owners: 1 }, /an owner \(1 /],
    ['a custom object in D1', { provider: 'none', ddl: [OBJECT_DDL] }, /custom objects: projects__c/],
    ['a __c field in D1', { provider: 'none', ddl: [FIELD_DDL] }, /custom fields: contacts\.tier__c/],
    [
      'a schema file in the folder',
      { provider: 'none', schema: true },
      /schema file in the instance folder: .*vibase\.schema\.json/,
    ],
  ]
  const MODES: [string, string[]][] = [
    ['a real run', []],
    ['--dry-run', ['--dry-run']],
    ['--only verify', ['--only', 'verify']],
    ['--only migrate', ['--only', 'migrate']],
  ]
  for (const [finding, c, says] of FINDINGS)
    for (const [mode, flags] of MODES)
      it(`${finding}: ${mode}`, async () => {
        const s = finishedWorld(c)
        const before = files(s)
        const code = await run(s, [...ARGS[c.provider], ...flags])
        nothingWritten(s, code, before)
        expect(s.w.err.join('\n')).toMatch(says)
        expect(s.w.err.join('\n')).toContain('setup only installs')
      })

  it('an --auth none operator bootstrap writes the owner: the same command again is refused', async () => {
    const s = world({ sim: {} })
    const argv = [...NONE_ARGS, '--owner-email', 'o@example.com', '--operator-agent', 'op', '--key-env', 'DEMO_KEY']
    expect(await run(s, argv), s.w.all()).toBe(0)
    expect(s.sim.owners).toBe(1)
    const before = files(s)
    const calls = s.w.wrangler.length
    const puts = s.sim.subdomain.puts.length
    const [opened, bulk, asked] = [s.sim.opened.length, s.sim.bulk.length, s.w.asked.length]
    expect(await run(s, argv)).toBe(2)
    expect(s.w.err.join('\n')).toMatch(/an owner \(1 /)
    expect(s.w.wrangler.slice(calls).every((c) => isRead(c.args))).toBe(true)
    expect(files(s)).toEqual(before)
    expect([s.sim.opened.length, s.sim.bulk.length, s.w.asked.length]).toEqual([opened, bulk, asked])
    expect(s.sim.subdomain.puts).toHaveLength(puts)
  })

  it('D2: with no settings record the database config:resources would adopt by name is the one read, by its id', async () => {
    const s = world({
      settings: null,
      sim: { ...migrated({ owners: 1 }), d1s: [{ uuid: UUID, name: 'vb-crm-demo' }] },
    })
    const before = files(s)
    nothingWritten(s, await run(s, NONE_ARGS), before)
    expect(s.w.err.join('\n')).toMatch(/an owner/)
    const reads = s.w.wrangler.filter((c) => c.args[1] === 'execute')
    expect(reads.length).toBeGreaterThan(0)
    for (const c of reads) expect(JSON.parse(c.configText!).d1_databases[0].database_id).toBe(UUID)
  })

  it('D2: with a record the recorded database id is read, with no lookup by name', async () => {
    const s = finishedWorld({ provider: 'none', owners: 1 })
    await run(s, NONE_ARGS)
    expect(s.w.wrangler.filter((c) => c.args[1] === 'list')).toEqual([])
    for (const c of s.w.wrangler) expect(JSON.parse(c.configText!).d1_databases[0].database_id).toBe(UUID)
  })

  it('every finding is named in one refusal', async () => {
    const s = finishedWorld({ provider: 'none', owners: 2, ddl: [OBJECT_DDL, FIELD_DDL], schema: true })
    await run(s, NONE_ARGS)
    const err = s.w.err.join('\n')
    expect(err).toContain('an owner (2 live owner memberships)')
    expect(err).toContain('custom objects: projects__c')
    expect(err).toContain('custom fields: contacts.tier__c')
    expect(err).toContain(`a schema file in the instance folder: ${schemaPathOf(s)}`)
  })
})

describe('an unfinished install resumes (D1, D2, D5)', () => {
  /** The check passed: the question was asked and the steps ran. */
  const reachedSteps = (s: SetupWorld) => {
    expect(s.w.all()).not.toMatch(/setup only installs|cannot check/)
    expect(s.w.asked).toHaveLength(1)
    expect(s.rows()[0]).toMatchObject({ step: 'preflight' })
  }

  it('no CRM database in the account: a new install, and no database is read', async () => {
    const s = world({ sim: {} })
    expect(await run(s, NONE_ARGS), s.w.all()).toBe(0)
    reachedSteps(s)
    const beforeQuestion = s.w.wrangler.slice(0, s.w.asked[0]!.wrangler)
    expect(beforeQuestion.map((c) => c.args.slice(0, 2).join(' '))).toEqual(['d1 list'])
  })

  it('a database with no memberships table (never migrated)', async () => {
    const s = world({ sim: { d1s: [{ uuid: UUID, name: 'vb-crm-demo' }] } })
    expect(await run(s, NONE_ARGS), s.w.all()).toBe(0)
    reachedSteps(s)
    expect(s.sim.applied).toEqual(ALL_MIGRATIONS)
  })

  it('migrated, with no owner and no custom structure', async () => {
    const s = finishedWorld({ provider: 'none' }, { controlMarker: undefined, sim: migrated({ marker: null }) })
    expect(await run(s, NONE_ARGS), s.w.all()).toBe(0)
    reachedSteps(s)
  })

  it('better-auth with a pending owner invitation only', async () => {
    const s = finishedWorld(
      { provider: 'better-auth' },
      {
        sim: migrated({
          marker: { organization_id: 'org-1', auth_provider: 'better-auth', auth_org_id: 'demo', organizations: 1 },
          ownerInvitations: [{ email: 'owner@example.com', expires_at: '2099-01-01T00:00:00.000Z' }],
        }),
      },
    )
    expect(await run(s, ARGS['better-auth'])).not.toBe(2)
    reachedSteps(s)
    expect(s.rows().find((r) => r.step === 'bootstrap')!.detail).toMatch(/invitation pending for owner@example\.com/)
  })

  it('--auth none without an operator: the marker only, and the same command runs again', async () => {
    const s = world({ sim: {} })
    expect(await run(s, NONE_ARGS), s.w.all()).toBe(0)
    expect(s.sim.owners).toBe(0)
    expect(await run(s, NONE_ARGS), s.w.all()).toBe(0)
    expect(s.w.asked).toHaveLength(2)
    expect(s.rows().filter((r) => r.step === 'verify' && r.status === 'ok')).toHaveLength(2)
  })

  it('D5: a record with no control_d1 proceeds even with an owner, and setup adds it', async () => {
    const s = world({
      controlMarker: 'org-1',
      sim: migrated({
        d1s: [{ uuid: UUID, name: 'vault-demo' }],
        owners: 1,
        marker: { organization_id: 'org-1', auth_provider: 'none', auth_org_id: 'demo', organizations: 1 },
      }),
      settings: noControlSettings(),
    })
    expect(await run(s, NONE_ARGS), s.w.all()).toBe(0)
    reachedSteps(s)
    expect(JSON.parse(s.settings()!).control_d1).toBeDefined()
  })

  it('D5: a record with no control_d1 and a schema file in the folder is refused, and says how to get past the missing control_d1 first', async () => {
    const s = world({ sim: migrated({ owners: 1 }), settings: noControlSettings() })
    putFolderSchema(s.w.folder, ext.a())
    const before = files(s)
    nothingWritten(s, await run(s, NONE_ARGS), before)
    const err = s.w.err.join('\n')
    expect(err).toContain(`a schema file in the instance folder: ${schemaPathOf(s)}`)
    expect(err).not.toMatch(/an owner \(/)
    expect(err).toContain('records no control_d1')
    expect(err).toContain('empty its define, run setup again')
  })

  it('D5: the schema check applies to a record with no control_d1: custom structure in D1 refuses', async () => {
    const s = world({
      sim: migrated({ d1s: [{ uuid: UUID, name: 'vault-demo' }], crmDdl: [OBJECT_DDL] }),
      settings: noControlSettings(),
    })
    const before = files(s)
    nothingWritten(s, await run(s, NONE_ARGS), before)
    expect(s.w.err.join('\n')).toContain('custom objects: projects__c')
  })
})

describe('what cannot be checked is refused (D2)', () => {
  const D1_PERMISSION = 'Account / D1 / Edit'
  const apiError = (note: string) => ({
    status: 1,
    stdout: JSON.stringify({
      error: {
        text: 'A request to the Cloudflare API (/accounts/a/d1/database/b/query) failed.',
        notes: [{ text: note }],
      },
    }),
    stderr: '',
  })
  const isList = (a: string[]) => a[0] === 'd1' && a[1] === 'list'
  const isOwnerRead = (a: string[]) => a[1] === 'execute' && a.some((x) => /from memberships/.test(x))
  const isSchemaRead = (a: string[]) => a[1] === 'execute' && a.some((x) => /sqlite_master/.test(x))
  const FAILURES: [string, (a: string[]) => boolean, ReturnType<typeof apiError>, RegExp, RegExp][] = [
    [
      'the adopt-by-name lookup fails',
      isList,
      { status: 1, stdout: '', stderr: 'network down' },
      /wrangler d1 list/,
      /network down/,
    ],
    [
      'the adopt-by-name lookup is unparseable',
      isList,
      { status: 0, stdout: 'not json', stderr: '' },
      /wrangler d1 list/,
      /unreadable output/,
    ],
    ['the owner read exits non-zero', isOwnerRead, { status: 1, stdout: '', stderr: 'boom' }, /the owner read/, /boom/],
    [
      'the owner read exits non-zero over readable rows',
      isOwnerRead,
      { status: 1, stdout: JSON.stringify([{ results: [{ owners: 0 }] }]), stderr: 'boom' },
      /the owner read/,
      /exit 1/,
    ],
    [
      'the owner read is unparseable',
      isOwnerRead,
      { status: 0, stdout: 'not json', stderr: '' },
      /the owner read/,
      /unreadable output/,
    ],
    [
      'the owner read answers no count',
      isOwnerRead,
      { status: 0, stdout: JSON.stringify([{ results: [] }]), stderr: '' },
      /the owner read/,
      /no count/,
    ],
    ['the owner read is a 401', isOwnerRead, apiError('Authentication error [code: 10000]'), /the owner read/, /10000/],
    [
      'the owner read is a 403',
      isOwnerRead,
      apiError('The given account is not authorized to access this service [code: 7403]'),
      /the owner read/,
      /7403/,
    ],
    [
      'the schema read exits non-zero',
      isSchemaRead,
      { status: 1, stdout: '', stderr: 'boom' },
      /the custom schema read/,
      /boom/,
    ],
    [
      'the schema read is unparseable',
      isSchemaRead,
      { status: 0, stdout: '{}', stderr: '' },
      /the custom schema read/,
      /unexpected output shape/,
    ],
  ]
  for (const [name, hit, answer, names, detail] of FAILURES)
    it(name, async () => {
      // No settings record, so the lookup by name runs first; the database it finds is migrated and unowned.
      const s = world({
        settings: null,
        sim: { ...migrated(), d1s: [{ uuid: UUID, name: 'vb-crm-demo' }] },
        intercept: (args) => (hit(args) ? answer : undefined),
      })
      const before = files(s)
      nothingWritten(s, await run(s, NONE_ARGS), before)
      const err = s.w.err.join('\n')
      expect(err).toContain('cannot check')
      expect(err).toMatch(names)
      expect(err).toMatch(detail)
      expect(err).toContain(`HTTP 401 or 403`)
      expect(err).toContain(D1_PERMISSION)
    })

  it('no secret value reaches the cannot-check detail', async () => {
    const s = finishedWorld(
      { provider: 'none' },
      { intercept: (_a, env) => ({ status: 1, stdout: '', stderr: `env ${JSON.stringify(env)}` }) },
    )
    expect(await run(s, NONE_ARGS)).toBe(2)
    expect(s.w.all()).not.toContain(s.w.wrangler[0]!.env.CLOUDFLARE_API_TOKEN!)
    expect(s.w.err.join('\n')).toContain('***')
  })

  it('"no such table" of another table is a failed read, not an unmigrated database', async () => {
    const s = finishedWorld(
      { provider: 'none' },
      { intercept: (a) => (isOwnerRead(a) ? apiError('no such table: organizations') : undefined) },
    )
    expect(await run(s, NONE_ARGS)).toBe(2)
    expect(s.w.err.join('\n')).toContain('cannot check')
  })
})

describe('P1: the check is one function over a SQL reader and the settings record', () => {
  const reader =
    (owners: number, tables: { name: string; sql: string }[] = []) =>
    (sql: string): unknown[] => {
      if (/from memberships/.test(sql)) return [{ owners }]
      if (/type = 'table' and \(?name like/.test(sql)) return tables
      return []
    }
  it('no database to read: only the recorded schema path can be found', async () => {
    expect(await findInstalled(null, null)).toBeNull()
    expect(await findInstalled(null, { control_d1: { name: 'c', id: 'i' } })).toBeNull()
  })
  it('returns what it found, or null for an unfinished install', async () => {
    const record = { control_d1: { name: 'c', id: 'i' } }
    expect(await findInstalled(reader(0), record)).toBeNull()
    expect(await findInstalled(reader(1), record)).toEqual({ owners: 1, objects: [], fields: [] })
    expect(await findInstalled(reader(0, [{ name: 'a__c', sql: 'CREATE TABLE a__c (id text)' }]), null)).toEqual({
      owners: 0,
      objects: ['a__c'],
      fields: [],
    })
  })
  it('a reader that throws a D1 "no such table: memberships" is an unmigrated database', async () => {
    const binding = (sql: string): unknown[] => {
      if (/from memberships/.test(sql)) throw new Error('D1_ERROR: no such table: memberships: SQLITE_ERROR')
      return []
    }
    expect(await findInstalled(binding, null)).toBeNull()
  })
})

describe('D4, P2, P3: the refusal names what to run, and only what accepts the instance', () => {
  const FINDINGS: [string, Omit<Case, 'provider'>][] = [
    ['an owner', { owners: 1 }],
    ['custom structure', { ddl: [OBJECT_DDL, FIELD_DDL] }],
    ['a schema file in the folder', { schema: true }],
  ]
  const lines = async (c: Case) => {
    const s = finishedWorld(c)
    expect(await run(s, ARGS[c.provider])).toBe(2)
    return { s, err: s.w.err.join('\n') }
  }
  for (const provider of ['better-auth', 'clerk', 'none'] as const)
    for (const [finding, c] of FINDINGS)
      it(`${provider}, ${finding}`, async () => {
        const { err } = await lines({ provider, ...c })
        // [[DX956]] D11: no command carries `--env`; the folder names the instance.
        // [[DX944]] 944.13: every command line is npx (D6 refuses a global copy); the attach line is the pinned init --worker.
        for (const l of err
          .split('\n')
          .filter((x) => /vibase-server|server-d1/.test(x) && /^\s+\S/.test(x) && !/^\s*(This|setup|Found)/.test(x)))
          if (/^\s+(npx|vibase-server)\b/.test(l))
            expect(l.trim(), l).toMatch(/^npx (vibase-server|@vibase\/server-d1@\S+ init --worker)/)
        expect(err).toContain('vibase-server status\n')
        expect(err).toContain('vibase-server upgrade\n')
        expect(err).toContain('vibase-server redeploy\n')
        expect(err).not.toContain('--env')
        expect(err.includes('vibase-server change-host --api-host <host>')).toBe(provider !== 'clerk')
        expect(err.includes(APP_PAGE)).toBe(provider !== 'none')
        expect(err.includes('Gmail is set at install only on --auth none')).toBe(provider === 'none')
        expect(err.includes('vibase-server owner-reset')).toBe(provider === 'better-auth')
        // With no owner, owner-reset needs the address to invite.
        expect(err.includes('owner-reset --email <address>')).toBe(provider === 'better-auth' && !c.owners)
        // A record is on this machine: nothing sends to the folder flow.
        expect(err).not.toContain('init --worker')
        expect(err).not.toContain('--change-host')
      })

  /** What each command refuses by the instance's provider or the record's kind. */
  const OWN_REFUSAL =
    /change-host does not move|owner-reset is for better-auth|recover the owner through Clerk|control_d1 is missing|was written by init|cannot read the settings file|no settings file/i
  const RUNNERS = {
    status: runStatus,
    upgrade: runUpgrade,
    redeploy: runRedeploy,
    'change-host': runChangeHost,
    'owner-reset': runOwnerReset,
  } as const
  for (const provider of ['better-auth', 'clerk', 'none'] as const)
    it(`${provider}: no named command refuses the record by its provider or kind (each is run)`, async () => {
      const { s, err } = await lines({ provider, owners: 1 })
      const named = [...err.matchAll(/vibase-server (status|upgrade|redeploy|change-host|owner-reset)\b([^\n]*)/g)]
      expect(named.map((m) => m[1])).toEqual(expect.arrayContaining(['status', 'upgrade', 'redeploy']))
      for (const m of named) {
        const command = m[1] as keyof typeof RUNNERS
        const argv = m[2]!
          .trim()
          .split(/\s+/)
          .map((a) => (a === '<host>' ? 'new.demo.invalid' : a === '<path>' ? '/no/such/schema.json' : a))
        const from = s.w.err.length
        await RUNNERS[command]([...argv, ...(command === 'status' ? [] : ['--dry-run'])], s.w.deps)
        expect(s.w.err.slice(from).join('\n'), `${command} ${argv.join(' ')}`).not.toMatch(OWN_REFUSAL)
      }
    })

  it("init's file is no record: it says to attach the instance in an empty folder with init --worker (DX944 D10)", async () => {
    const s = world({
      settings: { env: 'demo', stage: 'init', api_host: API_HOST, auth: 'none' },
      sim: { ...migrated({ owners: 1 }), d1s: [{ uuid: UUID, name: 'vb-crm-demo' }] },
    })
    const before = files(s)
    nothingWritten(s, await run(s, []), before)
    const err = s.w.err.join('\n')
    expect(err).toContain(`${s.w.settingsPath} was written by init for a new instance`)
    expect(err).toMatch(/in an empty folder/)
    expect(err).toMatch(/npx @vibase\/server-d1@\d[^ ]* init --worker vb-demo\n/)
    expect(err).not.toMatch(/vibase-server link|--env/)
  })

  it('--secrets-file is carried onto every command, quoted for a shell', async () => {
    const s = finishedWorld({ provider: 'better-auth', owners: 1 })
    expect(await run(s, ['--secrets-file', s.w.secretsPath])).toBe(2)
    const commands = s.w.err.join('\n').match(/vibase-server (status|upgrade|redeploy|change-host|owner-reset)[^\n]*/g)!
    expect(commands).toHaveLength(5)
    for (const c of commands) expect(c).toContain(`--secrets-file ${s.w.secretsPath}`)
  })
})

describe('boundaries', () => {
  it('P5: the check fetches nothing from the host, also when the host would answer by throwing', async () => {
    const s = finishedWorld(
      { provider: 'better-auth', owners: 1 },
      {
        interceptFetch: (url) => {
          if (url.startsWith(`https://${API_HOST}`)) throw new Error(`the check fetched ${url}`)
          return undefined
        },
      },
    )
    const before = files(s)
    nothingWritten(s, await run(s, ARGS['better-auth']), before)
    expect(s.w.err.join('\n')).toContain('setup only installs')
  })

  it('D3: a newer live version wins over the check on an owned instance, with no read of its database', async () => {
    const s = finishedWorld(
      { provider: 'none', owners: 1 },
      { sim: migrated({ owners: 1, deployed: { version: '9.9.9', commit: 'fffffff' } }) },
    )
    expect(await run(s, NONE_ARGS)).toBe(2)
    expect(s.w.err.join('\n')).toMatch(/the instance is newer/)
    expect(s.w.err.join('\n')).not.toContain('setup only installs')
    expect(s.w.wrangler).toEqual([])
  })

  it('D3: the --change-host refusal wins over the check on an owned instance', async () => {
    const s = finishedWorld({ provider: 'none', owners: 1 })
    expect(await run(s, [...NONE_ARGS, '--change-host'])).toBe(2)
    expect(s.w.err.join('\n')).toMatch(/moves no host/)
    expect(s.w.err.join('\n')).not.toContain('setup only installs')
    expect(s.w.wrangler).toEqual([])
  })

  it('D11: the help says setup installs or resumes, and refuses once there is an owner or a custom schema', () => {
    const entry = INSTANCE_HELP.split('vibase-server setup [')[1]!.split('vibase-server change-host --api-host')[0]!
    expect(entry.replace(/\s+/g, ' ')).toContain(
      'Installs, or resumes an unfinished install; refuses once there is an owner or a custom schema',
    )
  })
})
