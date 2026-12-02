import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createVibaseRegistry } from '../operations.js'
import { ALL_DECLARED, openActionKit, type ActionKit, type Actor } from '../test/action-kit.js'

// [[CORE805]] D10, D11: a file on a contact or a company is one `associations` row. The link resources that served it
// (`contact_files`, `company_files`) are gone everywhere, and the cascade and the merge carry the file links through the
// generic association handling ([[CORE62]] D15, [[CORE556]]).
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

const SHA = 'a'.repeat(64)
const file = async (): Promise<string> => {
  const id = randomUUID()
  await k.d1
    .prepare(
      'INSERT INTO files (id, created_by, created_at, name, mime_type, size_bytes, sha256, storage_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    )
    .bind(id, owner.id, '2026-11-06T10:00:00.000Z', 'a.pdf', 'application/pdf', 3, SHA, `k/${id}`)
    .run()
  return id
}
const make = async (path: string, body: Record<string, unknown>): Promise<string> => {
  const r = await k.call(owner, 'POST', path, body)
  expect(r.status, JSON.stringify(r.body)).toBe(201)
  return r.body.id as string
}
const ENDS = {
  contacts: () => make('/api/v1/contacts', { name: 'C' }),
  companies: () => make('/api/v1/companies', { name: 'Co', domain: `d-${randomUUID()}.example.com` }),
} as const
type End = keyof typeof ENDS
const link = (actor: Actor, a: [string, string], b: [string, string]) =>
  k.call(actor, 'POST', '/api/v1/associations', { a_type: a[0], a_id: a[1], b_type: b[0], b_id: b[1] })
const listOf = (actor: Actor, type: string, id: string) =>
  k.call(actor, 'GET', `/api/v1/associations?type=${type}&id=${id}`)

describe.each(['contacts', 'companies'] as End[])('a file on %s is an association', (end) => {
  for (const order of ['record first', 'file first'] as const) {
    it(`creates (${order}, stored canonically), lists from each end and deletes, each with its association event`, async () => {
      const rec = await ENDS[end]()
      const f = await file()
      const agent = await k.actor('agent-writer', 'agent', [
        'associations:read',
        'associations:write',
        'files:read',
        'contacts:read',
        'companies:read',
      ])
      const a: [string, string] = [end, rec]
      const b: [string, string] = ['files', f]
      const res = order === 'record first' ? await link(agent, a, b) : await link(agent, b, a)
      expect(res.status, JSON.stringify(res.body)).toBe(201)
      const stored = await k.rows('associations')
      expect(stored).toHaveLength(1)
      expect(stored[0]).toMatchObject({ a_type: end, a_id: rec, b_type: 'files', b_id: f, deleted_at: null })
      const [created] = await k.events('association.created')
      expect(created!.actor_id).toBe(agent.id)
      for (const [type, id, other] of [
        [end, rec, f],
        ['files', f, rec],
      ] as const) {
        const l = await listOf(agent, type, id)
        expect(l.status).toBe(200)
        expect(l.body.data.map((x: any) => x.neighbour_id)).toEqual([other])
      }
      expect((await k.call(agent, 'DELETE', `/api/v1/associations/${res.body.id}`)).status).toBe(204)
      const [deleted] = await k.events('association.deleted')
      expect(deleted!.actor_id).toBe(agent.id)
      expect((await listOf(agent, end, rec)).body.data).toEqual([])
    })
  }

  it('refuses a file with a deal, a note or a tag (400 validation_error), a missing file, and a caller without files:read (403 naming it)', async () => {
    const rec = await ENDS[end]()
    const f = await file()
    const deal = await (async () => {
      const p = await make('/meta/v1/pipelines', { name: `P ${randomUUID()}` })
      const stage = await make('/meta/v1/pipeline-stages', { pipeline_id: p, name: 'S', kind: 'open', position: 10 })
      return make('/api/v1/deals', { name: 'D', stage_id: stage })
    })()
    const note = await make('/api/v1/notes', { content: 'n' })
    const tag = await make('/api/v1/tags', { name: `t-${randomUUID().slice(0, 8)}` })
    for (const [type, id] of [
      ['deals', deal],
      ['notes', note],
      ['tags', tag],
    ] as const) {
      const r = await link(owner, ['files', f], [type, id])
      expect([r.status, r.body.error.code], type).toEqual([400, 'validation_error'])
    }
    const gone = await link(owner, [end, rec], ['files', randomUUID()])
    expect(gone.status).toBeGreaterThanOrEqual(400)
    expect(gone.status).toBeLessThan(500)
    const noFiles = k.as(
      owner,
      ALL_DECLARED.filter((s) => s !== 'files:read'),
    )
    const denied = await link(noFiles, [end, rec], ['files', f])
    expect([denied.status, denied.body.error.code]).toEqual([403, 'insufficient_scope'])
    expect(denied.body.error.message).toContain('files:read')
    expect(await k.rows('associations')).toEqual([])
  })
})

describe('the link resources are gone ([[CORE805]] D11, 805.3)', () => {
  const GONE = ['contact_files', 'company_files']
  it('the registry names neither resource, operation, event type nor scope', () => {
    const r = createVibaseRegistry()
    const names = [...r.resources().map((d) => d.name), ...r.operations().map((o) => o.name)]
    expect(names.filter((n) => /contact_file|company_file/.test(n))).toEqual([])
    expect(r.declaredScopes().filter((s) => /contact_files|company_files/.test(s))).toEqual([])
    expect(
      JSON.stringify(r.resources().map((d) => [d.eventName, d.table])).match(/(contact|company)_files?/),
    ).toBeNull()
  })

  it('REST answers the old routes as unknown, and the old scopes as any unknown scope is answered', async () => {
    for (const path of ['/api/v1/contact-files', '/api/v1/company-files']) {
      expect((await k.call(owner, 'POST', path, { file_id: randomUUID() })).status, path).toBe(404)
      expect((await k.call(owner, 'GET', path)).status, path).toBe(404)
    }
    expect(ALL_DECLARED.some((s) => GONE.some((g) => s.startsWith(`${g}:`)))).toBe(false)
  })

  it('the catalogue and the schema have neither table, neither their indexes', async () => {
    const found = await k.d1
      .prepare(
        "SELECT name FROM sqlite_master WHERE name LIKE '%contact\\_files%' ESCAPE '\\' OR name LIKE '%company\\_files%' ESCAPE '\\'",
      )
      .all()
    expect(found.results).toEqual([])
    const schema = await k.call(owner, 'GET', '/meta/v1/schema')
    expect(JSON.stringify(schema.body)).not.toMatch(/contact_files|company_files/)
  })
})

describe('cascades and merge carry file links ([[CORE805]] D11)', () => {
  for (const end of ['contacts', 'companies'] as End[]) {
    it(`deleting a ${end} record tombstones its file association (row kept, one association.deleted) and leaves the file`, async () => {
      const rec = await ENDS[end]()
      const f = await file()
      expect((await link(owner, [end, rec], ['files', f])).status).toBe(201)
      const del = await k.call(owner, 'DELETE', `/api/v1/${end}/${rec}`)
      expect(del.status).toBe(204)
      const rows = await k.rows('associations')
      expect(rows).toHaveLength(1)
      expect(rows[0]!.deleted_at).not.toBeNull()
      expect(await k.events('association.deleted')).toHaveLength(1)
      expect(await k.rows('files', 'id = ?', f)).toHaveLength(1)
    })
  }

  it('merging two contacts that link the same file and a different file leaves the survivor both links once (the duplicate tombstoned)', async () => {
    const survivor = await ENDS.contacts()
    const source = await ENDS.contacts()
    const shared = await file()
    const only = await file()
    for (const [c, f] of [
      [survivor, shared],
      [source, shared],
      [source, only],
    ] as const)
      expect((await link(owner, ['contacts', c], ['files', f])).status).toBe(201)
    const res = await k.call(owner, 'POST', `/api/v1/contacts/${survivor}/merge`, { source_id: source })
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    const live = (await k.rows('associations', 'deleted_at IS NULL')).map((r) => `${r.a_id}:${r.b_id}`).sort()
    expect(live).toEqual([`${survivor}:${shared}`, `${survivor}:${only}`].sort())
    const dead = await k.rows('associations', 'deleted_at IS NOT NULL')
    expect(dead).toHaveLength(1)
    expect(dead[0]).toMatchObject({ a_id: source, b_id: shared })
  })
})
