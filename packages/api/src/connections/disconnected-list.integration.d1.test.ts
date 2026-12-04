import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { uuidv7 } from '@vibase/storage'
import { createApp } from '../rest/app.js'
import { openD1Engine, type Engine } from '../test/engines.js'
import { fixedGmailLoader } from '../test/gmail-loader.js'
import { SEED_AT } from '../test/insert.js'
import { fakeUserAuthenticator, mintTestUserToken } from '../test/user-auth.js'
import { parseGmailConfig } from './config.js'

// [[CHN857]] D4 (P1, P2, P3): `connections.list?state=` and `disconnected_at`, over REST and MCP on local D1.
const CONFIG = parseGmailConfig({
  GOOGLE_CLIENT_ID: 'fake-client-id.apps.test',
  GOOGLE_CLIENT_SECRET: 'fake-client-secret',
  OAUTH_STATE_SECRET: 'state-secret-for-tests',
  CREDENTIALS_KEY: Buffer.from(new Uint8Array(32).fill(3)).toString('base64'),
}).config!

let e: Engine
let app: ReturnType<typeof createApp>
beforeAll(async () => {
  e = await openD1Engine()
})
afterAll(async () => {
  await e.close()
})
beforeEach(async () => {
  await e.reset()
  app = createApp({
    storage: () => e.binding,
    credentials: e.credentials,
    userAuthenticator: fakeUserAuthenticator(),
    gmail: {
      session: { mode: 'state-only' },
      ...fixedGmailLoader({ config: CONFIG }),
      credentials: e.credentials!,
      instances: { create: async () => {} },
    } as never,
  })
})

const call = async (method: string, path: string, scopes = ['connections:read'], body?: unknown) => {
  const token = mintTestUserToken({ userId: e.userId, organizationId: e.organizationId, scopes, kind: 'user' })
  const res = await app.request(`https://vibase.test${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  return { status: res.status, body: text ? (JSON.parse(text) as any) : null }
}
const list = async (query = '') => {
  const res = await call('GET', `/meta/v1/connections${query}`)
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  return res.body as { data: any[]; next_cursor: string | null }
}
const ids = (page: { data: any[] }) => page.data.map((c) => c.id)
const refusal = async (query: string) => {
  const res = await call('GET', `/meta/v1/connections${query}`)
  return [res.status, res.body.error?.code]
}

let n = 0
async function seed(over: Record<string, unknown> = {}): Promise<string> {
  n++
  const identity = await e.insert('identities', {
    kind: 'email',
    value: `own-${n}@vibase.test`,
    contact_id: null,
    own: true,
  })
  const row = await e.insert('connections', {
    id: uuidv7(),
    provider: 'google',
    account_id: `sub-${n}`,
    identity_id: identity.id,
    owner_id: e.userId,
    status: 'active',
    granted_scopes: ['openid', 'email'],
    connected_at: SEED_AT,
    ...over,
  })
  return String(row.id)
}
const OLD = '2026-11-01T10:00:00.000Z'
const NEW = '2026-11-03T10:00:00.000Z'
/** Two live rows; three disconnected: one older, then two sharing an instant (the id tie), two of one account. */
async function several() {
  const live = [await seed(), await seed()]
  const first = await seed({ account_id: 'sub-twice', deleted_at: OLD })
  const tieLow = await seed({ account_id: 'sub-twice', deleted_at: NEW, status: 'reauth_required' })
  const tieHigh = await seed({ deleted_at: NEW })
  return { live, newestFirst: [tieHigh, tieLow, first], first, tieLow, tieHigh }
}

describe('connections.list state (matrix)', () => {
  it.each([
    ['absent', ''],
    ['connected', '?state=connected'],
  ])('state %s with no rows is an empty page', async (_name, query) => {
    await seed({ deleted_at: OLD })
    expect(await list(query)).toEqual({ data: [], next_cursor: null })
  })

  it('state disconnected with no rows of that state is an empty page', async () => {
    await seed()
    expect(await list('?state=disconnected')).toEqual({ data: [], next_cursor: null })
  })

  it.each([
    ['absent', ''],
    ['connected', '?state=connected'],
  ])('state %s lists only the live rows, in ascending id order with an id cursor', async (_name, query) => {
    const s = await several()
    expect(ids(await list(query))).toEqual(s.live)
    const page = await list(`?limit=1${query.replace('?', '&')}`)
    expect(page.next_cursor).toBe(s.live[0])
  })

  it('state disconnected lists only soft-deleted rows, newest disconnected first, ties by id descending', async () => {
    const s = await several()
    const page = await list('?state=disconnected')
    expect(ids(page)).toEqual(s.newestFirst)
    expect(page.data.filter((c) => c.account_id === 'sub-twice').map((c) => c.id)).toEqual([s.tieLow, s.first])
    expect(page.next_cursor).toBeNull()
  })

  it.each([1, 2])('state disconnected pages with a cursor at limit %i', async (limit) => {
    const s = await several()
    const seen: string[] = []
    let after = ''
    for (let pages = 0; pages < 4; pages++) {
      const page = await list(`?state=disconnected&limit=${limit}${after}`)
      seen.push(...ids(page))
      if (page.next_cursor === null) break
      after = `&after=${encodeURIComponent(page.next_cursor)}`
    }
    expect(seen).toEqual(s.newestFirst)
  })

  it('accepts a column filter and an explicit sort under disconnected, and pages that sort', async () => {
    const s = await several()
    expect(ids(await list('?state=disconnected&status=reauth_required'))).toEqual([s.tieLow])
    const sorted = '?state=disconnected&sort=id&order=asc&limit=2'
    const page = await list(sorted)
    expect(ids(page)).toEqual([s.first, s.tieLow])
    const next = await list(`${sorted}&after=${encodeURIComponent(page.next_cursor!)}`)
    expect(ids(next)).toEqual([s.tieHigh])
  })

  it('refuses an unknown state as an invalid query', async () => {
    expect(await refusal('?state=deleted')).toEqual([400, 'validation_error'])
    expect(await refusal('?state=')).toEqual([400, 'validation_error'])
    expect(await refusal('?state=connected&state=disconnected')).toEqual([400, 'validation_error'])
  })

  it.each([
    ['', ''],
    ['&sort=id&order=asc', '&sort=id&order=asc'],
    ['&sort=created_at&order=desc', '&sort=created_at&order=desc'],
  ])('refuses a cursor of one state under the other (%s)', async (sort) => {
    await several()
    const connected = (await list(`?limit=1${sort}`)).next_cursor!
    const disconnected = (await list(`?state=disconnected&limit=1${sort}`)).next_cursor!
    expect(await refusal(`?state=disconnected${sort}&after=${encodeURIComponent(connected)}`)).toEqual([
      400,
      'invalid_cursor',
    ])
    expect(await refusal(`?after=${encodeURIComponent(disconnected)}${sort}`)).toEqual([400, 'invalid_cursor'])
    expect(await refusal(`?state=connected&after=${encodeURIComponent(disconnected)}${sort}`)).toEqual([
      400,
      'invalid_cursor',
    ])
  })

  it('needs connections:read, whatever the state', async () => {
    const res = await call('GET', '/meta/v1/connections?state=disconnected', ['connections:write'])
    expect([res.status, res.body.error.code]).toEqual([403, 'insufficient_scope'])
  })

  it('is a parameter of connections.list only', async () => {
    const res = await call('GET', '/api/v1/contacts?state=disconnected', ['contacts:read'])
    expect([res.status, res.body.error.message]).toEqual([400, 'unknown filter: state'])
  })
})

describe('disconnected_at and the reads by id (D4)', () => {
  it('is null on a live row and the instant of the disconnect on a disconnected one, with the derived sync fields empty', async () => {
    const id = await seed()
    await e.insert('connection_sync_state', { connection_id: id, last_error_code: 'x', last_error_at: SEED_AT })
    await e.insert('connection_sync_cursors', { connection_id: id, cursor: '1', last_synced_at: SEED_AT })
    await e.insert('connection_capture_labels', { connection_id: id, label_id: 'INBOX' })
    expect((await list()).data[0].disconnected_at).toBeNull()
    expect((await call('GET', `/meta/v1/connections/${id}`)).body.disconnected_at).toBeNull()
    expect((await call('DELETE', `/meta/v1/connections/${id}`, ['connections:write'])).status).toBe(204)
    const stored = (await e.rows('connections'))[0]!.deleted_at
    expect(stored).toEqual(expect.any(String))
    expect((await list('?state=disconnected')).data[0]).toMatchObject({
      id,
      disconnected_at: stored,
      status: 'active',
      syncing: false,
      last_synced_at: null,
      last_error_code: null,
      capture_labels: ['INBOX'],
    })
  })

  it('never appears in an event', async () => {
    const id = await seed()
    await call('DELETE', `/meta/v1/connections/${id}`, ['connections:write'])
    const event = (await e.rows('events')).find((x) => x.type === 'connection.deleted')!
    expect(JSON.stringify(event.before)).not.toContain('disconnected_at')
  })

  it('is described in schema.get', async () => {
    const schema = (await call('GET', '/meta/v1/schema', ['schema:read'])).body
    const table = (schema.tables as any[]).find((t) => t.name === 'connections')
    const field = table.derived.find((d: any) => d.name === 'disconnected_at')
    expect(field.description).toContain('null while connected')
  })

  it('get, update, sync and delete answer 404 for a disconnected id, which the list still shows', async () => {
    const id = await seed({ deleted_at: OLD })
    expect(ids(await list('?state=disconnected'))).toEqual([id])
    const answers = [
      await call('GET', `/meta/v1/connections/${id}`),
      await call('PATCH', `/meta/v1/connections/${id}`, ['connections:write'], { contact_creation: 'none' }),
      await call('POST', `/meta/v1/connections/${id}/sync`, ['connections:write']),
      await call('DELETE', `/meta/v1/connections/${id}`, ['connections:write']),
    ]
    expect(answers.map((a) => [a.status, a.body.error.code])).toEqual(Array(4).fill([404, 'not_found']))
  })
})

describe('over MCP', () => {
  const rpc = async (method: string, params: unknown) => {
    const res = await call('POST', '/mcp', ['connections:read'], { jsonrpc: '2.0', id: 1, method, params })
    expect(res.status).toBe(200)
    return res.body.result
  }
  it('connections_list takes state and answers disconnected_at', async () => {
    const id = await seed({ deleted_at: OLD })
    await seed()
    const tool = (await rpc('tools/list', {})).tools.find((t: any) => t.name === 'connections_list')
    expect(tool.inputSchema.properties.state.enum).toEqual(['connected', 'disconnected'])
    const out = await rpc('tools/call', { name: 'connections_list', arguments: { state: 'disconnected' } })
    expect(out.isError).toBeFalsy()
    const answer = JSON.parse(out.content[0].text)
    expect(answer.data).toEqual([expect.objectContaining({ id, disconnected_at: OLD })])
  })
})
