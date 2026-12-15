import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { URL_OK, openDeployKit, type DeployKit } from '../test/deploy-kit.js'

// [[AGT1043]] groups 5 and 6 (D4): the deploy agent's reach over the agent, key and webhook operations, through the real REST app and the API-key path on D1. Matrix: operation x (automation agent, plain agent, itself).
let k: DeployKit
beforeAll(async () => {
  k = await openDeployKit()
})
afterAll(() => k.close())
beforeEach(() => k.reset())

const AGENTS = '/meta/v1/agents'
const KEYS = '/meta/v1/api-keys'
const HOOKS = '/meta/v1/webhooks'
const NO_SUCH = '0190b2c4-0000-7000-8000-00000000dead'
const code = (r: { status: number; body: any }) => [r.status, r.body?.error?.code]
const NOT_FOUND = [404, 'not_found']
const UNKNOWN_AGENT = [400, 'invalid_reference']

async function world() {
  const d = await k.seedDeploy()
  const auto = await k.seedAgent('lead-followup', ['tasks:read'])
  const plain = await k.seedAgent(null, ['tasks:read'])
  return { d, auto, plain }
}

describe('5. reach, agent operations (matrix: list, get, create, update x automation / plain / itself)', () => {
  it('list returns the automation agents and itself only', async () => {
    const { d, auto } = await world()
    const r = await k.withKey(d.key, 'GET', AGENTS)
    expect(r.status).toBe(200)
    expect((r.body.data as Array<{ id: string }>).map((a) => a.id).sort()).toEqual([d.id, auto].sort())
  })

  it('get: an automation agent and itself are readable, a plain agent is not found', async () => {
    const { d, auto, plain } = await world()
    expect((await k.withKey(d.key, 'GET', `${AGENTS}/${auto}`)).status).toBe(200)
    expect((await k.withKey(d.key, 'GET', `${AGENTS}/${d.id}`)).status).toBe(200)
    expect(code(await k.withKey(d.key, 'GET', `${AGENTS}/${plain}`))).toEqual(NOT_FOUND)
  })

  it('create: with automation_name it succeeds; without it is refused 403 out_of_reach, nothing written', async () => {
    const { d } = await world()
    const ok = await k.withKey(d.key, 'POST', AGENTS, { name: 'New automation', automation_name: 'new-one' })
    expect(ok.status).toBe(201)
    expect(ok.body.automation_name).toBe('new-one')
    const before = await k.snapshot()
    expect(code(await k.withKey(d.key, 'POST', AGENTS, { name: 'Plain attempt' }))).toEqual([403, 'out_of_reach'])
    expect(await k.snapshot()).toEqual(before)
  })

  it('update: an automation agent updates, clearing its automation_name included; a plain agent is not found, adopting it included (reach on the stored row)', async () => {
    const { d, auto, plain } = await world()
    expect((await k.withKey(d.key, 'PATCH', `${AGENTS}/${auto}`, { name: 'Renamed' })).status).toBe(200)
    const before = await k.snapshot()
    expect(code(await k.withKey(d.key, 'PATCH', `${AGENTS}/${plain}`, { name: 'Renamed' }))).toEqual(NOT_FOUND)
    expect(code(await k.withKey(d.key, 'PATCH', `${AGENTS}/${plain}`, { automation_name: 'adopted' }))).toEqual(
      NOT_FOUND,
    )
    expect(await k.snapshot()).toEqual(before)
    expect((await k.crm('select automation_name from agents where id = ?', plain))[0]!.automation_name).toBeNull()
    const cleared = await k.withKey(d.key, 'PATCH', `${AGENTS}/${auto}`, { automation_name: null })
    expect(cleared.status).toBe(200)
    expect(cleared.body.automation_name).toBeNull()
  })

  it('an owner still sees and updates everything', async () => {
    const { d, auto, plain } = await world()
    const ids = ((await k.owner('GET', AGENTS)).body.data as Array<{ id: string }>).map((a) => a.id)
    for (const id of [d.id, auto, plain]) expect(ids).toContain(id)
    expect((await k.owner('GET', `${AGENTS}/${plain}`)).status).toBe(200)
    expect((await k.owner('PATCH', `${AGENTS}/${plain}`, { name: 'by owner' })).status).toBe(200)
  })
})

describe('6a. reach, key operations (matrix: create, get, list, revoke x automation / plain / itself)', () => {
  it('keys of automation agents are created, read, listed and revoked', async () => {
    const { d, auto } = await world()
    const made = await k.withKey(d.key, 'POST', KEYS, { agent_id: auto })
    expect(made.status).toBe(201)
    expect((await k.withKey(d.key, 'GET', `${KEYS}/${made.body.id}`)).status).toBe(200)
    const list = await k.withKey(d.key, 'GET', KEYS)
    expect((list.body.data as Array<{ id: string }>).map((x) => x.id)).toEqual([made.body.id])
    const revoked = await k.withKey(d.key, 'POST', `${KEYS}/${made.body.id}/revoke`)
    expect(revoked.status).toBe(200)
    expect(revoked.body.revoked_at).not.toBeNull()
  })

  it("a plain agent's and the deploy agent's own keys: not found on reads and revoke, unknown agent on create, list answers only the reachable rows", async () => {
    const { d, auto, plain } = await world()
    const plainKey = await k.ctlKey(plain)
    const autoKey = await k.ctlKey(auto)
    const before = await k.snapshot()
    for (const agent_id of [plain, d.id, NO_SUCH])
      expect(code(await k.withKey(d.key, 'POST', KEYS, { agent_id })), agent_id).toEqual(UNKNOWN_AGENT)
    expect(await k.snapshot()).toEqual(before)
    for (const id of [plainKey.id, d.keyId]) {
      expect(code(await k.withKey(d.key, 'GET', `${KEYS}/${id}`)), id).toEqual(NOT_FOUND)
      expect(code(await k.withKey(d.key, 'POST', `${KEYS}/${id}/revoke`)), id).toEqual(NOT_FOUND)
    }
    expect((await k.ctl('select revoked_at from api_keys where id = ?', plainKey.id))[0]!.revoked_at).toBeNull()
    const ids = ((await k.withKey(d.key, 'GET', KEYS)).body.data as Array<{ id: string }>).map((x) => x.id)
    expect(ids).toEqual([autoKey.id])
  })

  it('the owner still creates, reads and revokes keys for any agent', async () => {
    const { d, plain } = await world()
    expect((await k.owner('POST', KEYS, { agent_id: plain })).status).toBe(201)
    expect((await k.owner('GET', `${KEYS}/${d.keyId}`)).status).toBe(200)
  })
})

describe('6b. reach, webhook operations (matrix: create, get, list, update, rotate, delete x automation / plain / itself)', () => {
  const body = (agent_id: string) => ({ url: URL_OK, event_types: ['task.created'], agent_id })

  it('subscriptions of automation agents are created, read, listed, updated, rotated, deliveries read and deleted', async () => {
    const { d, auto } = await world()
    const made = await k.withKey(d.key, 'POST', HOOKS, body(auto))
    expect([made.status, made.body.agent_id]).toEqual([201, auto])
    expect((await k.withKey(d.key, 'GET', `${HOOKS}/${made.body.id}`)).status).toBe(200)
    expect((await k.withKey(d.key, 'GET', `${HOOKS}/${made.body.id}/deliveries`)).status).toBe(200)
    expect(((await k.withKey(d.key, 'GET', HOOKS)).body.data as Array<{ id: string }>).map((s) => s.id)).toEqual([
      made.body.id,
    ])
    expect((await k.withKey(d.key, 'PATCH', `${HOOKS}/${made.body.id}`, { status: 'paused' })).body.status).toBe(
      'paused',
    )
    expect((await k.withKey(d.key, 'POST', `${HOOKS}/${made.body.id}/rotate-secret`)).status).toBe(200)
    expect((await k.withKey(d.key, 'DELETE', `${HOOKS}/${made.body.id}`)).status).toBe(204)
  })

  it("a plain agent's subscription: not found on get, deliveries, update, rotate and delete (writes change nothing), absent from the list; creating for it or for itself is the unknown-agent refusal", async () => {
    const { d, plain } = await world()
    const theirs = (await k.owner('POST', HOOKS, body(plain))).body
    const before = await k.snapshot()
    for (const [method, path, payload] of [
      ['GET', `${HOOKS}/${theirs.id}`, undefined],
      ['GET', `${HOOKS}/${theirs.id}/deliveries`, undefined],
      ['PATCH', `${HOOKS}/${theirs.id}`, { status: 'paused' }],
      ['POST', `${HOOKS}/${theirs.id}/rotate-secret`, undefined],
      ['DELETE', `${HOOKS}/${theirs.id}`, undefined],
    ] as const)
      expect([method, ...code(await k.withKey(d.key, method, path, payload))]).toEqual([method, ...NOT_FOUND])
    expect(await k.snapshot()).toEqual(before)
    expect((await k.withKey(d.key, 'GET', HOOKS)).body.data).toEqual([])
    for (const agent_id of [plain, d.id, NO_SUCH])
      expect(code(await k.withKey(d.key, 'POST', HOOKS, body(agent_id))), agent_id).toEqual(UNKNOWN_AGENT)
    expect((await k.owner('GET', `${HOOKS}/${theirs.id}`)).body.status).toBe('active')
  })

  // [[DX1052]] D12: the reconciler's own calls. The agent's reach is by the target agent; the address is judged against that agent's name ([[API1050]] D2), not the caller's.
  it('creates and updates an automation:<name> subscription for the automation agent, and a different name is still refused', async () => {
    const { d, auto, plain } = await world()
    const made = await k.withKey(d.key, 'POST', HOOKS, { ...body(auto), url: 'automation:lead-followup' })
    expect(made.status, made.text).toBe(201)
    expect(made.body.url).toBe('automation:lead-followup')
    const https = await k.withKey(d.key, 'POST', HOOKS, body(auto))
    const moved = await k.withKey(d.key, 'PATCH', `${HOOKS}/${https.body.id}`, { url: 'automation:lead-followup' })
    expect(moved.status, moved.text).toBe(200)
    expect(moved.body.url).toBe('automation:lead-followup')
    const other = await k.withKey(d.key, 'PATCH', `${HOOKS}/${https.body.id}`, { url: 'automation:other-one' })
    expect(code(other)).toEqual([400, 'invalid_url'])
    expect(String(other.body.error.message)).toContain('lead-followup')
    expect(code(await k.withKey(d.key, 'POST', HOOKS, { ...body(auto), url: 'automation:other-one' }))).toEqual([
      400,
      'invalid_url',
    ])
    // The plain agent is out of reach whatever the address.
    expect(code(await k.withKey(d.key, 'POST', HOOKS, { ...body(plain), url: 'automation:lead-followup' }))).toEqual(
      UNKNOWN_AGENT,
    )
  })

  it("the deploy agent's own subscription (made by the owner) is outside its reach too", async () => {
    const { d } = await world()
    const own = (await k.owner('POST', HOOKS, { ...body(d.id), event_types: ['agent.created'] })).body
    expect(own.agent_id).toBe(d.id)
    expect(code(await k.withKey(d.key, 'GET', `${HOOKS}/${own.id}`))).toEqual(NOT_FOUND)
    expect((await k.withKey(d.key, 'GET', HOOKS)).body.data).toEqual([])
  })

  it('list is the reachable rows page by page: a plain agent between two automation rows does not leave a short page', async () => {
    const { d, auto, plain } = await world()
    const a = (await k.owner('POST', HOOKS, body(auto))).body.id
    await k.owner('POST', HOOKS, body(plain))
    const b = (await k.owner('POST', HOOKS, body(auto))).body.id
    const first = await k.withKey(d.key, 'GET', `${HOOKS}?limit=1`)
    expect(first.body.data.map((s: any) => s.id)).toEqual([a])
    expect(first.body.next_cursor).toBe(a)
    const second = await k.withKey(d.key, 'GET', `${HOOKS}?limit=1&after=${first.body.next_cursor}`)
    expect(second.body.data.map((s: any) => s.id)).toEqual([b])
    expect(second.body.next_cursor).toBeNull()
  })

  it('list reads past a whole batch of unreachable rows: 101 plain-agent subscriptions sorting before the one automation row leave it on the page, next_cursor null', async () => {
    const { d, auto, plain } = await world()
    const AT = '2026-12-15T10:00:00.000Z'
    const insert = (id: string, agent: string) =>
      k.control
        .prepare(
          "insert into webhook_subscriptions (id, agent_id, url, event_types, status, created_by, created_at, updated_at) values (?, ?, ?, '[\"task.created\"]', 'active', ?, ?, ?)",
        )
        .bind(id, agent, URL_OK, k.e.userId, AT, AT)
        .run()
    for (let i = 0; i < 101; i++) await insert(`00000000-0000-7000-8000-${String(i).padStart(12, '0')}`, plain)
    const mine = 'ffffffff-0000-7000-8000-000000000001'
    await insert(mine, auto)
    const r = await k.withKey(d.key, 'GET', HOOKS)
    expect(r.status).toBe(200)
    expect((r.body.data as Array<{ id: string }>).map((s) => s.id)).toEqual([mine])
    expect(r.body.next_cursor).toBeNull()
  })

  it("an automation agent calling as an agent still sees only its own subscriptions (today's ownerOf folding)", async () => {
    const { auto, plain } = await world()
    const mine = (await k.owner('POST', HOOKS, body(auto))).body
    const theirs = (await k.owner('POST', HOOKS, body(plain))).body
    const list = await k.asAgent(auto, ['webhooks:read'], 'GET', HOOKS)
    expect((list.body.data as Array<{ id: string }>).map((s) => s.id)).toEqual([mine.id])
    expect(code(await k.asAgent(auto, ['webhooks:read'], 'GET', `${HOOKS}/${theirs.id}`))).toEqual(NOT_FOUND)
  })
})
