import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { mintTestUserToken } from '../test/user-auth.js'
import { openWebhookKit, URL_OK, type WebhookKit } from '../test/webhook-kit.js'

// [[API1032]] group 2 (D1, D8): `where` and `becomes` on `webhooks.create` / `webhooks.update`, stored in one `conditions` column, answered on get and list, over REST and MCP.
let k: WebhookKit
beforeAll(async () => {
  k = await openWebhookKit()
})
afterAll(() => k.close())
beforeEach(() => k.reset())

const BASE = '/meta/v1/webhooks'
const SCOPES = ['events:read', 'interactions:read', 'deals:read']
const WHERE = { direction: 'inbound' }
const BECOMES = { thread_id: 'not.is.null' }
const stored = async (id: string) =>
  (await k.all('select conditions from webhook_subscriptions where id = ?', id))[0]!.conditions as string | null
const body = (agent: string, over: Record<string, unknown> = {}) => ({
  url: URL_OK,
  agent_id: agent,
  event_types: ['interaction.created'],
  ...over,
})

describe('create (D1)', () => {
  it('where only, becomes only, both, neither: each answers where and becomes (null when none) and stores one conditions column', async () => {
    const a = await k.seedAgent(SCOPES)
    const only = await k.owner('POST', BASE, body(a, { where: WHERE }))
    expect(only.status, only.text).toBe(201)
    expect(only.body).toMatchObject({ where: WHERE, becomes: null })
    expect(await stored(only.body.id)).toBe(JSON.stringify({ where: WHERE }))

    const becomes = await k.owner('POST', BASE, body(a, { becomes: BECOMES }))
    expect(becomes.body).toMatchObject({ where: null, becomes: BECOMES })
    expect(await stored(becomes.body.id)).toBe(JSON.stringify({ becomes: BECOMES }))

    const both = await k.owner('POST', BASE, body(a, { where: WHERE, becomes: BECOMES }))
    expect(both.body).toMatchObject({ where: WHERE, becomes: BECOMES })
    expect(await stored(both.body.id)).toBe(JSON.stringify({ where: WHERE, becomes: BECOMES }))

    const neither = await k.owner('POST', BASE, body(a))
    expect(neither.body).toMatchObject({ where: null, becomes: null })
    expect(await stored(neither.body.id)).toBeNull()

    const explicitNull = await k.owner('POST', BASE, body(a, { where: null, becomes: null }))
    expect(explicitNull.status, explicitNull.text).toBe(201)
    expect(await stored(explicitNull.body.id)).toBeNull()
  })

  it('a condition list and a single string are kept as written', async () => {
    const a = await k.seedAgent(SCOPES)
    const r = await k.owner('POST', BASE, body(a, { where: { direction: 'inbound', occurred_at: ['gte.2026-01-01'] } }))
    expect(r.body.where).toEqual({ direction: 'inbound', occurred_at: ['gte.2026-01-01'] })
  })

  it('an unknown key (changed) is refused by the strict body, on create and on update', async () => {
    const a = await k.seedAgent(SCOPES)
    const made = await k.create(a, { event_types: ['interaction.created'] })
    expect((await k.owner('POST', BASE, body(a, { where: WHERE }))).status).toBe(201)
    const create = await k.owner('POST', BASE, body(a, { changed: ['stage_id'] }))
    expect([create.status, create.body.error.code]).toEqual([400, 'validation_error'])
    const update = await k.owner('PATCH', `${BASE}/${made.id}`, { changed: ['stage_id'] })
    expect([update.status, update.body.error.code]).toEqual([400, 'validation_error'])
  })

  it('a condition set that is not an object of strings or string lists is refused', async () => {
    const a = await k.seedAgent(SCOPES)
    expect((await k.owner('POST', BASE, body(a, { where: WHERE, becomes: BECOMES }))).status).toBe(201)
    for (const bad of [
      'inbound',
      ['direction'],
      { direction: 5 },
      { direction: { eq: 'inbound' } },
      { direction: [] },
    ]) {
      const r = await k.owner('POST', BASE, body(a, { where: bad }))
      expect([r.status, r.body.error.code], JSON.stringify(bad)).toEqual([400, 'validation_error'])
    }
  })

  it('an empty condition set is refused: send null for none', async () => {
    const a = await k.seedAgent(SCOPES)
    for (const key of ['where', 'becomes']) {
      const r = await k.owner('POST', BASE, body(a, { [key]: {} }))
      expect([r.status, r.body.error.code], key).toEqual([400, 'validation_error'])
      expect(r.body.error.message).toContain(`${key} is empty`)
      expect(r.body.error.message).toContain('null')
    }
  })
})

describe('update (D1)', () => {
  it('an absent key keeps its stored value, null clears one key and leaves the other, an object replaces that key whole', async () => {
    const a = await k.seedAgent(SCOPES)
    const made = await k.create(a, { event_types: ['interaction.created'], where: WHERE, becomes: BECOMES })
    const url = `${BASE}/${made.id}`

    const keep = await k.owner('PATCH', url, { status: 'paused' })
    expect(keep.body).toMatchObject({ where: WHERE, becomes: BECOMES, status: 'paused' })

    const clearBecomes = await k.owner('PATCH', url, { becomes: null })
    expect(clearBecomes.body).toMatchObject({ where: WHERE, becomes: null })
    expect(await stored(made.id)).toBe(JSON.stringify({ where: WHERE }))

    const replaceWhere = await k.owner('PATCH', url, { where: { direction: 'outbound' } })
    expect(replaceWhere.body).toMatchObject({ where: { direction: 'outbound' }, becomes: null })

    const clearWhere = await k.owner('PATCH', url, { where: null })
    expect(clearWhere.body).toMatchObject({ where: null, becomes: null })
    expect(await stored(made.id)).toBeNull()

    const set = await k.owner('PATCH', url, { becomes: BECOMES })
    expect(set.body).toMatchObject({ where: null, becomes: BECOMES })
    expect(await stored(made.id)).toBe(JSON.stringify({ becomes: BECOMES }))
  })

  it('an update that changes only the conditions writes one webhook.updated audit row naming them and never their values', async () => {
    const a = await k.seedAgent(SCOPES)
    const made = await k.create(a, { event_types: ['interaction.created'] })
    const r = await k.owner('PATCH', `${BASE}/${made.id}`, { where: { summary: 'ilike.*secret-word*' } })
    expect(r.status, r.text).toBe(200)
    const rows = (await k.all("select detail from control_audit where action = 'webhook.updated'")) as Array<{
      detail: string
    }>
    expect(rows).toHaveLength(1)
    expect(JSON.parse(rows[0]!.detail).changed).toEqual(['conditions'])
    expect(rows[0]!.detail).not.toContain('secret-word')
  })
})

describe('read (D8): get and list answer where and becomes, over REST and MCP', () => {
  it('REST get and list', async () => {
    const a = await k.seedAgent(SCOPES)
    const made = await k.create(a, { event_types: ['interaction.created'], where: WHERE, becomes: BECOMES })
    const plain = await k.create(a, { event_types: ['interaction.created'] })
    expect((await k.owner('GET', `${BASE}/${made.id}`)).body).toMatchObject({ where: WHERE, becomes: BECOMES })
    const list = (await k.owner('GET', BASE)).body.data as Array<Record<string, unknown>>
    expect(list.find((s) => s.id === made.id)).toMatchObject({ where: WHERE, becomes: BECOMES })
    expect(list.find((s) => s.id === plain.id)).toMatchObject({ where: null, becomes: null })
  })

  it('MCP takes the objects as they are and answers them', async () => {
    await k.grant(k.e.agentId, SCOPES)
    const rpc = async (name: string, args: unknown) => {
      const token = mintTestUserToken({
        userId: k.e.agentId,
        organizationId: k.e.organizationId,
        scopes: ['webhooks:read', 'webhooks:write'],
        kind: 'agent',
      })
      const res = await k.app.request('/mcp', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      })
      return (await res.json()) as any
    }
    const created = await rpc('webhooks_create', {
      url: URL_OK,
      event_types: ['interaction.created'],
      where: WHERE,
      becomes: BECOMES,
    })
    expect(created.result.isError, JSON.stringify(created)).not.toBe(true)
    expect(JSON.stringify(created)).toContain('inbound')
    const id = (await k.all('select id from webhook_subscriptions'))[0]!.id as string
    expect(await stored(id)).toBe(JSON.stringify({ where: WHERE, becomes: BECOMES }))
    const got = await rpc('webhooks_get', { id })
    const text = JSON.stringify(got)
    expect(text).toContain('not.is.null')
    expect(text).toContain('direction')
  })
})
