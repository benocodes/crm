// OPS249 cycle 1 on `vibase-server setup`: the provider rule (D1), the Better Auth vars (D2), `AUTH_SECRET` (D3), the Google pair (D4), the bootstrap step (D6) and re-runs that never
// re-issue the owner link (D7). The same obligations for `setup:remote` are in setup/better-auth.test.ts. Everything runs against the instance kit's fake wrangler and fetch, a real
// secrets file and settings file on disk, and two real local D1s (CRM and control) behind the bootstrap step.
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { openControlDb, readControlMarker } from '@vibase/storage-d1'
import { seedMembership, seedPrincipal } from '@vibase/storage-d1/test/seed'
import { bootstrapD1 } from '../../src/bootstrap-d1.js'
import { openWorkerPair, type WorkerPair } from '../../src/test/kit.js'
import { makeClerk } from '../setup/test/clerk-world.js'
import { memoryControl } from '../setup/test/world.js'
import { INSTANCE_KEY_NAMES } from '../setup/instance-keys.js'
import {
  ALL_MIGRATIONS,
  API_HOST,
  CLERK_SECRETS_TEXT,
  readMarker,
  setupWorld,
  type SetupWorld,
  type SetupWorldOptions,
} from './setup-kit.js'
import { runSetup } from './setup.js'
import { CONTROL_ALL, CONTROL_UUID, SECRETS_TEXT, UUID, cleanup, controlSettings } from './test-kit.js'

const BASE = `https://${API_HOST}`
const OWNER = 'owner@example.com'
const ARGS = ['--env', 'demo', '--api-host', API_HOST, '--owner-email', OWNER]
const SECRET_43 = 'A'.repeat(20) + 'b'.repeat(20) + '-_9'

let pair: WorkerPair
beforeAll(async () => {
  pair = await openWorkerPair()
}, 60_000)
afterAll(async () => {
  await pair.dispose()
})
beforeEach(async () => {
  await pair.reset()
})
afterEach(() => cleanup())

/** Both instance keys, already on the fake Worker: this suite is about other secrets ([[CHN750]]'s matrix is `../setup/instance-keys.test.ts`). */
const world = (o: Partial<SetupWorldOptions> = {}): SetupWorld =>
  setupWorld({
    d1: pair,
    control: pair.control,
    ...o,
    sim: { ...o.sim, secrets: [...(o.sim?.secrets ?? []), ...INSTANCE_KEY_NAMES] },
  })
const run = (s: SetupWorld, argv: string[] = ARGS) => runSetup(argv, s.w.deps)
const rowsOf = async (d1: WorkerPair['d1'], q: string) =>
  ((await d1.prepare(q).all()).results ?? []) as Record<string, any>[]
const row = (s: SetupWorld, name: string) => s.rows().find((r) => r.step === name)!
const header = (s: SetupWorld) => /, auth (\S+),/.exec(s.w.out.find((l) => l.startsWith('setup: env')) ?? '')?.[1]
const file = (s: SetupWorld) => readFileSync(s.w.secretsPath, 'utf8')
const surface = (s: SetupWorld) =>
  [
    s.w.all(),
    s.settings() ?? '',
    ...s.w.wrangler.map((c) => c.args.join(' ')),
    ...s.w.wrangler.flatMap((c) => (c.configText ? [c.configText] : [])),
    ...s.w.fetchUrls,
  ].join('\n')
const bulks = (s: SetupWorld) =>
  s.w.wrangler
    .filter((c) => c.args.includes('secret') && c.args.includes('bulk'))
    .map((c) => JSON.parse(c.input!) as Record<string, string>)
const urlLines = (s: SetupWorld) => s.w.out.filter((l) => l.includes('/app/invite#token='))
const tokenOf = (s: SetupWorld) => /\/app\/invite#token=([A-Za-z0-9_-]+)/.exec(s.w.out.join('\n'))?.[1]
const before = (s: SetupWorld) => {
  s.w.out.length = 0
  s.w.err.length = 0
  s.w.wrangler.length = 0
}

const BA_VARS = { AUTH_PROVIDER: 'better-auth', PUBLIC_BASE_URL: BASE, CORS_ALLOWED_ORIGINS: '' }
/** An instance that is recorded, created, migrated, deployed and (when `marker`) bootstrapped: the state the secrets and re-run groups start from. */
const recorded = (vars: Record<string, string> = BA_VARS) => ({
  settings: controlSettings({ vars }),
  secretsText: SECRETS_TEXT,
  sim: {
    d1s: [
      { uuid: UUID, name: 'vault-demo' },
      { uuid: CONTROL_UUID, name: 'ctl-recorded-name' },
    ],
    r2s: ['vault-demo-bodies'],
    applied: [...ALL_MIGRATIONS],
    controlApplied: [...CONTROL_ALL],
    deployed: { version: 'v', commit: 'c' },
  },
})
const ONLY_SECRETS = [...ARGS, '--only', 'secrets']

describe('1. the provider rule (D1): matrix over a new instance and a recorded one', () => {
  const NEW: [string, string[], string][] = [
    ['no flag', [], 'better-auth'],
    ['--auth clerk', ['--auth', 'clerk'], 'clerk'],
    ['--auth none', ['--auth', 'none'], 'none'],
  ]
  it.each(NEW)('a new instance, %s: runs as %s', async (_n, flag, expected) => {
    const s = world({ secretsText: CLERK_SECRETS_TEXT, sim: { clerk: makeClerk() } })
    await run(s, [...ARGS, ...flag, '--dry-run'])
    expect(header(s), s.w.all()).toBe(expected)
  })

  const RECORDS: [string, Record<string, string>, string][] = [
    ['better-auth', BA_VARS, 'better-auth'],
    ['clerk', { AUTH_PROVIDER: 'clerk' }, 'clerk'],
    ['none (AUTH_PROVIDER empty)', { AUTH_PROVIDER: '' }, 'none'],
    ['none (no AUTH_PROVIDER at all)', { CORS_ALLOWED_ORIGINS: '' }, 'none'],
  ]
  const ALL = ['better-auth', 'clerk', 'none']
  describe.each(RECORDS)('recorded %s', (_n, vars, rec) => {
    const mk = () =>
      world({ ...recorded(vars), secretsText: CLERK_SECRETS_TEXT, sim: { ...recorded(vars).sim, clerk: makeClerk() } })
    it('no flag: the recorded provider', async () => {
      const s = mk()
      await run(s, [...ARGS, '--dry-run'])
      expect(header(s), s.w.all()).toBe(rec)
    })
    it('the same flag: accepted', async () => {
      const s = mk()
      await run(s, [...ARGS, '--auth', rec, '--dry-run'])
      expect(header(s), s.w.all()).toBe(rec)
    })
    it.each(ALL.filter((p) => p !== rec))(
      '--auth %s differs: refused (exit 2) before any wrangler or Cloudflare call, naming the record and OPS250',
      async (flag) => {
        const s = mk()
        expect(await run(s, [...ARGS, '--auth', flag, '--dry-run'])).toBe(2)
        expect(s.w.wrangler).toEqual([])
        expect(s.w.fetchUrls).toEqual([])
        const said = s.w.err.join('\n')
        expect(said).toContain(`--auth ${flag}`)
        expect(said).toContain(rec)
        expect(said).toContain('OPS250')
      },
    )
  })
})

describe('2. vars and refusals on better-auth (D2)', () => {
  it('the settings file holds AUTH_PROVIDER and PUBLIC_BASE_URL and no Clerk variable, and is itself the record of the next run', async () => {
    const s = world()
    expect(await run(s), s.w.all()).toBe(0)
    const written = JSON.parse(s.settings()!)
    expect(written.vars).toEqual({ AUTH_PROVIDER: 'better-auth', PUBLIC_BASE_URL: BASE, CORS_ALLOWED_ORIGINS: '' })
    expect(JSON.stringify(written)).not.toMatch(/CLERK|AUTH_CLI_CLIENT_ID|AUTH_ROLE_CLAIM/)
    // the generated wrangler config carries the same two vars
    const configs = s.w.wrangler.flatMap((c) => (c.configText ? [JSON.parse(c.configText) as Record<string, any>] : []))
    expect(configs.length).toBeGreaterThan(0)
    for (const c of configs)
      if (c.vars) expect(c.vars).toMatchObject({ AUTH_PROVIDER: 'better-auth', PUBLIC_BASE_URL: BASE })
    before(s)
    expect(await run(s)).toBe(0)
    expect(row(s, 'config:write').status).toBe('ok')
  })

  it.each([['--clerk-publishable-key', 'pk_test_x'], ['--clerk-production'], ['--no-dcr']])(
    '%s is refused with better-auth (exit 2), before any step',
    async (...flag) => {
      const s = world()
      expect(await run(s, [...ARGS, ...flag])).toBe(2)
      expect(s.w.err.join('\n')).toContain('--auth clerk')
      expect(s.w.wrangler).toEqual([])
      expect(s.w.fetchUrls).toEqual([])
    },
  )

  const gmail = (base?: string) =>
    `${SECRETS_TEXT}GOOGLE_CLIENT_ID=gid.apps.googleusercontent.com\nGOOGLE_CLIENT_SECRET=gsecret-0123456789\nOAUTH_STATE_SECRET=state-0123456789\nCREDENTIALS_KEY=${Buffer.alloc(32, 7).toString('base64')}\n${base ? `PUBLIC_BASE_URL=${base}\n` : ''}`
  it('a Gmail-group PUBLIC_BASE_URL that differs from the derived one is refused (exit 2) before any step', async () => {
    const s = world({ secretsText: gmail('https://other.example.com') })
    expect(await run(s)).toBe(2)
    expect(s.w.err.join('\n')).toMatch(/PUBLIC_BASE_URL/)
    expect(s.w.wrangler).toEqual([])
  })
  it('the same value as the derived one is accepted', async () => {
    const s = world({ secretsText: gmail(BASE) })
    expect(await run(s, [...ARGS, '--dry-run'])).toBe(0)
  })
})

describe('3. AUTH_SECRET (D3), four states', () => {
  it('(a) neither file nor Worker: generated (43 base64url characters), written to the secrets file BEFORE the put, put on stdin only', async () => {
    const s = world(recorded())
    expect(await run(s, ONLY_SECRETS), s.w.all()).toBe(0)
    const put = bulks(s)
    expect(put).toHaveLength(1)
    const value = put[0]!.AUTH_SECRET!
    expect(value).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(s.sim.bulkFile[0], 'the file must already hold the value when the put runs').toContain(
      `AUTH_SECRET=${value}`,
    )
    expect(file(s)).toContain(`AUTH_SECRET=${value}\n`)
    expect(statSync(s.w.secretsPath).mode & 0o777).toBe(0o600)
    expect(row(s, 'secrets').status).toBe('create')
    expect(surface(s)).not.toContain(value)
  })

  it('(a) a put that fails leaves the value in the file; the next run is state (b) and puts the same value', async () => {
    const s = world(recorded())
    s.sim.failBulk = true
    expect(await run(s, ONLY_SECRETS)).toBe(3)
    expect(row(s, 'secrets').status).toBe('fail')
    const stored = /^AUTH_SECRET=(\S+)$/m.exec(file(s))?.[1]
    expect(stored, 'the value must survive a failed put').toMatch(/^[A-Za-z0-9_-]{43}$/)
    s.sim.failBulk = false
    before(s)
    expect(await run(s, ONLY_SECRETS)).toBe(0)
    expect(bulks(s)).toEqual([{ AUTH_SECRET: stored }])
    expect(file(s).match(/^AUTH_SECRET=/gm)).toHaveLength(1)
    expect(surface(s)).not.toContain(stored!)
  })

  it("(b) file only: the file's value is put; nothing is generated or written", async () => {
    const s = world({ ...recorded(), secretsText: `${SECRETS_TEXT}AUTH_SECRET=${SECRET_43}\n` })
    const text = file(s)
    expect(await run(s, ONLY_SECRETS)).toBe(0)
    expect(bulks(s)).toEqual([{ AUTH_SECRET: SECRET_43 }])
    expect(file(s)).toBe(text)
    expect(surface(s)).not.toContain(SECRET_43)
  })

  it('GH442 item 4: present secrets are said to be kept, with --rotate-secrets named, in the dry run and the real run', async () => {
    for (const extra of [[], ['--dry-run']]) {
      const r = recorded()
      const s = world({
        ...r,
        secretsText: `${SECRETS_TEXT}AUTH_SECRET=${SECRET_43}\n`,
        sim: { ...r.sim, secrets: ['AUTH_SECRET'] },
      })
      expect(await run(s, [...ONLY_SECRETS, ...extra])).toBe(0)
      expect(s.w.out.join('\n')).toMatch(
        /kept as they are: a changed value in the secrets file is not applied without --rotate-secrets/,
      )
    }
  })

  it('GH442 item 4: something put while another is present: the kept one is named, with the flag', async () => {
    const r = recorded()
    const s = world({
      ...r,
      secretsText: `${SECRETS_TEXT}AUTH_SECRET=${SECRET_43}\nAUTH_GOOGLE_CLIENT_ID=gid-1.apps.googleusercontent.com\nAUTH_GOOGLE_CLIENT_SECRET=gsecret-0123456789\n`,
      sim: { ...r.sim, secrets: ['AUTH_GOOGLE_CLIENT_ID'] },
    })
    expect(await run(s, [...ONLY_SECRETS, '--dry-run'])).toBe(0)
    expect(s.w.out.join('\n')).toMatch(
      /AUTH_GOOGLE_CLIENT_ID is already on the Worker and kept as it is.*--rotate-secrets/,
    )
  })

  it('(c) both: no write and no put', async () => {
    const r = recorded()
    const s = world({
      ...r,
      secretsText: `${SECRETS_TEXT}AUTH_SECRET=${SECRET_43}\n`,
      sim: { ...r.sim, secrets: ['AUTH_SECRET'] },
    })
    const text = file(s)
    expect(await run(s, ONLY_SECRETS)).toBe(0)
    expect(row(s, 'secrets').status).toBe('ok')
    expect(bulks(s)).toEqual([])
    expect(file(s)).toBe(text)
  })

  it('--rotate-secrets never replaces AUTH_SECRET (present on both sides)', async () => {
    const r = recorded()
    const both = world({
      ...r,
      secretsText: `${SECRETS_TEXT}AUTH_SECRET=${SECRET_43}\n`,
      sim: { ...r.sim, secrets: ['AUTH_SECRET'] },
    })
    expect(await run(both, [...ONLY_SECRETS, '--rotate-secrets'])).toBe(0)
    expect(bulks(both)).toEqual([])
  })

  it('a dry run reports state (a) and writes and puts nothing', async () => {
    const s = world(recorded())
    const text = file(s)
    expect(await run(s, [...ONLY_SECRETS, '--dry-run'])).toBe(0)
    expect(row(s, 'secrets').status).toBe('create')
    expect(row(s, 'secrets').detail).toMatch(/AUTH_SECRET/)
    expect(file(s)).toBe(text)
    expect(bulks(s)).toEqual([])
  })

  it('a file value that the Worker would refuse (under 32 characters) is refused (exit 2) before any step', async () => {
    const s = world({ secretsText: `${SECRETS_TEXT}AUTH_SECRET=short\n` })
    expect(await run(s)).toBe(2)
    expect(s.w.err.join('\n')).toMatch(/AUTH_SECRET/)
    expect(s.w.wrangler).toEqual([])
  })
})

describe('OPS735 D9: the AUTH_SECRET states a-d, --rotate-secrets off and on', () => {
  const GOOGLE =
    'AUTH_GOOGLE_CLIENT_ID=gid-1.apps.googleusercontent.com\nAUTH_GOOGLE_CLIENT_SECRET=gsecret-0123456789\n'
  const GOOGLE_NAMES = ['AUTH_GOOGLE_CLIENT_ID', 'AUTH_GOOGLE_CLIENT_SECRET']
  const KEPT_C =
    'AUTH_SECRET are present and kept as they are: a changed value in the secrets file is not applied without --rotate-secrets (AUTH_SECRET is never replaced)'
  const keptLine = (s: SetupWorld) => `AUTH_SECRET is present on the Worker and kept (no copy in ${s.w.secretsPath})`
  const make = (inFile: boolean, onWorker: string[], extraText = '') => {
    const r = recorded()
    return world({
      ...r,
      secretsText: `${SECRETS_TEXT}${inFile ? `AUTH_SECRET=${SECRET_43}\n` : ''}${extraText}`,
      sim: { ...r.sim, secrets: onWorker },
    })
  }
  const noManualForSecrets = (s: SetupWorld) => {
    const at = s.w.out.indexOf('manual:')
    expect(at < 0 ? [] : s.w.out.slice(at + 1).filter((l) => /secrets:|AUTH_SECRET/.test(l))).toEqual([])
    expect(s.w.all()).not.toMatch(/owner-reset needs/)
  }

  describe.each([
    ['without --rotate-secrets', [] as string[]],
    ['with --rotate-secrets', ['--rotate-secrets']],
  ])('%s', (_n, flag) => {
    const argv = [...ONLY_SECRETS, ...flag]

    it('(a) neither: generated, written to the file and put (as on main)', async () => {
      const s = make(false, [])
      expect(await run(s, argv), s.w.all()).toBe(0)
      const value = bulks(s)[0]!.AUTH_SECRET!
      expect(bulks(s)).toEqual([{ AUTH_SECRET: value }])
      expect(file(s)).toContain(`AUTH_SECRET=${value}\n`)
      expect(row(s, 'secrets')).toMatchObject({ status: 'create', detail: 'put AUTH_SECRET' })
    })

    it('(b) file only: the file value is put (as on main)', async () => {
      const s = make(true, [])
      expect(await run(s, argv), s.w.all()).toBe(0)
      expect(bulks(s)).toEqual([{ AUTH_SECRET: SECRET_43 }])
      expect(row(s, 'secrets')).toMatchObject({ status: 'create', detail: 'put AUTH_SECRET' })
    })

    it('(c) both: ok, nothing put (as on main)', async () => {
      const s = make(true, ['AUTH_SECRET'])
      expect(await run(s, argv), s.w.all()).toBe(0)
      expect(bulks(s)).toEqual([])
      expect(row(s, 'secrets')).toMatchObject({ status: 'ok', detail: KEPT_C })
    })

    it.each([
      ['a real run', [] as string[]],
      ['a dry run', ['--dry-run']],
    ])(
      '(d) Worker only, %s: ok with the kept wording, no put, nothing written, no manual step, exit 0',
      async (_r, dryFlag) => {
        const s = make(false, ['AUTH_SECRET'])
        const text = file(s)
        expect(await run(s, [...argv, ...dryFlag]), s.w.all()).toBe(0)
        expect(bulks(s)).toEqual([])
        expect(file(s)).toBe(text)
        expect(row(s, 'secrets')).toMatchObject({ status: 'ok', detail: keptLine(s) })
        noManualForSecrets(s)
      },
    )

    it('(d) while another name is put (the Google pair, absent from the Worker): the step names AUTH_SECRET as kept and never puts it', async () => {
      const onWorker = flag.length > 0 ? ['AUTH_SECRET', ...GOOGLE_NAMES] : ['AUTH_SECRET']
      for (const dryFlag of [['--dry-run'], []]) {
        const s = make(false, onWorker, GOOGLE)
        const text = file(s)
        expect(await run(s, [...argv, ...dryFlag]), s.w.all()).toBe(0)
        expect(bulks(s).map((b) => Object.keys(b))).toEqual(dryFlag.length > 0 ? [] : [GOOGLE_NAMES])
        expect(file(s)).toBe(text)
        expect(row(s, 'secrets')).toMatchObject({
          status: flag.length > 0 ? 'update' : 'create',
          detail: `${dryFlag.length > 0 ? 'would ' : ''}put ${GOOGLE_NAMES.join(', ')}`,
        })
        expect(s.w.out.filter((l) => l.trim().endsWith(keptLine(s)))).toHaveLength(1)
        noManualForSecrets(s)
      }
    })
  })

  it('(d) beside other names that are present and kept (nothing to put): ok, AUTH_SECRET named with the kept wording, the others with the flag', async () => {
    const s = make(false, ['AUTH_SECRET', ...GOOGLE_NAMES], GOOGLE)
    expect(await run(s, ONLY_SECRETS), s.w.all()).toBe(0)
    expect(bulks(s)).toEqual([])
    expect(row(s, 'secrets')).toMatchObject({
      status: 'ok',
      detail: `${keptLine(s)}; ${GOOGLE_NAMES.join(' and ')} are present and kept as they are: a changed value in the secrets file is not applied without --rotate-secrets`,
    })
    noManualForSecrets(s)
  })
})

describe('4. the Google pair (D4)', () => {
  it('both values are put as Worker secrets, beside AUTH_SECRET', async () => {
    const s = world({
      ...recorded(),
      secretsText: `${SECRETS_TEXT}AUTH_SECRET=${SECRET_43}\nAUTH_GOOGLE_CLIENT_ID=gid-1.apps.googleusercontent.com\nAUTH_GOOGLE_CLIENT_SECRET=gsecret-CANARY-0123\n`,
    })
    expect(await run(s, ONLY_SECRETS), s.w.all()).toBe(0)
    expect(bulks(s)).toEqual([
      {
        AUTH_SECRET: SECRET_43,
        AUTH_GOOGLE_CLIENT_ID: 'gid-1.apps.googleusercontent.com',
        AUTH_GOOGLE_CLIENT_SECRET: 'gsecret-CANARY-0123',
      },
    ])
    expect(surface(s)).not.toContain('gsecret-CANARY-0123')
  })
  it.each([
    ['AUTH_GOOGLE_CLIENT_ID=gid-1.apps.googleusercontent.com', 'AUTH_GOOGLE_CLIENT_SECRET'],
    ['AUTH_GOOGLE_CLIENT_SECRET=gsecret-0123456789', 'AUTH_GOOGLE_CLIENT_ID'],
  ])('%s alone is refused (exit 2) before any step, naming %s', async (half, missing) => {
    const s = world({ secretsText: `${SECRETS_TEXT}${half}\n` })
    expect(await run(s)).toBe(2)
    expect(s.w.err.join('\n')).toContain(missing)
    expect(s.w.all()).not.toContain('gsecret-0123456789')
    expect(s.w.wrangler).toEqual([])
    expect(s.w.fetchUrls).toEqual([])
  })
  it.each([
    [
      'an ID that is not a client ID',
      'AUTH_GOOGLE_CLIENT_ID=gsecret-0123456789\nAUTH_GOOGLE_CLIENT_SECRET=gid-1.apps.googleusercontent.com',
      'AUTH_GOOGLE_CLIENT_ID',
    ],
    [
      'a secret that looks like a client ID',
      'AUTH_GOOGLE_CLIENT_ID=gid-1.apps.googleusercontent.com\nAUTH_GOOGLE_CLIENT_SECRET=gid-2.apps.googleusercontent.com',
      'AUTH_GOOGLE_CLIENT_SECRET',
    ],
  ])('GH442 item 3: %s is refused (exit 2) before any step, naming %s and no value', async (_n, text, name) => {
    const s = world({ secretsText: `${SECRETS_TEXT}${text}\n` })
    expect(await run(s)).toBe(2)
    expect(s.w.err.join('\n')).toContain(name)
    expect(s.w.all()).not.toContain('gsecret-0123456789')
    expect(s.w.wrangler).toEqual([])
    expect(s.w.fetchUrls).toEqual([])
  })
  it('without either, nothing Google is put', async () => {
    const s = world(recorded())
    expect(await run(s, ONLY_SECRETS)).toBe(0)
    expect(Object.keys(bulks(s)[0]!)).toEqual(['AUTH_SECRET'])
  })
})

describe('5. the bootstrap step on better-auth (D6)', () => {
  it('writes the marker better-auth:<env>, the control marker, the vibase-cli seed named by PUBLIC_BASE_URL and the owner invitation', async () => {
    const s = world()
    expect(await run(s), s.w.all()).toBe(0)
    expect(row(s, 'bootstrap').status).toBe('create')
    const [dep] = await rowsOf(pair.d1, 'select organization_id, auth_provider, auth_org_id from deployment')
    expect(dep).toMatchObject({ auth_provider: 'better-auth', auth_org_id: 'demo' })
    expect((await readControlMarker(openControlDb(pair.control)))?.organizationId).toBe(dep!.organization_id)
    expect(
      await rowsOf(pair.control, "select client_id from auth_oauth_clients where client_id = 'vibase-cli'"),
    ).toHaveLength(1)
    expect(
      (
        await rowsOf(
          pair.control,
          "select resource_id from auth_oauth_client_resources where client_id = 'vibase-cli' order by resource_id",
        )
      ).map((r) => r.resource_id),
    ).toEqual([BASE, `${BASE}/mcp`])
    expect(await rowsOf(pair.control, 'select email, role, accepted_at, revoked_at from invitations')).toEqual([
      { email: OWNER, role: 'owner', accepted_at: null, revoked_at: null },
    ])
    expect(await rowsOf(pair.d1, 'select * from users')).toEqual([])
  })

  it('the owner invitation is the last write: it comes after the organisation and the control marker', async () => {
    const s = world()
    await run(s)
    const [inv] = await rowsOf(pair.control, 'select created_at from invitations')
    const [org] = await rowsOf(pair.d1, 'select created_at from organizations')
    expect(inv!.created_at >= org!.created_at).toBe(true)
    expect(
      await rowsOf(pair.control, "select action from control_audit where action = 'invitation.created'"),
    ).toHaveLength(1)
  })

  it('a new instance without --owner-email is refused (exit 2) before any step', async () => {
    const s = world()
    expect(await run(s, ['--env', 'demo', '--api-host', API_HOST])).toBe(2)
    expect(s.w.err.join('\n')).toContain('--owner-email')
    expect(s.w.wrangler).toEqual([])
  })

  it('a recorded instance with no owner and no live invitation fails at the step when --owner-email is missing, and writes no invitation', async () => {
    const s = world()
    await run(s)
    await pair.control.prepare('delete from invitations').run()
    await s.sync()
    // a record made before OPS501 has no owner_email (a newer one would supply the default)
    const rec = JSON.parse(readFileSync(s.w.settingsPath, 'utf8'))
    delete rec.owner_email
    writeFileSync(s.w.settingsPath, JSON.stringify(rec))
    before(s)
    expect(await run(s, ['--env', 'demo', '--api-host', API_HOST])).toBe(3)
    expect(row(s, 'bootstrap').status).toBe('fail')
    expect(row(s, 'bootstrap').detail).toContain('--owner-email')
    expect(await rowsOf(pair.control, 'select * from invitations')).toEqual([])
  })

  it.each([
    ['none', { authProvider: 'none', authOrgId: 'demo', email: 'x@example.com', agentName: 'a' }],
    ['clerk', { authProvider: 'clerk', authOrgId: 'https://c.example.com' }],
  ])('a %s: marker is refused (exit 3), whatever else is in the database', async (provider, link) => {
    // The agent's key needs a control database; a scratch one keeps the real pair's marker untouched.
    await bootstrapD1(pair.d1, { organizationName: 'Acme', ...link }, { control: openControlDb(memoryControl()) })
    const s = world({ sim: { marker: await readMarker(pair.d1) } })
    expect(await run(s)).toBe(3)
    expect(row(s, 'bootstrap').status).toBe('fail')
    expect(row(s, 'bootstrap').detail).toContain(`marked ${provider}:`)
    expect(await rowsOf(pair.control, 'select * from invitations')).toEqual([])
  })

  it('an operator agent on better-auth gets its key in the secrets file, never in the output', async () => {
    const s = world()
    expect(await run(s, [...ARGS, '--operator-agent', 'operator', '--key-env', 'DEMO_KEY']), s.w.all()).toBe(0)
    const key = /^DEMO_KEY=(\S+)$/m.exec(file(s))?.[1]
    expect(key).toBeTruthy()
    expect(surface(s)).not.toContain(key!)
    expect(await rowsOf(pair.control, 'select * from api_keys')).toHaveLength(1)
    expect(await rowsOf(pair.control, "select * from control_audit where action = 'api_key.created'")).toHaveLength(1)
  })
})

describe('6. re-runs and the one-time link (D7)', () => {
  const invitationRows = () => rowsOf(pair.control, 'select * from invitations')
  const auditRows = () => rowsOf(pair.control, "select * from control_audit where action like 'invitation.%'")

  it("none: the run issues one invitation and prints its URL once, in the bootstrap step's lines", async () => {
    const s = world()
    expect(await run(s)).toBe(0)
    expect(urlLines(s)).toHaveLength(1)
    expect(urlLines(s)[0]).toContain(`${BASE}/app/invite#token=`)
    expect(await invitationRows()).toHaveLength(1)
  })

  it('pending: a re-run issues nothing, writes no row and no audit row, names the email and the expiry, and prints no URL', async () => {
    const s = world()
    await run(s)
    const token = tokenOf(s)!
    const [first] = await invitationRows()
    const audits = (await auditRows()).length
    before(s)
    expect(await run(s)).toBe(0)
    const b = row(s, 'bootstrap')
    expect(b.status).toBe('ok')
    expect(b.detail).toContain(`owner invitation pending for ${OWNER} (expires ${first!.expires_at})`)
    expect(b.detail).toContain(`a new link: vibase-server owner-reset --env demo --email ${OWNER}`)
    expect(await invitationRows()).toEqual([first])
    expect(await auditRows()).toHaveLength(audits)
    expect(urlLines(s)).toEqual([])
    for (const text of [s.w.all(), s.settings() ?? '', file(s)]) expect(text).not.toContain(token)
  })

  /** An instance set up, and then its owner arrived. */
  const ownedInstance = async (user: string) => {
    const s = world()
    await run(s)
    const [org] = await rowsOf(pair.d1, 'select id from organizations')
    await seedPrincipal(pair.d1, { id: user, kind: 'user', email: OWNER })
    await seedMembership(pair.d1, { organizationId: org!.id, userId: user, role: 'owner' })
    await s.sync()
    return s
  }
  const snapshotOf = async () => JSON.stringify({ i: await invitationRows(), a: await auditRows() })
  /** [[OPS723]] D5: a record with no `control_d1` is an unfinished install even with an owner, the one way the bootstrap step still meets one. */
  const dropControl = (s: SetupWorld) => {
    const { control_d1: _dropped, ...rest } = JSON.parse(s.settings()!)
    writeFileSync(s.w.settingsPath, JSON.stringify(rest))
  }

  it('owner exists on a record with no control_d1 (D5): the bootstrap step is ok, nothing is issued, no row changes', async () => {
    const s = await ownedInstance('0190b2c4-0000-7000-8000-00000000c001')
    dropControl(s)
    const snapshot = await snapshotOf()
    before(s)
    expect(await run(s), s.w.all()).toBe(0)
    expect(row(s, 'bootstrap').status).toBe('ok')
    expect(row(s, 'bootstrap').detail).toMatch(/an owner exists: nothing to issue/)
    expect(await snapshotOf()).toBe(snapshot)
    expect(urlLines(s)).toEqual([])
  })

  it.each([
    ['the re-run', []],
    ['the dry run', ['--dry-run']],
  ])(
    '[[OPS745]] owner exists: %s is refused before the first step: nothing is issued, no row changes',
    async (_n, flags) => {
      const s = await ownedInstance('0190b2c4-0000-7000-8000-00000000c002')
      const snapshot = await snapshotOf()
      before(s)
      expect(await run(s, [...ARGS, ...flags])).toBe(2)
      expect(s.w.err.join('\n')).toContain('an owner (1 live owner membership)')
      expect(s.rows()).toEqual([])
      expect(await snapshotOf()).toBe(snapshot)
      expect(urlLines(s)).toEqual([])
    },
  )

  it('an initialised instance with no owner and no live invitation (a run that stopped before the invitation): the re-run issues one', async () => {
    const s = world()
    await run(s)
    await pair.control.prepare('delete from invitations').run()
    await s.sync()
    before(s)
    expect(await run(s)).toBe(0)
    expect(row(s, 'bootstrap').status).toBe('create')
    expect(await invitationRows()).toHaveLength(1)
    expect(urlLines(s)).toHaveLength(1)
  })

  describe('dry runs', () => {
    it('none: reports it would issue, issues nothing, prints no URL', async () => {
      const s = world()
      await run(s)
      await pair.control.prepare('delete from invitations').run()
      await s.sync()
      const audits = (await auditRows()).length
      before(s)
      expect(await run(s, [...ARGS, '--dry-run'])).toBe(0)
      expect(row(s, 'bootstrap').status).toBe('create')
      expect(row(s, 'bootstrap').detail).toMatch(/would issue an owner invitation for owner@example.com/)
      expect(await invitationRows()).toEqual([])
      expect(await auditRows()).toHaveLength(audits)
      expect(urlLines(s)).toEqual([])
    })
    it('pending: reports the pending invitation and issues nothing', async () => {
      const s = world()
      await run(s)
      const snapshot = await invitationRows()
      before(s)
      expect(await run(s, [...ARGS, '--dry-run'])).toBe(0)
      expect(row(s, 'bootstrap').detail).toContain(`owner invitation pending for ${OWNER}`)
      expect(row(s, 'bootstrap').detail).toContain(`a new link: vibase-server owner-reset --env demo --email ${OWNER}`)
      expect(await invitationRows()).toEqual(snapshot)
    })
  })
})
