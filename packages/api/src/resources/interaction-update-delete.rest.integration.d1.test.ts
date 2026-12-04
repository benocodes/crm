import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { openActionKit, type ActionKit, type Actor } from '../test/action-kit.js'
import { captureAs, captureMessage } from '../test/capture-kit.js'

// [[CORE848]] (spec [[CORE135]] D4, D7, D9 to D11): `interactions.update` and `interactions.delete` of logged touches, on D1.

let k: ActionKit
let agent: Actor
let person: Actor
let them: string
let us: string
let contactId: string

const SCOPES = ['interactions:read', 'interactions:write']
const CAPTURE_CONNECTION = '0190b2c4-0000-7000-8000-0000000000c1'
const MISSING = '0190b2c4-0000-7000-8000-00000000dead'
/** The kit's clock (action-kit's default). */
const NOW = '2026-11-06T10:00:00.000Z'
const LATER = '2026-11-06T11:00:00.000Z'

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
  k.setNow(new Date(NOW))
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
const log = async (over: Record<string, unknown> = {}) => {
  const r = await k.call(agent, 'POST', '/api/v1/interactions', body(over))
  expect(r.status, `log ${JSON.stringify(over)}: ${JSON.stringify(r.body)}`).toBe(201)
  return r.body
}
const patch = (id: string, over: unknown, actor: Actor = agent) =>
  k.call(actor, 'PATCH', `/api/v1/interactions/${id}`, over)
const remove = (id: string, actor: Actor = agent) => k.call(actor, 'DELETE', `/api/v1/interactions/${id}`)
const read = (id: string) => k.call(agent, 'GET', `/api/v1/interactions/${id}`)
const patched = async (id: string, over: Record<string, unknown>, actor: Actor = agent) => {
  const r = await patch(id, over, actor)
  expect(r.status, `${JSON.stringify(over)}: ${JSON.stringify(r.body)}`).toBe(200)
  return r.body
}
/** Everything a refused or aborted write must leave alone: the rows, the participants and the interaction events. */
const snapshot = async () => ({
  interactions: await k.rows('interactions'),
  participants: await k.rows('interaction_participants'),
  associations: await k.rows('associations'),
  events: (await k.rows('events', "resource_type in ('interaction', 'association')")).length,
})
const refused = async (id: string, over: unknown, code = 'validation_error', status = 400) => {
  const before = await snapshot()
  const r = await patch(id, over)
  expect([r.status, r.body?.error?.code], `${JSON.stringify(over)}: ${JSON.stringify(r.body)}`).toEqual([status, code])
  expect(await snapshot(), 'a refusal writes nothing').toEqual(before)
  return r.body.error.message as string
}
const events = (type: 'updated' | 'deleted') => k.events(`interaction.${type}`)
const tool = async (actor: Actor, name: string, args: Record<string, unknown>) =>
  (
    await k.call(actor, 'POST', '/mcp', {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    })
  ).body.result
const dropIdentity = (id: string) =>
  k.d1.prepare('UPDATE identities SET deleted_at = ? WHERE id = ?').bind(NOW, id).run()
const makeOwn = (id: string) =>
  k.d1.prepare('UPDATE identities SET own = 1, contact_id = NULL WHERE id = ?').bind(id).run()

/** A captured message interaction, written by the capture unit itself. */
const captured = async () => {
  await captureAs(
    k.binding,
    { organizationId: k.organizationId, userId: k.owner.id, agentId: agent.id },
    {
      source: { kind: 'connection', id: CAPTURE_CONNECTION },
      channel: 'email',
      messages: [captureMessage(k.organizationId)],
    },
  )
  return (await k.rows('interactions', "origin = 'captured'"))[0]!.id as string
}

describe('surfaces, scope and proposability (D4)', () => {
  it('REST and MCP each reach update and delete', async () => {
    const a = await log()
    const b = await log()
    expect((await patched(a.id, { summary: 'by REST' })).summary).toBe('by REST')
    const mcp = await tool(agent, 'interactions_update', { id: b.id, summary: 'by MCP' })
    expect(mcp.isError, JSON.stringify(mcp)).not.toBe(true)
    expect(mcp.structuredContent).toMatchObject({ id: b.id, summary: 'by MCP' })
    expect((await remove(a.id)).status).toBe(204)
    const gone = await tool(agent, 'interactions_delete', { id: b.id })
    expect(gone.isError, JSON.stringify(gone)).not.toBe(true)
    expect(await k.rows('interactions', 'deleted_at is null')).toEqual([])
  })

  it('a read-only principal is refused 403 naming interactions:write, and nothing is written', async () => {
    const made = await log()
    const before = await snapshot()
    const reader = k.as(agent, ['interactions:read'])
    for (const r of [await patch(made.id, { summary: 'x' }, reader), await remove(made.id, reader)]) {
      expect([r.status, r.body.error?.code]).toEqual([403, 'insufficient_scope'])
      expect(r.body.error.message).toContain('interactions:write')
    }
    expect(await snapshot()).toEqual(before)
  })

  it('neither is proposable, and both are D1 only', async () => {
    const made = await log()
    for (const [operation, args] of [
      ['interactions.update', { id: made.id, summary: 'x' }],
      ['interactions.delete', { id: made.id }],
    ] as const) {
      expect(k.registry.get(operation), operation).toMatchObject({ d1Only: true, proposal: { eligible: false } })
      const r = await k.call(k.owner, 'POST', '/api/v1/action-requests', { operation, arguments: args, reason: 'fix' })
      expect([r.status, r.body.error?.code], operation).toEqual([400, 'operation_not_proposable'])
      expect(r.body.error.message).toContain(operation)
    }
    expect(await k.rows('action_requests')).toEqual([])
  })
})

describe('update of a logged row (D9, D10)', () => {
  const SCALARS = [
    ['kind', 'meeting', 'meeting'],
    ['channel', 'video', 'video'],
    ['direction', 'inbound', 'inbound'],
    ['occurred_at', '2026-11-04T10:00:00+02:00', '2026-11-04T08:00:00.000Z'],
    ['summary', 'Corrected', 'Corrected'],
  ] as const

  it.each(SCALARS)('patches %s alone and leaves the others', async (field, given, stored) => {
    const made = await log({ summary: 'Said yes', external_ref: 'ref-1' })
    k.setNow(new Date(LATER))
    const after = await patched(made.id, { [field]: given })
    expect(after).toEqual({ ...made, [field]: stored, updated_at: LATER })
    expect((await read(made.id)).body).toEqual(after)
    const [row] = await k.rows('interactions')
    expect(row).toMatchObject({
      [field]: stored,
      updated_at: LATER,
      created_at: NOW,
      created_by: agent.id,
      origin: 'logged',
      external_ref: 'ref-1',
      deleted_at: null,
    })
  })

  it('summary null clears it; a patch that leaves summary out keeps it', async () => {
    const made = await log({ summary: 'Said yes' })
    expect((await patched(made.id, { kind: 'dm' })).summary).toBe('Said yes')
    expect((await patched(made.id, { summary: null })).summary).toBeNull()
    expect((await k.rows('interactions'))[0]).toMatchObject({ summary: null })
  })

  it('participants replace the whole list: old rows gone, new ones with a null name, in embed order', async () => {
    const made = await log()
    const other = await identity('bob@example.com', { contact_id: contactId })
    const oldRows = (await k.rows('interaction_participants')).map((p) => p.id)
    await k.d1.prepare('UPDATE interactions SET updated_at = updated_at').run()
    k.setNow(new Date(LATER))
    const next = [
      { identity_id: other, role: 'to' },
      { identity_id: them.toUpperCase(), role: 'from' },
    ]
    const after = await patched(made.id, { participants: next })
    expect(after.participants).toEqual([
      { identity_id: them, role: 'from', name: null },
      { identity_id: other, role: 'to', name: null },
    ])
    const rows = await k.rows('interaction_participants')
    expect(
      rows.map((p) => [p.identity_id, p.role, p.name, p.interaction_id, p.created_by, p.created_at]).sort(),
    ).toEqual(
      [
        [them, 'from', null, made.id, agent.id, LATER],
        [other, 'to', null, made.id, agent.id, LATER],
      ].sort(),
    )
    for (const id of oldRows) expect(rows.map((p) => p.id)).not.toContain(id)
    expect((await read(made.id)).body).toEqual(after)
    expect(after).toEqual({ ...made, participants: after.participants, updated_at: LATER })
  })

  for (const kind of ['agent', 'user'] as const) {
    it(`emits exactly one interaction.updated with participants in before and after (${kind})`, async () => {
      const actor = kind === 'agent' ? agent : person
      const made = await log({ summary: 'Said yes' })
      k.setNow(new Date(LATER))
      const after = await patched(made.id, { participants: [{ identity_id: them, role: 'cc' }] }, actor)
      const emitted = await events('updated')
      expect(emitted).toHaveLength(1)
      expect(emitted[0]).toMatchObject({ resource_id: made.id, resource_type: 'interaction', actor_id: actor.id })
      expect(emitted[0]!.before).toEqual(made)
      expect(emitted[0]!.after).toEqual(after)
      expect((emitted[0]!.before as { participants: unknown[] }).participants).toHaveLength(2)
      expect((emitted[0]!.after as { participants: unknown[] }).participants).toHaveLength(1)
    })
  }

  it('an empty patch and external_ref are refused, external_ref by name', async () => {
    const made = await log({ external_ref: 'ref-1' })
    expect(await refused(made.id, {})).toContain('at least one')
    expect(await refused(made.id, { external_ref: 'ref-2' })).toContain('external_ref cannot be changed after creation')
    expect(await refused(made.id, { external_ref: null, summary: 'x' })).toContain('external_ref cannot be changed')
  })

  it('unknown keys, kinds and channels are refused', async () => {
    const made = await log()
    await refused(made.id, { notes: 'long text' })
    await refused(made.id, { origin: 'captured' })
    await refused(made.id, { participants: [{ identity_id: them, role: 'to', name: 'Ada' }] })
    await refused(made.id, { kind: 'message' })
    await refused(made.id, { kind: 'reaction' })
    await refused(made.id, { channel: 'whatsapp' })
    await refused(made.id, { direction: 'sideways' })
    await refused(made.id, { kind: null })
  })

  it("occurred_at: the unit's clock plus five minutes is accepted, just past it is occurred_in_future", async () => {
    const made = await log()
    expect((await patched(made.id, { occurred_at: '2026-11-06T10:05:00.000Z' })).occurred_at).toBe(
      '2026-11-06T10:05:00.000Z',
    )
    expect(await refused(made.id, { occurred_at: '2026-11-06T10:05:00.001Z' }, 'occurred_in_future')).toContain(
      'occurred_at',
    )
    expect(await refused(made.id, { occurred_at: '0000-01-01T00:00:00+05:00' })).toContain('occurred_at')
    await refused(made.id, { occurred_at: '2026-11-05' })
  })

  it('participants: 0, 51 and a repeated pair are refused', async () => {
    const made = await log()
    const many: string[] = []
    for (let i = 0; i < 25; i++) many.push(await identity(`p${i}@example.com`, { contact_id: contactId }))
    const pairs = many.flatMap((identity_id) => [
      { identity_id, role: 'to' },
      { identity_id, role: 'cc' },
    ])
    await refused(made.id, { participants: [] })
    await refused(made.id, { participants: [...pairs, { identity_id: them, role: 'to' }] })
    const twice = [
      { identity_id: them, role: 'to' },
      { identity_id: them.toUpperCase(), role: 'to' },
    ]
    expect(await refused(made.id, { participants: twice })).toContain('participants')
    expect((await patched(made.id, { participants: pairs })).participants).toHaveLength(50)
  })

  it('summary: 2000 characters are accepted, 2001 and the empty string refused', async () => {
    const made = await log()
    expect((await patched(made.id, { summary: 'x'.repeat(2000) })).summary).toHaveLength(2000)
    await refused(made.id, { summary: 'x'.repeat(2001) })
    await refused(made.id, { summary: '' })
  })

  it('a missing or soft-deleted identity is invalid_reference, all-own participants needs_counterpart', async () => {
    const made = await log()
    const to = (identity_id: string) => ({ participants: [{ identity_id, role: 'to' }] })
    await refused(made.id, to(MISSING), 'invalid_reference')
    const gone = await identity('gone@example.com', { contact_id: contactId })
    await dropIdentity(gone)
    await refused(
      made.id,
      {
        participants: [
          { identity_id: them, role: 'to' },
          { identity_id: gone, role: 'cc' },
        ],
      },
      'invalid_reference',
    )
    await refused(made.id, to(us), 'needs_counterpart')
  })

  it('participants left alone are not checked again: a patched summary stands on a since-removed identity', async () => {
    const made = await log()
    await dropIdentity(them)
    expect((await patched(made.id, { summary: 'still' })).summary).toBe('still')
  })

  it('a channel change onto another live row with the same external_ref is 409 interaction_exists naming it', async () => {
    const first = await log({ channel: 'video', external_ref: 'ref-1' })
    const second = await log({ channel: 'phone', external_ref: 'ref-1' })
    const message = await refused(second.id, { channel: 'video' }, 'interaction_exists', 409)
    expect(message).toContain(first.id)
    // Its own pair is no conflict, and a free channel or a row with no external_ref moves freely.
    expect((await patched(second.id, { channel: 'phone' })).channel).toBe('phone')
    expect((await patched(second.id, { channel: 'in_person' })).channel).toBe('in_person')
    const bare = await log()
    expect((await patched(bare.id, { channel: 'video' })).channel).toBe('video')
    // A deleted row frees its pair for a channel change too.
    expect((await remove(first.id)).status).toBe(204)
    expect((await patched(second.id, { channel: 'video' })).channel).toBe('video')
  })

  it('refusal order: an unknown or non-UUID id is 404 before any reference check', async () => {
    const all_own = { participants: [{ identity_id: us, role: 'to' }] }
    for (const id of [MISSING, 'nope']) await refused(id, all_own, 'not_found', 404)
    await refused(MISSING, {}, 'validation_error', 400)
    const r = await remove(MISSING)
    expect([r.status, r.body.error?.code]).toEqual([404, 'not_found'])
  })
})

describe('captured rows stay fixed (D9)', () => {
  it('update and delete answer 409 interaction_captured, write nothing and emit nothing', async () => {
    const id = await captured()
    expect(await refused(id, { summary: 'x' }, 'interaction_captured', 409)).toContain('captured')
    // The captured refusal comes before the reference checks.
    await refused(id, { participants: [{ identity_id: MISSING, role: 'to' }] }, 'interaction_captured', 409)
    const before = await snapshot()
    const r = await remove(id)
    expect([r.status, r.body.error?.code]).toEqual([409, 'interaction_captured'])
    expect(await snapshot()).toEqual(before)
  })

  it('the triggers refuse a raw UPDATE of a captured row, any DELETE of an interaction, and a captured participant delete', async () => {
    const id = await captured()
    const logged = await log()
    const before = await snapshot()
    const raw = (sql: string, ...binds: unknown[]) =>
      k.d1
        .prepare(sql)
        .bind(...binds)
        .run()
    await expect(raw("UPDATE interactions SET summary = 'x' WHERE id = ?", id)).rejects.toThrow('append_only')
    await expect(raw("UPDATE interactions SET origin = 'logged' WHERE id = ?", id)).rejects.toThrow('append_only')
    for (const victim of [id, logged.id])
      await expect(raw('DELETE FROM interactions WHERE id = ?', victim)).rejects.toThrow('append_only')
    await expect(raw('DELETE FROM interaction_participants WHERE interaction_id = ?', id)).rejects.toThrow(
      'append_only',
    )
    expect(await snapshot()).toEqual(before)
  })
})

describe('drift between plan and commit aborts the update', () => {
  /** Runs the update with `hook` between its plan reads and its commit; expects a 409 conflict and the state `hook` left. */
  const aborts = async (id: string, over: Record<string, unknown>, hook: () => Promise<unknown>) => {
    let left: Awaited<ReturnType<typeof snapshot>> | undefined
    k.beforeCommit(async () => {
      await hook()
      left = await snapshot()
    })
    const r = await patch(id, over)
    expect([r.status, r.body.error?.code], JSON.stringify(r.body)).toEqual([409, 'conflict'])
    expect(await snapshot(), 'the aborted unit wrote nothing').toEqual(left)
  }

  it('the interaction deleted meanwhile (deleted_at alone, so only that guard sees it)', async () => {
    const made = await log()
    await aborts(made.id, { summary: 'late', participants: [{ identity_id: them, role: 'cc' }] }, () =>
      k.d1.prepare('UPDATE interactions SET deleted_at = ? WHERE id = ?').bind(NOW, made.id).run(),
    )
  })

  it('a concurrent update of the same row (the stamp guard)', async () => {
    const made = await log()
    await aborts(made.id, { kind: 'dm', participants: [{ identity_id: them, role: 'cc' }] }, () =>
      k.d1
        .prepare("UPDATE interactions SET summary = 'theirs', updated_at = ? WHERE id = ?")
        .bind('2026-11-06T09:59:59.999Z', made.id)
        .run(),
    )
    expect((await k.rows('interactions'))[0]).toMatchObject({ summary: 'theirs', kind: 'call' })
  })

  it('a replacement participant soft-deleted meanwhile (an own one: only the reference guard sees it)', async () => {
    const made = await log({ participants: [{ identity_id: them, role: 'to' }] })
    await aborts(
      made.id,
      {
        participants: [
          { identity_id: us, role: 'from' },
          { identity_id: them, role: 'to' },
        ],
      },
      () => dropIdentity(us),
    )
  })

  it('the only new counterpart set own meanwhile (only the counterpart guard sees it)', async () => {
    const made = await log()
    const other = await identity('bob@example.com', { contact_id: contactId })
    await aborts(
      made.id,
      {
        participants: [
          { identity_id: us, role: 'from' },
          { identity_id: other, role: 'to' },
        ],
      },
      () => makeOwn(other),
    )
  })

  it('a channel pair taken meanwhile is refused by the unique index', async () => {
    const made = await log({ channel: 'phone', external_ref: 'ref-1' })
    await aborts(made.id, { channel: 'video' }, () => log({ channel: 'video', external_ref: 'ref-1' }))
  })
})

describe('delete (D9, D11)', () => {
  const edges = async (id: string) => {
    const note = await post('notes', { content: 'Minutes' })
    const toContact = await post('associations', {
      a_type: 'interactions',
      a_id: id,
      b_type: 'contacts',
      b_id: contactId,
    })
    const toNote = await post('associations', { a_type: 'notes', a_id: note.id, b_type: 'interactions', b_id: id })
    const other = await post('contacts', { name: 'Grace' })
    const old = await post('associations', { a_type: 'interactions', a_id: id, b_type: 'contacts', b_id: other.id })
    expect((await k.call(k.owner, 'DELETE', `/api/v1/associations/${old.id}`)).status).toBe(204)
    return { live: [toContact.id, toNote.id].sort(), old: old.id as string }
  }

  it('soft-deletes the row and its live associations, keeps the participants, and emits each event once', async () => {
    const made = await log({ summary: 'Said yes' })
    const e = await edges(made.id)
    const oldRow = await k.rows('associations', 'id = ?', e.old)
    const participants = await k.rows('interaction_participants')
    const associationEvents = (await k.events('association.deleted')).length
    k.setNow(new Date(LATER))
    expect((await remove(made.id)).status).toBe(204)

    const [row] = await k.rows('interactions')
    expect(row).toMatchObject({ deleted_at: LATER, updated_at: LATER, summary: 'Said yes', created_at: NOW })
    expect(await k.rows('interaction_participants')).toEqual(participants)

    const emitted = await events('deleted')
    expect(emitted).toHaveLength(1)
    expect(emitted[0]).toMatchObject({ resource_id: made.id, resource_type: 'interaction', actor_id: agent.id })
    expect(emitted[0]!.before).toEqual(made)
    expect(emitted[0]!.after).toBeNull()

    const cascaded = (await k.events('association.deleted')).slice(associationEvents)
    expect(cascaded.map((x) => x.resource_id).sort()).toEqual(e.live)
    expect(cascaded.map((x) => x.actor_id)).toEqual([agent.id, agent.id])
    for (const id of e.live)
      expect((await k.rows('associations', 'id = ?', id))[0]).toMatchObject({ deleted_at: LATER })
    expect(await k.rows('associations', 'id = ?', e.old)).toEqual(oldRow)
  })

  it('a deleted row is 404 to get, update and delete', async () => {
    const made = await log()
    expect((await remove(made.id)).status).toBe(204)
    const before = await snapshot()
    for (const r of [await read(made.id), await patch(made.id, { summary: 'x' }), await remove(made.id)])
      expect([r.status, r.body.error?.code]).toEqual([404, 'not_found'])
    expect(await snapshot()).toEqual(before)
  })

  it('a person deletes too, attributed to them', async () => {
    const made = await log()
    expect((await remove(made.id, person)).status).toBe(204)
    expect((await events('deleted'))[0]).toMatchObject({ actor_id: person.id })
  })

  it('a failure in the cascade leaves the interaction live and emits nothing', async () => {
    const made = await log()
    await edges(made.id)
    const before = await snapshot()
    await k.d1
      .prepare("CREATE TRIGGER test_no_cascade BEFORE UPDATE ON associations BEGIN SELECT RAISE(ABORT, 'boom'); END")
      .run()
    try {
      const r = await remove(made.id)
      expect(r.status, JSON.stringify(r.body)).toBeGreaterThanOrEqual(500)
      expect(await snapshot()).toEqual(before)
      expect((await read(made.id)).status).toBe(200)
    } finally {
      await k.d1.prepare('DROP TRIGGER test_no_cascade').run()
    }
  })

  it('frees the (channel, external_ref) pair; a live row keeps it', async () => {
    const made = await log({ external_ref: 'ref-1' })
    const taken = await k.call(agent, 'POST', '/api/v1/interactions', body({ external_ref: 'ref-1' }))
    expect([taken.status, taken.body.error?.code]).toEqual([409, 'interaction_exists'])
    expect((await remove(made.id)).status).toBe(204)
    const again = await log({ external_ref: 'ref-1' })
    expect(again.id).not.toBe(made.id)
    const third = await k.call(agent, 'POST', '/api/v1/interactions', body({ external_ref: 'ref-1' }))
    expect([third.status, third.body.error?.code]).toEqual([409, 'interaction_exists'])
    expect(third.body.error.message).toContain(again.id)
  })
})

describe('deleted interactions drop out of every read (D11)', () => {
  const ids = async (query: string) => {
    const r = await k.call(agent, 'GET', `/api/v1/interactions${query}`)
    expect(r.status, `${query}: ${JSON.stringify(r.body)}`).toBe(200)
    return r.body.data.map((x: any) => x.id).sort()
  }

  it('list (unfiltered, origin, kind, identity_id, contact_id) and get', async () => {
    const kept = await log({ kind: 'dm' })
    const gone = await log({ kind: 'call' })
    const queries = ['', '?origin=logged', `?identity_id=${them}`, `?contact_id=${contactId}`]
    for (const query of queries) expect(await ids(query), query).toEqual([kept.id, gone.id].sort())
    expect(await ids('?kind=call')).toEqual([gone.id])
    expect((await remove(gone.id)).status).toBe(204)
    for (const query of queries) expect(await ids(query), query).toEqual([kept.id])
    expect(await ids('?kind=call')).toEqual([])
    expect((await read(gone.id)).status).toBe(404)
  })

  const reader = () => k.as(agent, ['contacts:read', 'interactions:read'])
  const activity = async (id: string) => {
    const c = (await k.call(reader(), 'GET', `/api/v1/contacts/${id}`)).body
    return [c.last_contacted_at, c.last_interacted_at]
  }
  const contacts = async (query: string) => {
    const r = await k.call(reader(), 'GET', `/api/v1/contacts${query}`)
    expect(r.status, `${query}: ${JSON.stringify(r.body)}`).toBe(200)
    return r.body.data.map((x: any) => x.id)
  }
  const EARLY = '2026-11-01T10:00:00.000Z'
  const MIDDLE = '2026-11-02T10:00:00.000Z'
  const LATEST = '2026-11-03T10:00:00.000Z'

  it("a contact's last_contacted_at and last_interacted_at fall back to the next live interaction", async () => {
    await log({ occurred_at: EARLY })
    const late = await log({ occurred_at: LATEST })
    expect(await activity(contactId)).toEqual([LATEST, LATEST])
    expect((await remove(late.id)).status).toBe(204)
    expect(await activity(contactId)).toEqual([EARLY, EARLY])
    expect(await contacts(`?contacted_since=${MIDDLE}`)).toEqual([])
    expect(await contacts(`?interacted_since=${MIDDLE}`)).toEqual([])
  })

  it('a contact whose only interaction is deleted reads null and is never contacted', async () => {
    const only = await log({ occurred_at: EARLY })
    expect(await contacts('?never_contacted=true')).toEqual([])
    expect(await contacts('?never_interacted=true')).toEqual([])
    expect((await remove(only.id)).status).toBe(204)
    expect(await activity(contactId)).toEqual([null, null])
    expect(await contacts('?never_contacted=true')).toEqual([contactId])
    expect(await contacts('?never_interacted=true')).toEqual([contactId])
    expect(await contacts('?never_contacted=false')).toEqual([])
  })

  it('the contact sort orders by the live value', async () => {
    const grace = (await post('contacts', { name: 'Grace' })).id as string
    const graceId = await identity('grace@example.com', { contact_id: grace })
    await log({ occurred_at: MIDDLE, participants: [{ identity_id: graceId, role: 'to' }] })
    await log({ occurred_at: EARLY })
    const late = await log({ occurred_at: LATEST })
    for (const sort of ['last_contacted_at', 'last_interacted_at'])
      expect(await contacts(`?sort=${sort}&order=desc`), sort).toEqual([contactId, grace])
    expect((await remove(late.id)).status).toBe(204)
    for (const sort of ['last_contacted_at', 'last_interacted_at'])
      expect(await contacts(`?sort=${sort}&order=desc`), sort).toEqual([grace, contactId])
  })

  it('a deleted interaction cannot be an association endpoint', async () => {
    const made = await log()
    expect((await remove(made.id)).status).toBe(204)
    for (const pair of [
      { a_type: 'interactions', a_id: made.id, b_type: 'contacts', b_id: contactId },
      { a_type: 'contacts', a_id: contactId, b_type: 'interactions', b_id: made.id },
    ]) {
      const r = await k.call(k.owner, 'POST', '/api/v1/associations', pair)
      expect([r.status, r.body.error?.code]).toEqual([400, 'invalid_reference'])
    }
    expect(await k.rows('associations')).toEqual([])
  })

  it('a deleted interaction cannot be the context or the evidence of an action request', async () => {
    const made = await log()
    const task = await post('tasks', { title: 'Follow up' })
    const request = (extra: Record<string, unknown>) =>
      k.call(k.owner, 'POST', '/api/v1/action-requests', {
        operation: 'tasks.delete',
        arguments: { id: task.id },
        reason: 'done',
        ...extra,
      })
    const shapes = [{ interaction_id: made.id }, { evidence: [{ type: 'interaction', id: made.id }] }]
    expect((await remove(made.id)).status).toBe(204)
    for (const shape of shapes) {
      const r = await request(shape)
      expect([r.status, r.body.error?.code], JSON.stringify(shape)).toEqual([400, 'invalid_reference'])
    }
    expect(await k.rows('action_requests')).toEqual([])
    const live = await log()
    const r = await request({ interaction_id: live.id, evidence: [{ type: 'interaction', id: live.id }] })
    expect(r.status, JSON.stringify(r.body)).toBe(201)
  })
})
