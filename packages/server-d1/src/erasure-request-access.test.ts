import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { uuidv7 } from '@vibase/storage'
import { composeD1Worker } from './compose.js'
import { openSettingsKit, request, type Person, type SettingsKit } from './test/connector-settings-kit.js'

// [[CORE898]] group 1 ([[CORE875]] D10, D12; 885.3, 898.3): who may ask for an erasure, on the composed Worker with real Better Auth tokens and API keys,
// over REST and MCP. Every refusal writes nothing: every table's rows are counted equal, and the event log with them.
let k: SettingsKit
let worker: ReturnType<typeof composeD1Worker>
let owner: Person
let member: Person
let contact: string

beforeAll(async () => {
  k = await openSettingsKit()
}, 30_000)
afterAll(() => k?.dispose())
beforeEach(async () => {
  for (const m of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {})
  await k.reset()
  worker = k.compose()
  owner = await k.person('owner')
  member = await k.person('member')
  contact = uuidv7()
  await k.w.d1
    .prepare("insert into contacts (id, name, created_by, created_at, updated_at) values (?, 'Ann', ?, ?, ?)")
    .bind(contact, owner.id, '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z')
    .run()
})

const URL = '/meta/v1/erasures'
/** What a page sends: the owner's own preview's counts. */
async function body() {
  const seen = await request(worker, 'POST', `${URL}/preview`, {
    token: await owner.session(),
    body: { contact_id: contact },
  })
  expect(seen.status, seen.text).toBe(200)
  return { contact_id: contact, confirm: contact, expected_counts: seen.body.counts }
}
const create = (token: string | undefined, args: unknown, on = worker) =>
  request(on, 'POST', URL, { ...(token ? { token } : {}), body: args })
const mcp = (token: string, args: unknown, on = worker) =>
  request(on, 'POST', '/mcp', {
    token,
    headers: { accept: 'application/json, text/event-stream' },
    body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'erasures_create', arguments: args } },
  })

async function counted() {
  const tables = await k.sql<{ name: string }>(
    "select name from sqlite_master where type = 'table' and name not glob '_cf*' order by name",
  )
  const rows: Record<string, number> = {}
  for (const { name } of tables) rows[name] = (await k.sql<{ n: number }>(`select count(*) as n from "${name}"`))[0]!.n
  expect(Object.keys(rows)).toEqual(expect.arrayContaining(['contacts', 'erasures', 'events']))
  return {
    rows,
    events: await k.sql('select * from events order by seq'),
    contacts: await k.sql('select * from contacts order by id'),
  }
}

const deviceToken = async (person: { cookie: string }, client: string, scope = 'openid contacts:write') =>
  (await k.kit.deviceTokens(person.cookie, client, scope)).access_token

/** A connector's first call records its delegated agent: made before the counts, so only the request's own writes would show. */
const signedIn = async (token: string) => {
  expect((await request(worker, 'GET', '/meta/v1/me', { token })).status).toBe(200)
  return token
}

/** Every refused token caller, with the code it gets. */
const callers: Record<string, [() => Promise<string>, number, string]> = {
  'a member holding contacts:write': [() => member.session(), 403, 'owner_required'],
  'an API key agent holding contacts:write': [
    async () => {
      await k.w.d1.prepare('update agents set scopes = \'["contacts:write","contacts:read"]\'').run()
      return k.apiKey
    },
    403,
    'user_required',
  ],
  'an agent account’s session': [
    async () => (await k.agentAccount(['contacts:write'])).session(),
    403,
    'user_required',
  ],
  'the owner’s CLI token holding contacts:write': [() => deviceToken(owner, 'vibase-cli'), 403, 'session_required'],
  'the owner’s CLI token without contacts:write': [
    () => deviceToken(owner, 'vibase-cli', 'openid contacts:read'),
    403,
    'session_required',
  ],
  'a connector’s delegated token': [
    async () =>
      signedIn(await deviceToken(owner, await k.kit.registerClient('Claude Desktop'), 'openid contacts:read')),
    403,
    'session_required',
  ],
}

describe('who may ask (REST)', () => {
  it('the workspace owner in a session: 202 with the queued record', async () => {
    const args = await body()
    const res = await create(await owner.session(), args)
    expect(res.status, res.text).toBe(202)
    expect(res.body).toMatchObject({ contact_ids: [contact], status: 'queued', created_by: owner.id })
    const read = await request(worker, 'GET', `${URL}/${res.body.id}`, { token: await owner.session() })
    expect(read.body).toEqual({ ...res.body, failure: null }) // [[CORE932]]: a read carries `failure`, the 202 answer does not
  })

  it.each(Object.keys(callers))('%s is refused and nothing is written', async (name) => {
    const [token, status, code] = callers[name]!
    const args = await body()
    const t = await token()
    const before = await counted()
    const res = await create(t, args)
    expect([res.status, res.body?.error?.code], res.text).toEqual([status, code])
    expect(await counted()).toEqual(before)
  })

  it('no credential is 401', async () => {
    const args = await body()
    const before = await counted()
    const res = await create(undefined, args)
    expect([res.status, res.body.error.code]).toEqual([401, 'unauthenticated'])
    expect(await counted()).toEqual(before)
  })

  it('who is asking is judged before the body: a member’s nonsense is owner_required, the owner’s is validation_error', async () => {
    for (const [token, status, code] of [
      [await member.session(), 403, 'owner_required'],
      [await deviceToken(owner, 'vibase-cli'), 403, 'session_required'],
      [await owner.session(), 400, 'validation_error'],
    ] as const) {
      const res = await create(token, { nonsense: true })
      expect([res.status, res.body.error.code], res.text).toEqual([status, code])
    }
  })
})

describe('proposing it', () => {
  it('action_requests.create naming erasures.create is operation_not_proposable, and the proposable list does not offer it', async () => {
    const token = await owner.session()
    const args = await body()
    const before = await counted()
    const res = await request(worker, 'POST', '/api/v1/action-requests', {
      token,
      body: { operation: 'erasures.create', arguments: args, reason: 'they asked' },
    })
    expect([res.status, res.body.error.code], res.text).toEqual([400, 'operation_not_proposable'])
    expect(await counted()).toEqual(before)
    const doc = await request(worker, 'GET', '/api/v1/openapi.json')
    const offered =
      doc.body.paths['/api/v1/action-requests'].post.requestBody.content['application/json'].schema.properties.operation
        .enum
    expect(offered).not.toContain('erasures.create')
  })
})

describe('MCP tools/call', () => {
  it('the workspace owner’s session gets the queued record', async () => {
    const args = await body()
    const res = await mcp(await owner.session(), args)
    expect(res.status, res.text).toBe(200)
    expect(res.body.result.isError, res.text).toBeFalsy()
    expect(res.body.result.structuredContent).toMatchObject({ contact_ids: [contact], status: 'queued' })
    expect(await k.sql('select count(*) as n from erasures')).toEqual([{ n: 1 }])
  })

  it.each(Object.keys(callers))('%s is refused and nothing is written', async (name) => {
    const [token, , code] = callers[name]!
    const args = await body()
    const t = await token()
    const before = await counted()
    const res = await mcp(t, args)
    expect(res.status, res.text).toBe(200)
    expect([res.body.result.isError, res.body.result.structuredContent.error.code], res.text).toEqual([true, code])
    expect(await counted()).toEqual(before)
  })

  it('no credential is 401', async () => {
    const before = await counted()
    const res = await request(worker, 'POST', '/mcp', {
      headers: { accept: 'application/json, text/event-stream' },
      body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'erasures_create', arguments: {} } },
    })
    expect(res.status, res.text).toBe(401)
    expect(await counted()).toEqual(before)
  })
})

describe('on --auth none there is no signed-in person', () => {
  it('an API key is user_required and a session token is not accepted, over REST and MCP; nothing is written', async () => {
    const args = await body()
    const session = await owner.session()
    await k.w.d1.prepare('update agents set scopes = \'["contacts:write","contacts:read"]\'').run()
    const none = k.compose({ AUTH_PROVIDER: undefined, AUTH_SECRET: undefined })
    const before = await counted()
    const key = await create(k.apiKey, args, none)
    expect([key.status, key.body.error?.code], key.text).toEqual([403, 'user_required'])
    const person = await create(session, args, none)
    expect([person.status, person.body.error?.code], person.text).toEqual([401, 'unauthenticated'])
    const tool = await mcp(k.apiKey, args, none)
    expect(tool.body.result.structuredContent.error.code, tool.text).toBe('user_required')
    expect(await counted()).toEqual(before)
  })
})
