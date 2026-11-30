// The five same-origin calls the auth pages make to Better Auth ([[UI246]] D3), with `fetch` and no client SDK. Every answer is reduced to what a page may use: a success carries the (narrowed)
// data, a failure carries the HTTP status and the machine `code` of a JSON body. A server `message` is never carried, so no page can render one; a network failure is status 0.
export interface ApiFailure {
  ok: false
  status: number
  code?: string
}
export type ApiResult<T> = { ok: true; data: T } | ApiFailure
export interface SessionUser {
  email: string
  name?: string
}

async function call(
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
  /** The one status that is a success, for a route whose contract names it; without it any `2xx` is. */
  only?: number,
): Promise<ApiResult<unknown>> {
  try {
    const res = await fetch(path, {
      method,
      credentials: 'include',
      ...(body === undefined
        ? {}
        : { headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) }),
    })
    const text = await res.text()
    let json: unknown
    try {
      json = text === '' ? undefined : JSON.parse(text)
    } catch {
      json = undefined
    }
    if (only === undefined ? res.ok : res.status === only) return { ok: true, data: json }
    // Better Auth's own endpoints answer `{ code, message }`; the OAuth and device endpoints answer `{ error, error_description }` ([[UI247]] D6): `error` is a machine code too, the description is text a page never shows.
    // Vibase's own `/auth/claim` answers `{ error: { code, message } }`.
    const failure = json as { code?: unknown; error?: unknown } | null | undefined
    const nested = (failure?.error as { code?: unknown } | null | undefined)?.code
    const code = [failure?.code, failure?.error, nested].find((v): v is string => typeof v === 'string')
    return code !== undefined ? { ok: false, status: res.status, code } : { ok: false, status: res.status }
  } catch {
    return { ok: false, status: 0 }
  }
}

const userOf = (json: unknown): SessionUser | undefined => {
  const u = (json as { user?: { email?: unknown; name?: unknown } } | null | undefined)?.user
  if (!u || typeof u.email !== 'string') return undefined
  return typeof u.name === 'string' ? { email: u.email, name: u.name } : { email: u.email }
}
/** The only URLs a page follows after an OAuth answer: `http:` or `https:`, absolute or relative to the page's origin ([[UI247]] D4). */
export function isFollowable(url: string): boolean {
  if (url === '') return false
  try {
    const u = new URL(url, location.origin)
    return u.protocol === 'http:' || u.protocol === 'https:'
  } catch {
    return false
  }
}
const redirectOf = (json: unknown): string | null | undefined => {
  const b = json as { redirect?: unknown; url?: unknown } | null | undefined
  if (b?.redirect !== true) return undefined
  return typeof b.url === 'string' && isFollowable(b.url) ? b.url : null
}
/** Adds the answered redirect to a success's data, or turns an unusable one into a failure (`invalid_redirect`). The raw answer is read from `raw`. */
function withRedirect<D extends object>(r: { ok: true; data: D }, raw: unknown): ApiResult<D & { redirect?: string }> {
  const target = redirectOf(raw)
  if (target === null) return { ok: false, status: 200, code: 'invalid_redirect' }
  return target === undefined ? r : { ok: true, data: { ...r.data, redirect: target } }
}
const withUser = (r: ApiResult<unknown>): ApiResult<{ user?: SessionUser }> => {
  if (!r.ok) return r
  const user = userOf(r.data)
  return { ok: true, data: user ? { user } : {} }
}

export const signUp = async (b: {
  name: string
  email: string
  password: string
  invitation_token: string
}): Promise<ApiResult<{ user?: SessionUser }>> =>
  withUser(
    await call('POST', '/auth/sign-up/email', {
      name: b.name,
      email: b.email,
      password: b.password,
      invitation_token: b.invitation_token,
    }),
  )
/**
 * [[UI247]] D6: with `oauthQuery` (the signed query of an OAuth flow, verbatim) the request carries it as `oauth_query`, and a success may answer `{ redirect: true, url }`: the data then holds the
 * validated URL (`isFollowable`). A redirect that is not followable is a failure, never a navigation.
 */
export const signIn = async (b: {
  email: string
  password: string
  oauthQuery?: string
  invitationToken?: string
  /** [[UI255]] D8: a cross-origin return target; Better Auth refuses it (403) unless its origin is trusted, and answers it as `url` when it is. */
  callbackURL?: string
}): Promise<ApiResult<{ user?: SessionUser; redirect?: string }>> => {
  // [[CORE302]] P1: the invitation token of a re-admission rides a header (Better Auth's sign-in body schema strips unknown fields).
  const raw = await call(
    'POST',
    '/auth/sign-in/email',
    {
      email: b.email,
      password: b.password,
      ...(b.oauthQuery === undefined ? {} : { oauth_query: b.oauthQuery }),
      ...(b.callbackURL === undefined ? {} : { callbackURL: b.callbackURL }),
    },
    b.invitationToken === undefined ? {} : { 'vibase-invitation': b.invitationToken },
  )
  const r = withUser(raw)
  return r.ok && raw.ok ? withRedirect(r, raw.data) : r
}
/**
 * [[CORE294]] D7: how a person may sign in here, from `/.well-known/vibase`'s `better-auth` block. Anything unreadable (a failed call, another shape) is password only: the Google button is shown only on an
 * explicit `google`.
 */
export async function getSignInMethods(): Promise<string[]> {
  const r = await call('GET', '/.well-known/vibase')
  const methods = r.ok
    ? (r.data as { auth?: { sign_in_methods?: unknown } } | null | undefined)?.auth?.sign_in_methods
    : undefined
  return Array.isArray(methods) ? methods.filter((m): m is string => typeof m === 'string') : ['password']
}
/** [[CORE304]] D2: whether discovery says a person can ask for a reset link here (`auth.self_service_reset === true`). Anything unreadable, absent or not exactly `true` is false: the "ask an owner" line stays. */
export async function getSelfServiceReset(): Promise<boolean> {
  const r = await call('GET', '/.well-known/vibase')
  return (
    r.ok &&
    (r.data as { auth?: { self_service_reset?: unknown } } | null | undefined)?.auth?.self_service_reset === true
  )
}
/** [[CORE304]] D7: `POST /auth/request-password-reset { email }`. The answer's body is never read (a known and an unknown address answer alike); only the status matters. */
export const requestPasswordReset = (email: string): Promise<ApiResult<unknown>> =>
  call('POST', '/auth/request-password-reset', { email })
/**
 * [[CORE294]] D8: starts Google sign-in. The body is exactly the callback URLs (success: `/app/home` unless the page passes a valid return target; failure: the vault's own `/app/sign-in`) and, on `/invite`, the invitation token; the answer is the Google URL to follow
 * (validated like every redirect: `http:` or `https:` only).
 */
export async function startGoogleSignIn(
  invitationToken?: string,
  callbackURL = '/app/home',
): Promise<ApiResult<{ redirect: string }>> {
  const r = await call('POST', '/auth/sign-in/social', {
    provider: 'google',
    callbackURL,
    errorCallbackURL: '/app/sign-in',
    ...(invitationToken === undefined ? {} : { invitation_token: invitationToken }),
  })
  if (!r.ok) return r
  const target = redirectOf(r.data)
  return typeof target === 'string'
    ? { ok: true, data: { redirect: target } }
    : { ok: false, status: 200, code: 'invalid_redirect' }
}
/** [[CORE733]] D2, D7: `GET /auth/claim`. Only a `200` with a boolean `claimable` is an answer; anything else is a failure, so no page ever guesses that an instance is claimable. */
export async function getClaimable(): Promise<ApiResult<boolean>> {
  const r = await call('GET', '/auth/claim', undefined, {}, 200)
  if (!r.ok) return r
  const claimable = (r.data as { claimable?: unknown } | null | undefined)?.claimable
  return typeof claimable === 'boolean'
    ? { ok: true, data: claimable }
    : { ok: false, status: 200, code: 'invalid_claim' }
}
/** [[CORE733]] D3: `POST /auth/claim { email }`. A success is the `201`'s invitation URL, followed like every answered URL (`isFollowable`). This route's error code is `error.code`. */
export async function claimInstance(email: string): Promise<ApiResult<{ url: string }>> {
  const r = await call('POST', '/auth/claim', { email }, {}, 201)
  if (!r.ok) return r
  const url = (r.data as { url?: unknown } | null | undefined)?.url
  return typeof url === 'string' && isFollowable(url)
    ? { ok: true, data: { url } }
    : { ok: false, status: 201, code: 'invalid_redirect' }
}
export const getSession = async (): Promise<ApiResult<{ user: SessionUser } | null>> => {
  const r = await call('GET', '/auth/get-session')
  if (!r.ok) return r
  const user = userOf(r.data)
  return { ok: true, data: user ? { user } : null }
}
export const signOut = (): Promise<ApiResult<unknown>> => call('POST', '/auth/sign-out', {})
export const resetPassword = (b: { newPassword: string; token: string }): Promise<ApiResult<unknown>> =>
  call('POST', '/auth/reset-password', { newPassword: b.newPassword, token: b.token })

const text = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined)

/** The answer of `GET /auth/device?user_code=`: claims a pending code for this session ([[UI247]] D3). `clientId` and `scope` come back only to the session that claimed it. */
export async function claimDeviceCode(
  userCode: string,
): Promise<ApiResult<{ status: string; clientId?: string; scope?: string }>> {
  const r = await call('GET', `/auth/device?user_code=${encodeURIComponent(userCode)}`)
  if (!r.ok) return r
  const b = (r.data ?? {}) as { status?: unknown; client_id?: unknown; scope?: unknown }
  const clientId = text(b.client_id)
  const scope = text(b.scope)
  return {
    ok: true,
    data: { status: text(b.status) ?? '', ...(clientId ? { clientId } : {}), ...(scope ? { scope } : {}) },
  }
}
export const approveDevice = (userCode: string): Promise<ApiResult<unknown>> =>
  call('POST', '/auth/device/approve', { userCode })
export const denyDevice = (userCode: string): Promise<ApiResult<unknown>> =>
  call('POST', '/auth/device/deny', { userCode })

/** An app's self-declared name (`GET /auth/oauth2/public-client`): text from an open registration, never trusted ([[UI247]] D4). */
export async function getClientName(clientId: string): Promise<ApiResult<{ name?: string }>> {
  const r = await call('GET', `/auth/oauth2/public-client?client_id=${encodeURIComponent(clientId)}`)
  if (!r.ok) return r
  const name = text((r.data as { client_name?: unknown } | null | undefined)?.client_name)
  return { ok: true, data: name ? { name } : {} }
}

/** [[CORE673]] D11, P3: `GET /auth/consent-bound`: what the signed-in account may approve for a connector (session cookie; `401` without one). The one list the server's consent hook narrows to. */
export async function getConsentBound(): Promise<ApiResult<{ kind: 'person' | 'agent'; scopes: string[] }>> {
  const r = await call('GET', '/auth/consent-bound')
  if (!r.ok) return r
  const d = r.data as { kind?: unknown; scopes?: unknown } | null | undefined
  if ((d?.kind !== 'person' && d?.kind !== 'agent') || !Array.isArray(d.scopes))
    return { ok: false, status: 200, code: 'invalid_bound' }
  return { ok: true, data: { kind: d.kind, scopes: d.scopes.filter((s): s is string => typeof s === 'string') } }
}

/** `POST /auth/oauth2/consent`: the signed query verbatim ([[UI247]] D4), and on Allow the `scope` the person switched on ([[UI449]] D6; Deny sends none). A success without a followable redirect is a failure. */
export async function submitConsent(
  accept: boolean,
  oauthQuery: string,
  scope?: string,
): Promise<ApiResult<{ redirect: string }>> {
  const r = await call('POST', '/auth/oauth2/consent', {
    accept,
    oauth_query: oauthQuery,
    ...(accept && scope !== undefined ? { scope } : {}),
  })
  if (!r.ok) return r
  const target = redirectOf(r.data)
  return typeof target === 'string'
    ? { ok: true, data: { redirect: target } }
    : { ok: false, status: 200, code: 'invalid_redirect' }
}
