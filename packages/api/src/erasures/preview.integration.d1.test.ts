import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { uuidv7, type D1Binding } from '@vibase/storage'
import { createVibaseRegistry } from '../operations.js'
import { deriveTools } from '../mcp/tools.js'
import { proposableOperations } from '../proposal.js'
import { createApp } from '../rest/app.js'
import { coldStorage } from '../test/storage.js'
import { fakeUserAuthenticator, mintTestUserToken } from '../test/user-auth.js'
import { AT, EXTEND, OBJECTS, openErasureKit, sorted, type ErasureKit } from '../test/erasure-kit.js'
import type { ErasureClassification } from './classify.js'

// [[CORE885]] groups 2 to 5 ([[CORE875]] D11, 875.75, 885.4 to 885.9): `erasures.preview` over REST on a real D1. Who may call it, with real tokens, is `erasure-access.test.ts` (server-d1).
const PATH = 'https://vibase.test/meta/v1/erasures/preview'

let kit: ErasureKit
beforeAll(async () => {
  kit = await openErasureKit(OBJECTS, EXTEND, {
    // What an earlier schema file also had, now archived.
    objects: { ...OBJECTS, old__c: { fields: { who: { kind: 'reference', target: 'contacts' } } } },
    extend: EXTEND,
  })
}, 60_000)
afterAll(() => kit.close())
beforeEach(async () => {
  await kit.reset()
})

const composition = () => ({ definitions: kit.definitions.definitions, extend: EXTEND })
const registry = () => createVibaseRegistry(composition())
const appOver = (binding: () => D1Binding) =>
  createApp({ storage: binding, userAuthenticator: fakeUserAuthenticator(), ...composition() })
const owner = (userId: string, organizationId: string) => ({
  authorization: `Bearer ${mintTestUserToken({ userId, organizationId, role: 'owner', scopes: ['contacts:write'] })}`,
  'content-type': 'application/json',
})

async function preview(contactId: string, binding?: D1Binding) {
  const app = appOver(() => binding ?? (kit.e.binding as D1Binding))
  const res = await app.request(PATH, {
    method: 'POST',
    headers: owner(kit.e.userId, kit.e.organizationId),
    body: JSON.stringify({ contact_id: contactId }),
  })
  return { status: res.status, body: (await res.json()) as any }
}
/** A `200` whose body is exactly what the operation publishes: the response schema is strict and the parse changes nothing. */
async function answer(contactId: string, binding?: D1Binding) {
  const res = await preview(contactId, binding)
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  expect(registry().get('erasures.preview')!.response.schema!.parse(res.body)).toEqual(res.body)
  return res.body
}

interface Group {
  type: string
  items: { id: string }[]
  truncated: boolean
}
const group = (groups: Group[], type: string) => groups.find((g) => g.type === type)!
const typesOf = (groups: Group[]) => groups.map((g) => g.type)

/** Every record the classifier says is erased, as the wire lists it: by type, then id. */
function eraseOf(c: ErasureClassification) {
  const item = (type: string, id: string, keepable: boolean) => ({ type, id, keepable })
  const all = [
    ...c.always.contacts.map((id) => item('contacts', id, false)),
    ...c.always.identities.map((id) => item('identities', id, false)),
    ...c.always.custom_records.map((r) => item(r.type, r.id, false)),
    ...c.unless_kept.threads.map((id) => item('threads', id, true)),
    ...c.unless_kept.interactions.map((id) => item('interactions', id, true)),
    ...c.unless_kept.notes.map((id) => item('notes', id, true)),
    ...c.unless_kept.tasks.map((id) => item('tasks', id, true)),
    ...c.unless_kept.custom_records.map((r) => item(r.type, r.id, true)),
  ]
  return sorted([...new Set(all.map((i) => i.type))]).map((type) => ({
    type,
    truncated: false,
    items: all
      .filter((i) => i.type === type)
      .sort((a, b) => (a.id < b.id ? -1 : 1))
      .map(({ id, keepable }) => ({ id, title: c.titles[`${type}:${id}`] ?? null, keepable })),
  }))
}
const reviewOf = (c: ErasureClassification) =>
  sorted([...new Set(c.review.map((r) => r.type))]).map((type) => ({
    type,
    truncated: false,
    items: c.review
      .filter((r) => r.type === type)
      .sort((a, b) => (a.id < b.id ? -1 : 1))
      .map(({ id, reasons, erasable, title }) => ({ id, reasons, erasable, title })),
  }))

/** One person with something in every category, and a second one with the two blockers. */
async function seedEverything() {
  const { own } = await kit.reset()
  const person = await kit.contact('Ann')
  const mine = await kit.identity('ann@x.test', { contact_id: person })
  const bob = await kit.contact('Bob')
  await kit.identity('bob@other.test', { contact_id: bob })
  const shared = await kit.mail(['ann@x.test', 'bob@other.test'], { subject: 'Shared' })
  const private_ = await kit.mail(['ann@x.test', 'owner@vibase.test'], { subject: 'Private' })
  const lunch = await kit.logged([mine, own], { summary: 'Lunch with Ann' })
  const note = await kit.note({ title: 'About Ann' })
  await kit.link(['contacts', person], ['notes', note])
  const task = await kit.task({ title: 'Call Ann' })
  await kit.link(['contacts', person], ['tasks', task])
  const contract = await kit.custom('contracts__c', { title: 'Signed', signer: person })
  const project = await kit.custom('projects__c', { title: 'Hers', contact: person })
  const deal = await kit.deal('Big deal')
  await kit.link(['contacts', person], ['deals', deal])
  const acme = await kit.company('Acme')
  const nulled = await kit.custom('projects__c', { title: 'Acme build', contact: person, company: acme })
  await kit.blocked('ann@x.test')
  await kit.request({ contact_id: person })
  await kit.execution({ resolution: { to: 'ann@x.test' } })

  const second = await kit.contact('Cal')
  const mailbox = await kit.identity('cal@x.test', { contact_id: second })
  const connection = (
    await kit.e.insert('connections', {
      provider: 'google',
      account_id: 'sub-cal',
      identity_id: mailbox,
      owner_id: kit.e.userId,
      status: 'active',
      granted_scopes: ['openid'],
      connected_at: AT,
    })
  ).id as string
  await kit.custom('old__c', { who: second })
  return {
    own,
    person,
    second,
    mailbox,
    connection,
    shared,
    private_,
    lunch,
    note,
    task,
    contract,
    project,
    deal,
    nulled,
  }
}

describe('the answer (D11)', () => {
  it('each wire field is the classifier’s answer for the same database, for a person with every category', async () => {
    const s = await seedEverything()
    const c = await kit.classify(s.person)
    const body = await answer(s.person)

    expect(Object.keys(body)).toEqual([
      'person',
      'team',
      'outside',
      'erase',
      'keep_counts',
      'review',
      'review_truncated',
      'counts',
      'blockers',
      'queued_ahead',
    ])
    expect(body.person).toEqual(c.person)
    expect(body.team).toEqual(c.team)
    expect(body.outside).toEqual(c.outside)
    expect(body.team.map((t: any) => t.value)).toEqual(['owner@vibase.test'])
    expect(body.outside.map((o: any) => [o.value, o.contact_name])).toEqual([['bob@other.test', 'Bob']])
    expect(body.erase).toEqual(eraseOf(c))
    expect(body.review).toEqual(reviewOf(c))
    expect(body.review_truncated).toBe(false)
    expect(body.keep_counts).toEqual(c.kept_counts)
    expect(body.keep_counts).toEqual({ threads: 1, interactions: 0, action_requests: 1, action_executions: 1 })
    expect(body.blockers).toEqual(c.blockers)
    expect(body.blockers).toEqual({ archived_references: [], connections: [] })
    expect(body.queued_ahead).toEqual({ purges: 0, erasures: 0 })

    // What each seeded record is, by name.
    expect(typesOf(body.erase)).toEqual([
      'contacts',
      'contracts__c',
      'identities',
      'interactions',
      'notes',
      'projects__c',
      'tasks',
      'threads',
    ])
    const listed = Object.fromEntries(
      body.erase.map((g: any) => [g.type, g.items.map((i: any) => [i.id, i.title, i.keepable])]),
    )
    expect(listed.contracts__c).toEqual([[s.contract, 'Signed', false]])
    expect(listed.threads).toEqual([[s.private_.threadId, 'Private', true]])
    expect(listed.interactions).toEqual([[s.lunch, 'Lunch with Ann', true]])
    expect(listed.notes).toEqual([[s.note, 'About Ann', true]])
    expect(listed.tasks).toEqual([[s.task, 'Call Ann', true]])
    expect(listed.projects__c).toEqual([[s.project, 'Hers', true]])
    expect(listed.contacts).toEqual([[s.person, 'Ann', false]])
    expect(listed.identities.map((i: any) => i.slice(1))).toEqual([['ann@x.test', false]])
    expect(body.review).toEqual([
      {
        type: 'deals',
        truncated: false,
        items: [{ id: s.deal, reasons: ['linked'], erasable: false, title: 'Big deal' }],
      },
      {
        type: 'messages',
        truncated: false,
        items: [{ id: s.shared.messageId, reasons: ['participant'], erasable: true, title: 'Shared' }],
      },
      {
        type: 'projects__c',
        truncated: false,
        items: [{ id: s.nulled, reasons: ['linked'], erasable: true, title: 'Acme build' }],
      },
    ])
    expect(body.counts).toEqual({
      erase_contacts: 1,
      erase_identities: 1,
      erase_threads: 1,
      erase_interactions: 1,
      erase_notes: 1,
      erase_tasks: 1,
      erase_contracts__c: 1,
      erase_projects__c: 1,
      review_deals: 1,
      review_messages: 1,
      review_projects__c: 1,
      review_reason_participant: 1,
      review_reason_linked: 2,
      participants: 3,
      links: 3,
      blocked_senders: 1,
      anchored_requests: 1,
      // The nulled record's reference, and the D5 project's, which is nulled if the owner keeps it.
      references_to_null: 2,
      keep_threads: 1,
      keep_interactions: 0,
      keep_action_requests: 1,
      keep_action_executions: 1,
    })
  })

  it('the blockers of a person with an archived reference and a connection are listed as the classifier returns them', async () => {
    const s = await seedEverything()
    const c = await kit.classify(s.second)
    const body = await answer(s.second)
    expect(body.blockers).toEqual(c.blockers)
    expect(body.blockers).toEqual({
      archived_references: [{ object: 'old__c', field: 'who', count: 1 }],
      connections: [{ identity_id: s.mailbox, connection_id: s.connection }],
    })
    expect(body.erase).toEqual(eraseOf(c))
  })

  it.each([
    ['an unknown id', () => uuidv7()],
    ['a malformed id', () => 'not-an-id'],
  ])('%s is 404 not_found', async (_name, id) => {
    const res = await preview(id())
    expect([res.status, res.body.error.code], JSON.stringify(res.body)).toEqual([404, 'not_found'])
  })

  it('a merged-away contact is 409 contact_merged, naming the survivor', async () => {
    const survivor = await kit.contact('Ann')
    const gone = await kit.merged(survivor, 'Annie')
    const res = await preview(gone)
    expect([res.status, res.body.error.code]).toEqual([409, 'contact_merged'])
    expect(res.body.error.message).toContain(survivor)
  })

  it.each([
    ['no contact_id', {}],
    ['a field that is not taken', { contact_id: uuidv7(), keep: [] }],
  ])('a body with %s is 400 validation_error', async (_name, body) => {
    const res = await appOver(() => kit.e.binding as D1Binding).request(PATH, {
      method: 'POST',
      headers: owner(kit.e.userId, kit.e.organizationId),
      body: JSON.stringify(body),
    })
    expect([res.status, ((await res.json()) as any).error.code]).toEqual([400, 'validation_error'])
  })
})

/** A person with `n` notes of their own (D5) and `n` linked deals (review). */
async function seedMany(n: number) {
  await kit.reset()
  const person = await kit.contact('Ann')
  const stamped = { created_by: kit.e.userId, created_at: AT, updated_at: AT }
  const notes = Array.from({ length: n }, () => uuidv7())
  const deals = Array.from({ length: n }, () => uuidv7())
  await kit.deal('Not theirs')
  const [stage] = await kit.all('select id, pipeline_id from pipeline_stages')
  await kit.bulk(
    'notes',
    notes.map((id) => ({ id, title: 'N', content: 'n', ...stamped })),
  )
  await kit.bulk(
    'deals',
    deals.map((id) => ({ id, name: 'D', pipeline_id: stage!.pipeline_id, stage_id: stage!.id, ...stamped })),
  )
  await kit.bulk(
    'associations',
    [...notes.map((id) => ['notes', id]), ...deals.map((id) => ['deals', id])].map(([type, id]) => ({
      id: uuidv7(),
      a_type: 'contacts',
      a_id: person,
      b_type: type,
      b_id: id,
      relation: 'related_to',
      ...stamped,
    })),
  )
  return { person, notes: sorted(notes), deals: sorted(deals) }
}
const ids = (g: Group) => g.items.map((i) => i.id)

describe('the cut and the counts (875.75)', () => {
  it('lists the lowest 500 ids of a type, flags it, and counts all 501', async () => {
    const s = await seedMany(501)
    const body = await answer(s.person)
    expect(ids(group(body.erase, 'notes'))).toEqual(s.notes.slice(0, 500))
    expect(ids(group(body.review, 'deals'))).toEqual(s.deals.slice(0, 500))
    expect(body.erase.map((g: Group) => [g.type, g.truncated])).toEqual([
      ['contacts', false],
      ['notes', true],
    ])
    expect(body.review.map((g: Group) => [g.type, g.truncated])).toEqual([['deals', true]])
    expect(body.review_truncated).toBe(true)
    expect(body.counts).toMatchObject({
      erase_notes: 501,
      review_deals: 501,
      review_reason_linked: 501,
      links: 1002,
    })
    expect(group(body.erase, 'notes').items.every((i: any) => i.title === 'N' && i.keepable === true)).toBe(true)
    expect(group(body.review, 'deals').items.every((i: any) => i.title === 'D')).toBe(true)
  })

  it('cuts nothing at exactly 500', async () => {
    const s = await seedMany(500)
    const body = await answer(s.person)
    expect(ids(group(body.erase, 'notes'))).toEqual(s.notes)
    expect(ids(group(body.review, 'deals'))).toEqual(s.deals)
    expect([...body.erase, ...body.review].map((g: Group) => g.truncated)).toEqual([false, false, false])
    expect(body.review_truncated).toBe(false)
    expect(body.counts).toMatchObject({ erase_notes: 500, review_deals: 500 })
  })

  it('a person with no records has empty lists beside themself, every count 0 and no flag', async () => {
    const person = await kit.contact('Ann')
    const body = await answer(person)
    expect(body).toMatchObject({ team: [], outside: [], review: [], review_truncated: false })
    expect(body.erase).toEqual([
      { type: 'contacts', truncated: false, items: [{ id: person, title: 'Ann', keepable: false }] },
    ])
    const { erase_contacts, ...rest } = body.counts
    expect(erase_contacts).toBe(1)
    expect(Object.keys(rest).sort()).toEqual(
      [
        'anchored_requests',
        'blocked_senders',
        'erase_contracts__c',
        'erase_identities',
        'erase_interactions',
        'erase_notes',
        'erase_projects__c',
        'erase_tasks',
        'erase_threads',
        'keep_action_executions',
        'keep_action_requests',
        'keep_interactions',
        'keep_threads',
        'links',
        'participants',
        'references_to_null',
        'review_reason_linked',
        'review_reason_participant',
      ].sort(),
    )
    expect(new Set(Object.values(rest))).toEqual(new Set([0]))
    expect(body.blockers).toEqual({ archived_references: [], connections: [] })
  })

  it('reads titles for the listed items only', async () => {
    const s = await seedMany(501)
    const { binding, sent } = kit.recording()
    await answer(s.person, binding)
    // The one statement that reads titles trims the head of a text.
    const titles = sent.filter((x) => x.sql.includes('ltrim('))
    expect(titles).toHaveLength(1)
    const bound = new Set(
      titles[0]!.values.flatMap((v) =>
        typeof v === 'string' && v.startsWith('[') ? (JSON.parse(v) as { id: string }[]).map((r) => r.id) : [],
      ),
    )
    expect(s.notes.filter((id) => bound.has(id))).toEqual(s.notes.slice(0, 500))
    expect(s.deals.filter((id) => bound.has(id))).toEqual(s.deals.slice(0, 500))
  })
})

describe('queued_ahead (885.6)', () => {
  async function purge(status: 'queued' | 'running' | 'done') {
    const identity = await kit.identity(`${uuidv7()}@box.test`, { own: true })
    const connection = (
      await kit.e.insert('connections', {
        provider: 'google',
        account_id: `sub-${identity}`,
        identity_id: identity,
        owner_id: kit.e.userId,
        status: 'active',
        granted_scopes: ['openid'],
        connected_at: AT,
      })
    ).id as string
    await kit.e.insert('connection_purges', {
      provider: 'google',
      account_id: `sub-${identity}`,
      connection_id: connection,
      mailbox: 'm@box.test',
      status,
      ...(status === 'done' ? { counts: {}, finished_at: AT } : {}),
    })
  }
  async function erasure(status: 'queued' | 'running' | 'done') {
    const contact = uuidv7()
    await kit.all(
      'insert into erasures (id, contact_id, contact_ids, identity_ids, status, counts, finished_at, created_by, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      uuidv7(),
      contact,
      JSON.stringify([contact]),
      '[]',
      status,
      status === 'done' ? '{}' : null,
      status === 'done' ? AT : null,
      kit.e.userId,
      AT,
      AT,
    )
  }
  const queued = async () => {
    const person = await kit.contact('Ann')
    return (await answer(person)).queued_ahead
  }
  // `reset` does not empty the erasure tables, which nothing else writes yet.
  beforeEach(async () => {
    await kit.all('delete from erasures')
  })

  it('none: both zero', async () => {
    expect(await queued()).toEqual({ purges: 0, erasures: 0 })
  })

  it('a queued and a running purge count, a done one does not', async () => {
    await purge('done')
    expect(await queued()).toEqual({ purges: 0, erasures: 0 })
    await purge('queued')
    await purge('running')
    expect(await queued()).toEqual({ purges: 2, erasures: 0 })
  })

  it('an unfinished erasure counts, a done one does not', async () => {
    await erasure('done')
    expect(await queued()).toEqual({ purges: 0, erasures: 0 })
    await erasure('queued')
    await erasure('running')
    expect(await queued()).toEqual({ purges: 0, erasures: 2 })
  })
})

describe('surfaced, not proposable, D1 only', () => {
  it('is POST /meta/v1/erasures/preview in the meta document, not in the records one, and says it cannot be proposed', async () => {
    const app = createApp({ storage: coldStorage() })
    const meta = (await (await app.request('/meta/v1/openapi.json')).json()) as any
    const operation = meta.paths['/meta/v1/erasures/preview'].post
    expect(operation.operationId).toBe('erasures.preview')
    expect(operation['x-vibase-proposal']).toMatchObject({ eligible: false })
    const api = (await (await app.request('/api/v1/openapi.json')).json()) as any
    expect(Object.keys(api.paths).filter((p) => p.includes('erasures'))).toEqual([])
  })

  it('is an MCP tool, under contacts:write, and is not in the proposable list', () => {
    const r = createVibaseRegistry()
    const tool = deriveTools(r).find((t) => t.tool.name === 'erasures_preview')!
    expect(tool.op.kind === 'tenant' && tool.op.scope).toEqual({ resource: 'contacts', action: 'write' })
    expect(tool.tool.description).toContain('Requires contacts:write')
    expect(proposableOperations(r).map((o) => o.name)).not.toContain('erasures.preview')
  })

  it('answers 501 not_implemented on a binding that is not D1', async () => {
    const app = createApp({ storage: coldStorage(), userAuthenticator: fakeUserAuthenticator() })
    const res = await app.request(PATH, {
      method: 'POST',
      headers: owner(uuidv7(), uuidv7()),
      body: JSON.stringify({ contact_id: uuidv7() }),
    })
    expect([res.status, ((await res.json()) as any).error.code]).toEqual([501, 'not_implemented'])
  })
})
