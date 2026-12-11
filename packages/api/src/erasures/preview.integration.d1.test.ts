import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { uuidv7, type D1Binding } from '@vibase/storage'
import type { ObjectDeclaration } from '../custom/declaration.js'
import { createVibaseRegistry } from '../operations.js'
import { deriveTools } from '../mcp/tools.js'
import { proposableOperations } from '../proposal.js'
import { createApp } from '../rest/app.js'
import { coldStorage } from '../test/storage.js'
import { fakeUserAuthenticator, mintTestUserToken } from '../test/user-auth.js'
import { AT, EXTEND, OBJECTS, openErasureKit, sorted, type ErasureKit } from '../test/erasure-kit.js'

// [[CORE885]] groups 2 to 5 and [[CORE921]] groups 1 and 2 ([[CORE875]] D8 and D11 as amended, 921.4, 921.6 to 921.8): `erasures.preview` over REST on a
// real D1, as counts by type and no lists. Who may call it, with real tokens, is `erasure-access.test.ts` (server-d1).
const PATH = 'https://vibase.test/meta/v1/erasures/preview'
/** The kit's extension fields, and a reference on deals, so a deal can be both linked to the person and name them. */
const FIELDS = { ...EXTEND, deals: { contact__c: { kind: 'reference' as const, target: 'contacts' } } }
/** The kit's objects, and one that is declared and never has a row. */
const DECLARED: Record<string, ObjectDeclaration> = {
  ...OBJECTS,
  spare__c: { fields: { label: { kind: 'text' } } },
}

let kit: ErasureKit
beforeAll(async () => {
  kit = await openErasureKit(DECLARED, FIELDS, {
    // What an earlier schema file also had, now archived.
    objects: { ...DECLARED, old__c: { fields: { who: { kind: 'reference', target: 'contacts' } } } },
    extend: FIELDS,
  })
}, 60_000)
afterAll(() => kit.close())
beforeEach(async () => {
  await kit.reset()
})

const composition = () => ({ definitions: kit.definitions.definitions, extend: FIELDS })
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

/** D11's zero-filled types, the declared custom objects included, in the wire's order. */
const ERASE_TYPES = [
  'contacts',
  'identities',
  'threads',
  'interactions',
  'calendar_events',
  'notes',
  'tasks',
  'contracts__c',
  'projects__c',
  'spare__c',
]
const KEEP_TYPES = [
  'threads',
  'interactions',
  'calendar_events',
  'deals',
  'companies',
  'notes',
  'tasks',
  'action_requests',
  'action_executions',
  'contracts__c',
  'projects__c',
  'spare__c',
]
const CLEARED = ['participants', 'links', 'blocked_senders', 'anchored_requests', 'references_to_null']
const zeros = (keys: readonly string[]) => Object.fromEntries(keys.map((k) => [k, 0]))
type Counts = { erase: Record<string, number>; keep: Record<string, number>; cleared: Record<string, number> }
/** The counts of a person with one contact and one address and nothing else, with `over` laid on. */
const countsWith = (over: Partial<Counts> = {}): Counts => ({
  erase: { ...zeros(ERASE_TYPES), contacts: 1, identities: 1, ...over.erase },
  keep: { ...zeros(KEEP_TYPES), ...over.keep },
  cleared: { ...zeros(CLEARED), ...over.cleared },
})

/** One person with something in every category, and a second one with the two blockers. */
async function seedEverything() {
  const { own } = await kit.reset()
  const person = await kit.contact('Ann')
  const mine = await kit.identity('ann@x.test', { contact_id: person })
  const bob = await kit.contact('Bob')
  await kit.identity('bob@other.test', { contact_id: bob })
  await kit.mail(['ann@x.test', 'bob@other.test'], { subject: 'Shared' })
  await kit.mail(['ann@x.test', 'owner@vibase.test'], { subject: 'Private' })
  await kit.logged([mine, own], { summary: 'Lunch with Ann' })
  const note = await kit.note({ title: 'About Ann' })
  await kit.link(['contacts', person], ['notes', note])
  const task = await kit.task({ title: 'Call Ann' })
  await kit.link(['contacts', person], ['tasks', task])
  await kit.custom('contracts__c', { title: 'Signed', signer: person })
  await kit.custom('projects__c', { title: 'Hers', contact: person })
  const deal = await kit.deal('Big deal')
  await kit.link(['contacts', person], ['deals', deal])
  const acme = await kit.company('Acme')
  await kit.custom('projects__c', { title: 'Acme build', contact: person, company: acme })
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
  return { person, second, mailbox, connection }
}

describe('the answer (D11 as amended)', () => {
  it('the person, team, outside, counts, blockers and queued_ahead, and nothing else', async () => {
    const s = await seedEverything()
    const c = await kit.classify(s.person)
    const body = await answer(s.person)

    expect(Object.keys(body)).toEqual(['person', 'team', 'outside', 'counts', 'blockers', 'queued_ahead'])
    expect(Object.keys(body.counts)).toEqual(['erase', 'keep', 'cleared'])
    expect(body.person).toEqual(c.person)
    expect(body.team).toEqual(c.team)
    expect(body.outside).toEqual(c.outside)
    expect(body.team.map((t: any) => t.value)).toEqual(['owner@vibase.test'])
    expect(body.outside.map((o: any) => [o.value, o.contact_name])).toEqual([['bob@other.test', 'Bob']])
    expect(body.blockers).toEqual(c.blockers)
    expect(body.blockers).toEqual({ archived_references: [], connections: [] })
    expect(body.queued_ahead).toEqual({ purges: 0, erasures: 0 })
    // The zero-filled types in D11's order, a declared object with no row included.
    expect(Object.keys(body.counts.erase)).toEqual(ERASE_TYPES)
    expect(Object.keys(body.counts.keep)).toEqual(KEEP_TYPES)
    expect(Object.keys(body.counts.cleared)).toEqual(CLEARED)
    expect(body.counts).toEqual(
      countsWith({
        erase: { threads: 1, interactions: 1, notes: 1, tasks: 1, contracts__c: 1, projects__c: 1 },
        keep: { threads: 1, deals: 1, projects__c: 1, action_requests: 1, action_executions: 1 },
        // The kept project's reference only: the erased project's goes with its row (921.7).
        cleared: { participants: 3, links: 3, blocked_senders: 1, anchored_requests: 1, references_to_null: 1 },
      }),
    )
    // No titles anywhere: what the seed named its records is not in the answer.
    const text = JSON.stringify(body)
    for (const title of [
      'Shared',
      'Private',
      'Lunch with Ann',
      'About Ann',
      'Call Ann',
      'Signed',
      'Hers',
      'Big deal',
      'Acme build',
    ])
      expect(text).not.toContain(title)
  })

  it('the blockers of a person with an archived reference and a connection are as the classifier returns them', async () => {
    const s = await seedEverything()
    const c = await kit.classify(s.second)
    const body = await answer(s.second)
    expect(body.blockers).toEqual(c.blockers)
    expect(body.blockers).toEqual({
      archived_references: [{ object: 'old__c', field: 'who', count: 1 }],
      connections: [{ identity_id: s.mailbox, connection_id: s.connection }],
    })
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

// [[CORE921]] group 1: each erase and keep type and each cleared key, on a person with one contact and one address; every other number is countsWith's.
describe('counts by rule (921.4, 921.6, 921.7)', () => {
  const PERSON = 'ann@x.test'
  const OUTSIDER = 'bob@other.test'
  const OWNER = 'owner@vibase.test'
  interface Seeded {
    person: string
    mine: string
    own: string
  }
  async function seeded(): Promise<Seeded> {
    const { own } = await kit.reset()
    const person = await kit.contact('Ann')
    const mine = await kit.identity(PERSON, { contact_id: person })
    return { person, mine, own }
  }

  it.each<[string, (s: Seeded) => Promise<unknown>, Partial<Counts>]>([
    // ---- erase ----
    ['erase.contacts: a contact merged into them', (s) => kit.merged(s.person, 'Ann old'), { erase: { contacts: 2 } }],
    [
      'erase.identities: a second address',
      (s) => kit.identity('ann.home@x.test', { contact_id: s.person }),
      { erase: { identities: 2 } },
    ],
    [
      'erase.threads: two conversations only with the team, one of three messages, each counted once',
      async () => {
        const first = await kit.mail([PERSON, OWNER])
        await kit.mail([OWNER, PERSON], { reply: first })
        await kit.mail([PERSON, OWNER], { reply: first })
        await kit.mail([PERSON, OWNER])
      },
      { erase: { threads: 2 }, cleared: { participants: 4 } },
    ],
    [
      'erase.interactions: a logged interaction only with the team',
      (s) => kit.logged([s.mine, s.own]),
      { erase: { interactions: 1 }, cleared: { participants: 1 } },
    ],
    [
      'erase.notes: a note linked only to them',
      async (s) => kit.link(['contacts', s.person], ['notes', await kit.note()]),
      { erase: { notes: 1 }, cleared: { links: 1 } },
    ],
    [
      'erase.tasks: a task linked only to them',
      async (s) => kit.link(['contacts', s.person], ['tasks', await kit.task()]),
      { erase: { tasks: 1 }, cleared: { links: 1 } },
    ],
    [
      'erase.contracts__c: a record that requires their contact (D4)',
      (s) => kit.custom('contracts__c', { signer: s.person }),
      { erase: { contracts__c: 1 } },
    ],
    [
      'erase.projects__c, whose reference to them is not counted as nulled: its only pointer is them (D5)',
      (s) => kit.custom('projects__c', { contact: s.person }),
      { erase: { projects__c: 1 } },
    ],
    // ---- keep ----
    [
      'keep.threads: a conversation with others counts once, though three of its messages involve them',
      async () => {
        const first = await kit.mail([PERSON, OUTSIDER])
        await kit.mail([OUTSIDER, PERSON], { reply: first })
        await kit.mail([PERSON, OUTSIDER], { reply: first })
      },
      { keep: { threads: 1 }, cleared: { participants: 3 } },
    ],
    [
      'keep.interactions: a logged interaction with others',
      async (s) => kit.logged([s.mine, await kit.identity(OUTSIDER)]),
      { keep: { interactions: 1 }, cleared: { participants: 1 } },
    ],
    [
      'keep.deals: a deal both linked to them and naming them counts once',
      async (s) => {
        const deal = await kit.deal('Renewal', { contact__c: s.person })
        await kit.link(['contacts', s.person], ['deals', deal])
      },
      { keep: { deals: 1 }, cleared: { links: 1, references_to_null: 1 } },
    ],
    [
      'keep.companies: a company linked to them',
      async (s) => kit.link(['contacts', s.person], ['companies', await kit.company('Acme')]),
      { keep: { companies: 1 }, cleared: { links: 1 } },
    ],
    [
      'keep.notes: a note linked to them and to a company',
      async (s) => {
        const note = await kit.note()
        await kit.link(['contacts', s.person], ['notes', note])
        await kit.link(['companies', await kit.company('Acme')], ['notes', note])
      },
      { keep: { notes: 1 }, cleared: { links: 1 } },
    ],
    [
      'keep.tasks: a task naming them and a company',
      async (s) => kit.task({ contact__c: s.person, company__c: await kit.company('Acme') }),
      { keep: { tasks: 1 }, cleared: { references_to_null: 1 } },
    ],
    [
      'keep.action_requests: a request anchored on their contact',
      (s) => kit.request({ contact_id: s.person }),
      { keep: { action_requests: 1 }, cleared: { anchored_requests: 1 } },
    ],
    [
      'keep.action_executions: an execution naming their address',
      () => kit.execution({ resolution: { to: PERSON } }),
      { keep: { action_executions: 1 } },
    ],
    [
      'keep.contracts__c: a record signed by someone else and linked to them',
      async (s) =>
        kit.link(
          ['contacts', s.person],
          ['contracts__c', await kit.custom('contracts__c', { signer: await kit.contact('Bob') })],
        ),
      { keep: { contracts__c: 1 }, cleared: { links: 1 } },
    ],
    [
      'keep.projects__c: a record naming them and a company',
      async (s) => kit.custom('projects__c', { contact: s.person, company: await kit.company('Acme') }),
      { keep: { projects__c: 1 }, cleared: { references_to_null: 1 } },
    ],
    [
      'keep.tags: a type D11 does not list appears once it is not zero',
      async (s) => kit.link(['contacts', s.person], ['tags', await kit.tag('VIP')]),
      { keep: { tags: 1 }, cleared: { links: 1 } },
    ],
    // ---- cleared ----
    [
      'cleared.blocked_senders: a block on their address',
      () => kit.blocked(PERSON),
      { cleared: { blocked_senders: 1 } },
    ],
  ])('%s', async (_name, seed, expected) => {
    const s = await seeded()
    await seed(s)
    const body = await answer(s.person)
    expect(body.counts).toEqual(countsWith(expected))
  })

  it('a declared custom object with no records is 0 in both maps', async () => {
    const s = await seeded()
    await kit.custom('projects__c', { contact: s.person })
    const { counts } = await answer(s.person)
    expect([counts.erase.spare__c, counts.keep.spare__c]).toEqual([0, 0])
  })
})

/** A person with `n` notes of their own (D5) and `n` linked deals (kept). */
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

// [[CORE921]] group 2 (921.8): no item lists, no titles and no cut, whatever the person holds.
describe('no lists, whatever the size (921.8)', () => {
  /** The answer with every id and every number blanked: what is left is its shape and its words. */
  const shapeOf = (body: unknown) =>
    JSON.stringify(body)
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<id>')
      .replace(/\d+/g, '#')

  it('a person with 501 notes and 501 deals answers counts only, shaped as for two of each', async () => {
    const few = await answer((await seedMany(2)).person)
    const s = await seedMany(501)
    const many = await answer(s.person)
    expect(many.counts.erase.notes).toBe(501)
    expect(many.counts.keep.deals).toBe(501)
    expect(many.counts.cleared.links).toBe(1002)
    expect(shapeOf(many)).toEqual(shapeOf(few))
    // No record of the person's is named by id, and no title or list is there.
    const text = JSON.stringify(many)
    for (const id of [...s.notes, ...s.deals]) expect(text).not.toContain(id)
    expect(text).not.toMatch(/"title"|"items"|"truncated"|"review"/)
  })

  it('a person with no records counts their own contact, and every other number is 0', async () => {
    const person = await kit.contact('Ann')
    const body = await answer(person)
    expect(body).toMatchObject({ team: [], outside: [] })
    expect(body.counts).toEqual(countsWith({ erase: { identities: 0 } }))
    expect(body.blockers).toEqual({ archived_references: [], connections: [] })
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
  async function erasure(status: 'queued' | 'done') {
    const contact = uuidv7()
    await kit.all(
      'insert into erasures (id, contact_id, contact_ids, identity_ids, status, finished_at, created_by, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      uuidv7(),
      contact,
      JSON.stringify([contact]),
      '[]',
      status,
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
  // Each case starts with no erasure queued.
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
    await erasure('queued')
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

  it('says kept records may still mention the person, and that the preview counts the custom records that require them (D30)', () => {
    const description = createVibaseRegistry().get('erasures.preview')!.description
    expect(description).toContain('Left to you: kept records may still mention the person')
    expect(description).toContain('and the preview counts them by type')
    expect(description).not.toContain('lists each one')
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
