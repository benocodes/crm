// Test-only ([[CHN5]] D47 spirit, CHN140). A fake Google for the connect flow: the consent screen, the token endpoint, Google's JWKS
// and the two Gmail account endpoints, behind one injectable `fetch`. It mints ID tokens with a local key pair, so the vault's real
// verifier runs. Web APIs and `jose` only: the workerd smoke bundles this file. Not in the production barrel.
import { SignJWT, exportJWK, generateKeyPair, type JWK, type JWTPayload } from 'jose'

export const FAKE_GOOGLE_ORIGIN = 'https://fake-google.test'
export const FAKE_ENDPOINTS = {
  authorizeUrl: `${FAKE_GOOGLE_ORIGIN}/o/oauth2/v2/auth`,
  tokenUrl: `${FAKE_GOOGLE_ORIGIN}/token`,
  jwksUrl: `${FAKE_GOOGLE_ORIGIN}/oauth2/v3/certs`,
}
export const FAKE_GMAIL_BASE = `${FAKE_GOOGLE_ORIGIN}/gmail/v1/users/me`

const enc = new TextEncoder()
const b64url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
const sha256Url = async (s: string): Promise<string> =>
  b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(s))))

export interface FakeAccount {
  sub: string
  email: string
  emailVerified?: boolean
  /** The profile's history id (default '1000'). */
  historyId?: string
  /** `sendAs.list` entries. Default: only the primary. */
  sendAs?: Array<{ sendAsEmail: string; isPrimary?: boolean; verificationStatus?: string }>
}
export interface ConsentOptions {
  /** The scopes the person left ticked (default: all requested). */
  granted?: string[]
  /** Skip the refresh token (Google omits it without `prompt=consent`). */
  noRefreshToken?: boolean
  /** The ID token's claims, overridden. */
  idToken?: { aud?: string; iss?: string; emailVerified?: boolean; expired?: boolean }
  /** The person pressed Cancel: Google redirects with `error=access_denied`. */
  deny?: boolean
}
interface Grant {
  account: FakeAccount
  challenge: string
  redirectUri: string
  clientId: string
  scopes: string[]
  refreshToken: string | null
  idToken: NonNullable<ConsentOptions['idToken']>
  used: boolean
}

export class FakeGoogle {
  readonly calls: Array<{ method: string; url: string }> = []
  /** The refresh tokens handed out, so a test can assert none reached a row or a log in clear text. */
  readonly refreshTokens: string[] = []
  readonly accessTokens: string[] = []
  private readonly grants = new Map<string, Grant>()
  private account: FakeAccount | null = null
  private tokenFailure: number | null = null
  /** Refresh requests, as the form fields the vault sent (test-only: holds the refresh token the vault sent). */
  readonly refreshRequests: Array<Record<string, string>> = []
  private readonly validRefresh = new Set<string>()
  private readonly revoked = new Set<string>()
  private readonly foreign = new Set<string>()
  private refreshFailure: 'invalid_client' | 'network' | number | null = null
  private rotate = false
  /** The clock ID tokens are stamped with (epoch ms); a test that injects the app's clock sets this to follow it. */
  clock: () => number = () => Date.now()
  private n = 0
  private refreshCount = 0
  /** Watch and stop calls ([[CHN155]]): the bearer token and the JSON body Google would have parsed. */
  readonly watchRequests: Array<{ token: string; body: Record<string, unknown> }> = []
  readonly stopRequests: Array<{ token: string }> = []
  private watchFailure: { status: number; reason?: string; forRefreshToken?: string } | null = null
  private stopFailure: number | null = null
  /** The refresh token each access token was minted from (a per-connection failure keys on it). */
  private readonly accessToRefresh = new Map<string, string>()

  private constructor(
    readonly clientId: string,
    readonly clientSecret: string,
    private readonly privateKey: CryptoKey,
    private readonly jwk: JWK,
  ) {}

  static async create(opts: { clientId?: string; clientSecret?: string } = {}): Promise<FakeGoogle> {
    const { publicKey, privateKey } = await generateKeyPair('RS256', { extractable: true })
    const jwk = { ...(await exportJWK(publicKey)), kid: 'fake-google-1', alg: 'RS256', use: 'sig' }
    return new FakeGoogle(
      opts.clientId ?? 'fake-client-id.apps.test',
      opts.clientSecret ?? 'fake-client-secret',
      privateKey,
      jwk,
    )
  }

  /** The token endpoint answers this status (and no tokens) from now on. */
  failToken(status: number | null): void {
    this.tokenFailure = status
  }
  /** A refresh token Google would accept, as if a person had consented (setup for a capture test that skips the connect flow). */
  issueRefreshToken(): string {
    const rt = `rt-${crypto.randomUUID()}`
    this.refreshTokens.push(rt)
    this.validRefresh.add(rt)
    return rt
  }
  /** Google now answers `invalid_grant` for this refresh token (the person revoked access). */
  revoke(refreshToken: string): void {
    this.revoked.add(refreshToken)
  }
  /** This refresh token was issued to another OAuth client than the one that now asks: Google answers `400 unauthorized_client` ([[CHN748]] P6). */
  issuedToAnotherClient(refreshToken: string): void {
    this.foreign.add(refreshToken)
  }
  /** Refresh requests fail as `invalid_client`, with an HTTP status, or by a network error; null restores. */
  failRefresh(mode: 'invalid_client' | 'network' | number | null): void {
    this.refreshFailure = mode
  }
  /** A refresh response carries a NEW refresh token (the old one stays valid, as Google keeps it until used elsewhere). */
  rotateRefreshTokens(on: boolean): void {
    this.rotate = on
  }
  /** True for an access token this fake issued. */
  isAccessToken(t: string): boolean {
    return this.accessTokens.includes(t)
  }
  /** `users.watch` answers this status (with `reason` as `errors[].reason`) from now on; null restores. */
  failWatch(f: { status: number; reason?: string; forRefreshToken?: string } | null): void {
    this.watchFailure = f
  }
  /** `users.stop` answers this status from now on; null restores. */
  failStop(status: number | null): void {
    this.stopFailure = status
  }
  /** A token signed with this fake's Google key, as Google signs an ID or a push token. `header` overrides the protected header (alg, kid). */
  async signToken(payload: JWTPayload, header: { alg?: string; kid?: string } = {}): Promise<string> {
    return await new SignJWT(payload)
      .setProtectedHeader({ alg: 'RS256', kid: 'fake-google-1', ...header } as never)
      .sign(this.privateKey)
  }
  /** The account whose Gmail endpoints answer (set by `consent`). */
  signedInAs(account: FakeAccount): void {
    this.account = account
  }

  /**
   * The person opens the vault's authorize URL, picks an account and consents (or cancels). Returns the callback URL Google would
   * redirect the browser to. Checks what Google would check of the request: the client, the redirect URI and PKCE S256.
   */
  async consent(authorizeUrl: string, account: FakeAccount, opts: ConsentOptions = {}): Promise<string> {
    const url = new URL(authorizeUrl)
    if (`${url.origin}${url.pathname}` !== FAKE_ENDPOINTS.authorizeUrl)
      throw new Error(`not the fake Google authorize endpoint: ${url.origin}${url.pathname}`)
    const q = url.searchParams
    const need = (name: string): string =>
      q.get(name) ??
      (() => {
        throw new Error(`authorize URL lacks ${name}`)
      })()
    if (need('client_id') !== this.clientId) throw new Error('authorize URL names another client')
    if (need('response_type') !== 'code') throw new Error('response_type must be code')
    if (need('code_challenge_method') !== 'S256') throw new Error('PKCE S256 is required')
    const redirectUri = need('redirect_uri')
    const state = need('state')
    const callback = new URL(redirectUri)
    callback.searchParams.set('state', state)
    if (opts.deny) {
      callback.searchParams.set('error', 'access_denied')
      return callback.toString()
    }
    const requested = need('scope').split(' ')
    const code = `code-${++this.n}-${crypto.randomUUID()}`
    const refreshToken = opts.noRefreshToken ? null : `rt-${crypto.randomUUID()}`
    if (refreshToken) this.refreshTokens.push(refreshToken)
    this.grants.set(code, {
      account,
      challenge: need('code_challenge'),
      redirectUri,
      clientId: this.clientId,
      scopes: opts.granted ?? requested,
      refreshToken,
      idToken: opts.idToken ?? {},
      used: false,
    })
    this.account = account
    callback.searchParams.set('code', code)
    return callback.toString()
  }

  private json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  }

  /** The injectable `fetch`: only the fake origin answers; anything else throws, so a real Google call cannot happen. */
  readonly fetch: typeof fetch = async (input, init) => {
    const req = new Request(input as RequestInfo, init)
    const url = new URL(req.url)
    this.calls.push({ method: req.method, url: `${url.origin}${url.pathname}` })
    if (url.origin !== FAKE_GOOGLE_ORIGIN) throw new Error(`FakeGoogle: no network (${url.origin})`)
    if (url.pathname === '/oauth2/v3/certs') return this.json({ keys: [this.jwk] })
    if (url.pathname === '/token' && req.method === 'POST') return this.token(req)
    if (url.pathname === '/gmail/v1/users/me/profile') {
      if (!this.bearerOk(req)) return this.json({ error: { code: 401, status: 'UNAUTHENTICATED' } }, 401)
      return this.json({
        emailAddress: this.account!.email,
        messagesTotal: 10,
        threadsTotal: 5,
        historyId: this.account!.historyId ?? '1000',
      })
    }
    if (url.pathname === '/gmail/v1/users/me/watch' && req.method === 'POST') {
      if (!this.bearerOk(req)) return this.json({ error: { code: 401, status: 'UNAUTHENTICATED' } }, 401)
      this.watchRequests.push({
        token: (req.headers.get('authorization') ?? '').slice(7),
        body: JSON.parse((await req.text()) || '{}') as Record<string, unknown>,
      })
      const bearer = (req.headers.get('authorization') ?? '').slice(7)
      if (
        this.watchFailure &&
        (this.watchFailure.forRefreshToken === undefined ||
          this.accessToRefresh.get(bearer) === this.watchFailure.forRefreshToken)
      )
        return this.json(
          {
            error: {
              code: this.watchFailure.status,
              status: 'PERMISSION_DENIED',
              ...(this.watchFailure.reason ? { errors: [{ reason: this.watchFailure.reason }] } : {}),
            },
          },
          this.watchFailure.status,
        )
      return this.json({
        historyId: this.account?.historyId ?? '1000',
        expiration: String(this.clock() + 7 * 86_400_000),
      })
    }
    if (url.pathname === '/gmail/v1/users/me/stop' && req.method === 'POST') {
      if (!this.bearerOk(req)) return this.json({ error: { code: 401, status: 'UNAUTHENTICATED' } }, 401)
      this.stopRequests.push({ token: (req.headers.get('authorization') ?? '').slice(7) })
      if (this.stopFailure !== null)
        return this.json({ error: { code: this.stopFailure, status: 'INTERNAL' } }, this.stopFailure)
      return new Response(null, { status: 204 })
    }
    if (url.pathname === '/gmail/v1/users/me/settings/sendAs') {
      if (!this.bearerOk(req)) return this.json({ error: { code: 401, status: 'UNAUTHENTICATED' } }, 401)
      const a = this.account!
      const sendAs = a.sendAs ?? [{ sendAsEmail: a.email, isPrimary: true }]
      return this.json({ sendAs })
    }
    return this.json({ error: { code: 404, status: 'NOT_FOUND' } }, 404)
  }

  private bearerOk(req: Request): boolean {
    const auth = req.headers.get('authorization') ?? ''
    return auth.startsWith('Bearer ') && this.accessTokens.includes(auth.slice(7))
  }

  private async refresh(form: URLSearchParams): Promise<Response> {
    this.refreshRequests.push(Object.fromEntries(form.entries()))
    if (this.refreshFailure === 'network') throw new TypeError('fetch failed')
    if (typeof this.refreshFailure === 'number')
      return this.json({ error: 'backend_error', error_description: 'secret provider text' }, this.refreshFailure)
    const bad = (error: string, status = 400) => this.json({ error, error_description: 'secret provider text' }, status)
    if (this.foreign.has(form.get('refresh_token') ?? '')) return bad('unauthorized_client')
    if (
      this.refreshFailure === 'invalid_client' ||
      form.get('client_id') !== this.clientId ||
      form.get('client_secret') !== this.clientSecret
    )
      return bad('invalid_client', 401)
    const rt = form.get('refresh_token') ?? ''
    if (!this.validRefresh.has(rt) || this.revoked.has(rt)) return bad('invalid_grant')
    const access = `at-${crypto.randomUUID()}`
    this.accessTokens.push(access)
    this.accessToRefresh.set(access, rt)
    let next: string | null = null
    if (this.rotate) {
      next = `rt-${crypto.randomUUID()}`
      this.refreshTokens.push(next)
      this.validRefresh.add(next)
    }
    // As the real run's refresh answered ([[CHN5]] D82 f): `scope` (its order varies between calls), `expires_in`, `token_type`, an `id_token`, and no `refresh_token` unless rotating.
    const scopes = ['openid', 'email', 'https://www.googleapis.com/auth/gmail.readonly']
    const now = Math.floor(this.clock() / 1000)
    const idToken = await new SignJWT({
      azp: this.clientId,
      hd: 'vibase.test',
      email: 'owner@vibase.test',
      email_verified: true,
      at_hash: 'fake-at-hash',
      name: 'Fake Owner',
      given_name: 'Fake',
      family_name: 'Owner',
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'fake-google-1' })
      .setIssuer('https://accounts.google.com')
      .setAudience(this.clientId)
      .setSubject('fake-refresh-sub')
      .setIssuedAt(now)
      .setExpirationTime(now + 3600)
      .sign(this.privateKey)
    return this.json({
      access_token: access,
      expires_in: 3599,
      scope: (this.refreshCount++ % 2 === 0 ? scopes : [...scopes].reverse()).join(' '),
      token_type: 'Bearer',
      id_token: idToken,
      ...(next ? { refresh_token: next } : {}),
    })
  }

  private async token(req: Request): Promise<Response> {
    if (this.tokenFailure !== null)
      return this.json({ error: 'invalid_request', error_description: 'secret provider text' }, this.tokenFailure)
    const form = new URLSearchParams(await req.text())
    if (form.get('grant_type') === 'refresh_token') return await this.refresh(form)
    const grant = this.grants.get(form.get('code') ?? '')
    const bad = (error: string) => this.json({ error, error_description: 'secret provider text' }, 400)
    if (form.get('grant_type') !== 'authorization_code') return bad('unsupported_grant_type')
    if (!grant || grant.used) return bad('invalid_grant')
    if (form.get('client_id') !== this.clientId || form.get('client_secret') !== this.clientSecret)
      return bad('invalid_client')
    if (form.get('redirect_uri') !== grant.redirectUri) return bad('redirect_uri_mismatch')
    if ((await sha256Url(form.get('code_verifier') ?? '')) !== grant.challenge) return bad('invalid_grant')
    grant.used = true
    if (grant.refreshToken) this.validRefresh.add(grant.refreshToken)
    const access = `at-${crypto.randomUUID()}`
    this.accessTokens.push(access)
    const now = Math.floor(this.clock() / 1000)
    const o = grant.idToken
    const idToken = await new SignJWT({
      email: grant.account.email,
      email_verified: o.emailVerified ?? grant.account.emailVerified ?? true,
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'fake-google-1' })
      .setIssuer(o.iss ?? 'https://accounts.google.com')
      .setAudience(o.aud ?? grant.clientId)
      .setSubject(grant.account.sub)
      .setIssuedAt(now - 5)
      .setExpirationTime(o.expired ? now - 60 : now + 3600)
      .sign(this.privateKey)
    return this.json({
      access_token: access,
      expires_in: 3599,
      scope: grant.scopes.join(' '),
      token_type: 'Bearer',
      id_token: idToken,
      ...(grant.refreshToken ? { refresh_token: grant.refreshToken } : {}),
    })
  }
}
