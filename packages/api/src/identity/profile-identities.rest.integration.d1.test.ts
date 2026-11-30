import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { openActionKit, type ActionKit, type Actor, type Res } from '../test/action-kit.js'
import type { RawRow } from '../test/engines.js'
import { PROFILE_KINDS, type ProfileKind } from './profile-handle.js'

// [[CORE726]]: the six profile kinds through REST. D8 (uniqueness, the value filter, resolve, merge: the existing machinery), `own` on a profile under
// the email and phone rules (user ruling 729.1, which overturned D9) and invariant 5 (the events carry the stored handle). D1 only: the parked Postgres CHECK still allows email and phone alone (D11).
let k: ActionKit
let owner: Actor
beforeAll(async () => {
  k = await openActionKit()
})
afterAll(() => k.close())
beforeEach(async () => {
  await k.reset()
  owner = k.owner
})

interface Case {
  /** A profile URL as a person would paste it, in mixed case. */
  url: string
  /** The bare handle, in mixed case. */
  bare: string
  /** What both store. */
  handle: string
  unknown: string
  /** A post (or other non-profile) URL of the platform, and another platform's host. */
  refused: readonly [post: string, otherHost: string]
}
const CASES: Record<ProfileKind, Case> = {
  linkedin: {
    url: 'https://www.linkedin.com/in/Vibase-Test-One/?utm_source=share',
    bare: 'Vibase-Test-One',
    handle: 'vibase-test-one',
    unknown: 'vibase-test-unknown',
    refused: ['https://www.linkedin.com/posts/vibase-test-one_activity-1', 'https://github.com/vibase-test-one'],
  },
  x: {
    url: 'https://twitter.com/Vibase_T1',
    bare: '@Vibase_T1',
    handle: 'vibase_t1',
    unknown: 'vibase_nobody',
    refused: ['https://x.com/vibase_t1/status/1', 'https://www.instagram.com/vibase_t1'],
  },
  github: {
    url: 'github.com/Vibase-Test-One',
    bare: 'Vibase-Test-One',
    handle: 'vibase-test-one',
    unknown: 'vibase-test-unknown',
    refused: ['https://github.com/vibase-test-one/some-repo', 'https://gitlab.com/vibase-test-one'],
  },
  instagram: {
    url: 'https://www.instagram.com/Vibase.Test_1/',
    bare: 'Vibase.Test_1',
    handle: 'vibase.test_1',
    unknown: 'vibase.unknown',
    refused: ['https://www.instagram.com/p/Cabc123/', 'https://www.tiktok.com/@vibase.test_1'],
  },
  facebook: {
    url: 'https://fb.com/Vibase.Tester',
    bare: 'Vibase.Tester',
    handle: 'vibase.tester',
    unknown: 'vibase.unknown',
    refused: ['https://www.facebook.com/vibase.tester/posts/1', 'https://x.com/vibase.tester'],
  },
  tiktok: {
    url: 'https://www.tiktok.com/@Vibase.T1',
    bare: '@Vibase.T1',
    handle: 'vibase.t1',
    unknown: 'vibase.unknown',
    refused: ['https://www.tiktok.com/@vibase.t1/video/1', 'https://www.facebook.com/vibase.t1'],
  },
}

const call = (method: string, path: string, body?: unknown, as: Actor = owner): Promise<Res> =>
  k.call(as, method, `/api/v1${path}`, body)
const contact = async (name: string): Promise<string> => {
  const r = await call('POST', '/contacts', { name })
  expect(r.status, JSON.stringify(r.body)).toBe(201)
  return r.body.id as string
}
const add = (kind: ProfileKind, value: string, contactId: string) =>
  call('POST', '/identities', { kind, value, contact_id: contactId })
const resolve = (kind: ProfileKind, value: string, name?: string) =>
  call('POST', '/identities/resolve', { identities: [{ kind, value, ...(name ? { name } : {}) }] })
const find = (kind: ProfileKind, value: string) =>
  call('GET', `/identities?kind=${kind}&value=${encodeURIComponent(value)}`)
const codeOf = (r: Res) => [r.status, r.body?.error?.code]
const snapshot = async () => ({
  identities: JSON.stringify(await k.rows('identities')),
  contacts: (await k.rows('contacts')).length,
  events: (await k.events()).length,
})
const afterOfEvent = (row: RawRow) => (typeof row.after === 'string' ? JSON.parse(row.after) : row.after)

describe.each(PROFILE_KINDS)('group 2: %s through REST', (kind) => {
  const c = CASES[kind]

  it.each([
    ['the URL', c.url, c.bare],
    ['the bare handle', c.bare, c.url],
  ])(
    'create from %s stores the lowercase handle, and the other form is then 409 naming the first contact',
    async (_n, first, second) => {
      const a = await contact('Profile A')
      const b = await contact('Profile B')
      const made = await add(kind, first, a)
      expect(made.status, JSON.stringify(made.body)).toBe(201)
      expect(made.body).toMatchObject({ kind, value: c.handle, contact_id: a, own: false })
      expect((await k.rows('identities')).map((r) => [r.kind, r.value])).toEqual([[kind, c.handle]])
      const before = await snapshot()
      const again = await add(kind, second, b)
      expect(codeOf(again)).toEqual([409, 'identity_exists'])
      expect(again.body.error.message).toContain(a)
      expect(await snapshot()).toEqual(before)
    },
  )

  it('?kind=&value=<URL> finds the identity', async () => {
    const a = await contact('Profile A')
    const made = await add(kind, c.bare, a)
    expect(made.status, JSON.stringify(made.body)).toBe(201)
    const found = await find(kind, c.url)
    expect(found.status, JSON.stringify(found.body)).toBe(200)
    expect(found.body.data.map((i: any) => [i.id, i.value, i.contact_id])).toEqual([[made.body.id, c.handle, a]])
  })

  it('identities.resolve with the URL returns that contact and creates nothing', async () => {
    const a = await contact('Profile A')
    expect((await add(kind, c.bare, a)).status).toBe(201)
    const before = await snapshot()
    const r = await resolve(kind, c.url, 'Not Used')
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    expect(r.body.data[0]).toMatchObject({ created: false, identity: { value: c.handle }, contact: { id: a } })
    expect(await snapshot()).toEqual(before)
  })

  it('identities.resolve with an unknown handle creates a contact named from name, and the events carry the handle', async () => {
    const r = await resolve(kind, `@${c.unknown.toUpperCase()}`, 'Named From Resolve')
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    expect(r.body.data[0]).toMatchObject({
      created: true,
      identity: { kind, value: c.unknown },
      contact: { name: 'Named From Resolve' },
    })
    expect((await k.rows('identities')).map((i) => i.value)).toEqual([c.unknown])
    expect((await k.events('identity.created')).map((ev) => afterOfEvent(ev).value)).toEqual([c.unknown])
  })

  describe.each([
    ['a post URL', c.refused[0]],
    ["another platform's host", c.refused[1]],
  ])('refused input: %s', (_n, input) => {
    it('is 400 invalid_identity at create, with nothing written and no event', async () => {
      const a = await contact('Profile A')
      const before = await snapshot()
      expect(codeOf(await add(kind, input, a))).toEqual([400, 'invalid_identity'])
      expect(await snapshot()).toEqual(before)
    })
    it('is 400 invalid_identity at resolve, with nothing written and no event', async () => {
      const before = await snapshot()
      expect(codeOf(await resolve(kind, input, 'Nobody'))).toEqual([400, 'invalid_identity'])
      expect(await snapshot()).toEqual(before)
    })
  })
})

describe('group 3: contacts.merge and events (D8)', () => {
  it("moves the source's profile identities to the survivor, keeping two handles of one kind, with an event per move", async () => {
    const survivor = await contact('Survivor')
    const source = await contact('Source')
    const own = (await add('linkedin', 'https://www.linkedin.com/in/Vibase-Survivor', survivor)).body
    const moved = [
      (await add('linkedin', 'linkedin.com/in/Vibase-Source', source)).body,
      (await add('x', 'https://x.com/Vibase_Src', source)).body,
      (await add('github', 'https://github.com/Vibase-Src', source)).body,
    ]
    // the create events carry the stored handle, never the URL given
    expect((await k.events('identity.created')).map((ev) => afterOfEvent(ev).value)).toEqual([
      'vibase-survivor',
      'vibase-source',
      'vibase_src',
      'vibase-src',
    ])
    const seen = (await k.events()).length

    const merged = await call('POST', `/contacts/${survivor}/merge`, { source_id: source })
    expect(merged.status, JSON.stringify(merged.body)).toBe(200)

    const list = await call('GET', `/identities?contact_id=${survivor}`)
    expect(list.body.data.map((i: any) => `${i.kind}:${i.value}`).sort()).toEqual([
      'github:vibase-src',
      'linkedin:vibase-source',
      'linkedin:vibase-survivor',
      'x:vibase_src',
    ])
    const updates = (await k.events()).slice(seen).filter((ev) => ev.type === 'identity.updated')
    expect(updates.map((ev) => ev.resource_id).sort()).toEqual(moved.map((m) => m.id).sort())
    for (const ev of updates) expect(afterOfEvent(ev).contact_id).toBe(survivor)
    expect(updates.map((ev) => afterOfEvent(ev).value).sort()).toEqual(['vibase-source', 'vibase-src', 'vibase_src'])
    expect(updates.map((ev) => ev.resource_id)).not.toContain(own.id)
  })
})

describe.each(PROFILE_KINDS)('group 4: own on %s follows the email and phone rules (729.1)', (kind) => {
  const c = CASES[kind]
  const makeOwn = async (value: string = c.bare) => {
    const r = await call('POST', '/identities', { kind, value, own: true })
    expect(r.status, JSON.stringify(r.body)).toBe(201)
    return r.body
  }
  const profileAgent = () => k.actor('profile-agent', 'agent', ['contacts:read', 'contacts:write'])

  it('create with own: true stores the handle with no contact, and the event carries it', async () => {
    const made = await makeOwn(c.url)
    expect(made).toMatchObject({ kind, value: c.handle, own: true, contact_id: null })
    expect((await k.rows('identities')).map((r) => [r.kind, r.value, r.contact_id, Number(r.own)])).toEqual([
      [kind, c.handle, null, 1],
    ])
    expect((await k.events('identity.created')).map((ev) => afterOfEvent(ev))).toMatchObject([
      { kind, value: c.handle, own: true, contact_id: null },
    ])
  })

  it('create takes exactly one of contact_id or own: true', async () => {
    const a = await contact('Profile A')
    const before = await snapshot()
    const both = await call('POST', '/identities', { kind, value: c.handle, contact_id: a, own: true })
    const neither = await call('POST', '/identities', { kind, value: c.handle })
    expect([codeOf(both), codeOf(neither)]).toEqual([
      [400, 'validation_error'],
      [400, 'validation_error'],
    ])
    expect(await snapshot()).toEqual(before)
  })

  it('update to own: true takes the identity off its contact, with an event', async () => {
    const a = await contact('Profile A')
    const made = await add(kind, c.bare, a)
    const r = await call('PATCH', `/identities/${made.body.id}`, { own: true })
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    expect(r.body).toMatchObject({ kind, value: c.handle, own: true, contact_id: null })
    expect((await k.events('identity.updated')).map((ev) => afterOfEvent(ev))).toMatchObject([
      { value: c.handle, own: true, contact_id: null },
    ])
  })

  it('an agent cannot mark a profile own: 403 user_required on create and update, with nothing written', async () => {
    const agent = await profileAgent()
    const a = await contact('Profile A')
    const made = await add(kind, c.bare, a)
    const before = await snapshot()
    const created = await call('POST', '/identities', { kind, value: c.unknown, own: true }, agent)
    const updated = await call('PATCH', `/identities/${made.body.id}`, { own: true }, agent)
    expect([codeOf(created), codeOf(updated)]).toEqual([
      [403, 'user_required'],
      [403, 'user_required'],
    ])
    expect(await snapshot()).toEqual(before)
  })

  it('an agent cannot give an own profile a contact (decided from the stored row); a signed-in person can', async () => {
    const agent = await profileAgent()
    const a = await contact('Profile A')
    const made = await makeOwn()
    const before = await snapshot()
    const refused = await call('PATCH', `/identities/${made.id}`, { contact_id: a }, agent)
    expect(codeOf(refused)).toEqual([403, 'user_required'])
    expect(await snapshot()).toEqual(before)
    const moved = await call('PATCH', `/identities/${made.id}`, { contact_id: a })
    expect(moved.status, JSON.stringify(moved.body)).toBe(200)
    expect(moved.body).toMatchObject({ contact_id: a, own: false })
  })

  it('an own handle is taken (409), resolves to no contact and is never given one', async () => {
    const a = await contact('Profile A')
    const made = await makeOwn()
    const before = await snapshot()
    const again = await add(kind, c.url, a)
    expect(codeOf(again)).toEqual([409, 'identity_exists'])
    expect(again.body.error.message).toContain('own identity')
    const r = await resolve(kind, c.url, 'Never Created')
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    expect(r.body.data[0]).toMatchObject({ created: false, contact: null, identity: { id: made.id, own: true } })
    expect(await snapshot()).toEqual(before)
  })

  it('contacts.merge and contacts.delete leave an own profile as it is', async () => {
    const made = await makeOwn()
    const survivor = await contact('Survivor')
    const source = await contact('Source')
    const doomed = await contact('Doomed')
    const row = async () => JSON.stringify((await k.rows('identities')).find((r) => r.id === made.id))
    const before = await row()
    const merged = await call('POST', `/contacts/${survivor}/merge`, { source_id: source })
    expect(merged.status, JSON.stringify(merged.body)).toBe(200)
    expect((await call('DELETE', `/contacts/${doomed}`)).status).toBe(204)
    expect(await row()).toBe(before)
  })

  it('moving a profile identity to another contact still works', async () => {
    const a = await contact('Profile A')
    const b = await contact('Profile B')
    const made = await add(kind, c.handle, a)
    const r = await call('PATCH', `/identities/${made.body.id}`, { contact_id: b })
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    expect(r.body).toMatchObject({ contact_id: b, own: false })
  })
})
