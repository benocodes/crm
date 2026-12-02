import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createApp } from '../rest/app.js'
import { openD1Engine, type Engine } from '../test/engines.js'
import { fakeUserAuthenticator, mintTestUserToken } from '../test/user-auth.js'

// [[CORE817]] D24: `tasks_completed` makes a task done exactly when it has a completion time; the create and update paths keep it true.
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
  app = createApp({ storage: () => e.binding, userAuthenticator: fakeUserAuthenticator() })
})

const call = async (method: string, path: string, body?: unknown) => {
  const token = mintTestUserToken({
    userId: e.userId,
    organizationId: e.organizationId,
    scopes: ['tasks:read', 'tasks:write'],
    kind: 'user',
  })
  const res = await app.request(`https://vibase.test${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  return { status: res.status, body: text ? (JSON.parse(text) as any) : null }
}
const stored = async (id: string) => (await e.tasks()).find((t) => t.id === id)!

describe('completed_at follows status through tasks.create and tasks.update', () => {
  it('create done sets completed_at; create open leaves it null', async () => {
    const done = await call('POST', '/api/v1/tasks', { title: 'a', status: 'done' })
    expect(done.status).toBe(201)
    expect((await stored(done.body.id)).completed_at).not.toBeNull()
    const open = await call('POST', '/api/v1/tasks', { title: 'b' })
    expect((await stored(open.body.id)).completed_at).toBeNull()
  })

  it('open -> done sets it; done -> done keeps the stored time; done -> open clears it; an update without status leaves it', async () => {
    const t = await call('POST', '/api/v1/tasks', { title: 'a' })
    const id = t.body.id as string
    expect((await call('PATCH', `/api/v1/tasks/${id}`, { status: 'done' })).status).toBe(200)
    const first = (await stored(id)).completed_at
    expect(first).not.toBeNull()
    expect((await call('PATCH', `/api/v1/tasks/${id}`, { status: 'done' })).status).toBe(200)
    expect((await stored(id)).completed_at).toBe(first)
    expect((await call('PATCH', `/api/v1/tasks/${id}`, { title: 'renamed' })).status).toBe(200)
    expect((await stored(id)).completed_at).toBe(first)
    expect((await call('PATCH', `/api/v1/tasks/${id}`, { status: 'open' })).status).toBe(200)
    expect((await stored(id)).completed_at).toBeNull()
    expect((await call('PATCH', `/api/v1/tasks/${id}`, { title: 'again' })).status).toBe(200)
    expect((await stored(id)).completed_at).toBeNull()
  })
})
