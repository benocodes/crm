import { describe, expect, it } from 'vitest'
import { GMAIL_SETTINGS_PATH } from '@vibase/api'
import { APP_GMAIL_SETTINGS_PATH, createApi } from './api.js'

// [[UI30]] D8: the three calls the page makes, nothing else, with a fresh token each and an `Authorization: Bearer` header.

const ORIGIN = 'https://api.acme.example'
type Call = { url: string; init: RequestInit }
const rig = (respond: () => Response) => {
  const calls: Call[] = []
  let n = 0
  const api = createApi({
    origin: ORIGIN,
    getToken: async () => `token-${++n}`,
    fetch: (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} })
      return respond()
    }) as typeof fetch,
  })
  return { api, calls }
}
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status })

describe('createApi', () => {
  it('me(): GET /meta/v1/me on the page origin with the bearer token', async () => {
    const { api, calls } = rig(() => json({ principal: { id: 'p', kind: 'user' } }))
    const r = await api.me()
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ principal: { id: 'p' } })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe(`${ORIGIN}/meta/v1/me`)
    expect(calls[0]!.init.method ?? 'GET').toBe('GET')
    expect(new Headers(calls[0]!.init.headers).get('authorization')).toBe('Bearer token-1')
    expect(calls[0]!.init.credentials).toBe('omit')
  })

  it('agents(): pages with after= and limit=200 until next_cursor is null, a token per page', async () => {
    const pages = [json({ data: [{ id: 'a' }], next_cursor: 'c1' }), json({ data: [{ id: 'b' }], next_cursor: null })]
    const { api, calls } = rig(() => pages.shift()!)
    const r = await api.agents()
    expect(r.body).toEqual([{ id: 'a' }, { id: 'b' }])
    expect(calls.map((c) => c.url)).toEqual([
      `${ORIGIN}/meta/v1/agents?limit=200`,
      `${ORIGIN}/meta/v1/agents?limit=200&after=c1`,
    ])
    expect(calls.map((c) => new Headers(c.init.headers).get('authorization'))).toEqual([
      'Bearer token-1',
      'Bearer token-2',
    ])
  })

  it('agents(): a non-2xx page ends the walk with that status', async () => {
    const pages = [json({ data: [{ id: 'a' }], next_cursor: 'c1' }), json({ error: {} }, 401)]
    const { api } = rig(() => pages.shift()!)
    const r = await api.agents()
    expect(r.status).toBe(401)
    expect(r.body).toBeNull()
  })

  // [[CHN861]]: the Connected accounts page's purge calls.
  it.each([
    ['connections()', 'connections', '/meta/v1/connections?limit=200'],
    ['disconnectedConnections()', 'disconnectedConnections', '/meta/v1/connections?limit=200&state=disconnected'],
    ['connectionPurges()', 'connectionPurges', '/meta/v1/connection-purges?limit=200'],
  ] as const)('%s: every page, the cursor passed back with the same query', async (_name, method, first) => {
    const pages = [json({ data: [{ id: 'a' }], next_cursor: 'c 1' }), json({ data: [{ id: 'b' }], next_cursor: null })]
    const { api, calls } = rig(() => pages.shift()!)
    const r = await api[method]()
    expect(r.body).toEqual([{ id: 'a' }, { id: 'b' }])
    expect(calls.map((c) => c.url)).toEqual([`${ORIGIN}${first}`, `${ORIGIN}${first}&after=c%201`])
  })

  it('connectionPurge() reads one record; purgeConnection() posts confirm as typed', async () => {
    const { api, calls } = rig(() => json({ id: 'p' }, 202))
    await api.connectionPurge('a/b')
    await api.purgeConnection('c/d', ' Amy@X.test ')
    expect(calls.map((c) => [c.init.method, c.url])).toEqual([
      ['GET', `${ORIGIN}/meta/v1/connection-purges/a%2Fb`],
      ['POST', `${ORIGIN}/meta/v1/connections/c%2Fd/purge`],
    ])
    expect(JSON.parse(calls[1]!.init.body as string)).toEqual({ confirm: ' Amy@X.test ' })
  })

  it('setDisabled(): PATCH /meta/v1/agents/{id} with {disabled}', async () => {
    const { api, calls } = rig(() => json({ id: 'x', disabled_at: 't' }))
    const r = await api.setDisabled('x/../y', true)
    expect(r.body).toMatchObject({ disabled_at: 't' })
    expect(calls[0]!.url).toBe(`${ORIGIN}/meta/v1/agents/${encodeURIComponent('x/../y')}`)
    expect(calls[0]!.init.method).toBe('PATCH')
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ disabled: true })
    expect(new Headers(calls[0]!.init.headers).get('content-type')).toBe('application/json')
  })

  it('no token: no request, status 401 (the page treats it as signed out)', async () => {
    const calls: unknown[] = []
    const api = createApi({
      origin: ORIGIN,
      getToken: async () => null,
      fetch: (async (...a: unknown[]) => void calls.push(a)) as unknown as typeof fetch,
    })
    expect((await api.me()).status).toBe(401)
    expect(calls).toEqual([])
  })

  it('an unparseable body on any status is a null body, not a throw', async () => {
    const { api } = rig(() => new Response('<html>', { status: 502 }))
    expect(await api.me()).toEqual({ status: 502, body: null })
  })
})

// [[UI461]] P4 (group 3): hasEnabledAgent follows the cursor until it finds an agent with disabled_at null or the list ends.
describe('hasEnabledAgent', () => {
  const agent = (id: string, disabled: string | null) => ({ id, disabled_at: disabled })
  const walk = (...pages: Response[]) => {
    const q = [...pages]
    return rig(() => q.shift()!)
  }
  it('an empty list is false after one request', async () => {
    const { api, calls } = walk(json({ data: [], next_cursor: null }))
    expect(await api.hasEnabledAgent()).toEqual({ status: 200, body: false })
    expect(calls).toHaveLength(1)
  })
  it('only disabled agents on every page is false (a disabled agent is not connected)', async () => {
    const { api, calls } = walk(
      json({ data: [agent('a', '2026-01-01')], next_cursor: 'c1' }),
      json({ data: [agent('b', '2026-01-02')], next_cursor: null }),
    )
    expect((await api.hasEnabledAgent()).body).toBe(false)
    expect(calls).toHaveLength(2)
  })
  it('an enabled agent on the first page stops the walk after one request', async () => {
    const { api, calls } = walk(json({ data: [agent('a', null)], next_cursor: 'c1' }))
    expect((await api.hasEnabledAgent()).body).toBe(true)
    expect(calls).toHaveLength(1)
  })
  it('an enabled agent only on the second page is found, with after= and a token per page', async () => {
    const { api, calls } = walk(
      json({ data: [agent('a', '2026-01-01')], next_cursor: 'c1' }),
      json({ data: [agent('b', null)], next_cursor: null }),
    )
    expect((await api.hasEnabledAgent()).body).toBe(true)
    expect(calls.map((c) => c.url)).toEqual([
      `${ORIGIN}/meta/v1/agents?limit=200`,
      `${ORIGIN}/meta/v1/agents?limit=200&after=c1`,
    ])
    expect(calls.map((c) => c.init.method ?? 'GET')).toEqual(['GET', 'GET'])
  })
  it('a non-2xx page ends the walk with that status and no answer', async () => {
    const { api } = walk(json({}, 403))
    expect(await api.hasEnabledAgent()).toEqual({ status: 403, body: null })
  })
  it('a cursor that never ends is bounded (100 requests), and the answer is false', async () => {
    const { api, calls } = rig(() => json({ data: [agent('a', '2026-01-01')], next_cursor: 'again' }))
    expect((await api.hasEnabledAgent()).body).toBe(false)
    expect(calls).toHaveLength(100)
  })
})

// [[UI467]] D2, D3, P5: the three calls the Connected accounts page makes.
describe('the Connected accounts calls', () => {
  it('connections(): pages /meta/v1/connections with limit=200 and after= until next_cursor is null', async () => {
    const pages = [json({ data: [{ id: 'a' }], next_cursor: 'c1' }), json({ data: [{ id: 'b' }], next_cursor: null })]
    const { api, calls } = rig(() => pages.shift()!)
    const r = await api.connections()
    expect(r.body).toEqual([{ id: 'a' }, { id: 'b' }])
    expect(calls.map((c) => c.url)).toEqual([
      `${ORIGIN}/meta/v1/connections?limit=200`,
      `${ORIGIN}/meta/v1/connections?limit=200&after=c1`,
    ])
  })

  it('connections(): a failed page ends the walk with its status and error code', async () => {
    const pages = [json({ data: [{ id: 'a' }], next_cursor: 'c1' }), json({ error: { code: 'boom' } }, 500)]
    const { api } = rig(() => pages.shift()!)
    expect(await api.connections()).toEqual({ status: 500, body: null, code: 'boom' })
  })

  it('identityAddress(): GET /api/v1/identities/{id} and the body is the identity value', async () => {
    const { api, calls } = rig(() => json({ id: 'i1', kind: 'email', value: 'ann@x.test' }))
    const r = await api.identityAddress('i 1')
    expect(r).toEqual({ status: 200, body: 'ann@x.test' })
    expect(calls[0]!.url).toBe(`${ORIGIN}/api/v1/identities/i%201`)
  })

  it('identityAddress(): a refusal is a null body with its status', async () => {
    const { api } = rig(() => json({ error: { code: 'insufficient_scope' } }, 403))
    expect(await api.identityAddress('i1')).toEqual({ status: 403, body: null, code: 'insufficient_scope' })
  })

  it('authorizeGmail(): POST /meta/v1/connections/authorize with exactly { provider: "google" }', async () => {
    const { api, calls } = rig(() => json({ authorize_url: 'https://accounts.google.test/o', expires_at: 't' }))
    const r = await api.authorizeGmail()
    expect(r.body).toMatchObject({ authorize_url: 'https://accounts.google.test/o' })
    expect(calls[0]!.url).toBe(`${ORIGIN}/meta/v1/connections/authorize`)
    expect(calls[0]!.init.method).toBe('POST')
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ provider: 'google' })
  })

  it('authorizeGmail(): a 501 carries its error code', async () => {
    const { api } = rig(() => json({ error: { code: 'provider_not_configured' } }, 501))
    expect(await api.authorizeGmail()).toEqual({ status: 501, body: null, code: 'provider_not_configured' })
  })

  // [[UI468]] D6 to D9.
  it('connection(): GET /meta/v1/connections/{id} with the id encoded', async () => {
    const { api, calls } = rig(() => json({ id: 'c1', capture_labels: ['INBOX'] }))
    const r = await api.connection('c 1')
    expect(r).toEqual({ status: 200, body: { id: 'c1', capture_labels: ['INBOX'] } })
    expect(calls[0]!.url).toBe(`${ORIGIN}/meta/v1/connections/c%201`)
    expect(calls[0]!.init.method).toBe('GET')
  })

  it('updateConnection(): PATCH with exactly the given body', async () => {
    const { api, calls } = rig(() => json({ id: 'c1' }))
    await api.updateConnection('c1', { contact_creation: 'none' })
    expect(calls[0]!.url).toBe(`${ORIGIN}/meta/v1/connections/c1`)
    expect(calls[0]!.init.method).toBe('PATCH')
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ contact_creation: 'none' })
  })

  it('updateConnection(): a refusal carries its code and the server message', async () => {
    const { api } = rig(() => json({ error: { code: 'validation_error', message: 'blocked_senders[0]: nope' } }, 400))
    expect(await api.updateConnection('c1', {})).toEqual({
      status: 400,
      body: null,
      code: 'validation_error',
      message: 'blocked_senders[0]: nope',
    })
  })

  it('syncConnection(): POST /meta/v1/connections/{id}/sync, no body', async () => {
    const { api, calls } = rig(() => json({ requested_at: 't' }, 202))
    expect(await api.syncConnection('c1')).toEqual({ status: 202, body: { requested_at: 't' } })
    expect(calls[0]!.url).toBe(`${ORIGIN}/meta/v1/connections/c1/sync`)
    expect(calls[0]!.init.method).toBe('POST')
    expect(calls[0]!.init.body).toBeUndefined()
  })

  it('deleteConnection(): DELETE; a 204 has no body and is a success status', async () => {
    const { api, calls } = rig(() => new Response(null, { status: 204 }))
    expect(await api.deleteConnection('c1')).toEqual({ status: 204, body: null })
    expect(calls[0]!.url).toBe(`${ORIGIN}/meta/v1/connections/c1`)
    expect(calls[0]!.init.method).toBe('DELETE')
  })
})

// [[CHN749]] group 3 and 4: the three connector-settings calls, and a refusal's own fields.
describe('createApi: the Gmail settings calls', () => {
  const view = { connector: 'gmail', source: 'database' }

  it("the app's copy of the route is @vibase/api's constant", () => {
    expect(APP_GMAIL_SETTINGS_PATH).toBe(GMAIL_SETTINGS_PATH)
  })
  const seen = (calls: Call[]) =>
    calls.map((c) => [
      c.init.method,
      c.url,
      c.init.credentials,
      c.init.body === undefined ? undefined : JSON.parse(c.init.body as string),
    ])

  it('GET, PUT with the body, and DELETE with and without confirm_reconnect, each with a fresh bearer and no cookies', async () => {
    const { api, calls } = rig(() => json(view))
    const body = { settings: { client_id: 'c', topic_name: null, push_subscription: null, push_service_account: null } }
    expect((await api.gmailSettings()).body).toEqual(view)
    await api.saveGmailSettings(body)
    await api.removeGmailSettings(false)
    await api.removeGmailSettings(true)
    const url = `${ORIGIN}/connector-settings/gmail`
    expect(seen(calls)).toEqual([
      ['GET', url, 'omit', undefined],
      ['PUT', url, 'omit', body],
      ['DELETE', url, 'omit', undefined],
      ['DELETE', `${url}?confirm_reconnect=true`, 'omit', undefined],
    ])
    expect(calls.map((c) => new Headers(c.init.headers).get('authorization'))).toEqual(
      [1, 2, 3, 4].map((n) => `Bearer token-${n}`),
    )
  })

  it('a refusal carries error.details and error.connections', async () => {
    const details = [{ setting: 'client_id', message: 'client_id: nope' }]
    const { api } = rig(() => json({ error: { code: 'validation_error', message: 'm', details } }, 400))
    expect(await api.gmailSettings()).toEqual({
      status: 400,
      body: null,
      code: 'validation_error',
      message: 'm',
      details,
    })
    const second = rig(() => json({ error: { code: 'connections_exist', message: 'm', connections: 2 } }, 409))
    expect(await second.api.removeGmailSettings(false)).toEqual({
      status: 409,
      body: null,
      code: 'connections_exist',
      message: 'm',
      connections: 2,
    })
  })

  it('details of another shape and a non-numeric count are left out', async () => {
    const { api } = rig(() =>
      json({ error: { code: 'x', details: [{ setting: 1, message: 'm' }], connections: '2' } }, 400),
    )
    expect(await api.gmailSettings()).toEqual({ status: 400, body: null, code: 'x' })
  })
})

// [[CORE880]]: the erasure page's requests.
describe('createApi: erasures', () => {
  const urls = (calls: Call[]) => calls.map((c) => `${c.init.method} ${c.url.slice(ORIGIN.length)}`)
  it('each call’s method, path, query and body', async () => {
    const { api, calls } = rig(() => json({ data: [], next_cursor: null }))
    await api.identitiesByAddress('a+b@x.test')
    await api.contactsByName('A&B *c')
    await api.contact('c/1')
    await api.erasurePreview('c1')
    await api.erasure('e/1')
    await api.erasures()
    const body = { contact_id: 'c1', confirm: ' x ', expected_counts: { erase: {}, keep: {}, cleared: { links: 1 } } }
    await api.createErasure(body)
    expect(urls(calls)).toEqual([
      'GET /api/v1/identities?kind=email&value=a%2Bb%40x.test',
      'GET /api/v1/contacts?name=ilike.*A%26B+*c*&limit=20',
      'GET /api/v1/contacts/c%2F1',
      'POST /meta/v1/erasures/preview',
      'GET /meta/v1/erasures/e%2F1',
      'GET /meta/v1/erasures?sort=created_at&order=desc&limit=50',
      'POST /meta/v1/erasures',
    ])
    expect(JSON.parse(calls[3]!.init.body as string)).toEqual({ contact_id: 'c1' })
    expect(JSON.parse(calls[6]!.init.body as string)).toEqual(body)
  })
  it('a refusal carries error.preview, and nothing else of the error past the code and message', async () => {
    const entries = [{ list: 'keep', type: 'notes', id: 'n' }]
    const { api } = rig(() => json({ error: { code: 'x', message: 'm', preview: { counts: {} }, entries } }, 409))
    const r = await api.createErasure({
      contact_id: 'c',
      confirm: 'a',
      expected_counts: { erase: {}, keep: {}, cleared: {} },
    })
    expect(r).toMatchObject({ status: 409, code: 'x', message: 'm', preview: { counts: {} } })
    expect(r).not.toHaveProperty('entries')
  })
})
