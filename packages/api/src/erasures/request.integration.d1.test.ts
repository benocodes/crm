import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { uuidv7, type D1Binding } from '@vibase/storage'
import { d1Binding } from '@vibase/storage-d1'
import { createVibaseRegistry } from '../operations.js'
import { barrier } from '../test/barrier.js'
import { AT, EXTEND, OBJECTS, openErasureKit, type ErasureKit } from '../test/erasure-kit.js'
import { interrupting } from '../test/erasure-engine-kit.js'
import { requests, type CreateBody } from '../test/erasure-request-kit.js'
import { createApp } from '../rest/app.js'
import { fakeUserAuthenticator, mintTestUserToken } from '../test/user-auth.js'

// [[CORE898]] groups 2 to 4 ([[CORE875]] D12, D13 as amended; 898.3 to 898.7): `erasures.create`'s refusals, what its one unit writes, and drift and
// concurrency. Over REST on a real D1. Who may call it is `erasure-request-access.test.ts` (server-d1).
const PAT = 'pat@person.test'
const ALT = 'pat.alt@person.test'
/** The kit's extension fields, and one on contacts: the request reads and guards every column, custom ones too. */
const FIELDS = { ...EXTEND, contacts: { nick__c: { kind: 'text' as const } } }

let kit: ErasureKit
let api: ReturnType<typeof requests>
beforeAll(async () => {
  kit = await openErasureKit(OBJECTS, FIELDS, {
    // What an earlier schema file also had, now archived.
    objects: { ...OBJECTS, old__c: { fields: { who: { kind: 'reference', target: 'contacts' } } } },
    extend: FIELDS,
  })
  api = requests(kit, FIELDS)
}, 60_000)
afterAll(() => kit.close())
beforeEach(async () => {
  await kit.reset()
})

const rows = (table: string) => kit.all(`select * from "${table}" order by rowid`)
const WATCHED = ['erasures', 'erasure_objects', 'contacts', 'identities', 'associations', 'notes', 'events'] as const
const state = async () => {
  const out: Record<string, unknown> = {}
  for (const t of WATCHED) out[t] = await rows(t)
  return out
}

/** A person with one contact and two live addresses. */
async function pat(over: Record<string, unknown> = {}) {
  const contact = await kit.contact('Pat Person', over)
  const identity = await kit.identity(PAT, { contact_id: contact })
  return { contact, identity }
}

const connection = async (identityId: string) =>
  (
    await kit.e.insert('connections', {
      id: uuidv7(),
      provider: 'google',
      account_id: `sub-${uuidv7()}`,
      identity_id: identityId,
      owner_id: kit.e.userId,
      status: 'active',
      granted_scopes: [],
      connected_at: AT,
    })
  ).id as string

/** The call is refused with exactly this status and code, and nothing was written. */
async function refused(body: unknown, status: number, code: string) {
  const before = await state()
  const res = await api.create(body)
  expect([res.status, res.body.error?.code], JSON.stringify(res.body)).toEqual([status, code])
  expect(await state()).toEqual(before)
  return res.body.error
}

describe('the body shape (P2)', () => {
  const entry = () => ({ type: 'notes', id: uuidv7() })
  it.each<[string, (body: CreateBody) => unknown]>([
    ['a missing field', ({ keep: _keep, ...rest }) => rest],
    ['an extra field', (body) => ({ ...body, reason: 'they asked' })],
    ['an extra field of an entry', (body) => ({ ...body, keep: [{ ...entry(), reason: 'needed' }] })],
    ['501 entries to keep', (body) => ({ ...body, keep: Array.from({ length: 501 }, entry) })],
    ['501 entries to erase', (body) => ({ ...body, erase: Array.from({ length: 501 }, entry) })],
    [
      'an entry twice in keep',
      (body) => {
        const twice = entry()
        return { ...body, keep: [twice, { ...twice, id: twice.id.toUpperCase() }] }
      },
    ],
    [
      'an entry twice in erase',
      (body) => {
        const twice = entry()
        return { ...body, erase: [twice, twice] }
      },
    ],
    ['counts that are not numbers', (body) => ({ ...body, expected_counts: { erase_contacts: '1' } })],
  ])('%s is 400 validation_error and writes nothing', async (_name, change) => {
    const { contact } = await pat()
    await refused(change(await api.asked(contact)), 400, 'validation_error')
  })

  it('500 entries are within the shape: they are judged as a selection', async () => {
    const { contact } = await pat()
    await refused(
      await api.asked(contact, { keep: Array.from({ length: 500 }, () => ({ type: 'notes', id: uuidv7() })) }),
      400,
      'invalid_selection',
    )
  })
})

describe('refusals past the shape, in order (P2), none writing', () => {
  const body = (contact: string, over: Partial<CreateBody> = {}): CreateBody => ({
    contact_id: contact,
    confirm: PAT,
    keep: [],
    erase: [],
    expected_counts: {},
    ...over,
  })

  it('an unknown contact is 404 not_found', async () => {
    await refused(body(uuidv7()), 404, 'not_found')
  })

  it('a contact merged into another is 409 contact_merged, naming the survivor', async () => {
    const { contact } = await pat()
    const merged = await kit.merged(contact, 'Old Pat')
    const error = await refused(body(merged), 409, 'contact_merged')
    expect(error.message).toContain(contact)
  })

  it('an archived reference is 409 archived_reference naming it, before a connection using their address', async () => {
    const { contact, identity } = await pat()
    await kit.custom('old__c', { who: contact })
    await connection(identity)
    const error = await refused(body(contact, { confirm: 'wrong' }), 409, 'archived_reference')
    expect(error.message).toContain('old__c.who (1)')
  })

  it('a connection using one of their addresses is 409 identity_in_use naming both, before the confirmation', async () => {
    const { contact, identity } = await pat()
    const used = await connection(identity)
    const error = await refused(body(contact, { confirm: 'wrong' }), 409, 'identity_in_use')
    expect(error.message).toContain(identity)
    expect(error.message).toContain(used)
  })

  it('a wrong confirm with counts that changed is 400 confirmation_mismatch', async () => {
    const { contact } = await pat()
    await refused(body(contact, { confirm: 'olive@out.test' }), 400, 'confirmation_mismatch')
  })

  it('counts that differ are 409 preview_changed with the new preview, in the preview’s wire shape', async () => {
    const { contact } = await pat()
    const stale = await api.asked(contact)
    await kit.note().then((note) => kit.link(['contacts', contact], ['notes', note]))
    const error = await refused(stale, 409, 'preview_changed')
    expect(error.preview).toEqual(await api.preview(contact))
    expect(error.preview.counts.erase_notes).toBe(1)
  })

  it.each<[string, (counts: Record<string, number>) => Record<string, number>]>([
    ['a count missing', ({ links: _links, ...rest }) => rest],
    ['a count too many', (counts) => ({ ...counts, extra: 0 })],
  ])('counts compare by equality: %s is 409 preview_changed', async (_name, change) => {
    const { contact } = await pat()
    const asked = await api.asked(contact)
    await refused({ ...asked, expected_counts: change(asked.expected_counts) }, 409, 'preview_changed')
  })

  it('changed counts with an entry that is not listed are 409 preview_changed', async () => {
    const { contact } = await pat()
    const asked = await api.asked(contact, { keep: [{ type: 'notes', id: uuidv7() }] })
    await refused({ ...asked, expected_counts: {} }, 409, 'preview_changed')
  })
})

describe('the selection (P5): only what the recomputed preview lists, and may be chosen', () => {
  async function person() {
    const { contact } = await pat()
    const company = await kit.company('Acme')
    const only = await kit.note()
    await kit.link(['contacts', contact], ['notes', only])
    const shared = await kit.note()
    await kit.link(['contacts', contact], ['notes', shared])
    await kit.link(['companies', company], ['notes', shared])
    const deal = await kit.deal('Renewal')
    await kit.link(['contacts', contact], ['deals', deal])
    return { contact, only, shared, deal }
  }
  const offending = async (contact: string, keep: object[], erase: object[]) => {
    const error = await refused(await api.asked(contact, { keep, erase } as never), 400, 'invalid_selection')
    return error.entries
  }

  it('a keep of an item that is always erased, and an erase of one that may not be, name each entry and its list', async () => {
    const p = await person()
    const fine = { type: 'notes', id: p.only }
    expect(
      await offending(p.contact, [{ type: 'contacts', id: p.contact }, fine], [{ type: 'deals', id: p.deal }]),
    ).toEqual([
      { list: 'keep', type: 'contacts', id: p.contact },
      { list: 'erase', type: 'deals', id: p.deal },
    ])
  })

  it('an unknown id, a wrong type, and an item on the other list are not listed', async () => {
    const p = await person()
    const unknown = { type: 'notes', id: uuidv7() }
    const wrongType = { type: 'tasks', id: p.only }
    const reviewed = { type: 'notes', id: p.shared }
    const erased = { type: 'notes', id: p.only }
    expect(await offending(p.contact, [unknown, wrongType, reviewed], [erased])).toEqual([
      { list: 'keep', ...unknown },
      { list: 'keep', ...wrongType },
      { list: 'keep', ...reviewed },
      { list: 'erase', ...erased },
    ])
  })

  it('an item past a type’s 500 cut is not listed, on either list; the 500th is', async () => {
    const { contact } = await pat()
    const company = await kit.company('Acme')
    const ids = (n: number) => Array.from({ length: n }, () => uuidv7()).sort()
    const only = ids(501)
    const shared = ids(501)
    const note = (id: string) => ({
      id,
      title: 'n',
      content: 'text',
      created_by: kit.e.userId,
      created_at: AT,
      updated_at: AT,
    })
    await kit.bulk('notes', [...only, ...shared].map(note))
    const link = (a_type: string, a_id: string, b_id: string) => ({
      id: uuidv7(),
      a_type,
      a_id,
      b_type: 'notes',
      b_id,
      relation: 'related_to',
      created_by: kit.e.userId,
      created_at: AT,
      updated_at: AT,
    })
    await kit.bulk('associations', [
      ...[...only, ...shared].map((id) => link('contacts', contact, id)),
      ...shared.map((id) => link('companies', company, id)),
    ])
    const past = { keep: { type: 'notes', id: only[500]! }, erase: { type: 'notes', id: shared[500]! } }
    expect(await offending(contact, [past.keep], [past.erase])).toEqual([
      { list: 'keep', ...past.keep },
      { list: 'erase', ...past.erase },
    ])
    const res = await api.create(
      await api.asked(contact, {
        keep: [{ type: 'notes', id: only[499]! }],
        erase: [{ type: 'notes', id: shared[499]! }],
      }),
    )
    expect(res.status, JSON.stringify(res.body)).toBe(202)
  })
})

describe('the confirmation (P6): one of the person’s values, ignoring ASCII case only', () => {
  it.each([PAT, PAT.toUpperCase(), 'Pat@Person.Test', ALT])('%s is accepted', async (confirm) => {
    const { contact } = await pat()
    // A soft-deleted address still confirms.
    await kit.identity(ALT, { contact_id: contact, deleted_at: AT })
    const res = await api.create(await api.asked(contact, { confirm }))
    expect(res.status, JSON.stringify(res.body)).toBe(202)
  })

  it.each([` ${PAT}`, `${PAT} `, 'pat', 'owner@vibase.test'])(
    '"%s" is refused: nothing is trimmed',
    async (confirm) => {
      const { contact } = await pat()
      await refused(await api.asked(contact, { confirm }), 400, 'confirmation_mismatch')
    },
  )

  it('a non-ASCII letter matches only itself: Ä is not ä', async () => {
    const contact = await kit.contact('Pat Person')
    await kit.identity('äda', { contact_id: contact, kind: 'linkedin' })
    await refused(await api.asked(contact, { confirm: 'Äda' }), 400, 'confirmation_mismatch')
    const res = await api.create(await api.asked(contact, { confirm: 'äDA' }))
    expect(res.status, JSON.stringify(res.body)).toBe(202)
  })

  it('with identities, the contact id does not confirm', async () => {
    const { contact } = await pat()
    await refused(await api.asked(contact, { confirm: contact }), 400, 'confirmation_mismatch')
  })

  it('with no identity, the named contact’s id confirms and nothing else does', async () => {
    const contact = await kit.contact('Pat Person')
    const merged = await kit.merged(contact, 'Old Pat')
    await refused(await api.asked(contact, { confirm: merged }), 400, 'confirmation_mismatch')
    await refused(await api.asked(contact, { confirm: 'Pat Person' }), 400, 'confirmation_mismatch')
    const res = await api.create(await api.asked(contact, { confirm: contact.toUpperCase() }))
    expect(res.status, JSON.stringify(res.body)).toBe(202)
  })
})

/** A person with a tombstone merged into them, a live and a soft-deleted address, and a note linked only to them. */
async function full() {
  const contact = await kit.contact('Pat Person', { additional_props: '{"city":"Haifa"}' })
  const tombstone = await kit.merged(contact, 'Old Pat')
  const live = await kit.identity(PAT, { contact_id: contact })
  const dead = await kit.identity(ALT, { contact_id: contact, deleted_at: AT })
  const note = await kit.note()
  const noteLink = await kit.link(['contacts', contact], ['notes', note])
  const identityLink = await kit.link(['identities', live], ['notes', note])
  const kept = await kit.note()
  await kit.link(['contacts', contact], ['notes', kept])
  const company = await kit.company('Acme')
  const reviewed = await kit.note()
  await kit.link(['contacts', contact], ['notes', reviewed])
  await kit.link(['companies', company], ['notes', reviewed])
  return { contact, tombstone, live, dead, note, noteLink, identityLink, kept, reviewed }
}
const eventsOf = async (type: string) =>
  (await kit.all('select * from events where type = ? order by seq', type)).map((e) => ({
    resource_id: e.resource_id,
    actor_id: e.actor_id,
    before: e.before === null ? null : JSON.parse(e.before as string),
    after: e.after === null ? null : JSON.parse(e.after as string),
  }))
const byId = async (table: string, id: string) => (await kit.all(`select * from "${table}" where id = ?`, id))[0]!

describe('what the one unit writes (D13 as amended)', () => {
  it('soft-deletes the live contacts and identities with one delete event each, and leaves the rest as it was', async () => {
    const p = await full()
    const before = {
      tombstone: await byId('contacts', p.tombstone),
      dead: await byId('identities', p.dead),
      associations: await rows('associations'),
      notes: await rows('notes'),
    }
    const res = await api.create(
      await api.asked(p.contact, {
        keep: [{ type: 'notes', id: p.kept }],
        erase: [{ type: 'notes', id: p.reviewed }],
      }),
    )
    expect(res.status, JSON.stringify(res.body)).toBe(202)

    const contact = await byId('contacts', p.contact)
    const identity = await byId('identities', p.live)
    expect(contact.deleted_at).toBe(res.body.created_at)
    expect(contact.updated_at).toBe(res.body.created_at)
    expect(identity.deleted_at).toBe(res.body.created_at)
    expect(identity.updated_at).toBe(res.body.created_at)
    expect(await byId('contacts', p.tombstone)).toEqual(before.tombstone)
    expect(await byId('identities', p.dead)).toEqual(before.dead)
    // P1: the person's links stay live for the engine to judge by.
    expect(await rows('associations')).toEqual(before.associations)
    expect(before.associations.filter((a) => a.deleted_at === null).length).toBeGreaterThan(3)
    expect(await rows('notes')).toEqual(before.notes)

    const contactDeleted = await eventsOf('contact.deleted')
    expect(contactDeleted.map((e) => [e.resource_id, e.actor_id, e.after])).toEqual([[p.contact, kit.e.userId, null]])
    expect(contactDeleted[0]!.before).toMatchObject({ id: p.contact, name: 'Pat Person' })
    const identityDeleted = await eventsOf('identity.deleted')
    expect(identityDeleted.map((e) => [e.resource_id, e.actor_id, e.after])).toEqual([[p.live, kit.e.userId, null]])
    expect(identityDeleted[0]!.before).toMatchObject({ id: p.live, value: PAT, contact_id: p.contact })
    expect(await eventsOf('association.deleted')).toEqual([])
  })

  it('each delete event is what the record’s own delete program renders', async () => {
    const twin = await kit.contact('Twin', { additional_props: '{"city":"Haifa"}' })
    await kit.identity('twin@person.test', { contact_id: twin })
    const app = createApp({
      storage: () => kit.e.binding as D1Binding,
      userAuthenticator: fakeUserAuthenticator(),
      definitions: kit.definitions.definitions,
      extend: FIELDS,
    })
    const deleted = await app.request(`https://vibase.test/api/v1/contacts/${twin}`, {
      method: 'DELETE',
      headers: {
        authorization: `Bearer ${mintTestUserToken({ userId: kit.e.userId, organizationId: kit.e.organizationId, role: 'owner', scopes: ['contacts:write'] })}`,
      },
    })
    expect(deleted.status).toBe(204)
    const { contact } = await pat({ additional_props: '{"city":"Haifa"}' })
    expect((await api.create(await api.asked(contact))).status).toBe(202)
    for (const type of ['contact.deleted', 'identity.deleted']) {
      const [program, erasure] = await eventsOf(type)
      expect(Object.keys(erasure!.before).sort()).toEqual(Object.keys(program!.before).sort())
      expect(erasure!.before.additional_props).toEqual(program!.before.additional_props)
    }
  })

  it('queues the record: the named contact first, ids only, what the owner chose, and its erasure.created event', async () => {
    const p = await full()
    const keep = [{ type: 'notes', id: p.kept }]
    const erase = [{ type: 'notes', id: p.reviewed }]
    const res = await api.create(await api.asked(p.contact, { keep, erase }))
    expect(res.status, JSON.stringify(res.body)).toBe(202)
    expect(res.body).toEqual({
      id: expect.any(String),
      contact_ids: [p.contact, p.tombstone],
      identity_ids: [p.live, p.dead].sort(),
      status: 'queued',
      kept: keep,
      erased_from_review: erase,
      created_by: kit.e.userId,
      created_at: expect.any(String),
      updated_at: res.body.created_at,
      finished_at: null,
    })
    expect(createVibaseRegistry().get('erasures.create')!.response.schema!.parse(res.body)).toEqual(res.body)
    const [row] = await rows('erasures')
    expect(row).toMatchObject({ contact_id: p.contact, progress: '{}', lease_token: null })
    const created = await eventsOf('erasure.created')
    expect(created).toEqual([{ resource_id: res.body.id, actor_id: kit.e.userId, before: null, after: res.body }])
    const said = JSON.stringify([res.body, created])
    for (const private_ of ['Pat', 'person.test', 'Haifa']) expect(said).not.toContain(private_)
  })

  it('keeps the contact’s custom field, and its delete event carries it', async () => {
    const { contact } = await pat({ nick__c: 'Patty' })
    expect((await api.create(await api.asked(contact))).status).toBe(202)
    expect((await byId('contacts', contact)).nick__c).toBe('Patty')
    expect((await eventsOf('contact.deleted'))[0]!.before.nick__c).toBe('Patty')
  })

  it('stores the entries’ ids in lower case', async () => {
    const p = await full()
    const res = await api.create(await api.asked(p.contact, { keep: [{ type: 'notes', id: p.kept.toUpperCase() }] }))
    expect(res.status, JSON.stringify(res.body)).toBe(202)
    expect(res.body.kept).toEqual([{ type: 'notes', id: p.kept }])
  })

  it('is one unit: a fault after the first statement leaves nothing', async () => {
    const p = await full()
    const asked = await api.asked(p.contact)
    await kit.all("create trigger boom before insert on erasures begin select raise(abort, 'boom'); end")
    try {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      const before = await state()
      const res = await api.create(asked)
      expect(res.status).toBeGreaterThanOrEqual(400)
      expect(await state()).toEqual(before)
    } finally {
      await kit.all('drop trigger boom')
      vi.restoreAllMocks()
    }
  })
})

const isCommit = (sql: string) => /^\s*insert into "erasures"/i.test(sql)

describe('drift between the recompute and the commit (P3): 409 preview_changed, nothing written', () => {
  type World = Awaited<ReturnType<typeof full>> & { other: string; loose: string }
  const world = async (): Promise<World> => {
    const p = await full()
    const other = await kit.contact('Olive Out')
    const loose = await kit.identity('pat.new@person.test')
    return { ...p, other, loose }
  }
  const later = '2026-12-05T11:30:00.000Z'
  it.each<[string, (w: World) => Promise<unknown>]>([
    [
      'a contact merged into the person',
      (w) => kit.all('update contacts set merged_into_id = ?, deleted_at = ? where id = ?', w.contact, later, w.other),
    ],
    ['an identity attached', (w) => kit.all('update identities set contact_id = ? where id = ?', w.contact, w.loose)],
    [
      'an identity’s value changed',
      (w) => kit.all("update identities set value = 'p@person.test' where id = ?", w.live),
    ],
    [
      'an identity made our own',
      (w) => kit.all('update identities set contact_id = null, own = 1 where id = ?', w.live),
    ],
    [
      'an identity soft-deleted elsewhere',
      (w) => kit.all('update identities set deleted_at = ? where id = ?', later, w.live),
    ],
    ['the contact renamed', (w) => kit.all("update contacts set name = 'Patricia' where id = ?", w.contact)],
    ['the do-not-contact flag set', (w) => kit.all('update contacts set do_not_contact = 1 where id = ?', w.contact)],
    ['a custom field of the contact’s', (w) => kit.all("update contacts set nick__c = 'P' where id = ?", w.contact)],
  ])('%s', async (_name, drift) => {
    const w = await world()
    const asked = await api.asked(w.contact)
    let after: unknown
    const { binding, state: hook } = interrupting(kit, isCommit, async () => {
      await drift(w)
      after = await state()
    })
    const res = await api.create(asked, binding)
    expect(hook.fired).toBe(true)
    expect([res.status, res.body.error?.code], JSON.stringify(res.body)).toEqual([409, 'preview_changed'])
    expect(await state()).toEqual(after)
    expect(await rows('erasures')).toEqual([])
    // The preview is the one recomputed after the failed unit.
    expect(res.body.error.preview).toEqual(await api.preview(w.contact))
  })

  it('the person merged away in between answers as the recompute does: 409 contact_merged', async () => {
    const w = await world()
    const { binding } = interrupting(kit, isCommit, () =>
      kit.all('update contacts set merged_into_id = ?, deleted_at = ? where id = ?', w.other, later, w.contact),
    )
    const res = await api.create(await api.asked(w.contact), binding)
    expect([res.status, res.body.error?.code], JSON.stringify(res.body)).toEqual([409, 'contact_merged'])
    expect(await rows('erasures')).toEqual([])
  })
})

describe('one unfinished erasure per contact (P4)', () => {
  it('a repeat answers 202 with the same record, whatever it sends past the shape, and writes nothing', async () => {
    const p = await full()
    const first = await api.create(await api.asked(p.contact))
    expect(first.status).toBe(202)
    const before = await state()
    const again = await api.create({
      contact_id: p.contact.toUpperCase(),
      confirm: 'nothing',
      keep: [{ type: 'notes', id: uuidv7() }],
      erase: [],
      expected_counts: {},
    })
    expect(again.status, JSON.stringify(again.body)).toBe(202)
    expect(again.body).toEqual(first.body)
    expect(await state()).toEqual(before)
  })

  it.each<[string, () => Promise<{ contact: string; deletes: number }>]>([
    ['a live person', async () => ({ contact: (await full()).contact, deletes: 2 })],
    [
      'a person already soft-deleted',
      async () => {
        const contact = await kit.contact('Gone', { deleted_at: AT })
        await kit.identity(PAT, { contact_id: contact, deleted_at: AT })
        return { contact, deletes: 0 }
      },
    ],
  ])('two requests for %s held at the commit: one record, both 202 with its id', async (_name, seed) => {
    const { contact, deletes } = await seed()
    const asked = await api.asked(contact)
    const held = barrier(kit.e.d1!, 'erasures')
    const binding = d1Binding(held.gate, {
      organizationId: kit.e.organizationId,
      authProvider: kit.e.authProvider,
      authOrgId: kit.e.authOrgId,
    }) as D1Binding
    const answers = await Promise.all([api.create(asked, binding), api.create(asked, binding)])
    expect(held.arrived()).toBe(2)
    expect(
      answers.map((a) => a.status),
      JSON.stringify(answers),
    ).toEqual([202, 202])
    expect(answers[0]!.body).toEqual(answers[1]!.body)
    expect(await rows('erasures')).toHaveLength(1)
    expect(await eventsOf('erasure.created')).toHaveLength(1)
    expect((await eventsOf('contact.deleted')).length + (await eventsOf('identity.deleted')).length).toBe(deletes)
  })

  it('a done erasure does not block a new one', async () => {
    const p = await full()
    const first = await api.create(await api.asked(p.contact))
    await kit.all("update erasures set status = 'done', finished_at = ? where id = ?", AT, first.body.id)
    const second = await api.create(await api.asked(p.contact))
    expect(second.status, JSON.stringify(second.body)).toBe(202)
    expect(second.body.id).not.toBe(first.body.id)
    expect((await rows('erasures')).map((r) => r.status)).toEqual(['done', 'queued'])
    // What the first soft-deleted gets no second write or event.
    expect(await eventsOf('contact.deleted')).toHaveLength(1)
    expect(await eventsOf('identity.deleted')).toHaveLength(1)
  })
})
