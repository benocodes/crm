import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { z } from 'zod'
import { applySchemaFile } from '../custom/apply.js'
import { createVibaseRegistry } from '../operations.js'
import type { Registry } from '../registry.js'
import { createApp } from '../rest/app.js'
import { openActionKit, type ActionKit, type Actor } from '../test/action-kit.js'
import type { ErasureKit } from '../test/erasure-kit.js'
import { erase, openEngineKit, world, type World } from '../test/erasure-engine-kit.js'
import { SCHEMA_FILE, workspaceRegistry } from '../test/event-catalog-kit.js'
import { fakeUserAuthenticator, mintTestUserToken } from '../test/user-auth.js'
import { describeEvents } from './catalog.js'

// [[DX990]] D3, D4: the schemas describe what arrives. Events written by the production units on D1, read back through `events.list` (the projection the
// webhook sender uses too), parse against the zod schema each catalog entry is built from: no key the schema lacks, no key of the schema missing.

/** `event` is exactly what its entry says: the envelope parses, and each image has the schema's keys, no more and no fewer (`hidden`: content the caller may not see). */
function describes(registry: Registry, event: any, hidden: string[] = []): void {
  const entry = describeEvents(registry).get(event.type)
  expect(entry, `${event.type} is not in the catalog`).toBeDefined()
  // zod strips what a schema does not name, at every depth: an unknown key makes the parsed value differ.
  expect(entry!.schema.strict().parse(event), event.type).toEqual(event)
  const shape = Object.keys((entry!.image as z.ZodObject).shape)
    .filter((k) => !hidden.includes(k))
    .sort()
  for (const side of ['before', 'after'] as const)
    if (event[side] !== null) expect(Object.keys(event[side]).sort(), `${event.type} ${side}`).toEqual(shape)
}

describe('records, custom objects and the hand-written writers', () => {
  const registry = workspaceRegistry()
  let k: ActionKit
  let owner: Actor
  beforeAll(async () => {
    k = await openActionKit({ registry })
    await k.reset()
    const applied = await applySchemaFile(k.d1, SCHEMA_FILE.objects, SCHEMA_FILE.extend)
    expect(applied.refused).toEqual([])
    owner = k.as(k.owner, registry.declaredScopes())
  })
  afterAll(() => k.close())

  const post = async (path: string, body: unknown) => {
    const r = await k.call(owner, 'POST', path, body)
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300)
    return r.body
  }
  const eventsOf = async (type: string): Promise<any[]> => {
    const r = await k.call(owner, 'GET', `/api/v1/events?type=${type}&limit=200`)
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    expect(r.body.data.length, `no ${type} event`).toBeGreaterThan(0)
    return r.body.data
  }

  it('a generic create and update on a built-in', async () => {
    const company = await post('/api/v1/companies', { name: 'Acme', additional_props: { a: 1 } })
    const patched = await k.call(owner, 'PATCH', `/api/v1/companies/${company.id}`, { name: 'Acme Ltd' })
    expect(patched.status).toBe(200)
    describes(registry, (await eventsOf('company.created'))[0])
    describes(registry, (await eventsOf('company.updated'))[0])
  })

  it("a custom object's create", async () => {
    await post('/api/v1/projects__c', { name: 'Rollout', budget: 5 })
    const [created] = await eventsOf('projects__c.created')
    expect(created.after).toMatchObject({ name: 'Rollout', budget: 5, active: true, stage: 'planned' })
    describes(registry, created)
  })

  it('deals.move_stage: deal.stage_changed with both images and no derived status', async () => {
    const pipeline = await post('/meta/v1/pipelines', { name: 'Sales' })
    const stage = (name: string, position: number) =>
      post('/meta/v1/pipeline-stages', { pipeline_id: pipeline.id, name, kind: 'open', position })
    const first = await stage('New', 10)
    const second = await stage('Next', 20)
    const deal = await post('/api/v1/deals', { name: 'Big', stage_id: first.id, tier__c: 'gold' })
    await post(`/api/v1/deals/${deal.id}/move-stage`, { stage_id: second.id })
    const [moved] = await eventsOf('deal.stage_changed')
    expect(moved.before.stage_id).toBe(first.id)
    expect(moved.after).toMatchObject({ stage_id: second.id, tier__c: 'gold' })
    expect(moved.after).not.toHaveProperty('status')
    describes(registry, moved)
  })

  it("contacts.merge: contact.updated carries the survivor's filled __c fields, and contact.merged its images", async () => {
    const survivor = await post('/api/v1/contacts', { name: 'Ann', seats__c: 1 })
    const source = await post('/api/v1/contacts', { name: 'Anne', tier__c: 'gold' })
    await post(`/api/v1/contacts/${survivor.id}/merge`, { source_id: source.id })
    const updated = (await eventsOf('contact.updated')).find((e) => e.resource_id === survivor.id)
    expect(updated.before).toMatchObject({ tier__c: null, seats__c: 1 })
    expect(updated.after).toMatchObject({ tier__c: 'gold', seats__c: 1 })
    describes(registry, updated)
    const [merged] = await eventsOf('contact.merged')
    expect(merged.after).not.toBeNull()
    describes(registry, merged)
  })
})

describe('captured and erased records', () => {
  const registry = createVibaseRegistry()
  let kit: ErasureKit
  let w: World
  beforeAll(async () => {
    kit = await openEngineKit()
    w = await world(kit)
  })
  afterAll(() => kit.close())

  async function eventsOf(type: string, scopes: string[]): Promise<any[]> {
    const app = createApp({ registry, storage: () => kit.e.binding, userAuthenticator: fakeUserAuthenticator() })
    const token = mintTestUserToken({
      userId: kit.e.userId,
      organizationId: kit.e.organizationId,
      scopes,
      kind: 'user',
    })
    const res = await app.request(`/api/v1/events?type=${type}&limit=200`, {
      headers: { authorization: `Bearer ${token}` },
    })
    const body = (await res.json()) as any
    expect(res.status, JSON.stringify(body)).toBe(200)
    expect(body.data.length, `no ${type} event`).toBeGreaterThan(0)
    return body.data
  }

  it('a message event read below the content scope: the content fields are absent, and the schema allows it', async () => {
    const [full] = await eventsOf('message.created', registry.declaredScopes())
    expect(full.after).toHaveProperty('preview')
    describes(registry, full)
    const [bare] = await eventsOf('message.created', ['events:read', 'messages:read_metadata'])
    expect(bare.after).not.toHaveProperty('preview')
    expect(bare.after).not.toHaveProperty('attachments')
    describes(registry, bare, ['preview', 'attachments'])
  })

  it("an erasure's interaction.updated, with before null", async () => {
    await erase(kit, await w.queue())
    const updated = await eventsOf('interaction.updated', registry.declaredScopes())
    for (const event of updated) {
      expect(event.before).toBeNull()
      describes(registry, event)
    }
  })
})
