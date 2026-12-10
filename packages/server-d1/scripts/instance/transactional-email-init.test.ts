// [[DX968]] C1, groups 4 to 6 (D4, D5): `init`'s sender question and flag, where the flag is refused, and what `init --worker` and `init --from` record.
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { runInit } from './init.js'
import { INSTANCE_HELP } from './main.js'
import { bindingsWith, loadHealth, ORG, plain, world, type Binding, type LinkWorld } from './link-kit.js'
import { parseSettings } from './settings.js'
import { cleanup, makeWorld, validSettings, type World, type WorldOptions } from './test-kit.js'

beforeAll(loadHealth, 60_000)
afterEach(cleanup)

const FROM = 'invites@example.com'
const FLAG = '--transactional-email-from'
const PROMPT =
  'Sender address for invitations and password resets (blank: email off; the domain must be onboarded in Cloudflare Email Service): '
const BASE = ['--env', 'demo', '--api-host', 'api.demo.invalid', '--email', 'none']
const OWNED = [...BASE, '--owner-email', 'o@x.com', '--auth', 'better-auth', '--yes']

const mk = (o: WorldOptions = {}) => makeWorld({ settings: null, secretsMode: null, ...o })
const written = (w: World) => JSON.parse(readFileSync(w.settingsPath, 'utf8')) as Record<string, unknown>
const INIT_RECORD = {
  env: 'demo',
  stage: 'init',
  api_host: 'api.demo.invalid',
  auth: 'better-auth',
  owner_email: 'o@x.com',
}

describe('4. init asks and records (D4)', () => {
  /** The owner email, auth and sender are asked; everything else is a flag. */
  const asking = (sender: string[]) => mk({ terminal: true, answers: ['o@x.com', '', ...sender] })

  it('on better-auth with a terminal the question comes after the owner email; blank writes no key', async () => {
    const w = asking([''])
    expect(await runInit([...BASE, '--yes'], w.deps), w.all()).toBe(0)
    const prompts = w.asked.map((a) => a.prompt)
    expect(prompts).toEqual([expect.stringMatching(/^owner email/), expect.stringMatching(/^auth provider/), PROMPT])
    expect(written(w)).toEqual(INIT_RECORD)
  })
  it('an address typed writes the key, normalised', async () => {
    const w = asking([' Invites@Example.com '])
    expect(await runInit([...BASE, '--yes'], w.deps), w.all()).toBe(0)
    expect(written(w)).toEqual({ ...INIT_RECORD, transactional_email: { from: FROM } })
    expect(w.out.join('\n')).toContain(`transactional email ${FROM}`)
  })
  it('a bad address typed prints the rule and asks again, as a bad owner email does', async () => {
    const w = asking(['nope', FROM])
    expect(await runInit([...BASE, '--yes'], w.deps), w.all()).toBe(0)
    expect(w.asked.filter((a) => a.prompt === PROMPT)).toHaveLength(2)
    expect(w.err.join('\n')).toContain(`${FLAG} must be a bare email address`)
    expect(written(w).transactional_email).toEqual({ from: FROM })
  })
  it('the flag writes the key without a question', async () => {
    const w = mk({ terminal: true })
    expect(await runInit([...OWNED, FLAG, 'Invites@Example.com'], w.deps), w.all()).toBe(0)
    expect(w.asked).toEqual([])
    expect(written(w)).toEqual({ ...INIT_RECORD, transactional_email: { from: FROM } })
  })
  it('no flag and no terminal writes no key', async () => {
    const w = mk()
    expect(await runInit(OWNED, w.deps), w.all()).toBe(0)
    expect(w.asked).toEqual([])
    expect(written(w)).toEqual(INIT_RECORD)
  })
  it.each(['clerk', 'none'])('on %s nothing is asked about a sender', async (auth) => {
    // No answers: a question would end the run as aborted.
    const w = mk({ terminal: true })
    expect(await runInit([...BASE, '--owner-email', 'o@x.com', '--auth', auth, '--yes'], w.deps), w.all()).toBe(0)
    expect(w.asked).toEqual([])
    expect(written(w)).not.toHaveProperty('transactional_email')
  })
  it('the help and usage texts name the flag', async () => {
    expect(INSTANCE_HELP).toContain(`[${FLAG} <address>]`)
    const w = mk()
    expect(await runInit(['--nope'], w.deps)).toBe(2)
    expect(w.err.join('\n')).toContain(`[${FLAG} <address>]`)
  })
})

describe('5. init refuses the flag where it cannot apply (D4)', () => {
  const EDIT = /--transactional-email-from is for a new instance only.*edit vibase\.json/
  it.each([
    [
      '--auth clerk',
      [...BASE, '--owner-email', 'o@x.com', '--auth', 'clerk', FLAG, FROM],
      /--transactional-email-from only applies with --auth better-auth/,
    ],
    [
      '--auth none',
      [...BASE, '--auth', 'none', FLAG, FROM],
      /--transactional-email-from only applies with --auth better-auth/,
    ],
    ['--from', ['--from', 'demo', FLAG, FROM], EDIT],
    ['--worker', ['--worker', 'vb-demo', FLAG, FROM], EDIT],
    [
      'an invalid address',
      [...OWNED, FLAG, 'Vibase <a@b.co>'],
      /--transactional-email-from must be a bare email address/,
    ],
  ])('%s: exit 2 and the folder stays as it was', async (_n, argv, message) => {
    const w = mk()
    expect(await runInit([...argv, '--yes'], w.deps), w.all()).toBe(2)
    expect(w.err.join('\n')).toMatch(message)
    expect(readdirSync(w.folder)).toEqual([])
    expect(existsSync(w.secretsPath)).toBe(false)
    expect(w.fetchUrls).toEqual([])
    expect(w.wrangler).toEqual([])
  })
})

const BINDING: Binding = { type: 'send_email', name: 'EMAIL' }
const attach = (w: LinkWorld) => runInit(['--worker', 'vb-demo', '--yes'], w.deps)
const INCOMPLETE = /the live Worker's email configuration is incomplete.*the next deploy removes it/
const incompleteLines = (w: LinkWorld) => w.out.filter((l) => INCOMPLETE.test(l))

describe('6. attach records what is live (D5)', () => {
  const run = async (add: Binding[]) => {
    const w = world({ bindings: bindingsWith([], add) })
    expect(await attach(w), w.all()).toBe(0)
    const text = readFileSync(w.defaultSettings, 'utf8')
    // What attach wrote is what every later command loads.
    const record = parseSettings(text, w.defaultSettings)
    expect(JSON.parse(text).vars).not.toHaveProperty('AUTH_EMAIL_FROM')
    return { w, record }
  }

  it('both halves and a valid address: the key is recorded, normalised, and the var is not copied', async () => {
    const { w, record } = await run([BINDING, plain('AUTH_EMAIL_FROM', 'Invites@Example.com')])
    expect(record.transactional_email).toEqual({ from: FROM })
    expect(incompleteLines(w)).toEqual([])
    expect(w.out).toContain(`transactional email: ${FROM}`)
  })
  it.each([
    ['neither half', []],
    ['a blank var and no binding (the Worker reads it as unset)', [plain('AUTH_EMAIL_FROM', '  ')]],
  ])('%s: nothing is recorded and nothing is said', async (_n, add) => {
    const { w, record } = await run(add)
    expect(record.transactional_email).toBeUndefined()
    expect(incompleteLines(w)).toEqual([])
  })
  it.each([
    ['the binding only', [BINDING]],
    ['the var only', [plain('AUTH_EMAIL_FROM', FROM)]],
    ['a binding of another name', [{ type: 'send_email', name: 'MAIL' }, plain('AUTH_EMAIL_FROM', FROM)]],
    ['a var D1 refuses', [BINDING, plain('AUTH_EMAIL_FROM', 'Vibase <a@b.co>')]],
  ])('%s: nothing is recorded and the incomplete line prints once', async (_n, add) => {
    const { w, record } = await run(add)
    expect(record.transactional_email).toBeUndefined()
    expect(incompleteLines(w)).toHaveLength(1)
  })
  it('on a Clerk instance, which sends its own mail, a live pair is not recorded and the line prints', async () => {
    const w = world({
      bindings: bindingsWith(
        ['AUTH_PROVIDER'],
        [plain('AUTH_PROVIDER', 'clerk'), BINDING, plain('AUTH_EMAIL_FROM', FROM)],
      ),
      crmMarker: { organization_id: ORG, auth_provider: 'clerk', auth_org_id: 'https://x.clerk', organizations: 1 },
    })
    expect(await runInit(['--worker', 'vb-demo', '--env', 'demo', '--yes'], w.deps), w.all()).toBe(0)
    const record = parseSettings(readFileSync(w.defaultSettings, 'utf8'), w.defaultSettings)
    expect(record.transactional_email).toBeUndefined()
    expect(record.vars).not.toHaveProperty('AUTH_EMAIL_FROM')
    expect(incompleteLines(w)).toHaveLength(1)
  })

  it('init --from keeps the key of an old record that has it', async () => {
    const w = makeWorld({ settings: null })
    const old = {
      ...validSettings({ vars: { AUTH_PROVIDER: 'better-auth', PUBLIC_BASE_URL: 'https://api.demo.invalid' } }),
      transactional_email: { from: FROM },
    }
    writeFileSync(join(w.config, 'vibase', 'instances', 'demo.json'), JSON.stringify({ version: 1, ...old }))
    expect(await runInit(['--from', 'demo', '--yes'], w.deps), w.all()).toBe(0)
    expect(written(w)).toEqual(old)
  })
})
