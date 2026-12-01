import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { uuidv7 } from '@vibase/storage'
import { clerkUser, mintClerkToken } from '@vibase/api/test/clerk'
import { composeD1Worker } from './compose.js'
import { AUTH_BASE } from './test/auth-kit.js'
import { clerkKit, composeD1Worker as composeKitWorker, openWorkerD1, bootstrapD1 } from './test/kit.js'
import { INSTANCE, SETTINGS_URL, openSettingsKit, request, type SettingsKit } from './test/connector-settings-kit.js'

// [[CHN737]] D7 ([[CHN748]] group 1, P1): who may call GET, PUT and DELETE /connector-settings/gmail, on the composed Worker with real Better Auth tokens. A refused caller reads neither the settings
// nor the connections.
let k: SettingsKit
let worker: ReturnType<typeof composeD1Worker>

beforeAll(async () => {
  k = await openSettingsKit()
}, 30_000)
afterAll(() => k?.dispose())
beforeEach(async () => {
  for (const m of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {})
  await k.reset()
  worker = k.compose()
})

const METHODS = ['GET', 'PUT', 'DELETE'] as const
const VALID_PUT = {
  settings: { client_id: 'matrix.apps.googleusercontent.com' },
  secrets: { client_secret: 'matrix-secret' },
}

interface Caller {
  token?: string
  headers?: Record<string, string>
}
const callers: Record<string, () => Promise<Caller>> = {
  'no bearer': async () => ({}),
  'a cookie only': async () => ({ headers: { cookie: (await k.person('owner')).cookie } }),
  'an invalid bearer': async () => ({ token: 'aaaa.bbbb.cccc' }),
  'an API key': async () => ({ token: k.apiKey }),
  'an agent account’s session': async () => ({ token: await (await k.agentAccount(['contacts:read'])).session() }),
  'an agent’s OAuth token': async () => {
    const a = await k.agentAccount(['contacts:read'])
    return { token: (await k.kit.deviceTokens(a.cookie, 'vibase-cli', 'openid contacts:read')).access_token }
  },
  'the owner’s first-party OAuth token (vibase CLI)': async () => {
    const o = await k.person('owner')
    return { token: (await k.kit.deviceTokens(o.cookie, 'vibase-cli', 'openid contacts:read')).access_token }
  },
  'the owner’s third-party OAuth token (an MCP connector)': async () => {
    const o = await k.person('owner')
    const client = await k.kit.registerClient('Claude Desktop')
    return { token: (await k.kit.deviceTokens(o.cookie, client, 'openid contacts:read')).access_token }
  },
  'a member’s first-party OAuth token': async () => {
    const m = await k.person('member')
    return { token: (await k.kit.deviceTokens(m.cookie, 'vibase-cli', 'openid contacts:read')).access_token }
  },
  'a member’s session': async () => ({ token: await (await k.person('member')).session() }),
  'the owner’s session': async () => ({ token: await (await k.person('owner')).session() }),
}
const EXPECTED: Record<string, [number, string | undefined]> = {
  'no bearer': [401, 'unauthenticated'],
  'a cookie only': [401, 'unauthenticated'],
  'an invalid bearer': [401, 'unauthenticated'],
  'an API key': [403, 'user_required'],
  'an agent account’s session': [403, 'user_required'],
  'an agent’s OAuth token': [403, 'user_required'],
  'the owner’s first-party OAuth token (vibase CLI)': [403, 'session_required'],
  'the owner’s third-party OAuth token (an MCP connector)': [403, 'session_required'],
  'a member’s first-party OAuth token': [403, 'session_required'],
  'a member’s session': [403, 'owner_required'],
  'the owner’s session': [200, undefined],
}

const stored = () => k.controlSql('select connector, name, value from connector_settings')
const audits = () => k.controlSql("select action from control_audit where action like 'connector_settings.%'")

describe.each(Object.keys(EXPECTED))('%s', (name) => {
  it.each(METHODS)('%s answers P1’s status and code; a refusal reads nothing', async (method) => {
    const who = await callers[name]!()
    k.settingsStatements.length = 0
    k.connectionStatements.length = 0
    const res = await request(worker, method, SETTINGS_URL, {
      ...who,
      ...(method === 'PUT' ? { body: VALID_PUT } : {}),
    })
    const [status, code] = EXPECTED[name]!
    expect([res.status, res.body?.error?.code], res.text).toEqual([status, code])
    if (status === 200) {
      // The counters see what they count.
      expect(k.settingsStatements.length).toBeGreaterThan(0)
      expect(k.connectionStatements.length).toBeGreaterThan(0)
      return
    }
    expect([k.settingsStatements, k.connectionStatements]).toEqual([[], []])
    expect([await stored(), await audits()]).toEqual([[], []])
  })
})

describe('the credential and the organisation', () => {
  it('a 401 carries the WWW-Authenticate that /v1 carries', async () => {
    const [here, v1] = [await request(worker, 'GET', SETTINGS_URL), await request(worker, 'GET', '/meta/v1/me')]
    expect(here.headers.get('www-authenticate')).toBe(v1.headers.get('www-authenticate'))
    expect(here.headers.get('www-authenticate')).toBeTruthy()
  })

  it('an X-Organization-Id naming another organisation is 403 organization_forbidden, and reads nothing', async () => {
    const token = await (await k.person('owner')).session()
    k.settingsStatements.length = 0
    const res = await request(worker, 'GET', SETTINGS_URL, { token, headers: { 'x-organization-id': uuidv7() } })
    expect([res.status, res.body.error.code]).toEqual([403, 'organization_forbidden'])
    expect(k.settingsStatements).toEqual([])
  })

  it('another connector, and another method, are no route', async () => {
    const token = await (await k.person('owner')).session()
    for (const [method, path] of [
      ['GET', '/connector-settings/outlook'],
      ['POST', SETTINGS_URL],
      ['PATCH', SETTINGS_URL],
    ] as const) {
      const res = await request(worker, method, path, { token })
      expect([res.status, res.body.error.code], `${method} ${path}`).toEqual([404, 'not_found'])
    }
  })

  it('no operation reaches it: no OpenAPI entry on either surface', async () => {
    for (const surface of ['/api/v1/openapi.json', '/meta/v1/openapi.json']) {
      const res = await request(worker, 'GET', surface)
      expect(res.status).toBe(200)
      expect(res.text).not.toContain('connector-settings')
    }
  })
})

describe('CORS answers as /v1', () => {
  const preflight = (wk: ReturnType<typeof composeD1Worker>, path: string, origin: string, method: string) =>
    request(wk, 'OPTIONS', path, {
      headers: {
        origin,
        'access-control-request-method': method,
        'access-control-request-headers': 'authorization,content-type',
      },
    })
  const cors = (r: { status: number; headers: Headers }) => ({
    status: r.status,
    origin: r.headers.get('access-control-allow-origin'),
    headers: r.headers.get('access-control-allow-headers'),
    credentials: r.headers.get('access-control-allow-credentials'),
  })

  it.each([
    ['a listed origin', 'https://app.test', 'https://app.test'],
    ['the instance’s own origin, unlisted', AUTH_BASE, null],
    ['an unlisted origin', 'https://evil.test', null],
  ])('%s: the same preflight as /v1, with PUT allowed on this route only', async (_n, origin, allowed) => {
    const wk = k.compose({ CORS_ALLOWED_ORIGINS: 'https://app.test' })
    const here = await preflight(wk, SETTINGS_URL, origin, 'PUT')
    const v1 = await preflight(wk, '/meta/v1/me', origin, 'GET')
    expect(cors(here)).toEqual(cors(v1))
    expect(here.headers.get('access-control-allow-origin')).toBe(allowed)
    expect(here.headers.get('access-control-allow-methods')?.split(',')).toContain('PUT')
    expect(v1.headers.get('access-control-allow-methods')).toBe('GET,POST,PATCH,DELETE')
  })

  it('the instance’s own origin, listed, is allowed; an actual answer carries it', async () => {
    const wk = k.compose({ CORS_ALLOWED_ORIGINS: AUTH_BASE })
    expect((await preflight(wk, SETTINGS_URL, AUTH_BASE, 'PUT')).headers.get('access-control-allow-origin')).toBe(
      AUTH_BASE,
    )
    const res = await request(wk, 'GET', SETTINGS_URL, {
      token: await (await k.person('owner')).session(),
      headers: { origin: AUTH_BASE },
    })
    expect([res.status, res.headers.get('access-control-allow-origin')]).toEqual([200, AUTH_BASE])
  })
})

describe('Clerk (the alternative provider)', () => {
  it('the workspace authenticator’s owner may call; a member and an agent account may not', async () => {
    const w = await openWorkerD1()
    try {
      const ck = await clerkKit()
      await w.d1.prepare('drop table if exists d1_migrations').run()
      await bootstrapD1(w.d1, { organizationName: 'Clerk', agentName: 'seed', authOrgId: ck.issuer.issuer })
      const wk = composeKitWorker({ ...ck.env, DB: w.d1, ...INSTANCE }, { fetch: ck.fetch })
      const answers: unknown[] = []
      for (const role of ['owner', 'member', 'agent']) {
        const sub = `user_${role}`
        ck.profiles.set(sub, clerkUser({ id: sub, email: `${role}@x.test`, role }))
        const token = await mintClerkToken(ck.issuer, { sub, extra: { vibase_role: role } })
        const res = await request(wk, 'GET', SETTINGS_URL, { token })
        answers.push([role, res.status, res.body.error?.code])
      }
      // With no PUBLIC_BASE_URL (Better Auth always has one) the two URLs are built on the request's origin; with one, on it, its trailing slash dropped.
      const owner = await mintClerkToken(ck.issuer, { sub: 'user_owner', extra: { vibase_role: 'owner' } })
      const urls = async (base: string | undefined) => {
        const other = composeKitWorker({ ...ck.env, DB: w.d1, ...INSTANCE, PUBLIC_BASE_URL: base }, { fetch: ck.fetch })
        const { body } = await request(other, 'GET', SETTINGS_URL, { token: owner })
        return [body.redirect_uri, body.push_endpoint]
      }
      expect(await urls(undefined)).toEqual([`${AUTH_BASE}/oauth/callback/google`, `${AUTH_BASE}/inbound/gmail`])
      expect(await urls('https://crm.example/')).toEqual([
        'https://crm.example/oauth/callback/google',
        'https://crm.example/inbound/gmail',
      ])
      expect(answers).toEqual([
        ['owner', 200, undefined],
        ['member', 403, 'owner_required'],
        ['agent', 403, 'user_required'],
      ])
    } finally {
      await w.dispose()
    }
  }, 30_000)
})
