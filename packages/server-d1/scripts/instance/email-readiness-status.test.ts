// [[DX969]] groups 4 and 5 ([[DX968]] D8) and `status`'s half of group 2 (D9): `status` prints one email line, says when discovery disagrees with `vibase.json`, keeps its exit code, and only reads.
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { discoveryAnswer } from '../setup/test/better-auth-answers.js'
import { emailAnswer, isEmailSendingCall, sendingSubdomain, type EmailApi } from '../setup/test/email-answers.js'
import { runStatus } from './status.js'
import { captureHealthBody, cleanup, controlSettings, makeWorld } from './test-kit.js'

afterEach(cleanup)
let HEALTH: Record<string, any>
beforeAll(async () => {
  HEALTH = await captureHealthBody()
}, 60_000)

const FROM = 'invites@example.com'
const BASE = 'https://api.demo.invalid'
const BA_VARS = { AUTH_PROVIDER: 'better-auth', PUBLIC_BASE_URL: BASE, CORS_ALLOWED_ORIGINS: '' }
const READY: EmailApi = { zones: ['example.com'], pages: [[sendingSubdomain('example.com')]] }
const NOT_ONBOARDED: EmailApi = { zones: ['example.com'], pages: [[]] }
const CANNOT: EmailApi = { zones: ['example.com'], listStatus: 403 }
const NOT_DEPLOYED = 'email: not deployed yet (run vibase-server redeploy)'

/** The live discovery document: what `self_service_reset` says, or an answer that cannot be read. */
type Discovery = boolean | 'throw' | { status: number; body?: unknown }

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

async function status(o: { from?: string; api?: EmailApi; discovery?: Discovery; vars?: Record<string, string> } = {}) {
  const discovery = o.discovery ?? o.from !== undefined
  const w = makeWorld({
    settings: controlSettings({
      vars: o.vars ?? BA_VARS,
      ...(o.from ? { transactional_email: { from: o.from } } : {}),
    }),
    fetch: (url) => {
      const email = emailAnswer(url, o.api ?? READY)
      if (email) return email
      if (url === `${BASE}/health`) return json(200, { ...HEALTH, version: '0.1.0' })
      if (url === `${BASE}/.well-known/vibase`) {
        if (discovery === 'throw') throw new TypeError('fetch failed')
        if (typeof discovery === 'object') return json(discovery.status, discovery.body ?? {})
        const d = discoveryAnswer(BASE)
        return json(200, { ...d, auth: { ...d.auth, self_service_reset: discovery } })
      }
      return json(404, {})
    },
  })
  const code = await runStatus([], w.deps)
  return { w, code, email: w.out.filter((l) => l.startsWith('email:')) }
}

describe('4. status prints the email line and keeps its exit code (D8)', () => {
  it('ready', async () => {
    const s = await status({ from: FROM })
    expect(s.code, s.w.all()).toBe(0)
    expect(s.email).toEqual([`email: ${FROM}: ready`])
  })
  it('not onboarded: the hint, and a run that is otherwise current exits 0', async () => {
    const s = await status({ from: FROM, api: NOT_ONBOARDED })
    expect(s.code, s.w.all()).toBe(0)
    expect(s.email).toEqual([expect.stringContaining(`${FROM}: not onboarded; onboard example.com in Cloudflare`)])
    expect(s.w.out.at(-1)).toMatch(/^plan: nothing to do/)
  })
  it('cannot check: the permission, and a run that is otherwise current exits 0', async () => {
    const s = await status({ from: FROM, api: CANNOT })
    expect(s.code, s.w.all()).toBe(0)
    expect(s.email).toEqual([expect.stringMatching(/cannot check \(.*Zone \/ Email Sending \/ Read/)])
    expect(s.w.err).toEqual([])
  })
  it('off: one line, and no Email Sending read', async () => {
    const s = await status({})
    expect(s.code, s.w.all()).toBe(0)
    expect(s.email).toEqual(['email: off'])
    expect(s.w.fetchUrls.filter(isEmailSendingCall)).toEqual([])
  })
  it('on an instance without better-auth: off, and discovery is not read', async () => {
    const s = await status({ vars: { AUTH_PROVIDER: '' }, discovery: true })
    expect(s.code, s.w.all()).toBe(0)
    expect(s.email).toEqual(['email: off'])
    expect(s.w.fetchUrls).not.toContain(`${BASE}/.well-known/vibase`)
  })
})

describe('5. "not deployed yet" (D8)', () => {
  it('the key is set and discovery says false: the note', async () => {
    const s = await status({ from: FROM, discovery: false })
    expect(s.email).toEqual([`email: ${FROM}: ready`, NOT_DEPLOYED])
    expect(s.code).toBe(0)
  })
  it('no key and discovery says true: the note', async () => {
    const s = await status({ discovery: true })
    expect(s.email).toEqual(['email: off', NOT_DEPLOYED])
    expect(s.code).toBe(0)
  })
  it('both on: no note', async () => {
    expect((await status({ from: FROM, discovery: true })).email).toEqual([`email: ${FROM}: ready`])
  })
  it('both off: no note', async () => {
    expect((await status({ discovery: false })).email).toEqual(['email: off'])
  })
  it.each<[string, Discovery, string]>([
    ['no answer', 'throw', 'did not answer'],
    ['a 500', { status: 500 }, 'answered 500'],
    ['no self_service_reset field', { status: 200, body: { auth: null } }, 'has no auth.self_service_reset'],
  ])('discovery unreadable (%s): said, never a refusal', async (_n, discovery, why) => {
    const s = await status({ from: FROM, discovery })
    expect(s.code, s.w.all()).toBe(0)
    expect(s.email).toEqual([
      `email: ${FROM}: ready`,
      `email: deployment not checked (${BASE}/.well-known/vibase ${why})`,
    ])
    expect(s.w.err).toEqual([])
  })
})

describe('2. nothing onboards (D9): status', () => {
  it.each([
    ['ready', READY],
    ['not onboarded', NOT_ONBOARDED],
    ['cannot check', CANNOT],
  ] as const)('%s: every Email Sending request is a GET and no wrangler call is an email one', async (_n, api) => {
    const s = await status({ from: FROM, api })
    const calls = s.w.fetchCalls.filter((c) => isEmailSendingCall(c.url))
    expect(calls.length).toBeGreaterThan(0)
    for (const c of calls) expect(c.init?.method ?? 'GET', c.url).toBe('GET')
    expect(s.w.wrangler.length).toBeGreaterThan(0)
    for (const c of s.w.wrangler) expect(c.args).not.toContain('email')
  })
})
