import { beforeAll, describe, expect, it } from 'vitest'
import { FAKE_ENDPOINTS, FakeGoogle } from '../test/google.js'
import {
  GMAIL_READONLY,
  GMAIL_SEND,
  GoogleExchangeError,
  CALENDAR_EVENTS_READONLY,
  REQUESTED_SCOPES,
  buildAuthorizeUrl,
  exchangeCode,
  verifyIdToken,
  GOOGLE_ENDPOINTS,
  GoogleRefreshError,
  refreshAccessToken,
} from './google.js'
import { createGoogleKeyCache } from './google-keys.js'
import { pkceChallenge, pkceVerifier } from './state.js'

// CHN140 D1, D9, D57: the authorize URL, the code exchange and the ID token check, against a fake Google that mints real signed tokens.
const REDIRECT = 'https://api.example.test/oauth/callback/google'
const ACCOUNT = { sub: 'sub-1', email: 'ann@example.test' }
let google: FakeGoogle
beforeAll(async () => {
  google = await FakeGoogle.create()
})

async function code(opts: Parameters<FakeGoogle['consent']>[2] = {}) {
  const verifier = await pkceVerifier('s', `n-${Math.random()}`)
  const url = buildAuthorizeUrl({
    endpoints: FAKE_ENDPOINTS,
    clientId: google.clientId,
    redirectUri: REDIRECT,
    state: 'st',
    challenge: await pkceChallenge(verifier),
  })
  const callback = new URL(await google.consent(url, ACCOUNT, opts))
  return { code: callback.searchParams.get('code')!, verifier }
}
const exchange = (c: { code: string; verifier: string }, over: Partial<Parameters<typeof exchangeCode>[0]> = {}) =>
  exchangeCode({
    endpoints: FAKE_ENDPOINTS,
    clientId: google.clientId,
    clientSecret: google.clientSecret,
    redirectUri: REDIRECT,
    code: c.code,
    verifier: c.verifier,
    fetch: google.fetch,
    ...over,
  })

describe('buildAuthorizeUrl (D1)', () => {
  it('asks for the authorization code flow with offline access, consent, the five scopes and an S256 challenge', () => {
    const u = new URL(
      buildAuthorizeUrl({
        endpoints: GOOGLE_ENDPOINTS,
        clientId: 'cid',
        redirectUri: REDIRECT,
        state: 'the-state',
        challenge: 'the-challenge',
      }),
    )
    expect(`${u.origin}${u.pathname}`).toBe('https://accounts.google.com/o/oauth2/v2/auth')
    const q = u.searchParams
    expect(Object.fromEntries(q)).toEqual({
      client_id: 'cid',
      redirect_uri: REDIRECT,
      response_type: 'code',
      scope:
        'openid email https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send https://www.googleapis.com/auth/calendar.events.readonly',
      access_type: 'offline',
      prompt: 'consent',
      include_granted_scopes: 'true',
      state: 'the-state',
      code_challenge: 'the-challenge',
      code_challenge_method: 'S256',
    })
    expect(REQUESTED_SCOPES).toEqual(['openid', 'email', GMAIL_READONLY, GMAIL_SEND, CALENDAR_EVENTS_READONLY])
  })
})

describe('exchangeCode', () => {
  it('returns the refresh token, the access token, the ID token and the granted scopes', async () => {
    const r = await exchange(await code())
    expect(r.refreshToken).toMatch(/^rt-/)
    expect(r.accessToken).toMatch(/^at-/)
    expect(r.scopes).toEqual(['openid', 'email', GMAIL_READONLY, GMAIL_SEND, CALENDAR_EVENTS_READONLY])
    expect(r.idToken.split('.')).toHaveLength(3)
  })

  it('sends the client secret and the PKCE verifier in the POST body, never in the URL', async () => {
    const before = google.calls.length
    await exchange(await code())
    const call = google.calls.slice(before).find((c) => c.url.endsWith('/token'))!
    expect(call.method).toBe('POST')
    expect(call.url).not.toContain('secret')
  })

  it('a wrong verifier, a replayed code and a wrong secret are GoogleExchangeError without provider text', async () => {
    const c = await code()
    await expect(exchange({ ...c, verifier: 'x'.repeat(43) })).rejects.toBeInstanceOf(GoogleExchangeError)
    const used = await code()
    await exchange(used)
    const replay = await exchange(used).catch((e: Error) => e)
    expect(replay).toBeInstanceOf(GoogleExchangeError)
    expect(String((replay as Error).message)).not.toContain('secret provider text')
    await expect(exchange(await code(), { clientSecret: 'wrong' })).rejects.toBeInstanceOf(GoogleExchangeError)
  })

  it('a token endpoint 5xx is GoogleExchangeError too, and a response without a refresh token is refused', async () => {
    google.failToken(503)
    await expect(exchange(await code())).rejects.toBeInstanceOf(GoogleExchangeError)
    google.failToken(null)
    await expect(exchange(await code({ noRefreshToken: true }))).rejects.toBeInstanceOf(GoogleExchangeError)
  })
})

describe('verifyIdToken (D9)', () => {
  const verify = async (opts: Parameters<FakeGoogle['consent']>[2]) => {
    const { idToken } = await exchange(await code(opts))
    return verifyIdToken(idToken, {
      endpoints: FAKE_ENDPOINTS,
      clientId: google.clientId,
      keys: createGoogleKeyCache({ fetch: google.fetch, now: () => new Date() }),
      nowMs: Date.now(),
    })
  }

  it('returns the sub and the email of a good token', async () => {
    expect(await verify({})).toEqual({ sub: 'sub-1', email: 'ann@example.test' })
  })

  it.each([
    ['the wrong aud', { idToken: { aud: 'another-client' } }],
    ['the wrong iss', { idToken: { iss: 'https://evil.example.test' } }],
    ['an unverified email', { idToken: { emailVerified: false } }],
    ['an expired token', { idToken: { expired: true } }],
  ])('refuses %s', async (_name, opts) => {
    await expect(verify(opts)).rejects.toBeInstanceOf(GoogleExchangeError)
  })

  it('accepts both issuer spellings Google uses, and refuses a token signed by another key', async () => {
    expect(await verify({ idToken: { iss: 'accounts.google.com' } })).toMatchObject({ sub: 'sub-1' })
    const other = await FakeGoogle.create({ clientId: google.clientId })
    const { idToken } = await exchange(await code())
    await expect(
      verifyIdToken(idToken, {
        endpoints: FAKE_ENDPOINTS,
        clientId: google.clientId,
        keys: createGoogleKeyCache({ fetch: other.fetch, now: () => new Date() }),
        nowMs: Date.now(),
      }),
    ).rejects.toBeInstanceOf(GoogleExchangeError)
  })
})

// [[CHN5]] D68 ([[CHN149]]): the refresh POST and the classification of its failures.
describe('refreshAccessToken (D68)', () => {
  const refresh = (refreshToken: string, over: Partial<Parameters<typeof refreshAccessToken>[0]> = {}) =>
    refreshAccessToken({
      endpoints: FAKE_ENDPOINTS,
      clientId: google.clientId,
      clientSecret: google.clientSecret,
      refreshToken,
      fetch: google.fetch,
      ...over,
    })

  it('POSTs grant_type=refresh_token with the refresh token, client id and secret to the token endpoint, as a form', async () => {
    const rt = google.issueRefreshToken()
    const before = google.refreshRequests.length
    const out = await refresh(rt)
    expect(out.accessToken).toMatch(/^at-/)
    expect(out.refreshToken).toBeNull()
    expect(google.refreshRequests.slice(before)).toEqual([
      {
        grant_type: 'refresh_token',
        refresh_token: rt,
        client_id: google.clientId,
        client_secret: google.clientSecret,
      },
    ])
    expect(google.calls.at(-1)).toEqual({ method: 'POST', url: `${FAKE_ENDPOINTS.tokenUrl}` })
  })

  it('returns the new refresh token when Google rotates it', async () => {
    const rt = google.issueRefreshToken()
    google.rotateRefreshTokens(true)
    try {
      const out = await refresh(rt)
      expect(out.refreshToken).toMatch(/^rt-/)
      expect(out.refreshToken).not.toBe(rt)
    } finally {
      google.rotateRefreshTokens(false)
    }
  })

  it('400 invalid_grant is the invalid_grant verdict', async () => {
    const rt = google.issueRefreshToken()
    google.revoke(rt)
    await expect(refresh(rt)).rejects.toMatchObject({ name: 'GoogleRefreshError', code: 'invalid_grant' })
  })

  // [[CHN748]] P6 ([[CHN737]] D10 amended): a token issued to another client is a verdict on the grant too.
  it('400 unauthorized_client is the invalid_grant verdict', async () => {
    const rt = google.issueRefreshToken()
    google.issuedToAnotherClient(rt)
    await expect(refresh(rt)).rejects.toMatchObject({ name: 'GoogleRefreshError', code: 'invalid_grant' })
  })

  it('unauthorized_client with another status stays oauth_error', async () => {
    const fetch = (async () =>
      Response.json({ error: 'unauthorized_client' }, { status: 401 })) as unknown as typeof globalThis.fetch
    await expect(refresh('rt', { fetch })).rejects.toMatchObject({ code: 'oauth_error' })
  })

  it('invalid_client, a 5xx and a network error are other codes, and no error message carries a token, the secret or provider text', async () => {
    const rt = google.issueRefreshToken()
    const errors: unknown[] = []
    for (const mode of ['invalid_client', 503, 'network'] as const) {
      google.failRefresh(mode)
      try {
        await refresh(rt)
        throw new Error('expected a failure')
      } catch (e) {
        errors.push(e)
      } finally {
        google.failRefresh(null)
      }
    }
    expect(errors.map((e) => (e as GoogleRefreshError).code)).toEqual([
      'oauth_error',
      'token_endpoint',
      'token_endpoint',
    ])
    for (const e of errors) {
      expect(e).toBeInstanceOf(GoogleRefreshError)
      for (const secret of [rt, google.clientSecret, 'secret provider text'])
        expect((e as Error).message).not.toContain(secret)
    }
  })

  it('a 200 without an access token is bad_response', async () => {
    const rt = google.issueRefreshToken()
    const fetch = (async () =>
      new Response('{"token_type":"Bearer"}', { status: 200 })) as unknown as typeof globalThis.fetch
    await expect(refresh(rt, { fetch })).rejects.toMatchObject({ code: 'bad_response' })
  })
})
