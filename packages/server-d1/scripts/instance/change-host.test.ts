// [[OPS723]] cycle 1: `vibase-server change-host` (D6, D8; planner P1 to P3). Everything runs against the instance kit's simulated Cloudflare account (fake wrangler and fetch) with a real settings and
// secrets file: no network, no account. The command opens no D1 (it never bootstraps), so no local database is needed.
import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runChangeHost } from './change-host.js'
import { COMMIT_LINE } from './settings.js'
import { ALL_MIGRATIONS, API_HOST, isWrite, setupWorld, type SetupWorld, type SetupWorldOptions } from './setup-kit.js'
import { EMPTY_SCHEMA_FILE } from './schema-file.js'
import { ext, extFile, healthOfModule, sha256, type HealthExt } from './schema-file-kit.js'
import { runInstance, INSTANCE_HELP } from './main.js'
import {
  CONTROL_ALL,
  CONTROL_UUID,
  SECRETS_TEXT,
  UUID,
  cleanup,
  controlSettings,
  noControlSettings,
} from './test-kit.js'

const OLD = API_HOST
const NEW = 'api2.demo.invalid'
const WD_HOST = 'vault-demo.team.workers.dev'
const OLD_BASE = `https://${OLD}`
const NEW_BASE = `https://${NEW}`
const BA = (base: string) => ({
  AUTH_PROVIDER: 'better-auth',
  PUBLIC_BASE_URL: base,
  CORS_ALLOWED_ORIGINS: 'https://app.demo.invalid',
})
const ARGS = ['--api-host', NEW]
const CONSEQUENCES = ['sign in again', 'vibase login', 'reconnect MCP']
const GOOGLE = 'AUTH_GOOGLE_CLIENT_ID=gid-1.apps.googleusercontent.com\nAUTH_GOOGLE_CLIENT_SECRET=gsecret-0123456789\n'
const SIGN_IN_URI = `${NEW_BASE}/auth/callback/google`
const GMAIL_URI = `${NEW_BASE}/oauth/callback/google`
const DNS_LINE = `It can take a few minutes for DNS to propagate before ${NEW_BASE} is reachable.`

afterEach(() => cleanup())

interface Options extends Omit<Partial<SetupWorldOptions>, 'settings'> {
  settings?: Record<string, unknown>
  /** The `/health.schema` of the instance before the deploy. */
  live?: HealthExt
  /** After the deploy `/health` shows this body over what the deploy made true. */
  afterDeploy?: Record<string, unknown>
}
const RECORD = (over: Record<string, unknown> = {}) => controlSettings({ vars: BA(OLD_BASE), ...over })
const pkgManifest = (s: SetupWorld) =>
  JSON.parse(readFileSync(`${s.w.pkg.dir}/release.json`, 'utf8')) as { version: string; commit: string }

/** A recorded instance, deployed at the package's build with current databases; `/health.schema` is `live` until a deploy, then what the deploy staged. */
function instance(o: Options = {}): SetupWorld {
  let s: SetupWorld
  const deployedSince = () => s.w.wrangler.filter((c) => c.args[0] === 'deploy').at(-1)
  s = setupWorld({
    d1: {} as never,
    secretsText: SECRETS_TEXT,
    ...o,
    settings: o.settings ?? RECORD(),
    interceptFetch: (url) => {
      const over = o.interceptFetch?.(url)
      if (over) return over
      if (!url.endsWith('/health') || s.sim.deployed === null) return undefined
      const deploy = s.sim.failDeploy || s.sim.deployNoop ? undefined : deployedSince()
      const schema = deploy ? healthOfModule(deploy.staged!.module) : (o.live ?? null)
      return new Response(
        JSON.stringify({
          status: 'ok',
          version: s.sim.deployed.version,
          commit: s.sim.deployed.commit,
          initialised: true,
          migrations: { status: 'current' },
          schema,
          ...(deploy ? o.afterDeploy : {}),
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    },
    sim: {
      d1s: [
        { uuid: UUID, name: 'vault-demo' },
        { uuid: CONTROL_UUID, name: 'ctl-recorded-name' },
      ],
      r2s: ['vault-demo-bodies'],
      applied: [...ALL_MIGRATIONS],
      controlApplied: [...CONTROL_ALL],
      apiSecrets: ['AUTH_SECRET', 'GOOGLE_CLIENT_SECRET', 'OAUTH_STATE_SECRET', 'CREDENTIALS_KEY'],
      ...o.sim,
    },
  })
  const m = pkgManifest(s)
  if (o.sim?.deployed === undefined) s.sim.deployed = { version: m.version, commit: m.commit }
  return s
}
const run = (s: SetupWorld, argv: string[] = ARGS) => runChangeHost(argv, s.w.deps)
const settings = (s: SetupWorld) => JSON.parse(s.settings()!) as Record<string, any>
const out = (s: SetupWorld) => s.w.out.join('\n')
const deploys = (s: SetupWorld) => s.w.wrangler.filter((c) => c.args[0] === 'deploy')
const deployConfig = (s: SetupWorld) => JSON.parse(deploys(s)[0]!.configText!) as Record<string, any>
const healthReads = (s: SetupWorld) => s.w.fetchUrls.filter((u) => u.endsWith('/health'))
const reset = (s: SetupWorld) => {
  s.w.out.length = 0
  s.w.err.length = 0
  s.w.wrangler.length = 0
  s.w.fetchUrls.length = 0
  s.w.fetchCalls.length = 0
}
/** Nothing changed: no wrangler write or `--file`, no Cloudflare write (every request is a GET), the settings file byte-identical, no question. */
function expectNothingWritten(s: SetupWorld, before: string | null): void {
  expect(s.writes()).toEqual([])
  expect(s.w.wrangler.filter((c) => isWrite(c.args) || c.args.includes('--file'))).toEqual([])
  expect(s.w.fetchCalls.filter((c) => (c.init?.method ?? 'GET') !== 'GET')).toEqual([])
  expect(s.sim.subdomain.puts).toEqual([])
  expect(s.settings()).toBe(before)
}

describe('1. the move, end to end', () => {
  it('custom to custom: the route replaced, host and PUBLIC_BASE_URL rewritten and nothing else, one deploy, verify on the new host', async () => {
    const record = RECORD({ crons: ['*/7 * * * *'], owner_email: 'owner@example.com' })
    const s = instance({ settings: record })
    expect(await run(s), s.w.all()).toBe(0)
    expect(settings(s)).toEqual({
      ...record,
      api_host: NEW,
      vars: { ...BA(OLD_BASE), PUBLIC_BASE_URL: NEW_BASE },
    })
    expect(deploys(s)).toHaveLength(1)
    const cfg = deployConfig(s)
    expect(cfg.routes).toEqual([{ pattern: NEW, custom_domain: true }])
    expect(cfg.workers_dev).toBe(false)
    expect(cfg.vars).toEqual({ ...BA(OLD_BASE), PUBLIC_BASE_URL: NEW_BASE })
    const m = pkgManifest(s)
    expect(deploys(s)[0]!.args).toContain(`VERSION:${m.version}`)
    expect(deploys(s)[0]!.args).toContain(`COMMIT:${m.commit}`)
    expect(s.writes()).toHaveLength(1)
    // P3: the first health read is the recorded host's (the instance is live there), the reads after the deploy are the new host's.
    expect(healthReads(s)[0]).toBe(`${OLD_BASE}/health`)
    expect(healthReads(s).slice(1).length).toBeGreaterThan(0)
    for (const u of healthReads(s).slice(1)) expect(u).toBe(`${NEW_BASE}/health`)
    // The zone check of the new host, and setup's verify step on it (the API checks and the issuer documents).
    expect(s.w.fetchUrls.some((u) => /\/zones\?name=/.test(u))).toBe(true)
    expect(s.w.fetchUrls.some((u) => u.includes('workers/domains'))).toBe(true)
    expect(s.w.fetchUrls).toContain(`${NEW_BASE}/.well-known/vibase`)
    expect(s.rows().find((r) => r.step === 'verify')!.status).toBe('ok')
    expect(out(s)).toMatch(new RegExp(`manual:[\\s\\S]*${OLD.replaceAll('.', '\\.')}[\\s\\S]*may still be attached`))
  })

  // [[CHN750]]: `change-host` puts no secret, so its verify does not start asking for the instance keys of an instance with no Gmail.
  it('a Worker without the instance keys and no Gmail moves and verifies, with no secret call', async () => {
    const s = instance({ sim: { apiSecrets: ['AUTH_SECRET'] } })
    expect(await run(s), s.w.all()).toBe(0)
    expect(s.rows().find((r) => r.step === 'verify')!.status).toBe('ok')
    expect(s.w.wrangler.filter((c) => c.args[0] === 'secret')).toEqual([])
  })

  it('the consequences print before the question, the DNS line after it, last', async () => {
    const s = instance({ terminal: true, answers: ['y'], secretsText: `${SECRETS_TEXT}${GOOGLE}` })
    expect(await run(s), s.w.all()).toBe(0)
    expect(s.w.asked).toHaveLength(1)
    const before = s.w.out.slice(0, s.w.asked[0]!.out).join('\n')
    expect(before).toContain(`host change: ${OLD} -> ${NEW}`)
    for (const n of CONSEQUENCES) expect(before, n).toContain(n)
    expect(before).toContain(SIGN_IN_URI)
    expect(s.w.asked[0]!.wrangler).toBeLessThan(s.w.wrangler.length)
    expect(before).not.toContain(DNS_LINE)
    // [[DX956]] D2: the record was rewritten, so the commit line is the last line, after the DNS line.
    expect(s.w.out.at(-2)).toBe(DNS_LINE)
    expect(s.w.out.at(-1)).toBe(COMMIT_LINE)
    expect(readdirSync(join(s.w.config, 'vibase', 'instances')).filter((n) => n.endsWith('.json'))).toEqual([])
  })

  it.each([
    ['the sign-in pair in the secrets file only', { secretsText: `${SECRETS_TEXT}${GOOGLE}` }, true, false],
    [
      'the sign-in pair on the Worker only (a linked machine)',
      { sim: { apiSecrets: ['AUTH_SECRET', 'AUTH_GOOGLE_CLIENT_ID', 'AUTH_GOOGLE_CLIENT_SECRET'] } },
      true,
      false,
    ],
    [
      'Gmail recorded, no sign-in pair',
      { settings: RECORD({ vars: { ...BA(OLD_BASE), GOOGLE_CLIENT_ID: 'gid.apps.googleusercontent.com' } }) },
      false,
      true,
    ],
    ['neither', {}, false, false],
  ] as [string, Options, boolean, boolean][])('redirect URIs: %s', async (_n, o, signIn, gmail) => {
    const s = instance(o)
    expect(await run(s, [...ARGS, '--dry-run']), s.w.all()).toBe(0)
    expect(out(s).includes(SIGN_IN_URI)).toBe(signIn)
    expect(out(s).includes(GMAIL_URI)).toBe(gmail)
  })

  it('--auth none with Gmail: PUBLIC_BASE_URL is rewritten; without it no PUBLIC_BASE_URL appears', async () => {
    const gm = {
      AUTH_PROVIDER: '',
      CORS_ALLOWED_ORIGINS: '',
      GOOGLE_CLIENT_ID: 'g.apps.googleusercontent.com',
      PUBLIC_BASE_URL: OLD_BASE,
    }
    const s = instance({ settings: RECORD({ vars: gm }) })
    expect(await run(s), s.w.all()).toBe(0)
    expect(settings(s).vars).toEqual({ ...gm, PUBLIC_BASE_URL: NEW_BASE })
    const bare = instance({ settings: RECORD({ vars: { AUTH_PROVIDER: '', CORS_ALLOWED_ORIGINS: '' } }) })
    expect(await run(bare), bare.w.all()).toBe(0)
    expect(settings(bare).vars).toEqual({ AUTH_PROVIDER: '', CORS_ALLOWED_ORIGINS: '' })
  })

  it('workers.dev to custom: workers_dev stays on, the route is added, and there is no old domain to detach', async () => {
    const s = instance({ settings: RECORD({ api_host: WD_HOST, workers_dev: true, vars: BA(`https://${WD_HOST}`) }) })
    expect(await run(s), s.w.all()).toBe(0)
    expect(settings(s)).toMatchObject({ api_host: NEW, workers_dev: true, vars: { PUBLIC_BASE_URL: NEW_BASE } })
    expect(deploys(s)).toHaveLength(1)
    expect(deployConfig(s).workers_dev).toBe(true)
    expect(deployConfig(s).routes).toEqual([{ pattern: NEW, custom_domain: true }])
    expect(healthReads(s)[0]).toBe(`https://${WD_HOST}/health`)
    expect(out(s)).not.toContain('may still be attached')
    // [[DX956]] D2: the record was rewritten, so the commit line is the last line, after the DNS line.
    expect(s.w.out.at(-2)).toBe(DNS_LINE)
    expect(s.w.out.at(-1)).toBe(COMMIT_LINE)
  })

  it.each([[[]], [['--dry-run']]])(
    'the recorded host is nothing to do (exit 0), reading nothing beyond the record %j',
    async (extra) => {
      const s = instance()
      const before = s.settings()
      expect(await run(s, ['--api-host', OLD, ...extra]), s.w.all()).toBe(0)
      expect(out(s)).toMatch(/plan: nothing to do/)
      expect(out(s)).toContain('vibase-server status')
      expect(s.w.fetchUrls).toEqual([])
      expect(s.w.wrangler).toEqual([])
      expect(s.settings()).toBe(before)
    },
  )

  it('--dry-run prints the consequences and the plan and writes nothing', async () => {
    const s = instance({ terminal: true })
    const before = s.settings()
    expect(await run(s, [...ARGS, '--dry-run']), s.w.all()).toBe(0)
    for (const n of CONSEQUENCES) expect(out(s), n).toContain(n)
    expect(out(s)).toContain('schema: live none -> run none')
    expect(out(s)).toContain('dry run: nothing was changed')
    expect(s.w.asked).toEqual([])
    expectNothingWritten(s, before)
  })

  it('[[DX1054]] 1054.4: the plan (dry run too) and the closing output say the automations Worker still calls the old host until the next redeploy or upgrade; nothing is uploaded to it', async () => {
    const line = `automations: the automations Worker is not uploaded by this command and still calls https://${OLD} (not ${NEW}) until the next vibase-server redeploy or upgrade`
    const dry = instance({ terminal: true })
    expect(await run(dry, [...ARGS, '--dry-run']), dry.w.all()).toBe(0)
    expect(dry.w.out).toContain(line)
    const s = instance({ terminal: true, answers: ['y'] })
    expect(await run(s), s.w.all()).toBe(0)
    // In the plan (before the question) and again after the move, before the DNS line.
    expect(s.w.out.filter((l) => l === line)).toHaveLength(2)
    expect(s.w.out.lastIndexOf(line)).toBeGreaterThan(s.w.out.indexOf('changed the host of demo to ' + NEW))
    expect(s.w.wrangler.filter((c) => c.args[0] === 'deploy' && c.args.includes('--name'))).toEqual([])
    expect(s.w.wrangler.some((c) => /vb-automations-/.test(c.args.join(' ')))).toBe(false)
  })

  it('[[DX1054]] 1054.11: a missing automations Worker is created, empty, once, before the instance deploy; the plan and the closing output say so', async () => {
    const dry = instance({ terminal: true, sim: { automations: null } })
    expect(await run(dry, [...ARGS, '--dry-run']), dry.w.all()).toBe(0)
    expect(out(dry)).toContain('vb-automations-demo does not exist: this command creates it')
    expect(dry.sim.automationUploads).toEqual([])
    expect(dry.writes()).toEqual([])
    const s = instance({ terminal: true, answers: ['y'], sim: { automations: null } })
    expect(await run(s), s.w.all()).toBe(0)
    expect(s.sim.automationUploads).toHaveLength(1)
    expect(s.sim.automationUploads[0]).toEqual(expect.arrayContaining(['--name', 'vb-automations-demo']))
    expect(s.sim.automationUploads[0]!.some((a) => a === `VIBASE_URL:https://${NEW}`)).toBe(true)
    const log = s.w.wrangler.map((c) => c.args).filter((a) => a[0] === 'deploy' && !a.includes('--dry-run'))
    expect(log.map((a) => (a.includes('--name') ? 'automations' : 'instance'))).toEqual(['automations', 'instance'])
    expect(out(s)).toContain('vb-automations-demo was created, empty, before the instance deploy')
  })

  it('[[DX1054]] 1054.11: a failed read (exit 2, at the plan) or upload (exit 3) of the automations Worker stops before the instance deploy and the record stays', async () => {
    for (const [code, sim] of [
      [2, { automations: 'unreadable' as const }],
      [3, { automations: null, failAutomationsDeploy: true }],
    ] as const) {
      const s = instance({ terminal: true, answers: ['y'], sim })
      const before = s.settings()
      expect(await run(s)).toBe(code)
      expect(
        s.w.wrangler.filter(
          (c) => c.args[0] === 'deploy' && !c.args.includes('--dry-run') && !c.args.includes('--name'),
        ),
      ).toEqual([])
      expect(s.settings()).toBe(before)
    }
  })

  it('answering no writes nothing (exit 0); --yes does not ask', async () => {
    const no = instance({ terminal: true, answers: ['n'] })
    const before = no.settings()
    expect(await run(no)).toBe(0)
    expectNothingWritten(no, before)
    const yes = instance({ terminal: true })
    expect(await run(yes, [...ARGS, '--yes']), yes.w.all()).toBe(0)
    expect(yes.w.asked).toEqual([])
    expect(deploys(yes)).toHaveLength(1)
  })

  it('--secrets-file names the secrets used; --env and --settings are refused (DX956 D11)', async () => {
    const s = instance({ sim: { ba: {} } })
    const other = `${s.w.secretsPath}.moved`
    writeFileSync(other, readFileSync(s.w.secretsPath, 'utf8'), { mode: 0o600 })
    rmSync(s.w.secretsPath)
    expect(await run(s, [...ARGS, '--secrets-file', other]), s.w.all()).toBe(0)
    expect(settings(s).api_host).toBe(NEW)
    for (const flag of [
      ['--env', 'demo'],
      ['--settings', s.w.settingsPath],
    ]) {
      const t = instance()
      const before = t.settings()
      expect(await run(t, [...ARGS, ...flag]), flag.join(' ')).toBe(2)
      expect(t.w.err.join('\n')).toContain(`Unknown option '${flag[0]}'`)
      expect(t.settings()).toBe(before)
      expect(t.w.wrangler).toEqual([])
    }
  })

  it('the command is registered: runInstance dispatches it and the help lists it', async () => {
    const s = instance()
    const lines: string[] = []
    const io = { stdout: (t: string) => void lines.push(t), stderr: (t: string) => void lines.push(t), env: {} }
    expect(await runInstance(['change-host'], io, s.w.pkg.dir, s.w.deps)).toBe(2)
    expect(s.w.err.join('\n')).toContain('--api-host')
    expect(INSTANCE_HELP).toContain('vibase-server change-host --api-host <host> [--dry-run] [--yes]')
  })
})

describe('2. refusals, nothing written', () => {
  const DIGEST = 'a'.repeat(64)
  const LIVE = { digest: DIGEST, objects: ['projects__c'] }
  const m = () => pkgManifest(instance())
  const deployedAs = (over: { version?: string; commit?: string }): Options => {
    const pkg = m()
    return { sim: { deployed: { version: pkg.version, commit: pkg.commit, ...over } } }
  }
  const NEXT_DEPLOY = ['vibase-server upgrade', 'redeploy']
  const NEXT_SCHEMA = ['vibase-server redeploy']
  const AGAIN = ['vibase-server change-host --api-host']

  /** name, world, argv, needles (the reason and the next command). */
  const CASES: [string, () => Options, string[], string[]][] = [
    // D6: the arguments and the record.
    [
      '--env (gone: the folder names the instance)',
      () => ({}),
      ['--env', 'demo', '--api-host', NEW],
      ["Unknown option '--env'"],
    ],
    ['no --api-host', () => ({}), [], ['--api-host', 'vibase-server change-host --api-host <host>']],
    ['a malformed host', () => ({}), ['--api-host', 'https://x.invalid/'], ['bare host', ...AGAIN]],
    ['a workers.dev target', () => ({}), ['--api-host', WD_HOST], ['workers.dev', ...AGAIN]],
    ['--workers-dev (no move back)', () => ({}), ['--workers-dev'], ['not offered', ...AGAIN]],
    [
      'a Clerk record',
      () => ({ settings: RECORD({ vars: { AUTH_PROVIDER: 'clerk' } }) }),
      ARGS,
      ['Clerk', 'vibase-server status'],
    ],
    [
      'a Clerk record given its recorded host',
      () => ({ settings: RECORD({ vars: { AUTH_PROVIDER: 'clerk' } }) }),
      ['--api-host', OLD],
      ['Clerk', 'vibase-server status'],
    ],
    [
      'an init-written settings file',
      () => ({ settings: { env: 'demo', stage: 'init', api_host: OLD, auth: 'better-auth' } }),
      ARGS,
      ['not set up yet', 'vibase-server setup'],
    ],
    [
      'a record with no control_d1',
      () => ({ settings: noControlSettings({ vars: BA(OLD_BASE) }) }),
      ARGS,
      ['control_d1 is missing', 'vibase-server setup'],
    ],
    ['a host on no zone of the account', () => ({ sim: { zones: [] } }), ARGS, ['no zone', ...AGAIN]],
    // D8: the build gate.
    ['a live Worker of another version', () => deployedAs({ version: '0.0.9' }), ARGS, ['0.0.9', ...NEXT_DEPLOY]],
    [
      'a live Worker of another commit',
      () => deployedAs({ commit: '9999999aaaa' }),
      ARGS,
      ['9999999aaaa', ...NEXT_DEPLOY],
    ],
    ['a live Worker newer than the package', () => deployedAs({ version: '99.0.0' }), ARGS, ['99.0.0', 'redeploy']],
    ['CRM migrations pending', () => ({ sim: { applied: ['0001_a.sql'] } }), ARGS, ['migrations', ...NEXT_DEPLOY]],
    [
      'control migrations pending',
      () => ({ sim: { controlApplied: ['0001_c.sql'] } }),
      ARGS,
      ['migrations', ...NEXT_DEPLOY],
    ],
    // D8: the schema gate.
    ['a live schema with no schema file in the folder', () => ({ live: LIVE }), ARGS, [DIGEST, ...NEXT_SCHEMA]],
    [
      'a folder file whose digest differs',
      () => ({ live: LIVE, folderSchema: ext.a() }),
      ARGS,
      [DIGEST, ...NEXT_SCHEMA],
    ],
    [
      'a folder file while the live Worker has none',
      () => ({ folderSchema: ext.a() }),
      ARGS,
      ['schema: live none', ...NEXT_SCHEMA],
    ],
    [
      'a live schema file the Worker could not load (its digest the folder file’s)',
      () => {
        const path = extFile('bad.json', ext.a())
        return {
          live: { digest: sha256(readFileSync(path)), error: 'schema_invalid' },
          folderSchema: readFileSync(path, 'utf8'),
        }
      },
      ARGS,
      ['schema_invalid', ...NEXT_SCHEMA],
    ],
    [
      'a schema file in the folder that cannot be read',
      () => ({ live: LIVE, folderSchema: '{nope' }),
      ARGS,
      ['vibase.schema.json', ...NEXT_SCHEMA],
    ],
  ]

  describe.each(CASES)('%s', (_n, options, argv, needles) => {
    it.each([
      ['a real run', []],
      ['--dry-run', ['--dry-run']],
    ])('%s: exit 2, nothing written', async (_m, extra) => {
      const s = instance(options())
      const before = s.settings()
      expect(await run(s, [...argv, ...extra]), s.w.all()).toBe(2)
      for (const needle of needles) expect(s.w.err.join('\n'), needle).toContain(needle)
      expect(s.w.asked).toEqual([])
      expectNothingWritten(s, before)
    })
  })

  it('no vibase.json in the folder or above: exit 2, naming the lookup', async () => {
    const s = instance()
    rmSync(s.w.settingsPath)
    expect(await run(s, ARGS)).toBe(2)
    expect(s.w.err.join('\n')).toContain('no vibase.json in this folder or above')
    expect(s.w.wrangler).toEqual([])
  })
  it('an unknown flag is refused with the usage', async () => {
    const s = instance()
    expect(await run(s, [...ARGS, '--schema', 'x.json'])).toBe(2)
    expect(s.w.err.join('\n')).toContain('usage: vibase-server change-host')
  })
})

describe("3. the schema rule is upgrade's, not setup's (D8)", () => {
  const recorded = (content: unknown = ext.a()) => {
    const path = extFile('a.json', content)
    const bytes = readFileSync(path, 'utf8')
    return { path, bytes, live: healthOfModule(bytes) }
  }
  /** No schema statement goes to D1: every `d1 execute` is a `--command` read. */
  const expectOnlyReads = (s: SetupWorld) => {
    const executes = s.w.wrangler.filter((c) => c.args[0] === 'd1' && c.args[1] === 'execute')
    expect(executes.length).toBeGreaterThan(0)
    for (const c of executes) {
      expect(c.args).not.toContain('--file')
      expect(c.args[c.args.indexOf('--command') + 1]).toMatch(/^select /i)
    }
    expect(s.w.wrangler.filter((c) => c.args.includes('apply'))).toEqual([])
  }

  it('a matching folder file goes with the deploy, and /health must show its digest', async () => {
    const r = recorded()
    const s = instance({ live: r.live, folderSchema: r.bytes })
    expect(await run(s), s.w.all()).toBe(0)
    expect(deploys(s)[0]!.staged!.module).toBe(r.bytes)
    expect(settings(s)).not.toHaveProperty('schema')
    expect(out(s)).toContain(`schema: live ${sha256(r.bytes)}`)
    expectOnlyReads(s)
  })

  it('none live and none recorded: the empty file goes', async () => {
    const s = instance()
    expect(await run(s), s.w.all()).toBe(0)
    expect(deploys(s)[0]!.staged!.module).toBe(EMPTY_SCHEMA_FILE)
    expectOnlyReads(s)
  })

  it.each([
    ['another version', { version: '0.0.9' }],
    ['another commit', { commit: '9999999aaaa' }],
    ['another schema digest', { schema: { digest: 'b'.repeat(64), objects: ['projects__c'] } }],
    ['no schema', { schema: null }],
    ['migrations behind', { migrations: { status: 'behind' } }],
  ])('a post-deploy /health with %s is exit 3, naming verify and status', async (_n, afterDeploy) => {
    const r = recorded()
    const s = instance({ live: r.live, folderSchema: r.bytes, afterDeploy })
    expect(await run(s), s.w.all()).toBe(3)
    const err = s.w.err.join('\n')
    expect(err).toContain('verify failed')
    expect(err).toContain(`${NEW_BASE}/health`)
    expect(err).toContain('vibase-server status')
    expect(s.rows().map((x) => x.step)).not.toContain('verify')
    expect(settings(s).api_host).toBe(NEW)
  })
})

describe('4. partial states (P1)', () => {
  it('a failed deploy is exit 3 with the record unchanged, and the same command then moves', async () => {
    const s = instance({ sim: { failDeploy: true } })
    const before = s.settings()
    expect(await run(s), s.w.all()).toBe(3)
    expect(s.settings()).toBe(before)
    expect(s.w.err.join('\n')).toContain('deploy failed')
    expect(s.w.err.join('\n')).toContain(`vibase-server change-host --api-host ${NEW}`)
    expect(s.w.err.join('\n')).not.toContain('e2e-token-SECRET')
    reset(s)
    s.sim.failDeploy = false
    expect(await run(s), s.w.all()).toBe(0)
    expect(settings(s).api_host).toBe(NEW)
    expect(deploys(s)).toHaveLength(1)
  })

  it("setup's verify failing after a good deploy is exit 3 naming the check, the record on the new host; a re-run is nothing to do", async () => {
    const s = instance({ sim: { domains: ['elsewhere.demo.invalid'] } })
    expect(await run(s), s.w.all()).toBe(3)
    expect(settings(s).api_host).toBe(NEW)
    const err = s.w.err.join('\n')
    expect(err).toContain(`custom domain ${NEW} is not attached`)
    expect(err).toContain('vibase-server status')
    // [[DX956]] D2: the record was rewritten, so the commit line is the last line, after the DNS line.
    expect(s.w.out.at(-2)).toBe(DNS_LINE)
    expect(s.w.out.at(-1)).toBe(COMMIT_LINE)
    expect(out(s)).toContain('may still be attached')
    reset(s)
    expect(await run(s), s.w.all()).toBe(0)
    expect(out(s)).toMatch(/plan: nothing to do/)
    expect(deploys(s)).toEqual([])
  })

  it('a record that cannot be written after the deploy is exit 3 naming the record step', async () => {
    const s = instance({
      intercept: (args) => {
        if (args[0] !== 'deploy') return undefined
        writeFileSync(s.w.settingsPath, 'not json')
        return { status: 0, stdout: 'deployed', stderr: '' }
      },
    })
    expect(await run(s), s.w.all()).toBe(3)
    expect(s.w.err.join('\n')).toContain('record failed')
  })
})

describe('5. the notice and the owner are untouched', () => {
  it('a record with repo_notice: nothing about a Git repository is printed and the key stays', async () => {
    const s = instance({ settings: RECORD({ repo_notice: true }) })
    expect(await run(s), s.w.all()).toBe(0)
    expect(s.w.all()).not.toContain('Git repository')
    expect(settings(s).repo_notice).toBe(true)
  })
  it('no owner read: no membership query among its reads, and no D1 is opened', async () => {
    const s = instance()
    expect(await run(s), s.w.all()).toBe(0)
    const reads = s.w.wrangler
      .filter((c) => c.args.includes('--command'))
      .map((c) => c.args[c.args.indexOf('--command') + 1]!)
    expect(reads.length).toBeGreaterThan(0)
    expect(reads.filter((sql) => /memberships|invitations/.test(sql))).toEqual([])
    expect(s.w.openD1Calls).toEqual([])
  })
})
