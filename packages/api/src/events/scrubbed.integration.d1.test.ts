import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { uuidv7 } from '@vibase/storage'
import { scrubEvents } from '@vibase/storage-d1/test'
import { createVibaseRegistry } from '../operations.js'
import { createApp } from '../rest/app.js'
import { openD1Engine, type Engine } from '../test/engines.js'
import { fakeUserAuthenticator, mintTestUserToken } from '../test/user-auth.js'

// [[CHN858]] ([[CHN857]] D13): a scrubbed event is invisible on the feed and `events.get`, and stays a valid cursor. Events are raw rows (setup only) in
// `seq` order; the scrub is the test-only staged helper (nothing in production scrubs yet).
const registry = createVibaseRegistry()
const AT = '2026-12-04T10:00:00.000Z'
const NO_SUCH = '0190b2c4-0000-7000-8000-00000000dead'
let e: Engine
let app: ReturnType<typeof createApp>
beforeAll(async () => {
  e = await openD1Engine()
})
afterAll(async () => {
  await e.close()
})

const SCOPES = ['events:read', 'tasks:read']
const get = async (path: string) => {
  const token = mintTestUserToken({
    userId: e.userId,
    organizationId: e.organizationId,
    scopes: SCOPES,
    kind: 'user',
  })
  const res = await app.request(path, { headers: { authorization: `Bearer ${token}` } })
  const text = await res.text()
  return { status: res.status, text, body: JSON.parse(text) as any }
}
const list = (query = '') => get(`/api/v1/events${query ? `?${query}` : ''}`)

/** Follows `next_cursor` to the end; every page's size and ids. */
const pages = async (query: string) => {
  const seen: string[][] = []
  let after: string | null = null
  do {
    const r: Awaited<ReturnType<typeof list>> = await list(after ? `${query}&after=${after}` : query)
    expect(r.status, r.text).toBe(200)
    seen.push(r.body.data.map((x: { id: string }) => x.id))
    after = r.body.next_cursor
    expect(seen.length, 'paging ends').toBeLessThan(20)
  } while (after !== null)
  return seen
}

/** Seven events: scrubbed at the start, in the middle and at the end (`S`), the others visible. */
const LAYOUT = [
  ['S', 'task.created'],
  ['A', 'task.created'],
  ['B', 'task.updated'],
  ['S', 'task.updated'],
  ['C', 'task.created'],
  ['D', 'task.updated'],
  ['S', 'task.created'],
] as const
let all: { id: string; scrubbed: boolean; type: string; resourceId: string }[]
const visibleIds = (type?: string) => all.filter((x) => !x.scrubbed && (!type || x.type === type)).map((x) => x.id)
const scrubbedIds = () => all.filter((x) => x.scrubbed).map((x) => x.id)

beforeEach(async () => {
  await e.reset()
  app = createApp({ registry, storage: () => e.binding, userAuthenticator: fakeUserAuthenticator() })
  all = []
  for (const [mark, type] of LAYOUT) {
    const row = { id: uuidv7(), scrubbed: mark === 'S', type, resourceId: uuidv7() }
    all.push(row)
    await e
      .d1!.prepare(
        'INSERT INTO events (id, created_at, type, resource_type, resource_id, actor_id, before, after) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .bind(row.id, AT, type, 'task', row.resourceId, e.userId, '{"title":"was"}', '{"title":"is"}')
      .run()
  }
  for (const row of all.filter((x) => x.scrubbed)) await scrubEvents(e.d1!, row.resourceId)
})

describe('events.list skips scrubbed events (D13)', () => {
  it('returns every other event, in order, with no next_cursor', async () => {
    const r = await list()
    expect(r.status).toBe(200)
    expect(r.body.data.map((x: any) => x.id)).toEqual(visibleIds())
    expect(r.body.next_cursor).toBeNull()
    expect(r.body.data[0]).not.toHaveProperty('scrubbed_at')
  })

  it('with a type filter', async () => {
    for (const type of ['task.created', 'task.updated']) {
      const r = await list(`type=${type}`)
      expect(
        r.body.data.map((x: any) => x.id),
        type,
      ).toEqual(visibleIds(type))
      expect(r.body.next_cursor).toBeNull()
    }
  })

  it('filtered to a scrubbed record it is an empty page', async () => {
    const r = await list(`resource_id=${all[0]!.resourceId}`)
    expect(r.body).toEqual({ data: [], next_cursor: null })
  })

  it.each([1, 2, 3, 4, 5])('across page boundaries at limit %i, with no page cut short', async (limit) => {
    const seen = await pages(`limit=${limit}`)
    expect(seen.flat()).toEqual(visibleIds())
    // Scrubbed rows fill no place in a page, and the last page is the last one that holds anything.
    expect(seen.slice(0, -1).map((p) => p.length)).toEqual(seen.slice(0, -1).map(() => limit))
    expect(seen).toHaveLength(Math.ceil(visibleIds().length / limit))
  })

  it('across page boundaries with a type filter', async () => {
    expect((await pages('limit=1&type=task.created')).flat()).toEqual(visibleIds('task.created'))
  })

  it('after naming a scrubbed event answers 200 with the events after it, at the start, middle and end', async () => {
    for (const cursor of scrubbedIds()) {
      const at = all.findIndex((x) => x.id === cursor)
      const r = await list(`after=${cursor}`)
      expect(r.status, `${at}: ${r.text}`).toBe(200)
      expect(
        r.body.data.map((x: any) => x.id),
        `after ${at}`,
      ).toEqual(
        all
          .slice(at + 1)
          .filter((x) => !x.scrubbed)
          .map((x) => x.id),
      )
      expect(r.body.next_cursor).toBeNull()
    }
  })

  it('an after naming no event is still 400 invalid_cursor', async () => {
    const r = await list(`after=${NO_SUCH}`)
    expect([r.status, r.body.error.code]).toEqual([400, 'invalid_cursor'])
  })
})

describe('events.get of a scrubbed event (D13)', () => {
  it('is 404 with the same body as an unknown id; its neighbours are served', async () => {
    const unknown = await get(`/api/v1/events/${NO_SUCH}`)
    expect(unknown.status).toBe(404)
    for (const id of scrubbedIds()) {
      const r = await get(`/api/v1/events/${id}`)
      expect(r.status, r.text).toBe(404)
      expect(r.body).toEqual(unknown.body)
    }
    const served = await get(`/api/v1/events/${visibleIds()[0]}`)
    expect(served.status).toBe(200)
    expect(served.body.after).toEqual({ title: 'is' })
    expect(served.body).not.toHaveProperty('scrubbed_at')
  })
})
