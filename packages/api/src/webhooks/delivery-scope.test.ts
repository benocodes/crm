// [[DX995]] 995.19, [[DX992]] D15: the scope that lets a subscription be delivered to is one fact: the dispatch filter and the send-time check read it, and so does `vibase-server automations deploy`.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { agentScopeSet } from './crm-reads.js'
import { createVibaseRegistry } from '../operations.js'
import { WEBHOOK_DELIVERY_SCOPE, WEBHOOK_DELIVERY_SCOPE_STRING } from './config.js'

const registry = createVibaseRegistry()

describe('the webhook delivery scope', () => {
  it('is events:read in both forms', () => {
    expect(WEBHOOK_DELIVERY_SCOPE_STRING).toBe('events:read')
    expect(WEBHOOK_DELIVERY_SCOPE).toEqual({ resource: 'events', action: 'read' })
  })

  it('an agent holding it passes the dispatch filter, one without it does not', () => {
    expect(agentScopeSet(registry, [WEBHOOK_DELIVERY_SCOPE_STRING, 'tasks:read']).has(WEBHOOK_DELIVERY_SCOPE)).toBe(
      true,
    )
    expect(agentScopeSet(registry, ['tasks:read']).has(WEBHOOK_DELIVERY_SCOPE)).toBe(false)
  })

  it('the dispatch filter and the send-time check use the constant, not a copy of it', () => {
    for (const file of ['dispatch.ts', 'sender.ts']) {
      const text = readFileSync(new URL(`./${file}`, import.meta.url), 'utf8')
      expect(text, file).toContain('.has(WEBHOOK_DELIVERY_SCOPE)')
      expect(text, file).not.toMatch(/resource:\s*'events',\s*action:\s*'read'/)
    }
  })
})
