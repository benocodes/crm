import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { StorageDatabase as Database } from '@vibase/storage'
import { createApp } from '../rest/app.js'
import { openD1Engine, type Engine } from '../test/engines.js'
import { SEED_AT } from '../test/insert.js'
import { fakeUserAuthenticator, mintTestUserToken } from '../test/user-auth.js'

// [[CHN424]]: a form's allowed origins (D8; its tags, D9, went with CORE806) on forms.create/update/get/list and in form.* events (D11, D13 list parts).
// Fixtures are direct inserts (seeded forms); the writes under test go through the REST surface.
let e: Engine
let app: ReturnType<typeof createApp>
beforeAll(async () => {
  e = await openD1Engine()
})
afterAll(async () => {
  await e.close()
})
beforeEach(async () => {
  await e.reset()
  app = createApp({ storage: () => e.binding, userAuthenticator: fakeUserAuthenticator() })
})

const call = async (method: string, path: string, body?: unknown) => {
  const token = mintTestUserToken({
    userId: e.userId,
    organizationId: e.organizationId,
    scopes: ['forms:read', 'forms:write', 'events:read', 'schema:read'],
    kind: 'user',
  })
  const res = await app.request(`https://vibase.test${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  return { status: res.status, body: text ? (JSON.parse(text) as any) : null }
}
const PATH = '/meta/v1/forms'
const create = (body: unknown) => call('POST', PATH, body)
const patch = (id: string, body: unknown) => call('PATCH', `${PATH}/${id}`, body)
const get = (id: string) => call('GET', `${PATH}/${id}`)
const del = (id: string) => call('DELETE', `${PATH}/${id}`)
const refusal = (r: { status: number; body: any }) => [r.status, r.body?.error?.code]
const formEvents = async () => (await e.events()).filter((x: any) => String(x.type).startsWith('form.'))
const UNKNOWN = '0190b2c4-0000-7000-8000-00000000dead'
const state = async () => ({
  forms: await e.rows('forms'),
  origins: await e.rows('form_allowed_origins'),
  events: (await e.events()).length,
  agents: (await e.rows('agents')).length,
})
const originRows = async (id: string) =>
  (await e.rows('form_allowed_origins')).filter((r) => r.form_id === id).map((r) => r.origin as string)

describe('1. origin normalisation (matrix, through forms.create)', () => {
  const accepted: [string, string][] = [
    ['HTTPS://Example.COM/', 'https://example.com'],
    ['https://example.com:443', 'https://example.com'],
    ['https://example.com:8443', 'https://example.com:8443'],
    ['https://example.com', 'https://example.com'],
    ['http://localhost:8787', 'http://localhost:8787'],
    ['http://127.0.0.1', 'http://127.0.0.1'],
    ['http://[::1]:3000', 'http://[::1]:3000'],
    ['https://bücher.example', 'https://xn--bcher-kva.example'],
  ]
  for (const [input, stored] of accepted)
    it(`accepts ${input} and stores ${stored}`, async () => {
      const r = await create({ name: 'F', allowed_origins: [input] })
      expect(r.status, JSON.stringify(r.body)).toBe(201)
      expect(r.body.allowed_origins).toEqual([stored])
      expect(await originRows(r.body.id)).toEqual([stored])
    })

  const refused: [string, string][] = [
    ['http scheme on a public host', 'http://example.com'],
    ['a bare host', 'example.com'],
    ['another scheme', 'ftp://example.com'],
    ['userinfo', 'https://user@example.com'],
    ['a path', 'https://example.com/path'],
    ['a bare query marker', 'https://example.com?'],
    ['a fragment', 'https://example.com#x'],
    ['a wildcard host', 'https://*.example.com'],
    ['the string null', 'null'],
    [
      'a stored origin of 254 characters',
      `https://${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(55)}.com`,
    ],
  ]
  for (const [label, input] of refused)
    it(`refuses ${label}, naming allowed_origins[1], and writes nothing`, async () => {
      const before = await state()
      const r = await create({ name: 'F', allowed_origins: ['https://ok.example', input] })
      expect(refusal(r)).toEqual([400, 'validation_error'])
      expect(r.body.error.message).toContain('allowed_origins[1]')
      expect(await state()).toEqual(before)
    })

  it('the 254-character case is really 254 characters, and a 253-character one is accepted', async () => {
    const host = (len: number) => {
      const tail = '.com'
      const labels = [63, 63, 63]
      const used = labels.reduce((a, b) => a + b + 1, 0) + tail.length
      return `${labels.map((l) => 'a'.repeat(l)).join('.')}.${'d'.repeat(len - used)}${tail}`
    }
    expect(`https://${host(246)}`.length).toBe(254)
    const ok = await create({ name: 'F', allowed_origins: [`https://${host(245)}`] })
    expect(ok.status, JSON.stringify(ok.body)).toBe(201)
  })

  it('a non-string entry is a validation_error', async () => {
    expect(refusal(await create({ name: 'F', allowed_origins: [null] }))).toEqual([400, 'validation_error'])
    expect(refusal(await create({ name: 'F', allowed_origins: 'https://a.example' }))).toEqual([
      400,
      'validation_error',
    ])
  })
})

describe('2. origins written and replaced', () => {
  it('create stores the rows and the record is sorted', async () => {
    const r = await create({ name: 'F', allowed_origins: ['https://b.example', 'https://a.example'] })
    expect(r.status).toBe(201)
    expect(r.body.allowed_origins).toEqual(['https://a.example', 'https://b.example'])
    expect((await get(r.body.id)).body).toEqual(r.body)
    expect((await call('GET', PATH)).body.data).toEqual([r.body])
  })

  it('create without lists defaults both to []; [] is accepted', async () => {
    const a = await create({ name: 'A' })
    expect(a.body).toMatchObject({ allowed_origins: [] })
    const b = await create({ name: 'B', allowed_origins: [] })
    expect(b.status).toBe(201)
    expect(await e.rows('form_allowed_origins')).toEqual([])
  })

  it('two entries equal after normalising are refused naming index 1, nothing written', async () => {
    const before = await state()
    const r = await create({ name: 'F', allowed_origins: ['https://A.com', 'https://a.com/'] })
    expect(refusal(r)).toEqual([400, 'validation_error'])
    expect(r.body.error.message).toContain('allowed_origins[1]')
    expect(await state()).toEqual(before)
  })

  it('21 entries are refused, 20 accepted', async () => {
    const many = (k: number) => Array.from({ length: k }, (_, i) => `https://s${i}.example`)
    const before = await state()
    expect(refusal(await create({ name: 'F', allowed_origins: many(21) }))).toEqual([400, 'validation_error'])
    expect(await state()).toEqual(before)
    const ok = await create({ name: 'G', allowed_origins: many(20) })
    expect(ok.status).toBe(201)
    expect(ok.body.allowed_origins).toHaveLength(20)
  })

  it('update replaces the set, [] clears it, an absent key leaves the rows', async () => {
    const a = await create({ name: 'A', allowed_origins: ['https://one.example', 'https://two.example'] })
    const other = await create({ name: 'Other', allowed_origins: ['https://other.example'] })
    const u = await patch(a.body.id, { allowed_origins: ['https://three.example'] })
    expect(u.status).toBe(200)
    expect(u.body.allowed_origins).toEqual(['https://three.example'])
    expect(await originRows(a.body.id)).toEqual(['https://three.example'])
    expect(await originRows(other.body.id)).toEqual(['https://other.example'])
    const keep = await patch(a.body.id, { name: 'A2' })
    expect(keep.body.allowed_origins).toEqual(['https://three.example'])
    expect(await originRows(a.body.id)).toEqual(['https://three.example'])
    const cleared = await patch(a.body.id, { allowed_origins: [] })
    expect(cleared.body.allowed_origins).toEqual([])
    expect(await originRows(a.body.id)).toEqual([])
    expect(await originRows(other.body.id)).toEqual(['https://other.example'])
  })

  it('update with the same list is accepted and rewrites it', async () => {
    const a = await create({ name: 'A', allowed_origins: ['https://one.example'] })
    const u = await patch(a.body.id, { allowed_origins: ['https://one.example'] })
    expect(u.status).toBe(200)
    expect(await originRows(a.body.id)).toEqual(['https://one.example'])
  })
})

describe('3. forms take and return no tags (CORE806 D13, 806.4)', () => {
  // The forms input schemas are strict, so `tag_ids` is an unknown field like any other: 400 validation_error, nothing written.
  it('premise: the forms input schemas are strict, so any unknown field is a 400 validation_error', async () => {
    const a = await create({ name: 'Premise' })
    expect(refusal(await create({ name: 'F', not_a_field: [] }))).toEqual([400, 'validation_error'])
    expect(refusal(await patch(a.body.id, { not_a_field: [] }))).toEqual([400, 'validation_error'])
  })

  it('forms.create with tag_ids (empty or not) is 400 validation_error and writes nothing', async () => {
    const base = await state()
    for (const tag_ids of [[], [UNKNOWN]])
      expect(refusal(await create({ name: 'F', tag_ids }))).toEqual([400, 'validation_error'])
    expect(await state()).toEqual(base)
  })

  it('forms.update with tag_ids (empty or not) is 400 validation_error and writes nothing', async () => {
    const a = await create({ name: 'A' })
    const base = await state()
    for (const tag_ids of [[], [UNKNOWN]])
      expect(refusal(await patch(a.body.id, { tag_ids }))).toEqual([400, 'validation_error'])
    expect(await state()).toEqual(base)
  })

  it('the record and the form.* events carry no tag_ids key', async () => {
    const a = await create({ name: 'A', allowed_origins: ['https://a.example'] })
    expect(Object.keys(a.body)).not.toContain('tag_ids')
    const u = await patch(a.body.id, { enabled: false })
    expect(Object.keys(u.body)).not.toContain('tag_ids')
    expect(Object.keys((await get(a.body.id)).body)).not.toContain('tag_ids')
    await del(a.body.id)
    for (const ev of await formEvents()) {
      for (const side of [ev.before, ev.after]) if (side) expect(Object.keys(side)).not.toContain('tag_ids')
    }
  })

  it('schema.get lists no form_tags and its forms entries name no tag; the forms operations name no tag and no invalid_reference', async () => {
    const schema = await call('GET', '/meta/v1/schema')
    expect(schema.status).toBe(200)
    expect(schema.body.tables.map((t: any) => t.name)).not.toContain('form_tags')
    const formTables = schema.body.tables.filter((t: any) => String(t.name).startsWith('form'))
    expect(formTables.length).toBeGreaterThan(0)
    // the `taggable` flag (CORE915) is a table-level capability key, not a record tag: false on forms
    expect(JSON.stringify(formTables, (k, v) => (k === 'taggable' ? undefined : v))).not.toMatch(/tag/i)
    const doc = (await (await app.request('https://vibase.test/meta/v1/openapi.json')).json()) as any
    const formPaths = Object.entries(doc.paths).filter(([p]) => p.startsWith('/meta/v1/forms'))
    expect(formPaths.length).toBeGreaterThan(0)
    // the OpenAPI `tags` key groups operations by resource: it is not a record tag
    const text = JSON.stringify(formPaths, (k, v) => (k === 'tags' ? undefined : v))
    expect(text).not.toMatch(/tag|invalid_reference/i)
  })

  it('type-level: the portable Database type has no form_tags key (CORE806 D12)', () => {
    // @ts-expect-error form_tags is not a table of the portable Database type
    const key: keyof Database = 'form_tags'
    expect(key).toBe('form_tags')
  })

  it('there is no form_tags table or index', async () => {
    const found = await e
      .d1!.prepare("SELECT name FROM sqlite_master WHERE name LIKE '%form\\_tags%' ESCAPE '\\'")
      .all()
    expect(found.results).toEqual([])
  })
})

describe('4. atomicity and drift', () => {
  it('a refused create or update (each P2 refusal) leaves child rows and the log unchanged', async () => {
    const a = await create({ name: 'A', allowed_origins: ['https://a.example'] })
    const before = await state()
    const bads: unknown[] = [
      { allowed_origins: ['bad'] },
      { allowed_origins: ['https://x.example', 'https://x.example'] },
      { name: 'A', allowed_origins: ['https://new.example'], phone_field: 'email' },
    ]
    for (const b of bads) {
      expect(await patch(a.body.id, b), JSON.stringify(b)).toMatchObject({ status: 400 })
      expect(await create({ name: 'B', ...(b as object) })).toMatchObject({ status: 400 })
    }
    expect(await state()).toEqual(before)
  })

  it('a name conflict seeded past the plan check leaves the child rows and the log unchanged (create)', async () => {
    const before = await state()
    e.betweenPlanAndCommit(async () => {
      await e.insert('principals', { id: '0190b2c4-0000-7000-8000-0000000f9001', kind: 'agent', created_at: SEED_AT })
      await e.insert('agents', {
        id: '0190b2c4-0000-7000-8000-0000000f9001',
        name: 'Raced',
        scopes: [],
        disabled_at: null,
      })
      await e.insert('forms', {
        id: '0190b2c4-0000-7000-8000-0000000f9001',
        name: 'Raced',
        public_id: `frm_${'a'.repeat(26)}`,
        enabled: true,
        email_field: 'email',
        phone_field: null,
        name_field: null,
        consent_text: null,
      })
    })
    const r = await create({ name: 'Raced', allowed_origins: ['https://a.example'] })
    expect(refusal(r)).toEqual([409, 'conflict'])
    const after = await state()
    expect(after.origins).toEqual(before.origins)
    expect(after.events).toBe(before.events)
  })

  it('an update whose form stamp drifts between plan and commit applies no child-row change and no event', async () => {
    const a = await create({ name: 'A', allowed_origins: ['https://old.example'] })
    const before = await state()
    e.betweenPlanAndCommit(async () => {
      await e.update('forms', a.body.id, { updated_at: '2026-10-22T09:00:00.000Z' })
    })
    const r = await patch(a.body.id, { allowed_origins: ['https://new.example'] })
    expect(refusal(r)).toEqual([409, 'conflict'])
    expect(await originRows(a.body.id)).toEqual(['https://old.example'])
    expect((await e.events()).length).toBe(before.events)
  })

  it('soft delete keeps the origins table, and form.deleted carries the list', async () => {
    const a = await create({ name: 'A', allowed_origins: ['https://a.example'] })
    expect((await del(a.body.id)).status).toBe(204)
    expect(await originRows(a.body.id)).toEqual(['https://a.example'])
    const gone = (await formEvents()).find((x: any) => x.type === 'form.deleted')!
    expect(gone.before).toMatchObject({ allowed_origins: ['https://a.example'] })
  })
})

describe('5. events', () => {
  it('form.created, form.updated and form.deleted before/after equal forms.get, lists included; an update with the same lists still emits form.updated', async () => {
    const a = await create({ name: 'A', allowed_origins: ['https://a.example'] })
    const created = (await formEvents()).find((x: any) => x.type === 'form.created')!
    expect(created.after).toEqual(a.body)
    const u1 = await patch(a.body.id, { allowed_origins: ['https://b.example', 'https://a.example'] })
    const u2 = await patch(a.body.id, { allowed_origins: ['https://b.example', 'https://a.example'] })
    const updates = (await formEvents()).filter((x: any) => x.type === 'form.updated')
    expect(updates).toHaveLength(2)
    expect(updates[0]!.before).toEqual(a.body)
    expect(updates[0]!.after).toEqual(u1.body)
    expect(updates[1]!.before).toEqual(u1.body)
    expect(updates[1]!.after).toEqual(u2.body)
    expect(u1.body.allowed_origins).toEqual(['https://a.example', 'https://b.example'])
    await del(a.body.id)
    const gone = (await formEvents()).find((x: any) => x.type === 'form.deleted')!
    expect(gone.before).toEqual(u2.body)
  })

  it('a list-only update still renames nothing on the agent and emits no agent.updated', async () => {
    const a = await create({ name: 'A' })
    const mark = (await e.events()).length
    await patch(a.body.id, { allowed_origins: ['https://a.example'] })
    expect((await e.events()).slice(mark).map((x: any) => x.type)).toEqual(['form.updated'])
  })
})
