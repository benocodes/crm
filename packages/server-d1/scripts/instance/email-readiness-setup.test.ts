// [[DX969]] group 3 ([[DX968]] D8) and `setup`'s half of group 2 (D9): folder `setup` prints one email line after verify, succeeds whatever it says, and only reads. A real local D1 pair stands
// behind the bootstrap step.
import { writeFileSync } from 'node:fs'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { openWorkerPair, type WorkerPair } from '../../src/test/kit.js'
import { emailAnswer, isEmailSendingCall, sendingSubdomain, type EmailApi } from '../setup/test/email-answers.js'
import { NO_EMAIL_STATEMENT, TURN_ON_EMAIL_LINE } from '../setup/verify-better-auth.js'
import { API_HOST, runSetup, setupWorld, type SetupWorld } from './setup-kit.js'
import { cleanup, SECRETS_TEXT } from './test-kit.js'

const FROM = 'invites@example.com'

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

/** A fresh install from the file `init` writes, against a Cloudflare account whose Email Service answers as `api` says. */
function fresh(email: { from: string } | undefined, api: EmailApi): SetupWorld {
  const s = setupWorld({
    d1: pair,
    control: pair.control,
    secretsText: SECRETS_TEXT,
    // The zone lookups of the API host stay the kit's (preflight); the sender's are this fake's.
    interceptFetch: (url) => emailAnswer(url, api, (name) => name.endsWith('demo.invalid')),
  })
  writeFileSync(
    s.w.settingsPath,
    `${JSON.stringify(
      {
        env: 'demo',
        stage: 'init',
        api_host: API_HOST,
        auth: 'better-auth',
        owner_email: 'owner@example.com',
        ...(email ? { transactional_email: email } : {}),
      },
      null,
      2,
    )}\n`,
  )
  return s
}
const emailLines = (s: SetupWorld) => s.w.out.map((l) => l.trim()).filter((l) => l.startsWith('email:'))

const READY: EmailApi = { zones: ['example.com'], pages: [[sendingSubdomain('example.com')]] }
const NOT_ONBOARDED: EmailApi = { zones: ['example.com'], pages: [[]] }
const CANNOT: EmailApi = { zones: ['example.com'], listStatus: 403 }

describe('3. folder setup prints the email line and still succeeds (D8)', () => {
  it('ready', async () => {
    const s = fresh({ from: FROM }, READY)
    expect(await runSetup([], s.w.deps), s.w.all()).toBe(0)
    expect(emailLines(s)).toEqual([`email: ${FROM}: ready`])
  })
  it('not onboarded: the hint, and exit 0 after a deploy', async () => {
    const s = fresh({ from: FROM }, NOT_ONBOARDED)
    expect(await runSetup([], s.w.deps), s.w.all()).toBe(0)
    const [line, ...more] = emailLines(s)
    expect(more).toEqual([])
    expect(line).toContain(`${FROM}: not onboarded`)
    expect(line).toContain('wrangler email sending enable example.com')
    expect(line).toContain('cf-bounce.example.com')
    expect(line).toContain('a DMARC p=reject record if example.com has none')
    expect(s.writes().some((a) => a[0] === 'deploy')).toBe(true)
  })
  it('cannot check: the reason, exit 0', async () => {
    const s = fresh({ from: FROM }, CANNOT)
    expect(await runSetup([], s.w.deps), s.w.all()).toBe(0)
    expect(emailLines(s)).toEqual([expect.stringMatching(/cannot check \(.*Zone \/ Email Sending \/ Read/)])
  })
  it("off: C1's statement and turn-on line once each, no email line and no Email Sending read", async () => {
    const s = fresh(undefined, READY)
    expect(await runSetup([], s.w.deps), s.w.all()).toBe(0)
    const l = s.w.out.map((x) => x.trim())
    expect(l.filter((x) => x === NO_EMAIL_STATEMENT)).toHaveLength(1)
    expect(l.filter((x) => x === TURN_ON_EMAIL_LINE)).toHaveLength(1)
    expect(emailLines(s)).toEqual([])
    expect(s.w.fetchUrls.filter(isEmailSendingCall)).toEqual([])
  })
  it('/health does not answer: the line is still printed, exit 0', async () => {
    const s = fresh({ from: FROM }, NOT_ONBOARDED)
    s.sim.hostDown = 'dns'
    expect(await runSetup([], s.w.deps), s.w.all()).toBe(0)
    expect(s.w.all()).toContain('not reachable yet')
    expect(emailLines(s)).toEqual([expect.stringContaining(`${FROM}: not onboarded`)])
  })
  it('a dry run over an installed instance runs the check too (it only reads)', async () => {
    const s = fresh({ from: FROM }, READY)
    expect(await runSetup([], s.w.deps), s.w.all()).toBe(0)
    s.w.out.length = 0
    // Verify alone: the install-only guard accepts a re-run while there is no owner.
    await s.sync()
    expect(await runSetup(['--only', 'verify', '--dry-run'], s.w.deps), s.w.all()).toBe(0)
    expect(emailLines(s)).toEqual([`email: ${FROM}: ready`])
  })
})

describe('2. nothing onboards (D9): setup', () => {
  it.each([
    ['ready', READY],
    ['not onboarded', NOT_ONBOARDED],
    ['cannot check', CANNOT],
  ] as const)('%s: every Email Sending request is a GET and no wrangler call is an email one', async (_n, api) => {
    const s = fresh({ from: FROM }, api)
    expect(await runSetup([], s.w.deps), s.w.all()).toBe(0)
    const calls = s.w.fetchCalls.filter((c) => isEmailSendingCall(c.url))
    expect(calls.length).toBeGreaterThan(0)
    for (const c of calls) expect(c.init?.method ?? 'GET', c.url).toBe('GET')
    for (const c of s.w.wrangler) expect(c.args).not.toContain('email')
  })
})
