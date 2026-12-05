import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { clerkUser, mintClerkToken } from '@vibase/api/test/clerk'
import { bootstrapD1, clerkKit, composeD1Worker, openWorkerD1, type ClerkKit, type WorkerD1 } from '../../test/kit.js'
import { LEFT_TO_YOU, OUT_OF_REACH } from '../../../../api/src/erasures/descriptions.js'
import { createApi } from '../session/api.js'
import { buildPastRows, buildPreviewView, requestBody, NO_MARKS, OUT_OF_REACH_TEXT } from './view-model.js'

// [[CORE880]] group 2 ([[CORE875]] D26): the page's API client and view model over the REAL composed Worker on D1, as the owner and as a member.
let w: WorkerD1
let ck: ClerkKit
let worker: ReturnType<typeof composeD1Worker>
const tokens: Record<string, string> = {}

beforeAll(async () => {
  w = await openWorkerD1()
  ck = await clerkKit()
})
afterAll(() => w.dispose())

const serve = (input: RequestInfo | URL, init?: RequestInit) =>
  worker.fetch(new Request(input as string, init), { waitUntil: () => {} } as never)
const callerApi = (who: 'owner' | 'member') =>
  createApi({ origin: 'https://vibase.test', getToken: async () => tokens[who]!, fetch: serve as typeof fetch })
const post = async (path: string, body: unknown) => {
  const res = await serve(`https://vibase.test${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${tokens.owner}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  const text = await res.text()
  const parsed = JSON.parse(text) as { id: string }
  expect(res.status, text).toBeLessThan(300)
  return parsed
}

let contactId: string
let noteId: string
let dealId: string
beforeEach(async () => {
  await w.reset()
  await w.d1.prepare('drop table if exists d1_migrations').run()
  worker = composeD1Worker({ ...ck.env, DB: w.d1 } as never, { fetch: ck.fetch })
  await bootstrapD1(w.d1, { organizationName: 'Acme', agentName: 'bot', authOrgId: ck.issuer.issuer })
  for (const [who, sub, role] of [
    ['owner', 'user_er_owner', 'owner'],
    ['member', 'user_er_member', 'member'],
  ] as const) {
    tokens[who] = await mintClerkToken(ck.issuer, { sub, extra: { vibase_role: role } })
    ck.profiles.set(sub, clerkUser({ id: sub, email: `${who}@vibase.test`, role }))
    await callerApi(who).me()
  }
  contactId = (await post('/api/v1/contacts', { name: 'Penelope Vanish' })).id
  await post('/api/v1/identities', { kind: 'email', value: 'Penelope@Elsewhere.test', contact_id: contactId })
  noteId = (await post('/api/v1/notes', { title: 'About her only', content: 'x' })).id
  await post('/api/v1/associations', { a_type: 'notes', a_id: noteId, b_type: 'contacts', b_id: contactId })
  const pipeline = (await post('/meta/v1/pipelines', { name: 'Sales' })).id
  const stage = (
    await post('/meta/v1/pipeline-stages', { pipeline_id: pipeline, name: 'New', kind: 'open', position: 1 })
  ).id
  dealId = (await post('/api/v1/deals', { name: 'Kept deal', stage_id: stage })).id
  await post('/api/v1/associations', { a_type: 'deals', a_id: dealId, b_type: 'contacts', b_id: contactId })
})

describe('search over real responses', () => {
  it('an address in any case finds the identity’s contact, and a part of a name finds the contact; nothing is written', async () => {
    const api = callerApi('owner')
    const events = async () => ((await w.d1.prepare('select count(*) as n from events').first()) as { n: number }).n
    const before = await events()
    const byAddress = await api.identitiesByAddress('PENELOPE@elsewhere.test')
    expect(byAddress.status).toBe(200)
    expect(byAddress.body!.map((i) => i.contact_id)).toEqual([contactId])
    expect((await api.contact(contactId)).body!.name).toBe('Penelope Vanish')
    const byName = await api.contactsByName('nelope Van')
    expect(byName.status).toBe(200)
    expect(byName.body!.data.map((c) => c.id)).toEqual([contactId])
    expect((await api.identitiesByAddress('nobody@elsewhere.test')).body).toEqual([])
    expect(await events()).toBe(before)
  })
})

describe('erasures over real responses', () => {
  it('the preview, the request, the record and the past list parse into the page’s model', async () => {
    const api = callerApi('owner')
    const seen = await api.erasurePreview(contactId)
    expect(seen.status).toBe(200)
    const preview = seen.body!
    const view = buildPreviewView(preview, NO_MARKS)
    expect(view.name).toBe('Penelope Vanish')
    expect(view.addresses).toEqual(['penelope@elsewhere.test'])
    expect(view.confirmValues).toEqual(['penelope@elsewhere.test'])
    const erase = Object.fromEntries(view.erase.map((g) => [g.type, g.items.map((i) => [i.title, i.choosable])]))
    expect(erase.notes).toEqual([['About her only', true]])
    expect(erase.contacts).toEqual([['Penelope Vanish', false]])
    const review = Object.fromEntries(view.review.map((g) => [g.type, g.items]))
    expect(review.deals).toEqual([
      expect.objectContaining({
        title: 'Kept deal',
        choosable: false,
        reasons: ['linked to them'],
        note: expect.stringContaining('Edit or delete it yourself'),
      }),
    ])
    expect(view.erasedCounts).toContain('Links removed: 2')
    expect(view.keptCounts).toHaveLength(4)
    expect(view.blockers).toEqual([])
    expect(view.queued).toBeNull()

    const wrong = await api.createErasure(requestBody(preview, NO_MARKS, 'someone@elsewhere.test'))
    expect([wrong.status, wrong.code]).toEqual([400, 'confirmation_mismatch'])
    // The preview's counts compared by the server, and a refusal that carries the new preview.
    const stale = await api.createErasure({
      ...requestBody(preview, NO_MARKS, 'penelope@elsewhere.test'),
      expected_counts: { ...preview.counts, links: 99 },
    })
    expect([stale.status, stale.code]).toEqual([409, 'preview_changed'])
    expect(stale.preview!.counts).toEqual(preview.counts)
    const unlisted = await api.createErasure({
      ...requestBody(preview, NO_MARKS, 'penelope@elsewhere.test'),
      erase: [{ type: 'deals', id: dealId }],
    })
    expect([unlisted.status, unlisted.code]).toEqual([400, 'invalid_selection'])
    expect(unlisted.entries).toEqual([{ list: 'erase', type: 'deals', id: dealId }])

    const marks = { keep: new Set([`notes:${noteId}`]), erase: new Set<string>() }
    const created = await api.createErasure(requestBody(preview, marks, 'PENELOPE@ELSEWHERE.TEST'))
    expect(created.status).toBe(202)
    const got = await api.erasure(created.body!.id)
    expect(got.body).toEqual(created.body)
    const listed = await api.erasures()
    expect(listed.status).toBe(200)
    const me = (await api.me()).body!
    expect(buildPastRows(listed.body!, me.user!.id, (iso) => iso.slice(0, 10))).toEqual([
      { id: created.body!.id, date: created.body!.created_at.slice(0, 10), status: 'Queued', by: 'You', kept: 1 },
    ])
  })

  it('a member is refused on the preview and the request', async () => {
    const api = callerApi('member')
    for (const r of [
      await api.erasurePreview(contactId),
      await api.createErasure({ contact_id: contactId, confirm: 'x', keep: [], erase: [], expected_counts: {} }),
    ])
      expect([r.status, r.code]).toEqual([403, 'owner_required'])
  })

  it('the page’s copy of what is out of reach is the API’s own text, and its reminder names what the API names', () => {
    expect(OUT_OF_REACH_TEXT).toBe(OUT_OF_REACH)
    expect(LEFT_TO_YOU).toContain('Left to you')
  })
})
