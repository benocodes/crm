import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { uuidv7 } from '@vibase/storage'
import { openActionKit, type ActionKit, type Actor } from '../test/action-kit.js'
import { captureAs, captureMessage } from '../test/capture-kit.js'

// [[CORE841]] (spec [[CORE135]] D1, D1a, D3): the interaction record's provenance fields and the `origin` filter, over REST and MCP on D1. No operation
// writes a logged row yet, so the one here is inserted as SQL.
const C = '0190b2c4-0000-7000-8000-0000000000c1'
const NOW = '2026-10-22T10:00:00.000Z'
const THEN = '2026-10-20T08:00:00.000Z'
const LOGGED = '0190b2c4-0000-7000-8000-0000000000f6'

let k: ActionKit
let reader: Actor
let captured: string
beforeAll(async () => {
  k = await openActionKit()
})
afterAll(() => k.close())
beforeEach(async () => {
  await k.reset()
  reader = await k.actor('reader', 'agent', ['interactions:read', 'messages:read'])
  await captureAs(
    k.binding,
    { organizationId: k.organizationId, userId: k.owner.id, agentId: reader.id },
    { source: { kind: 'connection', id: C }, channel: 'email', messages: [captureMessage(k.organizationId)] },
  )
  captured = (await k.rows('interactions'))[0]!.id as string
  await k.d1
    .prepare(
      `INSERT INTO interactions (id, kind, channel, direction, occurred_at, summary, external_ref, origin, created_by, created_at, updated_at)
       VALUES (?, 'call', 'phone', 'outbound', ?, 'Said yes', 'call-1', 'logged', ?, ?, ?)`,
    )
    .bind(LOGGED, THEN, k.owner.id, THEN, NOW)
    .run()
})

const get = (path: string) => k.call(reader, 'GET', `/api/v1/${path}`)
const ids = async (path: string) => {
  const r = await get(path)
  expect(r.status, `${path}: ${JSON.stringify(r.body)}`).toBe(200)
  return r.body.data.map((x: any) => x.id).sort()
}
const tool = async (name: string, args: Record<string, unknown>) =>
  (
    await k.call(reader, 'POST', '/mcp', {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    })
  ).body.result

const CAPTURED_FIELDS = { origin: 'captured', summary: null, external_ref: null, updated_at: NOW }
const LOGGED_FIELDS = { origin: 'logged', summary: 'Said yes', external_ref: 'call-1', updated_at: NOW }

describe('the interaction record', () => {
  it('get answers origin, summary, external_ref and updated_at, and no deleted_at', async () => {
    for (const [id, fields] of [
      [captured, CAPTURED_FIELDS],
      [LOGGED, LOGGED_FIELDS],
    ] as const) {
      const r = await get(`interactions/${id}`)
      expect(r.status, JSON.stringify(r.body)).toBe(200)
      expect(r.body).toMatchObject(fields)
      expect(Object.keys(r.body)).not.toContain('deleted_at')
    }
  })

  it('list answers the same four fields on every row, and no deleted_at', async () => {
    const r = await get('interactions')
    expect(r.status).toBe(200)
    const byId = Object.fromEntries(r.body.data.map((x: any) => [x.id, x]))
    expect(byId[captured]).toMatchObject(CAPTURED_FIELDS)
    expect(byId[LOGGED]).toMatchObject(LOGGED_FIELDS)
    for (const row of r.body.data) expect(Object.keys(row)).not.toContain('deleted_at')
  })

  it('MCP get and list answer them too', async () => {
    const one = await tool('interactions_get', { id: LOGGED })
    expect(one.isError).not.toBe(true)
    expect(one.structuredContent).toMatchObject(LOGGED_FIELDS)
    expect(Object.keys(one.structuredContent)).not.toContain('deleted_at')
    const list = await tool('interactions_list', {})
    expect(list.structuredContent.data.map((x: any) => x.origin).sort()).toEqual(['captured', 'logged'])
  })
})

describe('the origin filter', () => {
  it('REST: filters by equality, both values', async () => {
    expect(await ids('interactions?origin=captured')).toEqual([captured])
    expect(await ids('interactions?origin=logged')).toEqual([LOGGED])
    expect(await ids('interactions')).toEqual([captured, LOGGED].sort())
  })

  it('REST: an unknown value is 400 validation_error naming the filter', async () => {
    const r = await get('interactions?origin=bogus')
    expect([r.status, r.body.error?.code]).toEqual([400, 'validation_error'])
    expect(r.body.error.message).toContain('origin')
  })

  it('MCP: filters, and refuses an unknown value', async () => {
    const list = await tool('interactions_list', { origin: 'logged' })
    expect(list.isError).not.toBe(true)
    expect(list.structuredContent.data.map((x: any) => x.id)).toEqual([LOGGED])
    const bad = await tool('interactions_list', { origin: 'bogus' })
    expect(bad.isError).toBe(true)
    expect(JSON.stringify(bad)).toContain('validation_error')
    expect(JSON.stringify(bad)).toContain('origin')
  })
})

describe('the widened channels and kinds ([[CORE135]] D2, D3)', () => {
  it('a thread, a message and an interaction on a new channel are read and filtered', async () => {
    const thread = uuidv7()
    const message = uuidv7()
    await k.d1.batch([
      k.d1
        .prepare("INSERT INTO threads (id, channel, created_by, created_at) VALUES (?, 'linkedin', ?, ?)")
        .bind(thread, k.owner.id, NOW),
      k.d1
        .prepare(
          `INSERT INTO messages (id, thread_id, channel, kind, external_id, occurred_at, preview, content_key, version, created_by, created_at)
           VALUES (?, ?, 'linkedin', 'message', 'li-1', ?, 'hi', 'k', 1, ?, ?)`,
        )
        .bind(message, thread, NOW, k.owner.id, NOW),
    ])
    expect(await ids('threads?channel=linkedin')).toEqual([thread])
    expect(await ids('messages?channel=linkedin')).toEqual([message])
    expect(await ids('interactions?channel=phone&kind=call')).toEqual([LOGGED])
    for (const list of ['threads', 'messages', 'interactions']) {
      const r = await get(`${list}?channel=whatsapp`)
      expect([r.status, r.body.error?.code], list).toEqual([400, 'validation_error'])
    }
  })
})
