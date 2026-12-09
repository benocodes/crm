import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { clerkUser, mintClerkToken } from '@vibase/api/test/clerk'
import { bootstrapD1, clerkKit, composeD1Worker, openWorkerD1, type ClerkKit, type WorkerD1 } from '../../test/kit.js'
import { LEFT_TO_YOU, OUT_OF_REACH } from '../../../../api/src/erasures/descriptions.js'
import { createApi } from '../session/api.js'
import { buildPastRows, buildPreviewView, LEFT_TO_YOU_TEXT, OUT_OF_REACH_TEXT, requestBody } from './view-model.js'

// [[CORE880]] group 2 ([[CORE875]] D26) and [[CORE921]] group 4: the page's API client and view model over the REAL composed Worker on D1, as the owner and
// as a member. The preview is counts; the request carries no selection.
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
  const dealId = (await post('/api/v1/deals', { name: 'Kept deal', stage_id: stage })).id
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
    const view = buildPreviewView(preview)
    expect(view.name).toBe('Penelope Vanish')
    expect(view.addresses).toEqual(['penelope@elsewhere.test'])
    expect(view.confirmValues).toEqual(['penelope@elsewhere.test'])
    // Non-zero types only, the person's contact and address first; the note linked only to them goes, the deal stays.
    expect(view.erased).toEqual(['Contacts: 1', 'Addresses: 1', 'Notes: 1'])
    expect(view.kept).toEqual(['Deals: 1'])
    expect(view.cleared).toBe('Taken out of what is kept: 2 links')
    expect(view.blockers).toEqual([])
    expect(view.queued).toBeNull()

    const wrong = await api.createErasure(requestBody(preview, 'someone@elsewhere.test'))
    expect([wrong.status, wrong.code]).toEqual([400, 'confirmation_mismatch'])
    // The preview's counts compared by the server, and a refusal that carries the new preview.
    const body = requestBody(preview, 'penelope@elsewhere.test')
    const stale = await api.createErasure({
      ...body,
      expected_counts: { ...body.expected_counts, cleared: { ...body.expected_counts.cleared, links: 99 } },
    })
    expect([stale.status, stale.code]).toEqual([409, 'preview_changed'])
    expect(stale.preview!.counts).toEqual(preview.counts)
    // A selection is no longer taken.
    const selected = await api.createErasure({ ...body, keep: [{ type: 'notes', id: noteId }] } as never)
    expect([selected.status, selected.code]).toEqual([400, 'validation_error'])

    const created = await api.createErasure(requestBody(preview, 'PENELOPE@ELSEWHERE.TEST'))
    expect(created.status).toBe(202)
    const got = await api.erasure(created.body!.id)
    // [[CORE932]]: a read carries `failure` (null while nothing failed); the 202 answer does not
    expect(got.body).toEqual({ ...created.body, failure: null })
    const listed = await api.erasures()
    expect(listed.status).toBe(200)
    const me = (await api.me()).body!
    expect(buildPastRows(listed.body!, me.user!.id, (iso) => iso.slice(0, 10))).toEqual([
      {
        id: created.body!.id,
        date: created.body!.created_at.slice(0, 10),
        status: 'Queued',
        by: 'You',
        retrying: false,
      },
    ])
  })

  it('a failing record reads its failure through the real Worker into the page’s rows; a done one reads none ([[CORE932]] D12)', async () => {
    const api = callerApi('owner')
    const preview = (await api.erasurePreview(contactId)).body!
    const created = (await api.createErasure(requestBody(preview, 'penelope@elsewhere.test'))).body!
    // The machinery columns as the job's failure writes them (the writer itself is proven in the api package).
    await w.d1
      .prepare(
        "update erasures set failures = 2, last_error_code = 'object_store', last_error_at = ?, retry_at = ? where id = ?",
      )
      .bind('2026-12-05T10:00:00.000Z', '2026-12-05T10:02:00.000Z', created.id)
      .run()
    const failing = (await api.erasure(created.id)).body!
    expect(failing.failure).toEqual({
      code: 'object_store',
      at: '2026-12-05T10:00:00.000Z',
      attempts: 2,
      retry_at: '2026-12-05T10:02:00.000Z',
    })
    const me = (await api.me()).body!
    const rowsOf = async () => buildPastRows((await api.erasures()).body!, me.user!.id, (iso) => iso.slice(0, 10))
    expect((await rowsOf())[0]).toMatchObject({ status: 'Queued', retrying: true })
    await w.d1
      .prepare("update erasures set status = 'done', finished_at = ? where id = ?")
      .bind('2026-12-05T10:05:00.000Z', created.id)
      .run()
    expect((await api.erasure(created.id)).body!.failure).toBeNull()
    expect((await rowsOf())[0]).toMatchObject({ status: 'Done', retrying: false })
  })

  it('a member is refused on the preview and the request', async () => {
    const api = callerApi('member')
    for (const r of [
      await api.erasurePreview(contactId),
      await api.createErasure({
        contact_id: contactId,
        confirm: 'x',
        expected_counts: { erase: {}, keep: {}, cleared: {} },
      }),
    ])
      expect([r.status, r.code]).toEqual([403, 'owner_required'])
  })

  it('the page’s copies of D25 and D30 equal the API’s own text', () => {
    expect(OUT_OF_REACH_TEXT).toBe(OUT_OF_REACH)
    expect(LEFT_TO_YOU_TEXT).toBe(LEFT_TO_YOU)
  })
})
