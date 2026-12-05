import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { uuidv7 } from '@vibase/storage'
import type { composeD1Worker } from './compose.js'
import { openSettingsKit, request, type Person, type SettingsKit } from './test/connector-settings-kit.js'

// [[CORE897]] group 2 ([[CORE875]] D19): `erasures.list` and `erasures.get` answer under `contacts:read` to an agent's key and to a person's session, and refuse
// a caller without that scope naming it, over REST and MCP on the composed Worker with real Better Auth tokens and API keys.
let k: SettingsKit
let worker: ReturnType<typeof composeD1Worker>
let owner: Person
let erasure: string
const AT = '2026-12-05T10:00:00.000Z'

beforeAll(async () => {
  k = await openSettingsKit()
}, 30_000)
afterAll(() => k?.dispose())
beforeEach(async () => {
  for (const m of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {})
  await k.reset()
  worker = k.compose()
  owner = await k.person('owner')
  erasure = uuidv7()
  const contact = uuidv7()
  await k.w.d1
    .prepare(
      "insert into erasures (id, contact_id, contact_ids, identity_ids, status, created_by, created_at, updated_at) values (?, ?, ?, '[]', 'queued', ?, ?, ?)",
    )
    .bind(erasure, contact, JSON.stringify([contact]), owner.id, AT, AT)
    .run()
})

const agentKey = async (scopes: string[]) => {
  await k.w.d1.prepare('update agents set scopes = ?').bind(JSON.stringify(scopes)).run()
  return k.apiKey
}
const cliToken = async (scope: string) => (await k.kit.deviceTokens(owner.cookie, 'vibase-cli', scope)).access_token

const holders: Record<string, () => Promise<string>> = {
  'an API key agent holding contacts:read': () => agentKey(['contacts:read']),
  'a person’s session': () => owner.session(),
}
/** Holding another resource's read only. */
const lacking: Record<string, () => Promise<string>> = {
  'an API key agent holding connections:read': () => agentKey(['connections:read']),
  'a person’s CLI token holding connections:read': () => cliToken('openid connections:read'),
}

const mcp = (token: string, name: string, args: Record<string, unknown>) =>
  request(worker, 'POST', '/mcp', {
    token,
    headers: { accept: 'application/json, text/event-stream' },
    body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
  })

describe('REST', () => {
  it.each(Object.keys(holders))('%s reads the list and one record', async (name) => {
    const token = await holders[name]!()
    const list = await request(worker, 'GET', '/meta/v1/erasures', { token })
    expect(list.status, list.text).toBe(200)
    expect(list.body.data.map((r: any) => r.id)).toEqual([erasure])
    const get = await request(worker, 'GET', `/meta/v1/erasures/${erasure}`, { token })
    expect(get.status, get.text).toBe(200)
    expect(get.body.id).toBe(erasure)
  })

  it.each(Object.keys(lacking))('%s is refused 403 naming contacts:read', async (name) => {
    const token = await lacking[name]!()
    for (const path of ['/meta/v1/erasures', `/meta/v1/erasures/${erasure}`]) {
      const res = await request(worker, 'GET', path, { token })
      expect([res.status, res.body?.error?.code], res.text).toEqual([403, 'insufficient_scope'])
      expect(res.body.error.message).toContain('contacts:read')
    }
  })

  it('get of an unknown id is 404', async () => {
    const res = await request(worker, 'GET', `/meta/v1/erasures/${uuidv7()}`, { token: await owner.session() })
    expect([res.status, res.body?.error?.code], res.text).toEqual([404, 'not_found'])
  })
})

describe('MCP tools/call', () => {
  it.each(Object.keys(holders))('%s reads the list and one record', async (name) => {
    const token = await holders[name]!()
    const list = await mcp(token, 'erasures_list', {})
    expect(list.body.result.isError, list.text).toBeFalsy()
    expect(list.body.result.structuredContent.data.map((r: any) => r.id)).toEqual([erasure])
    const get = await mcp(token, 'erasures_get', { id: erasure })
    expect(get.body.result.structuredContent.id, get.text).toBe(erasure)
  })

  it.each(Object.keys(lacking))('%s is refused naming contacts:read', async (name) => {
    const token = await lacking[name]!()
    for (const [tool, args] of [
      ['erasures_list', {}],
      ['erasures_get', { id: erasure }],
    ] as const) {
      const res = await mcp(token, tool, args)
      expect(res.body.result.isError, res.text).toBe(true)
      expect(res.body.result.structuredContent.error.code).toBe('insufficient_scope')
      expect(res.body.result.structuredContent.error.message).toContain('contacts:read')
    }
  })

  it('get of an unknown id is not_found', async () => {
    const res = await mcp(await owner.session(), 'erasures_get', { id: uuidv7() })
    expect(res.body.result.structuredContent.error.code, res.text).toBe('not_found')
  })
})
