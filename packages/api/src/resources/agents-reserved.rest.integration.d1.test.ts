import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { openDeployKit, type DeployKit } from '../test/deploy-kit.js'

// [[AGT1043]] groups 2 to 4: the `reserved` field on the agent record and its events, the `409 agent_reserved` of `agents.update`, and the deploy agent's fixed authority on the API-key path.
let k: DeployKit
beforeAll(async () => {
  k = await openDeployKit()
})
afterAll(() => k.close())
beforeEach(() => k.reset())

const AGENTS = '/meta/v1/agents'
const FOUR = ['agents:read', 'agents:write', 'webhooks:read', 'webhooks:write']
const principalHas = (p: { scopes: { toStrings(): string[] } } | null, scope: string) =>
  p?.scopes.toStrings().includes(scope) ?? false
const refusal = (r: { status: number; body: any }) => [r.status, r.body?.error?.code]
const eventsOf = async (type: string) =>
  (await k.crm('select * from events where type = ? order by rowid', type)).map((r) => ({
    ...r,
    before: r.before ? JSON.parse(r.before) : null,
    after: r.after ? JSON.parse(r.after) : null,
  }))

describe('2. read path and events (D2)', () => {
  it("get and list carry reserved: 'deploy' on the reserved agent and null on every other", async () => {
    const d = await k.seedDeploy()
    const plain = await k.seedAgent(null)
    const got = await k.owner('GET', `${AGENTS}/${d.id}`)
    expect(got.body.reserved).toBe('deploy')
    expect((await k.owner('GET', `${AGENTS}/${plain}`)).body.reserved).toBeNull()
    const list = (await k.owner('GET', AGENTS)).body.data as Array<{ id: string; reserved: string | null }>
    expect(list.find((a) => a.id === d.id)?.reserved).toBe('deploy')
    expect(list.filter((a) => a.id !== d.id).every((a) => a.reserved === null)).toBe(true)
  })

  it('agent.created and agent.updated carry reserved in before and after, as null for an ordinary agent', async () => {
    const made = await k.owner('POST', AGENTS, { name: 'Ordinary' })
    expect(made.status).toBe(201)
    expect(made.body.reserved).toBeNull()
    expect((await eventsOf('agent.created')).at(-1)!.after).toHaveProperty('reserved', null)
    await k.owner('PATCH', `${AGENTS}/${made.body.id}`, { name: 'Renamed' })
    const updated = (await eventsOf('agent.updated')).at(-1)!
    expect(updated.before).toHaveProperty('reserved', null)
    expect(updated.after).toHaveProperty('reserved', null)
  })

  it('agents.create with reserved is a validation error (the body is strict) and writes nothing', async () => {
    const before = await k.snapshot()
    const r = await k.owner('POST', AGENTS, { name: 'Sneaky', reserved: 'deploy' })
    expect(refusal(r)).toEqual([400, 'validation_error'])
    expect(await k.snapshot()).toEqual(before)
  })

  it('agents.update has no reserved field: it is a validation error', async () => {
    const plain = await k.seedAgent(null)
    expect(refusal(await k.owner('PATCH', `${AGENTS}/${plain}`, { reserved: 'deploy' }))).toEqual([
      400,
      'validation_error',
    ])
  })
})

describe('3. 409 agent_reserved (D2)', () => {
  const bodies: Array<[string, Record<string, unknown>]> = [
    ['disabled', { disabled: true }],
    ['widen scopes', { scopes: ['contacts:read'] }],
    ['add_scopes', { add_scopes: ['contacts:read'] }],
    ['rename', { name: 'renamed' }],
    ['automation_name', { automation_name: 'sneaky' }],
    ['an empty body', {}],
  ]

  it('the owner updating the reserved agent: 409 agent_reserved for each body, nothing written, no event', async () => {
    const d = await k.seedDeploy()
    const before = await k.snapshot()
    const row = await k.crm('select * from agents where id = ?', d.id)
    for (const [label, body] of bodies) {
      const r = await k.owner('PATCH', `${AGENTS}/${d.id}`, body)
      expect([label, ...refusal(r)]).toEqual([label, 409, 'agent_reserved'])
    }
    expect(await k.snapshot()).toEqual(before)
    expect(await k.crm('select * from agents where id = ?', d.id)).toEqual(row)
  })

  it('the deploy agent updating itself: 409 agent_reserved, nothing written', async () => {
    const d = await k.seedDeploy()
    const before = await k.snapshot()
    expect(refusal(await k.withKey(d.key, 'PATCH', `${AGENTS}/${d.id}`, { disabled: true }))).toEqual([
      409,
      'agent_reserved',
    ])
    expect(await k.snapshot()).toEqual(before)
  })

  it('an ordinary agent still updates (the guard reads the stored row, not the body)', async () => {
    await k.seedDeploy()
    const plain = await k.seedAgent(null)
    const r = await k.owner('PATCH', `${AGENTS}/${plain}`, { disabled: true })
    expect(r.status).toBe(200)
    expect(r.body.disabled_at).not.toBeNull()
  })

  it('an unknown agent is still 404, and an invalid body for the reserved agent is the 400 of today (validation first)', async () => {
    const d = await k.seedDeploy()
    expect(refusal(await k.owner('PATCH', `${AGENTS}/0190b2c4-0000-7000-8000-00000000dead`, { name: 'x' }))).toEqual([
      404,
      'not_found',
    ])
    expect(refusal(await k.owner('PATCH', `${AGENTS}/${d.id}`, { scopes: ['agents:write'] }))).toEqual([
      400,
      'scope_not_grantable',
    ])
  })
})

describe('4. fixed authority (D3)', () => {
  it('the reserved agent holds exactly the four scopes whatever its stored scopes say', async () => {
    const d = await k.seedDeploy(['contacts:read'])
    const principal = await k.principalOf(d.key)
    expect(principal?.actor).toEqual({ id: d.id, kind: 'agent', reserved: 'deploy' })
    expect(principal!.scopes.toStrings().sort()).toEqual([...FOUR].sort())
  })

  it('me.get with the deploy key (the D1 Worker composition) lists exactly the four scopes, after raw SQL rewrote the stored list', async () => {
    const d = await k.seedDeploy(['contacts:read'])
    const me = await k.withKeyWorkspace(d.key, 'GET', '/meta/v1/me')
    expect(me.status).toBe(200)
    expect([...me.body.active_organization.scopes].sort()).toEqual([...FOUR].sort())
  })

  it.each(FOUR)('%s is held even when the stored list is empty (a named case per scope)', async (scope) => {
    const d = await k.seedDeploy([])
    expect(principalHas(await k.principalOf(d.key), scope)).toBe(true)
  })

  it('a stored contacts:read gives it no contacts access: contacts.list is refused for scope', async () => {
    const d = await k.seedDeploy(['contacts:read'])
    const r = await k.withKey(d.key, 'GET', '/api/v1/contacts')
    expect(refusal(r)).toEqual([403, 'insufficient_scope'])
  })

  it('an ordinary agent whose key works today is unaffected: its stored scopes, no reserved marker', async () => {
    const plain = await k.seedAgent(null, ['contacts:read'])
    const key = await k.ctlKey(plain)
    expect((await k.withKey(key.key, 'GET', '/api/v1/contacts')).status).toBe(200)
    const principal = await k.principalOf(key.key)
    expect(principal?.actor).toEqual({ id: plain, kind: 'agent' })
    expect(principal!.scopes.toStrings()).toContain('contacts:read')
    expect(principal!.scopes.toStrings()).not.toContain('agents:write')
  })

  it('no agent may be granted agents:*: create and update (scopes and add_scopes) refuse it for the owner and for the deploy agent', async () => {
    const d = await k.seedDeploy()
    const auto = await k.seedAgent('target')
    for (const scope of ['agents:write', 'agents:read']) {
      const owner = await k.owner('POST', AGENTS, { name: 'x', scopes: [scope] })
      expect([scope, ...refusal(owner)]).toEqual([scope, 400, 'scope_not_grantable'])
      const viaDeploy = await k.withKey(d.key, 'POST', AGENTS, { name: 'x', automation_name: 'y', scopes: [scope] })
      expect([scope, ...refusal(viaDeploy)]).toEqual([scope, 400, 'scope_not_grantable'])
      for (const body of [{ scopes: [scope] }, { add_scopes: [scope] }]) {
        expect(refusal(await k.owner('PATCH', `${AGENTS}/${auto}`, body))).toEqual([400, 'scope_not_grantable'])
        expect(refusal(await k.withKey(d.key, 'PATCH', `${AGENTS}/${auto}`, body))).toEqual([
          400,
          'scope_not_grantable',
        ])
      }
    }
  })
})
