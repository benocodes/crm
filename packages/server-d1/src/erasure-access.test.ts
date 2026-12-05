import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { uuidv7 } from '@vibase/storage'
import { composeD1Worker } from './compose.js'
import { openSettingsKit, request, type Person, type SettingsKit } from './test/connector-settings-kit.js'

// [[CORE885]] group 1 ([[CORE875]] D10, 885.3): who may preview an erasure, on the composed Worker with real Better Auth tokens and API keys, over REST and
// MCP. The CLI's token is an OAuth-client token (885.7). Every call, the allowed one included, writes nothing: every table's rows are counted equal.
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

const URL = '/meta/v1/erasures/preview'
const preview = (token: string | undefined, id = contact) =>
  request(worker, 'POST', URL, { ...(token ? { token } : {}), body: { contact_id: id } })
const mcp = (token: string, id = contact) =>
  request(worker, 'POST', '/mcp', {
    token,
    headers: { accept: 'application/json, text/event-stream' },
    body: {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'erasures_preview', arguments: { contact_id: id } },
    },
  })

/** The rows of every table, and the event log. */
async function counted() {
  const tables = await k.sql<{ name: string }>(
    "select name from sqlite_master where type = 'table' and name not glob '_cf*' order by name",
  )
  const rows: Record<string, number> = {}
  for (const { name } of tables) rows[name] = (await k.sql<{ n: number }>(`select count(*) as n from "${name}"`))[0]!.n
  expect(Object.keys(rows)).toEqual(expect.arrayContaining(['contacts', 'erasures', 'events']))
  return { rows, events: await k.sql('select * from events order by seq') }
}

const deviceToken = async (person: { cookie: string }, client: string, scope = 'openid contacts:write') =>
  (await k.kit.deviceTokens(person.cookie, client, scope)).access_token

/** A connector's first call records its delegated agent: made before the counts, so only the preview's own writes would show. */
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

describe('who may preview (REST)', () => {
  it('the workspace owner in a session: 200, and nothing is written', async () => {
    const token = await owner.session()
    const before = await counted()
    const res = await preview(token)
    expect(res.status, res.text).toBe(200)
    expect(res.body.person).toEqual({
      contact_id: contact,
      name: 'Ann',
      contacts: [{ id: contact, name: 'Ann' }],
      identities: [],
    })
    expect(await counted()).toEqual(before)
  })

  it.each(Object.keys(callers))('%s is refused and nothing is written', async (name) => {
    const [token, status, code] = callers[name]!
    const t = await token()
    const before = await counted()
    const res = await preview(t)
    expect([res.status, res.body?.error?.code], res.text).toEqual([status, code])
    expect(await counted()).toEqual(before)
  })

  it('the member, the API key and the CLI token do hold contacts:write: their refusals are not scope refusals', async () => {
    for (const name of [
      'a member holding contacts:write',
      'an API key agent holding contacts:write',
      'the owner’s CLI token holding contacts:write',
    ]) {
      const me = await request(worker, 'GET', '/meta/v1/me', { token: await callers[name]![0]() })
      expect(me.body.active_organization.scopes, me.text).toContain('contacts:write')
    }
  })

  it('no credential is 401', async () => {
    const before = await counted()
    const res = await preview(undefined)
    expect([res.status, res.body.error.code]).toEqual([401, 'unauthenticated'])
    expect(await counted()).toEqual(before)
  })

  it('who is asking is judged before the contact: an unknown id gets the same refusal, and only the owner a 404', async () => {
    const unknown = uuidv7()
    for (const [token, status, code] of [
      [await member.session(), 403, 'owner_required'],
      [await deviceToken(owner, 'vibase-cli'), 403, 'session_required'],
      [await owner.session(), 404, 'not_found'],
    ] as const) {
      const res = await preview(token, unknown)
      expect([res.status, res.body.error.code], res.text).toEqual([status, code])
    }
  })
})

describe('proposing it', () => {
  it('action_requests.create naming erasures.preview is operation_not_proposable, and the proposable list does not offer it', async () => {
    const token = await owner.session()
    const before = await counted()
    const res = await request(worker, 'POST', '/api/v1/action-requests', {
      token,
      body: { operation: 'erasures.preview', arguments: { contact_id: contact }, reason: 'they asked' },
    })
    expect([res.status, res.body.error.code], res.text).toEqual([400, 'operation_not_proposable'])
    expect(await counted()).toEqual(before)
    const doc = await request(worker, 'GET', '/api/v1/openapi.json')
    const offered =
      doc.body.paths['/api/v1/action-requests'].post.requestBody.content['application/json'].schema.properties.operation
        .enum
    expect(offered).toContain('tasks.update')
    expect(offered).not.toContain('erasures.preview')
  })
})

describe('MCP tools/call', () => {
  it('the workspace owner’s session gets the preview', async () => {
    const token = await owner.session()
    const before = await counted()
    const res = await mcp(token)
    expect(res.status, res.text).toBe(200)
    expect(res.body.result.isError, res.text).toBeFalsy()
    expect(res.body.result.structuredContent.person.contact_id).toBe(contact)
    expect(await counted()).toEqual(before)
  })

  it.each(Object.keys(callers))('%s is refused and nothing is written', async (name) => {
    const [token, , code] = callers[name]!
    const t = await token()
    const before = await counted()
    const res = await mcp(t)
    expect(res.status, res.text).toBe(200)
    expect([res.body.result.isError, res.body.result.structuredContent.error.code], res.text).toEqual([true, code])
    expect(await counted()).toEqual(before)
  })

  it('no credential is 401', async () => {
    const before = await counted()
    const res = await request(worker, 'POST', '/mcp', {
      headers: { accept: 'application/json, text/event-stream' },
      body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'erasures_preview', arguments: {} } },
    })
    expect(res.status, res.text).toBe(401)
    expect(await counted()).toEqual(before)
  })
})
