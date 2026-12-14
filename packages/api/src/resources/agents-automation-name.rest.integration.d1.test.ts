import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createApp } from '../rest/app.js'
import { openD1Engine, type Engine } from '../test/engines.js'
import { fakeUserAuthenticator, mintTestUserToken } from '../test/user-auth.js'

// [[DX1015]] D3: `agents.automation_name`: written by agents.create and agents.update, a conflict read before any write (`409 automation_name_exists`), the list filter, and the field in `agent.created` / `agent.updated`.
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

const ALL = ['forms:write', 'forms:read', 'agents:read', 'agents:write', 'events:read']
const call = async (
  method: string,
  path: string,
  body?: unknown,
  scopes: string[] = ALL,
  kind: 'user' | 'agent' = 'user',
) => {
  const token = mintTestUserToken({ userId: e.userId, organizationId: e.organizationId, scopes, kind })
  const res = await app.request(`https://vibase.test${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  return { status: res.status, body: text ? (JSON.parse(text) as any) : null }
}
const AGENTS = '/meta/v1/agents'
const create = (body: Record<string, unknown>) => call('POST', AGENTS, body)
const patch = (id: string, body: unknown) => call('PATCH', `${AGENTS}/${id}`, body)
const refusal = (r: { status: number; body: any }) => [r.status, r.body?.error?.code]
const snapshot = async () => ({ agents: await e.rows('agents'), events: (await e.events()).length })

describe('1. write path (matrix: create, update set, change, clear)', () => {
  it('create with a name: the record carries it', async () => {
    const r = await create({ name: 'Lead followup', automation_name: 'lead-followup' })
    expect(r.status).toBe(201)
    expect(r.body.automation_name).toBe('lead-followup')
    expect((await call('GET', `${AGENTS}/${r.body.id}`)).body.automation_name).toBe('lead-followup')
  })

  it('create without a name: null', async () => {
    const r = await create({ name: 'Plain' })
    expect(r.status).toBe(201)
    expect(r.body.automation_name).toBeNull()
  })

  it('update sets, changes and clears it (null)', async () => {
    const a = (await create({ name: 'A' })).body.id
    expect((await patch(a, { automation_name: 'one' })).body.automation_name).toBe('one')
    expect((await patch(a, { automation_name: 'two' })).body.automation_name).toBe('two')
    const cleared = await patch(a, { automation_name: null })
    expect(cleared.status).toBe(200)
    expect(cleared.body.automation_name).toBeNull()
    expect((await call('GET', `${AGENTS}/${a}`)).body.automation_name).toBeNull()
  })

  it('a name held by another agent is 409 automation_name_exists naming the holder, on create and update, writing no row and no event', async () => {
    const holder = (await create({ name: 'Holder', automation_name: 'taken' })).body.id
    const other = (await create({ name: 'Other' })).body.id
    const before = await snapshot()
    const onCreate = await create({ name: 'Third', automation_name: 'taken' })
    expect(refusal(onCreate)).toEqual([409, 'automation_name_exists'])
    expect(onCreate.body.error.message).toContain(holder)
    const onUpdate = await patch(other, { automation_name: 'taken' })
    expect(refusal(onUpdate)).toEqual([409, 'automation_name_exists'])
    expect(onUpdate.body.error.message).toContain(holder)
    expect(await snapshot()).toEqual(before)
  })

  it('a refused create leaves no principal behind', async () => {
    await create({ name: 'Holder', automation_name: 'taken' })
    const principals = (await e.rows('principals')).length
    await create({ name: 'Third', automation_name: 'taken' })
    expect((await e.rows('principals')).length).toBe(principals)
  })

  it.each(['Lead', '1a', 'a_b', 'a'.repeat(41), '', '-a'])('the name %j is a validation error', async (bad) => {
    const before = await snapshot()
    expect(refusal(await create({ name: 'X', automation_name: bad }))).toEqual([400, 'validation_error'])
    const a = (await create({ name: 'A' })).body.id
    const mid = await snapshot()
    expect(refusal(await patch(a, { automation_name: bad }))).toEqual([400, 'validation_error'])
    expect(await snapshot()).toEqual(mid)
    expect(before.agents.length + 1).toBe(mid.agents.length)
  })

  it('updating an agent to its own current name is not a conflict', async () => {
    const a = (await create({ name: 'A', automation_name: 'same' })).body.id
    const r = await patch(a, { automation_name: 'same', name: 'Renamed' })
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ name: 'Renamed', automation_name: 'same' })
  })

  it("a form's agent is still 409 form_principal", async () => {
    const form = (await call('POST', '/meta/v1/forms', { name: 'Website' })).body
    expect(refusal(await patch(form.id, { automation_name: 'site' }))).toEqual([409, 'form_principal'])
  })

  it('an agent principal without agents:write is refused', async () => {
    const r = await call('POST', AGENTS, { name: 'X', automation_name: 'x' }, ['agents:read'], 'agent')
    expect([401, 403]).toContain(r.status)
    const a = (await create({ name: 'A' })).body.id
    expect([401, 403]).toContain(
      (await call('PATCH', `${AGENTS}/${a}`, { automation_name: 'x' }, ['agents:read'], 'agent')).status,
    )
  })
})

describe('2. read path and events', () => {
  it('the filter finds by name and by not.is.null', async () => {
    const a = (await create({ name: 'A', automation_name: 'alpha' })).body.id
    await create({ name: 'B' })
    const c = (await create({ name: 'C', automation_name: 'gamma' })).body.id
    const byName = await call('GET', `${AGENTS}?automation_name=alpha`)
    expect(byName.body.data.map((x: any) => x.id)).toEqual([a])
    const marked = await call('GET', `${AGENTS}?automation_name=not.is.null`)
    expect(marked.body.data.map((x: any) => x.id).sort()).toEqual([a, c].sort())
    const none = await call('GET', `${AGENTS}?automation_name=missing`)
    expect(none.body.data).toEqual([])
  })

  it('agent.created and agent.updated carry it in before and after; no new event type', async () => {
    const a = (await create({ name: 'A', automation_name: 'alpha' })).body.id
    await patch(a, { automation_name: 'beta' })
    await patch(a, { automation_name: null })
    const events = (await e.events()).filter((x: any) => String(x.type).startsWith('agent.'))
    expect(events.map((x: any) => x.type)).toEqual(['agent.created', 'agent.updated', 'agent.updated'])
    const json = (v: unknown) => (typeof v === 'string' ? JSON.parse(v) : v) as any
    expect(json(events[0].after).automation_name).toBe('alpha')
    expect(json(events[1].before).automation_name).toBe('alpha')
    expect(json(events[1].after).automation_name).toBe('beta')
    expect(json(events[2].after).automation_name).toBeNull()
  })
})
