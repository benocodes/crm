import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { URL_OK, openWebhookKit, type WebhookKit } from '../test/webhook-kit.js'

// [[API1050]] D2: an `automation:<name>` address is accepted only for the agent whose `automation_name` is `<name>`, on create and on an update that sets `url`; the refusal is `400 invalid_url`
// and its reason names the agent's automation name, or says it has none. Through REST on D1.
let k: WebhookKit
beforeAll(async () => {
  k = await openWebhookKit()
})
afterAll(() => k.close())
beforeEach(() => k.reset())

const BASE = '/meta/v1/webhooks'
const refused = (r: { status: number; body: any }) => [r.status, r.body?.error?.code]
const reason = (r: { body: any }): string => String(r.body?.error?.message ?? '')
const urls = async () => (await k.all('select url from webhook_subscriptions order by id')).map((r) => r.url)
/** An agent with the automation name `name` (null: a person's agent with none). */
const agentNamed = async (name: string | null) => {
  const id = await k.seedAgent(['tasks:read', 'events:read'])
  if (name !== null) await k.crm('update agents set automation_name = ? where id = ?', name, id)
  return id
}

type Holder = 'matching' | 'other' | 'none'
const HOLDERS: Holder[] = ['matching', 'other', 'none']
const holderOf = (h: Holder) => agentNamed(h === 'matching' ? 'deal-stage' : h === 'other' ? 'other-one' : null)

describe('create (D2)', () => {
  for (const h of HOLDERS)
    it(`automation:deal-stage for an agent with ${h === 'none' ? 'no automation name' : `the ${h} name`}`, async () => {
      const agent = await holderOf(h)
      const r = await k.owner('POST', BASE, {
        url: 'automation:deal-stage',
        agent_id: agent,
        event_types: ['task.created'],
      })
      if (h === 'matching') {
        expect(r.status, r.text).toBe(201)
        expect(r.body.url).toBe('automation:deal-stage')
        expect(await urls()).toEqual(['automation:deal-stage'])
        return
      }
      expect(refused(r)).toEqual([400, 'invalid_url'])
      expect(reason(r)).toContain(h === 'other' ? 'other-one' : 'no automation name')
      expect(await urls()).toEqual([])
    })
})

describe('update that sets url (D2)', () => {
  for (const h of HOLDERS)
    it(`automation:deal-stage for an agent with ${h === 'none' ? 'no automation name' : `the ${h} name`}`, async () => {
      const agent = await holderOf(h)
      const made = await k.create(agent, { url: URL_OK })
      const r = await k.owner('PATCH', `${BASE}/${made.id}`, { url: 'automation:deal-stage' })
      if (h === 'matching') {
        expect(r.status, r.text).toBe(200)
        expect(await urls()).toEqual(['automation:deal-stage'])
        return
      }
      expect(refused(r)).toEqual([400, 'invalid_url'])
      expect(reason(r)).toContain(h === 'other' ? 'other-one' : 'no automation name')
      expect(await urls()).toEqual([URL_OK])
    })

  it('an update that leaves url alone on an existing automation: row is not re-checked, even when the name has moved', async () => {
    const agent = await agentNamed('deal-stage')
    const made = await k.create(agent, { url: 'automation:deal-stage' })
    await k.crm('update agents set automation_name = ? where id = ?', 'renamed', agent)
    const r = await k.owner('PATCH', `${BASE}/${made.id}`, { status: 'paused' })
    expect(r.status, r.text).toBe(200)
    expect(r.body.status).toBe('paused')
    expect(await urls()).toEqual(['automation:deal-stage'])
  })
})

describe('an https URL for an automation agent (D2)', () => {
  it('is still accepted on create and on update', async () => {
    const agent = await agentNamed('deal-stage')
    const made = await k.create(agent, { url: URL_OK })
    const r = await k.owner('PATCH', `${BASE}/${made.id}`, { url: 'https://example.com/other' })
    expect(r.status, r.text).toBe(200)
    expect(await urls()).toEqual(['https://example.com/other'])
  })
})
