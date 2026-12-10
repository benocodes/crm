// [[DX968]] C1, groups 1 to 3 (D1 to D3): the `transactional_email` key of `vibase.json`, what `generateConfig` makes of it, and that every deploy path carries it. `setup`'s deploy path is
// `transactional-email-setup.test.ts` (it needs a real local D1).
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse } from 'jsonc-parser'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { readWorkerSettings } from './cf-api.js'
import { COMMITTED_FILE } from './committed-config.js'
import { generateConfig } from './config.js'
import { changeHostHarness, upgradeHarness, type Harness } from './deploy-harness-kit.js'
import { OVERRIDES_FILE, parseOverrides } from './overrides.js'
import { parseAnySettings, parseSettings } from './settings.js'
import {
  ACCOUNT,
  captureHealthBody,
  cleanup,
  controlSettings,
  stagedPackage,
  TOKEN,
  validSettings,
  workerSettingsAnswer,
} from './test-kit.js'
import { computeDrift, configView, liveView } from './worker-drift.js'

let HEALTH: Record<string, any>
beforeAll(async () => {
  HEALTH = await captureHealthBody()
}, 60_000)
afterEach(cleanup)

const FROM = 'invites@example.com'
const BA_VARS = {
  AUTH_PROVIDER: 'better-auth',
  PUBLIC_BASE_URL: 'https://api.demo.invalid',
  CORS_ALLOWED_ORIGINS: '',
}
/** The two shapes of `vibase.json`, on `auth`, plus `extra` keys. */
const SHAPES: [string, (auth: 'better-auth' | 'clerk' | 'none', extra: Record<string, unknown>) => unknown][] = [
  ['init shape', (auth, extra) => ({ env: 'demo', stage: 'init', api_host: 'api.demo.invalid', auth, ...extra })],
  [
    'full record',
    (auth, extra) => validSettings({ vars: { ...BA_VARS, AUTH_PROVIDER: auth === 'none' ? '' : auth }, ...extra }),
  ],
]
const emailOf = (json: unknown): unknown => {
  const p = parseAnySettings(JSON.stringify(json), '/s/vibase.json')
  return (p.kind === 'init' ? p.init : p.settings).transactional_email
}

describe('1. the settings parser (D1, D2)', () => {
  describe.each(SHAPES)('%s', (_shape, make) => {
    const refused = (auth: 'better-auth' | 'clerk' | 'none', value: unknown, message: RegExp) =>
      expect(() => emailOf(make(auth, { transactional_email: value }))).toThrow(message)

    it.each([
      ['no @', 'invites.example.com'],
      ['two @', 'a@b@example.com'],
      ['an undotted domain', 'invites@localhost'],
      ['a display name', 'Vibase <a@b.co>'],
      ['blank', '  '],
      ['a number', 5],
      ['absent', undefined],
    ])('a bad address (%s) is refused naming transactional_email.from', (_n, from) => {
      refused('better-auth', { from }, /\/s\/vibase\.json: transactional_email\.from must be a bare email address/)
    })
    it('an extra inner key is refused naming it', () => {
      refused('better-auth', { from: FROM, name: 'Acme' }, /unknown key "transactional_email\.name"/)
    })
    it.each([
      ['a string', FROM],
      ['an array', [FROM]],
      ['null', null],
      ['a boolean', true],
    ])('a non-object (%s) is refused', (_n, value) => {
      refused('better-auth', value, /transactional_email must be an object with from/)
    })
    it.each(['clerk', 'none'] as const)('auth %s is refused with the reason', (auth) => {
      refused(
        auth,
        { from: FROM },
        /transactional_email: transactional email is sent by Better Auth sign-in; on Clerk, Clerk sends its own mail/,
      )
    })
    it('surrounding spaces and capitals are accepted and normalised', () => {
      expect(emailOf(make('better-auth', { transactional_email: { from: '  Invites@Example.COM ' } }))).toEqual({
        from: FROM,
      })
    })
    it.each(['better-auth', 'clerk', 'none'] as const)('absent on %s: accepted, and no key', (auth) => {
      expect(emailOf(make(auth, {}))).toBeUndefined()
    })
  })

  it.each([
    ['with the key', { transactional_email: { from: FROM } }],
    ['without it', {}],
  ])('vars.AUTH_EMAIL_FROM is refused as Vibase-owned, %s', (_n, extra) => {
    const json = validSettings({ vars: { ...BA_VARS, AUTH_EMAIL_FROM: FROM }, ...extra })
    expect(() => emailOf(json)).toThrow(/vars\.AUTH_EMAIL_FROM is Vibase-owned: set transactional_email\.from/)
  })
  it('vars.AUTH_EMAIL_FROM in the init shape is refused too (it holds no vars)', () => {
    const json = SHAPES[0]![1]('better-auth', { vars: { AUTH_EMAIL_FROM: FROM } })
    expect(() => emailOf(json)).toThrow(/vars\.AUTH_EMAIL_FROM is Vibase-owned: set transactional_email\.from/)
  })
})

const paths = {
  worker: '/pkg/worker/worker.js',
  assets: '/pkg/assets',
  migrations: '/pkg/migrations',
  controlMigrations: '/pkg/control-migrations',
}
const base = () => parse(readFileSync(join(stagedPackage().dir, 'wrangler.base.jsonc'), 'utf8')) as Record<string, any>
const settings = (over: Record<string, unknown> = {}) =>
  parseSettings(JSON.stringify(validSettings({ vars: BA_VARS, ...over })), '/s.json')
const withEmail = () => settings({ transactional_email: { from: FROM } })

describe('2. the generated config (D3)', () => {
  it('with the key: one send_email entry named EMAIL and AUTH_EMAIL_FROM, every other var untouched', () => {
    const c = generateConfig(base(), withEmail(), paths)
    expect(c.send_email).toEqual([{ name: 'EMAIL' }])
    expect(c.vars).toEqual({ ...BA_VARS, AUTH_EMAIL_FROM: FROM })
  })
  it('without the key: no send_email key at all and no AUTH_EMAIL_FROM', () => {
    const c = generateConfig(base(), settings(), paths)
    expect(c).not.toHaveProperty('send_email')
    expect(c.vars).toEqual(BA_VARS)
  })
  it('an overrides file naming send_email is refused as Vibase-owned', () => {
    expect(() => parseOverrides('{ "send_email": [{ "name": "OTHER" }] }', OVERRIDES_FILE)).toThrow(
      /send_email is Vibase-owned/,
    )
  })

  const liveWith = async (vars: Record<string, string>) =>
    (await readWorkerSettings({ accountId: ACCOUNT, apiToken: TOKEN }, 'w', (async () =>
      workerSettingsAnswer(vars)) as typeof fetch))!
  const driftOf = async (vars: Record<string, string>) => {
    const next = configView(generateConfig(base(), withEmail(), paths))
    return computeDrift(liveView(await liveWith(vars)), next, null).owned.filter((e) => e.key.startsWith('vars.'))
  }
  it('drift: a live Worker without the var, or with another address, drifts on vars.AUTH_EMAIL_FROM', async () => {
    expect(await driftOf(BA_VARS)).toEqual([{ key: 'vars.AUTH_EMAIL_FROM', live: undefined, next: FROM }])
    expect(await driftOf({ ...BA_VARS, AUTH_EMAIL_FROM: 'old@example.com' })).toEqual([
      { key: 'vars.AUTH_EMAIL_FROM', live: 'old@example.com', next: FROM },
    ])
  })
  it('drift: a matching live var is none', async () => {
    expect(await driftOf({ ...BA_VARS, AUTH_EMAIL_FROM: FROM })).toEqual([])
  })
})

const recordOn = () => controlSettings({ vars: BA_VARS, transactional_email: { from: FROM } })
const PATHS: [string, () => Harness][] = [
  ['upgrade', () => upgradeHarness(HEALTH, 'upgrade', [], { settings: recordOn() })],
  ['redeploy', () => upgradeHarness(HEALTH, 'redeploy', [], { settings: recordOn() })],
  [
    'change-host',
    () => {
      const h = changeHostHarness()
      const record = JSON.parse(readFileSync(h.w.settingsPath, 'utf8'))
      writeFileSync(h.w.settingsPath, JSON.stringify({ ...record, transactional_email: { from: FROM } }))
      return h
    },
  ],
]

describe('3. every deploy path carries it (D3)', () => {
  it.each(PATHS)(
    '%s: the deployed config and the committed wrangler.jsonc hold the binding and the var; the record keeps the key',
    async (_n, make) => {
      const h = make()
      expect(await h.run(), h.err()).toBe(0)
      const committed = parse(readFileSync(join(h.folder, COMMITTED_FILE), 'utf8')) as Record<string, any>
      for (const c of [h.deployed()!, committed]) {
        expect(c.send_email).toEqual([{ name: 'EMAIL' }])
        expect(c.vars.AUTH_EMAIL_FROM).toBe(FROM)
      }
      expect(JSON.parse(readFileSync(h.w.settingsPath, 'utf8')).transactional_email).toEqual({ from: FROM })
    },
  )
})
