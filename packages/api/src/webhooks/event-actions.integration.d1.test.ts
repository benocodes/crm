import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { workspaceDefinitions } from '../test/event-catalog-kit.js'
import { URL_OK, openWebhookKit, type WebhookKit } from '../test/webhook-kit.js'

// [[DX990]] D5: a subscription refuses an action the catalog lacks, on create and on update; stored subscriptions are not rewritten.
let k: WebhookKit
beforeAll(async () => {
  k = await openWebhookKit({ definitions: workspaceDefinitions() })
})
afterAll(() => k.close())
beforeEach(() => k.reset())

const BASE = '/meta/v1/webhooks'
const SCOPES = ['deals:read', 'contacts:read', 'projects__c:read', 'tasks:read']
const post = (agent: string, types: string[]) =>
  k.owner('POST', BASE, { url: URL_OK, agent_id: agent, event_types: types })
const answer = (r: { status: number; body: any }) => [r.status, r.body?.error?.code]
const storedTypes = async (id: string) =>
  JSON.parse(
    (await k.all<{ event_types: string }>('select event_types from webhook_subscriptions where id = ?', id))[0]!
      .event_types,
  )

describe('an action no writer emits', () => {
  it('is refused on create, naming the type, and nothing is written', async () => {
    const a = await k.seedAgent(SCOPES)
    const r = await post(a, ['deal.stage_change'])
    expect(answer(r)).toEqual([400, 'unknown_event_type'])
    expect(r.body.error.message).toContain('deal.stage_change')
    expect(answer(await post(a, ['task.created', 'contact.stage_changed']))).toEqual([400, 'unknown_event_type'])
    expect(await k.all('select id from webhook_subscriptions')).toEqual([])
  })

  it('is refused on update, naming the type, and the subscription keeps its types', async () => {
    const made = await k.create(await k.seedAgent(SCOPES))
    const r = await k.owner('PATCH', `${BASE}/${made.id}`, { event_types: ['task.created', 'deal.stage_change'] })
    expect(answer(r)).toEqual([400, 'unknown_event_type'])
    expect(r.body.error.message).toContain('deal.stage_change')
    expect(await storedTypes(made.id)).toEqual(['task.created'])
  })
})

describe('what stays accepted and what stays refused', () => {
  it("the catalogued actions are accepted, a custom object's included", async () => {
    const a = await k.seedAgent(SCOPES)
    const types = ['deal.stage_changed', 'contact.merged', 'projects__c.created']
    const r = await post(a, types)
    expect(r.status, r.text).toBe(201)
    expect(r.body.event_types).toEqual(types)
  })

  it('an unknown resource is refused as before', async () => {
    const r = await post(await k.seedAgent(SCOPES), ['bogus.created'])
    expect(answer(r)).toEqual([400, 'unknown_event_type'])
    expect(r.body.error.message).toBe('unknown event type bogus.created: no resource type bogus')
  })

  it('an invisible type still answers event_type_not_readable, whatever its action', async () => {
    const a = await k.seedAgent(SCOPES)
    for (const type of ['action_request.created', 'action_request.nonsense', 'action_execution.completed'])
      expect(answer(await post(a, [type])), type).toEqual([400, 'event_type_not_readable'])
  })

  it('a stored subscription naming an uncatalogued type is patched on url or status, its event_types untouched', async () => {
    const made = await k.create(await k.seedAgent(SCOPES))
    await k.control
      .prepare('update webhook_subscriptions set event_types = ? where id = ?')
      .bind(JSON.stringify(['deal.stage_change']), made.id)
      .run()
    for (const patch of [{ url: 'https://example.com/other' }, { status: 'paused' }]) {
      const r = await k.owner('PATCH', `${BASE}/${made.id}`, patch)
      expect(r.status, r.text).toBe(200)
      expect(r.body.event_types).toEqual(['deal.stage_change'])
    }
    expect(await storedTypes(made.id)).toEqual(['deal.stage_change'])
  })
})
