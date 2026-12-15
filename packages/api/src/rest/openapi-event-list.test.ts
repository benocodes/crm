import { describe, expect, it } from 'vitest'
import { createVibaseRegistry } from '../operations.js'
import { openApiPath } from '../surfaces.js'
import { coldStorage } from '../test/storage.js'
import { createApp } from './app.js'

// [[DX1035]] D10: every `webhooks` entry of the api document names its resource's list operation in `x-vibase-list`, absent when the resource has none.
const registry = createVibaseRegistry()
const app = createApp({ storage: coldStorage() })

describe('x-vibase-list on the webhooks entries (DX1035 D10)', () => {
  it('names the list operation of each event type resource, and the irregular plural is the registry name', async () => {
    const res = await app.request(openApiPath('api'))
    expect(res.status).toBe(200)
    const webhooks = ((await res.json()) as any).webhooks as Record<string, { post: Record<string, unknown> }>
    const operations = new Set(registry.operations().map((o) => o.name))
    const byEvent = new Map(registry.resources().map((d) => [d.eventName, `${d.name}.list`]))
    let linked = 0
    let unlinked = 0
    for (const [type, item] of Object.entries(webhooks)) {
      const resource = type.split('.')[0]!
      const list = byEvent.get(resource)
      const expected = list !== undefined && operations.has(list) ? list : undefined
      expect(item.post['x-vibase-list'], type).toBe(expected)
      if (expected) linked++
      else unlinked++
    }
    expect(webhooks['deal.stage_changed']!.post['x-vibase-list']).toBe('deals.list')
    expect(webhooks['company.updated']!.post['x-vibase-list']).toBe('companies.list')
    expect(linked).toBeGreaterThan(20)
    expect(unlinked).toBeGreaterThan(0)
  })
})
