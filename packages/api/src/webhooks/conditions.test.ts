import { describe, expect, it } from 'vitest'
import type { FeedEvent } from '../events/feed.js'
import { createVibaseRegistry } from '../operations.js'
import { conditionMatcher } from './conditions.js'
import type { WebhookConditions } from './port.js'

// [[API1032]] group 5 (D3): what `where` and `becomes` mean for one event, on the image the agent may read. Pure: a registry and an event, no database.
const registry = createVibaseRegistry()
const WON = '0190b2c4-0000-7000-8000-0000000000a1'
const OPEN = '0190b2c4-0000-7000-8000-0000000000a2'
const deal = (stage: string, amount: number | null = 100) => ({ id: 'x', stage_id: stage, amount_minor: amount })

const event = (type: string, before: unknown, after: unknown): FeedEvent => ({
  id: 'e',
  created_at: '2026-12-01T00:00:00.000Z',
  type,
  resource_type: type.slice(0, type.indexOf('.')),
  resource_id: 'r',
  actor_id: 'a',
  before,
  after,
})
const matches = (conditions: WebhookConditions, ev: FeedEvent) => conditionMatcher(registry, conditions)(ev)
const WON_STAGE = { stage_id: `in.(${WON})` }

describe('where (D3)', () => {
  const where = { where: WON_STAGE }
  it('reads after on an updated event', () => {
    expect(matches(where, event('deal.updated', deal(OPEN), deal(WON)))).toBe(true)
    expect(matches(where, event('deal.updated', deal(WON), deal(OPEN)))).toBe(false)
    expect(matches(where, event('deal.updated', deal(WON), deal(WON)))).toBe(true)
  })
  it('reads before on a deleted event, whose after is null', () => {
    expect(matches(where, event('deal.deleted', deal(WON), null))).toBe(true)
    expect(matches(where, event('deal.deleted', deal(OPEN), null))).toBe(false)
  })
  it('reads after on a created event', () => {
    expect(matches(where, event('deal.created', null, deal(WON)))).toBe(true)
    expect(matches(where, event('deal.created', null, deal(OPEN)))).toBe(false)
  })
  it('matches nothing when the event holds no image', () => {
    expect(matches(where, event('deal.updated', null, null))).toBe(false)
  })
  it('every condition of the set and every condition of a field must hold', () => {
    const both = { where: { ...WON_STAGE, amount_minor: ['gte.100', 'lt.200'] } }
    expect(matches(both, event('deal.updated', null, deal(WON, 150)))).toBe(true)
    expect(matches(both, event('deal.updated', null, deal(WON, 200)))).toBe(false)
    expect(matches(both, event('deal.updated', null, deal(OPEN, 150)))).toBe(false)
  })
})

describe('becomes (D3)', () => {
  const becomes = { becomes: WON_STAGE }
  it('fires on a created event whose after matches (a create counts as becoming)', () => {
    expect(matches(becomes, event('deal.created', null, deal(WON)))).toBe(true)
    expect(matches(becomes, event('deal.created', null, deal(OPEN)))).toBe(false)
  })
  it('fires when before did not match and after does', () => {
    expect(matches(becomes, event('deal.stage_changed', deal(OPEN), deal(WON)))).toBe(true)
  })
  it('does not fire when both match, when after does not match, or when neither does', () => {
    expect(matches(becomes, event('deal.updated', deal(WON), deal(WON, 500)))).toBe(false)
    expect(matches(becomes, event('deal.stage_changed', deal(WON), deal(OPEN)))).toBe(false)
    expect(matches(becomes, event('deal.stage_changed', deal(OPEN), deal(OPEN)))).toBe(false)
  })
  it('does not fire on an event with an after, no before and a type that is not created (an erasure update)', () => {
    expect(matches(becomes, event('deal.updated', null, deal(WON)))).toBe(false)
  })
  it('fires when before holds a null where the condition needs a value (a null never matches)', () => {
    const amount = { becomes: { amount_minor: 'gte.100' } }
    expect(matches(amount, event('deal.updated', deal(OPEN, null), deal(OPEN, 150)))).toBe(true)
    expect(matches(amount, event('deal.updated', deal(OPEN, 150), deal(OPEN, 160)))).toBe(false)
  })
})

describe('both keys given (D3)', () => {
  const both = { becomes: WON_STAGE, where: { amount_minor: 'gte.1000' } }
  it('are ANDed: becomes says which change fires, where narrows which records', () => {
    expect(matches(both, event('deal.stage_changed', deal(OPEN, 5000), deal(WON, 5000)))).toBe(true)
    expect(matches(both, event('deal.stage_changed', deal(OPEN, 50), deal(WON, 50)))).toBe(false)
    expect(matches(both, event('deal.stage_changed', deal(WON, 5000), deal(WON, 5000)))).toBe(false)
  })
})

describe('fails closed', () => {
  it('a field absent from the image matches nothing, even under not. and is.null', () => {
    const absent = { id: 'x', stage_id: WON }
    for (const raw of ['gte.1', 'not.gte.1', 'is.null', 'not.is.null'])
      expect(matches({ where: { amount_minor: raw } }, event('deal.updated', null, absent)), raw).toBe(false)
  })
  it('stored conditions that no longer parse or name no filter of the resource match nothing and never throw', () => {
    expect(matches({ where: { nope: 'x' } }, event('deal.updated', null, deal(WON)))).toBe(false)
    expect(matches({ where: { amount_minor: 'gt.abc' } }, event('deal.updated', null, deal(WON)))).toBe(false)
    expect(matches({ where: WON_STAGE }, event('nothing.updated', null, deal(WON)))).toBe(false)
  })
})
