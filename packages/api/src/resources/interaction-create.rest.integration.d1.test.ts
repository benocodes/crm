import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { d1Binding, type D1Like, type D1PreparedLike } from '@vibase/storage-d1'
import { withStaged } from '@vibase/storage-d1/test'
import { openActionKit, type ActionKit, type Actor } from '../test/action-kit.js'
import { openWebhookKit } from '../test/webhook-kit.js'
import { fakeUserAuthenticator, mintTestUserToken } from '../test/user-auth.js'
import { createApp } from '../rest/app.js'
import { SCOPE_POLICY } from '../auth/roles.js'
import { INTERACTION_KINDS, CHANNELS } from '../vocabularies.js'

// [[CORE847]] (spec [[CORE135]] D2, D4 to D8, D10): `interactions.create`, the write operation for logged touches, on D1.

let k: ActionKit
let agent: Actor
let person: Actor
let them: string
let us: string
let contactId: string

const SCOPES = ['interactions:read', 'interactions:write']

beforeAll(async () => {
  k = await openActionKit()
})
afterAll(() => k.close())

const post = async (path: string, body: unknown) => {
  const r = await k.call(k.owner, 'POST', `/api/v1/${path}`, body)
  expect(r.status, `${path}: ${JSON.stringify(r.body)}`).toBe(201)
  return r.body
}
const identity = async (value: string, owner: { contact_id?: string; own?: true } = {}) =>
  (await post('identities', { kind: 'email', value, ...owner })).id as string

beforeEach(async () => {
  await k.reset()
  agent = await k.actor('logger', 'agent', SCOPES)
  person = await k.actor('person', 'user', SCOPES)
  contactId = (await post('contacts', { name: 'Ada' })).id
  them = await identity('ada@example.com', { contact_id: contactId })
  us = await identity('me@example.com', { own: true })
})

const body = (over: Record<string, unknown> = {}) => ({
  kind: 'call',
  channel: 'phone',
  direction: 'outbound',
  occurred_at: '2026-11-05T09:30:00.000Z',
  participants: [
    { identity_id: us, role: 'from' },
    { identity_id: them, role: 'to' },
  ],
  ...over,
})
const log = (over: Record<string, unknown> = {}, actor: Actor = agent) =>
  k.call(actor, 'POST', '/api/v1/interactions', body(over))
const counts = async () => ({
  interactions: (await k.rows('interactions')).length,
  participants: (await k.rows('interaction_participants')).length,
  events: (await k.events('interaction.created')).length,
})
const NOTHING = { interactions: 0, participants: 0, events: 0 }
const ok = async (over: Record<string, unknown> = {}) => {
  const r = await log(over)
  expect(r.status, `${JSON.stringify(over)}: ${JSON.stringify(r.body)}`).toBe(201)
  return r.body
}
const refused = async (over: Record<string, unknown>, code = 'validation_error', status = 400) => {
  const before = await counts()
  const r = await log(over)
  expect([r.status, r.body?.error?.code], `${JSON.stringify(over)}: ${JSON.stringify(r.body)}`).toEqual([status, code])
  expect(await counts(), 'a refusal writes nothing').toEqual(before)
  return r.body.error.message as string
}
const tool = async (actor: Actor, name: string, args: Record<string, unknown>) =>
  (
    await k.call(actor, 'POST', '/mcp', {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    })
  ).body.result

describe('scope and proposability (D4)', () => {
  it('interactions:write is member-held and agent-grantable, with no request_approval', () => {
    expect(SCOPE_POLICY['interactions:write']).toEqual({ member: true, agentGrantable: true })
    expect(k.registry.declaredScopes()).toContain('interactions:write')
    expect(k.registry.declaredScopes()).not.toContain('interactions:request_approval')
  })

  it('a read-only principal is refused 403 naming interactions:write', async () => {
    const r = await log({}, k.as(agent, ['interactions:read']))
    expect([r.status, r.body.error?.code]).toEqual([403, 'insufficient_scope'])
    expect(r.body.error.message).toContain('interactions:write')
    expect(await counts()).toEqual(NOTHING)
  })

  it('action_requests.create refuses interactions.create: it is not proposable', async () => {
    expect((k.registry.get('interactions.create') as { proposal?: { eligible: boolean } }).proposal?.eligible).toBe(
      false,
    )
    const r = await k.call(k.owner, 'POST', '/api/v1/action-requests', {
      operation: 'interactions.create',
      arguments: body(),
      reason: 'log it',
    })
    expect([r.status, r.body.error?.code]).toEqual([400, 'operation_not_proposable'])
    expect(r.body.error.message).toContain('interactions.create')
    expect(await counts()).toEqual(NOTHING)
  })

  it('REST and MCP each reach the one operation', async () => {
    const rest = await log()
    expect(rest.status, JSON.stringify(rest.body)).toBe(201)
    const mcp = await tool(agent, 'interactions_create', body())
    expect(mcp.isError, JSON.stringify(mcp)).not.toBe(true)
    expect(mcp.structuredContent).toMatchObject({ origin: 'logged', kind: 'call' })
    expect(await counts()).toEqual({ interactions: 2, participants: 4, events: 2 })
    expect(k.registry.operations().filter((o) => o.name === 'interactions.create')).toHaveLength(1)
  })
})

describe('the logged row and its event (D1, D5, D6, D8, D10)', () => {
  for (const kind of ['agent', 'user'] as const) {
    it(`persists the row, its participants and one interaction.created (${kind})`, async () => {
      const actor = kind === 'agent' ? agent : person
      const r = await log({ summary: 'Said yes', external_ref: 'call-1' }, actor)
      const events = await k.events('interaction.created')
      expect(events).toHaveLength(1)
      expect(r.status, JSON.stringify(r.body)).toBe(201)
      const [row] = await k.rows('interactions')
      expect(row).toMatchObject({
        id: r.body.id,
        origin: 'logged',
        kind: 'call',
        channel: 'phone',
        direction: 'outbound',
        occurred_at: '2026-11-05T09:30:00.000Z',
        summary: 'Said yes',
        external_ref: 'call-1',
        thread_id: null,
        message_id: null,
        deleted_at: null,
        created_by: actor.id,
        created_at: k.now().toISOString(),
        updated_at: k.now().toISOString(),
      })
      const parts = await k.rows('interaction_participants')
      expect(parts.map((p) => [p.identity_id, p.role, p.name, p.created_by, p.interaction_id]).sort()).toEqual(
        [
          [us, 'from', null, actor.id, r.body.id],
          [them, 'to', null, actor.id, r.body.id],
        ].sort(),
      )
      expect(r.body.participants).toEqual([
        { identity_id: us, role: 'from', name: null },
        { identity_id: them, role: 'to', name: null },
      ])
      expect(events[0]).toMatchObject({ resource_id: r.body.id, resource_type: 'interaction', actor_id: actor.id })
      expect(events[0]!.before).toBeNull()
      expect(events[0]!.after).toEqual(r.body)
      const read = await k.call(agent, 'GET', `/api/v1/interactions/${r.body.id}`)
      expect(read.body).toEqual(r.body)
    })
  }

  it('without summary or external_ref both are null', async () => {
    const made = await ok()
    expect(made).toMatchObject({ summary: null, external_ref: null })
  })

  it('an outbound touch moves last_contacted_at and last_interacted_at, an inbound one only the latter', async () => {
    const reader = k.as(agent, ['contacts:read', 'interactions:read'])
    const activity = async () => {
      const c = (await k.call(reader, 'GET', `/api/v1/contacts/${contactId}`)).body
      return [c.last_contacted_at, c.last_interacted_at]
    }
    expect(await activity()).toEqual([null, null])
    await ok({ occurred_at: '2026-11-01T10:00:00.000Z' })
    expect(await activity()).toEqual(['2026-11-01T10:00:00.000Z', '2026-11-01T10:00:00.000Z'])
    await ok({ direction: 'inbound', occurred_at: '2026-11-03T10:00:00.000Z' })
    expect(await activity()).toEqual(['2026-11-01T10:00:00.000Z', '2026-11-03T10:00:00.000Z'])
  })

  it('a participant insert that fails leaves no interaction and no event', async () => {
    await k.d1
      .prepare(
        "CREATE TRIGGER test_no_participants BEFORE INSERT ON interaction_participants BEGIN SELECT RAISE(ABORT, 'boom'); END",
      )
      .run()
    try {
      const r = await log()
      expect(r.status).toBeGreaterThanOrEqual(400)
      expect(await counts()).toEqual(NOTHING)
    } finally {
      await k.d1.prepare('DROP TRIGGER test_no_participants').run()
    }
  })
})

describe('input refusals (D2, D3, D5)', () => {
  const ACCEPTED = ['meeting', 'call', 'dm', 'follow', 'connection_request', 'connection_accepted', 'comment']

  it('every accepted kind is accepted; message and reaction are refused', async () => {
    for (const kind of ACCEPTED) expect((await ok({ kind })).kind).toBe(kind)
    for (const kind of ['message', 'reaction']) await refused({ kind })
  })

  it('the accepted kinds are exactly the ones the database CHECK admits on a logged row', async () => {
    const admitted: string[] = []
    const accepted: string[] = []
    for (const kind of INTERACTION_KINDS) {
      const at = '2026-11-05T09:30:00.000Z'
      try {
        await k.d1
          .prepare(
            `INSERT INTO interactions (id, kind, channel, direction, occurred_at, origin, created_by, created_at, updated_at)
             VALUES (?, ?, 'phone', 'outbound', ?, 'logged', ?, ?, ?)`,
          )
          .bind(crypto.randomUUID(), kind, at, k.owner.id, at, at)
          .run()
        admitted.push(kind)
      } catch (err) {
        expect(String(err)).toContain('interactions_logged_points_nowhere')
      }
      if ((await log({ kind })).status === 201) accepted.push(kind)
    }
    expect(accepted).toEqual(admitted)
  })

  it('every channel is accepted; an unknown channel, direction or role is refused', async () => {
    for (const channel of CHANNELS) expect((await ok({ channel })).channel).toBe(channel)
    await refused({ channel: 'whatsapp' })
    await refused({ direction: 'sideways' })
    await refused({ participants: [{ identity_id: them, role: 'host' }] })
  })

  it('occurred_at: an offset is converted to UTC; a missing offset is refused', async () => {
    expect((await ok({ occurred_at: '2026-11-05T11:30:00+02:00' })).occurred_at).toBe('2026-11-05T09:30:00.000Z')
    await refused({ occurred_at: '2026-11-05T09:30:00' })
    await refused({ occurred_at: '2026-11-05' })
    expect(await refused({ occurred_at: '0000-01-01T00:00:00+05:00' })).toContain('occurred_at')
  })

  it("occurred_at: the unit's clock plus five minutes is accepted, just past it is occurred_in_future", async () => {
    // The kit's clock is 2026-11-06T10:00:00.000Z.
    expect((await ok({ occurred_at: '2026-11-06T10:05:00.000Z' })).occurred_at).toBe('2026-11-06T10:05:00.000Z')
    expect(await refused({ occurred_at: '2026-11-06T10:05:00.001Z' }, 'occurred_in_future')).toContain('occurred_at')
    await refused({ occurred_at: '2026-11-06T12:06:00+02:00' }, 'occurred_in_future')
  })

  it('participants: 1 and 50 are accepted, 0 and 51 refused, a repeated pair refused', async () => {
    const many: string[] = []
    for (let i = 0; i < 25; i++) many.push(await identity(`p${i}@example.com`, { contact_id: contactId }))
    const pairs = many.flatMap((identity_id) => [
      { identity_id, role: 'to' },
      { identity_id, role: 'cc' },
    ])
    expect((await ok({ participants: [{ identity_id: them, role: 'to' }] })).participants).toHaveLength(1)
    expect((await ok({ participants: pairs })).participants).toHaveLength(50)
    await refused({ participants: [] })
    await refused({ participants: [...pairs, { identity_id: them, role: 'to' }] })
    const twice = [
      { identity_id: them, role: 'to' },
      { identity_id: them.toUpperCase(), role: 'to' },
    ]
    expect(await refused({ participants: twice })).toContain('participants')
    // The same identity under two roles is two participants.
    expect(
      (
        await ok({
          participants: [
            { identity_id: them, role: 'from' },
            { identity_id: them, role: 'to' },
          ],
        })
      ).participants,
    ).toHaveLength(2)
  })

  it('unknown keys are refused, on the body and on a participant', async () => {
    await refused({ notes: 'long text' })
    await refused({ origin: 'captured' })
    await refused({ participants: [{ identity_id: them, role: 'to', name: 'Ada' }] })
  })

  it.each([
    ['summary', 2000, 'interactions_summary_length'],
    ['external_ref', 500, 'interactions_external_ref_length'],
  ] as const)('%s takes 1 to %d characters, the bounds of its database CHECK', async (field, max, constraint) => {
    await refused({ [field]: '' })
    expect((await ok({ [field]: 'a' }))[field]).toBe('a')
    expect((await ok({ [field]: 'x'.repeat(max) }))[field]).toHaveLength(max)
    await refused({ [field]: 'x'.repeat(max + 1) })
    // The same two bounds, straight at the database.
    const insert = (length: number) =>
      k.d1
        .prepare(
          `INSERT INTO interactions (id, kind, channel, direction, occurred_at, ${field}, origin, created_by, created_at, updated_at)
           VALUES (?, 'call', 'video', 'outbound', ?, ?, 'logged', ?, ?, ?)`,
        )
        .bind(
          crypto.randomUUID(),
          '2026-11-05T09:30:00.000Z',
          'y'.repeat(length),
          k.owner.id,
          '2026-11-05T09:30:00.000Z',
          '2026-11-05T09:30:00.000Z',
        )
        .run()
    await insert(max)
    await expect(insert(max + 1)).rejects.toThrow(constraint)
    await expect(insert(0)).rejects.toThrow(constraint)
  })
})

describe('references and counterpart (D5, planner 847.2)', () => {
  const MISSING = '0190b2c4-0000-7000-8000-00000000dead'
  const only = (identity_id: string) => ({ participants: [{ identity_id, role: 'to' }] })
  const drop = (id: string) =>
    k.d1.prepare('UPDATE identities SET deleted_at = ? WHERE id = ?').bind(k.now().toISOString(), id).run()
  const makeOwn = (id: string) =>
    k.d1.prepare('UPDATE identities SET own = 1, contact_id = NULL WHERE id = ?').bind(id).run()

  it('a missing identity and a soft-deleted identity are invalid_reference', async () => {
    await refused(only(MISSING), 'invalid_reference')
    const gone = await identity('gone@example.com', { contact_id: contactId })
    await drop(gone)
    await refused(
      {
        participants: [
          { identity_id: them, role: 'to' },
          { identity_id: gone, role: 'cc' },
        ],
      },
      'invalid_reference',
    )
  })

  it('participants that are all own are needs_counterpart', async () => {
    const other = await identity('us-too@example.com', { own: true })
    await refused(
      {
        participants: [
          { identity_id: us, role: 'from' },
          { identity_id: other, role: 'to' },
        ],
      },
      'needs_counterpart',
    )
  })

  it('one counterpart and no own identity is accepted, also on an instance with no own identity at all', async () => {
    // A hard delete is refused unless the id is staged in the same unit ([[CORE875]] P5).
    const own = (await k.rows('identities', 'own = 1')).map((r) => r.id as string)
    await withStaged(k.d1, own, [k.d1.prepare('DELETE FROM identities WHERE own = 1')])
    expect((await k.rows('identities', 'own = 1')).length).toBe(0)
    expect((await ok(only(them))).participants).toHaveLength(1)
  })

  it('an identity soft-deleted between plan and commit writes nothing', async () => {
    // `us` is not the counterpart, so only the reference guard can see it go.
    k.beforeCommit(async () => void (await drop(us)))
    const r = await log()
    expect([r.status, r.body.error?.code]).toEqual([400, 'invalid_reference'])
    expect(await counts()).toEqual(NOTHING)
  })

  it('the only counterpart set own between plan and commit writes nothing', async () => {
    k.beforeCommit(async () => void (await makeOwn(them)))
    const r = await log()
    expect([r.status, r.body.error?.code]).toEqual([400, 'needs_counterpart'])
    expect(await counts()).toEqual(NOTHING)
  })
})

describe('external_ref (D7)', () => {
  it('a second create with the same channel and ref is 409 interaction_exists naming the first, and writes nothing', async () => {
    const first = await ok({ external_ref: 'ref-1' })
    const message = await refused({ external_ref: 'ref-1', kind: 'dm', summary: 'other' }, 'interaction_exists', 409)
    expect(message).toContain(first.id)
    expect(await counts()).toEqual({ interactions: 1, participants: 2, events: 1 })
  })

  it('the same ref on another channel, and creates with no ref, never conflict', async () => {
    await ok({ external_ref: 'ref-1' })
    await ok({ external_ref: 'ref-1', channel: 'video' })
    await ok()
    await ok()
    expect((await counts()).interactions).toBe(4)
  })

  /** Holds every batch that inserts into `interactions` until `parties` have arrived: each has then finished its plan reads and none has committed. */
  const barrier = (real: D1Like, parties: number) => {
    const sqlOf = new WeakMap<object, string>()
    let release!: () => void
    const open = new Promise<void>((r) => (release = r))
    const seen = { arrived: 0 }
    const d1: D1Like = {
      prepare(query: string) {
        const p = real.prepare(query)
        return {
          bind: (...v: unknown[]) => {
            const b = p.bind(...v)
            sqlOf.set(b, query)
            return b
          },
          run: () => p.run(),
          all: () => p.all(),
          first: () => p.first(),
        } as D1PreparedLike
      },
      async batch(batch: D1PreparedLike[]) {
        if (batch.some((s) => /insert\s+into\s+"?interactions"?/i.test(sqlOf.get(s) ?? ''))) {
          if (++seen.arrived === parties) release()
          await open
        }
        return real.batch(batch)
      },
    }
    return { d1, seen }
  }

  it('of two concurrent creates with one pair exactly one commits and the other is 409 interaction_exists', async () => {
    const gate = barrier(k.d1, 2)
    const app = createApp({
      registry: k.registry,
      userAuthenticator: fakeUserAuthenticator(),
      storage: () =>
        d1Binding(gate.d1, { organizationId: k.organizationId, authProvider: 'clerk', authOrgId: 'org_action' }),
      clock: k.now,
    })
    const send = async () => {
      const token = mintTestUserToken({
        userId: agent.id,
        organizationId: k.organizationId,
        scopes: agent.scopes,
        kind: 'agent',
      })
      const res = await app.request('/api/v1/interactions', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body({ external_ref: 'race' })),
      })
      return { status: res.status, body: (await res.json()) as any }
    }
    const results = await Promise.all([send(), send()])
    expect(gate.seen.arrived, 'both reached the commit').toBe(2)
    expect(results.map((r) => r.status).sort(), JSON.stringify(results)).toEqual([201, 409])
    const won = results.find((r) => r.status === 201)!
    const lost = results.find((r) => r.status === 409)!
    expect(lost.body.error.code).toBe('interaction_exists')
    expect(lost.body.error.message).toContain(won.body.id)
    expect(await counts()).toEqual({ interactions: 1, participants: 2, events: 1 })
  })
})

describe('webhooks (D10)', () => {
  it('a subscription on the default event types is delivered the logged interaction.created', async () => {
    const hooks = await openWebhookKit()
    try {
      await hooks.reset()
      const subscriber = await hooks.seedAgent(['interactions:read', 'events:read'])
      const subscription = await hooks.create(subscriber, { event_types: undefined })
      expect(subscription.event_types).toEqual(['interaction.created'])
      const scopes = ['contacts:read', 'contacts:write', 'interactions:read', 'interactions:write']
      const as = async (path: string, body: unknown) => {
        const r = await hooks.call({ as: 'user', scopes }, 'POST', `/api/v1/${path}`, body)
        expect(r.status, r.text).toBe(201)
        return r.body
      }
      const contact = await as('contacts', { name: 'Ada' })
      const counterpart = await as('identities', { kind: 'email', value: 'ada@example.com', contact_id: contact.id })
      const logged = await as('interactions', body({ participants: [{ identity_id: counterpart.id, role: 'to' }] }))
      await hooks.dispatch()
      const [event] = await hooks.all("select id from events where type = 'interaction.created'")
      expect(await hooks.deliveries(subscription.id)).toEqual([
        expect.objectContaining({ event_type: 'interaction.created', event_id: event!.id, status: 'pending' }),
      ])
      expect((await hooks.all('select resource_id from events where id = ?', event!.id))[0]!.resource_id).toBe(
        logged.id,
      )
    } finally {
      await hooks.close()
    }
  })
})
