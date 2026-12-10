// [[DX969]] group 1 ([[DX968]] D7): the read-only readiness check, over a fake `fetch`.
import { describe, expect, it } from 'vitest'
import { checkEmailReadiness, emailLine } from './email-readiness.js'
import { emailAnswer, sendingSubdomain, type EmailApi } from './test/email-answers.js'

const CREDS = { accountId: 'acct', apiToken: 'token-SECRET' }

async function check(from: string, api: EmailApi) {
  const calls: { url: string; init?: RequestInit }[] = []
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init })
    return emailAnswer(String(input), api) ?? new Response('{}', { status: 404 })
  }) as typeof fetch
  return { result: await checkEmailReadiness(CREDS, from, f), calls }
}
const state = async (from: string, api: EmailApi) => (await check(from, api)).result.state
const reason = async (from: string, api: EmailApi) => {
  const r = (await check(from, api)).result
  expect(r.state).toBe('cannot-check')
  return r.state === 'cannot-check' ? r.reason : ''
}
const zone = (...pages: ReturnType<typeof sendingSubdomain>[][]): EmailApi => ({ zones: ['example.com'], pages })

describe('ready', () => {
  it('an enabled entry with the exact name, read with the token and a GET', async () => {
    const { result, calls } = await check('invites@example.com', zone([sendingSubdomain('example.com')]))
    expect(result).toEqual({ state: 'ready' })
    expect(calls.map((c) => c.url)).toEqual([
      'https://api.cloudflare.com/client/v4/zones?name=example.com',
      expect.stringMatching(/\/zones\/zone-example\.com\/email\/sending\/subdomains\?/),
    ])
    for (const c of calls) {
      expect(c.init?.method ?? 'GET').toBe('GET')
      expect(new Headers(c.init?.headers).get('authorization')).toBe('Bearer token-SECRET')
    }
  })
  it('a subdomain sender: the zone is found by walking up its labels', async () => {
    const { result, calls } = await check('a@mail.example.com', zone([sendingSubdomain('mail.example.com')]))
    expect(result).toEqual({ state: 'ready' })
    expect(calls.slice(0, 2).map((c) => new URL(c.url).searchParams.get('name'))).toEqual([
      'mail.example.com',
      'example.com',
    ])
  })
  it('a wildcard covers a name one label under it', async () => {
    expect(await state('a@mail.example.com', zone([sendingSubdomain('*.example.com')]))).toBe('ready')
  })
  it('a wildcard covers a name two labels under it', async () => {
    expect(await state('a@eu.mail.example.com', zone([sendingSubdomain('*.example.com')]))).toBe('ready')
  })
  it('the matching entry is on page 2 of 2', async () => {
    const { result, calls } = await check(
      'a@example.com',
      zone([sendingSubdomain('other.example.com')], [sendingSubdomain('example.com')]),
    )
    expect(result).toEqual({ state: 'ready' })
    expect(calls.slice(1).map((c) => new URL(c.url).searchParams.get('page'))).toEqual(['1', '2'])
  })
  it('an enabled wildcard counts beside a disabled exact entry', async () => {
    expect(
      await state(
        'a@mail.example.com',
        zone([sendingSubdomain('mail.example.com', false), sendingSubdomain('*.example.com')]),
      ),
    ).toBe('ready')
  })
})

describe('not onboarded', () => {
  it('the apex is not covered by its own wildcard', async () => {
    expect(await state('a@example.com', zone([sendingSubdomain('*.example.com')]))).toBe('not-onboarded')
  })
  it('a wildcard does not cover a name that only ends with the same letters', async () => {
    expect(
      await state('a@badexample.com', { zones: ['badexample.com'], pages: [[sendingSubdomain('*.example.com')]] }),
    ).toBe('not-onboarded')
  })
  it('enabled: false', async () => {
    expect(await state('a@example.com', zone([sendingSubdomain('example.com', false)]))).toBe('not-onboarded')
  })
  it('no entry for the name', async () => {
    expect(await state('a@example.com', zone([sendingSubdomain('mail.example.com')]))).toBe('not-onboarded')
    expect(await state('a@example.com', zone([]))).toBe('not-onboarded')
  })
  it('no zone at any label: every label with a dot is asked, and no list is read', async () => {
    const { result, calls } = await check('a@eu.mail.example.com', { zones: [] })
    expect(result).toEqual({ state: 'not-onboarded' })
    expect(calls.map((c) => new URL(c.url).searchParams.get('name'))).toEqual([
      'eu.mail.example.com',
      'mail.example.com',
      'example.com',
    ])
  })
})

describe('cannot check', () => {
  it.each([401, 403])('%i on the zone walk names Zone / Zone / Read, and nothing else is read', async (status) => {
    const { result, calls } = await check('a@example.com', { zones: [], zoneStatus: status })
    expect(result.state).toBe('cannot-check')
    const r = result.state === 'cannot-check' ? result.reason : ''
    expect(r).toContain('Zone / Zone / Read')
    expect(r).not.toContain('Email Sending')
    expect(r).toContain(String(status))
    expect(calls).toHaveLength(1)
  })
  it.each([401, 403])(
    "%i on the list (403: smoked1's real body) names Zone / Email Sending / Read on the zone",
    async (status) => {
      const r = await reason('a@mail.example.com', { zones: ['example.com'], listStatus: status })
      expect(r).toContain('Zone / Email Sending / Read')
      expect(r).toContain('example.com')
      expect(r).not.toContain('Zone / Zone / Read')
      expect(r).toContain(String(status))
    },
  )
  it.each<[string, EmailApi]>([
    ['500 on the zone walk', { zones: [], zoneStatus: 500 }],
    ['500 on the list', { zones: ['example.com'], listStatus: 500 }],
  ])('%s names the status and no permission', async (_n, api) => {
    const r = await reason('a@example.com', api)
    expect(r).toContain('HTTP 500')
    expect(r).not.toContain('Read')
  })
  it.each(['zones', 'list'] as const)('a thrown fetch on the %s read says "no answer"', async (at) => {
    expect(await reason('a@example.com', { zones: ['example.com'], throws: at })).toContain('no answer')
  })
  it('a 200 that is not a list answer is not read as "not onboarded"', async () => {
    const f = (async (input: RequestInfo | URL) =>
      String(input).includes('zones?')
        ? emailAnswer(String(input), { zones: ['example.com'] })!
        : new Response('<html>', { status: 200 })) as typeof fetch
    expect(await checkEmailReadiness(CREDS, 'a@example.com', f)).toEqual({
      state: 'cannot-check',
      reason: expect.stringContaining('HTTP 200'),
    })
  })
})

describe('the line', () => {
  it('ready', () => {
    expect(emailLine('invites@example.com', { state: 'ready' })).toBe('email: invites@example.com: ready')
  })
  it("not onboarded carries the spec's hint, with the sender's domain", () => {
    expect(emailLine('invites@mail.example.com', { state: 'not-onboarded' })).toBe(
      'email: invites@mail.example.com: not onboarded; onboard mail.example.com in Cloudflare (Compute > Email Service > Email Sending > Onboard Domain, or `npx wrangler email sending enable mail.example.com`); it adds DNS records on cf-bounce.mail.example.com, and a DMARC p=reject record if mail.example.com has none. Sending to any address needs Workers Paid.',
    )
  })
  it('cannot check carries the reason', () => {
    expect(emailLine('a@example.com', { state: 'cannot-check', reason: 'why' })).toBe(
      'email: a@example.com: cannot check (why)',
    )
  })
})
