import { createVibaseRegistry } from '@vibase/api'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { IDS, interactionEvent, setup } from './kit.js'
import { workspaceOperations } from '../workspace/generated/operations.js'
import deal from '../src/deal-stage.js'
import { FollowUpStrategicDeal } from '../src/deal-stage.js'
import reply, { ReplyToInbound } from '../src/reply-to-inbound.js'
import { eventRecord } from './kit.js'

afterEach(() => vi.unstubAllGlobals())

// DX997 group 2: an automation's declared `scopes` are exactly what its run needs, read from the real operation registry, not from a list typed twice.
const registry = createVibaseRegistry().operations() as unknown as Array<{
  name: string
  scope?: { resource: string; action: string }
}>
const scopeOf = (name: string) => {
  const op = registry.find((o) => o.name === name)
  if (!op?.scope) throw new Error(`${name} has no scope in the registry`)
  return op.scope
}

/** The operation a recorded request is: the SDK's own table maps method and path back to its id. */
const operationOf = (method: string, path: string): string => {
  const pathname = path.split('?')[0]!
  const hit = Object.entries(workspaceOperations as Record<string, { http: string; path: string }>).find(
    ([, e]) => e.http === method && new RegExp(`^${e.path.replace(/\{[^}]+\}/g, '[^/]+')}$`).test(pathname),
  )
  if (!hit) throw new Error(`no operation for ${method} ${path}`)
  return hit[0]
}

/** What the run needed: a read needs `<resource>:read`; a proposal needs `<resource>:request_approval` of the operation it proposes. */
export function neededScopes(requests: Array<{ method: string; path: string; body?: unknown }>): string[] {
  const out = new Set<string>()
  for (const r of requests) {
    const name = operationOf(r.method, r.path)
    if (name === 'action_requests.create') {
      const s = scopeOf((r.body as { operation: string }).operation)
      out.add(`${s.resource}:request_approval`)
    } else {
      const s = scopeOf(name)
      out.add(`${s.resource}:${s.action}`)
    }
  }
  return [...out].sort()
}

describe('declared scopes are what the calls need (D11, D12)', () => {
  it('the reply automation: its scopes equal the scopes of every operation its run called', async () => {
    const { vibase, run } = setup(ReplyToInbound, interactionEvent())
    await run()
    expect(vibase.requests.length).toBeGreaterThan(4)
    expect([...reply.scopes].sort()).toEqual(neededScopes(vibase.requests))
  })
  it('the deal-stage automation: the same, for its one proposal', async () => {
    const event = eventRecord({
      type: 'deal.stage_changed',
      resource_type: 'deal',
      before: { id: IDS.interaction, name: 'Acme renewal', stage_id: 's1' },
      after: {
        id: IDS.interaction,
        name: 'Acme renewal',
        stage_id: 's2',
        renewal_tier__c: 'strategic',
        account_owner__c: null,
      },
    })
    const { vibase, run } = setup(FollowUpStrategicDeal, event)
    await run()
    expect(vibase.requests).toHaveLength(1)
    expect([...deal.scopes].sort()).toEqual(neededScopes(vibase.requests))
  })
  it('the reply run needs every scope it declares (no declared scope is dropped from the needed set)', async () => {
    const { vibase, run } = setup(ReplyToInbound, interactionEvent())
    await run()
    const needed = neededScopes(vibase.requests)
    for (const scope of reply.scopes) expect(needed).toContain(scope)
  })
})
