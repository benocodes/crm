import { describe, expect, it } from 'vitest'
import { defineAutomation } from './index.js'

// DX991 D2, D7 group 1: the declaration's shape and its load-time refusals.
describe('defineAutomation: the declaration (D2, D7)', () => {
  it('returns a frozen object with exactly the D2 keys, kind and version, and the given on and scopes', () => {
    const a = defineAutomation({
      on: ['contact.created', 'deal.created'],
      scopes: ['events:read', 'contacts:read', 'deals:read'],
    })
    expect(Object.isFrozen(a)).toBe(true)
    expect(Object.keys(a).sort()).toEqual(['client', 'fetch', 'kind', 'on', 'scopes', 'version'])
    expect(a.kind).toBe('vibase.automation')
    expect(a.version).toBe(1)
    expect(a.on).toEqual(['contact.created', 'deal.created'])
    expect(a.scopes).toEqual(['events:read', 'contacts:read', 'deals:read'])
    expect(typeof a.fetch).toBe('function')
    expect(typeof a.client).toBe('function')
  })
  it('carries where and becomes only when the file gave conditions (DX1035 D9a)', () => {
    const a = defineAutomation({ on: ['deal.stage_changed'], scopes: ['events:read'], where: { amount_minor: 5 } })
    expect(Object.keys(a).sort()).toEqual(['client', 'fetch', 'kind', 'on', 'scopes', 'version', 'where'])
    expect(a.where).toEqual({ amount_minor: ['eq.5'] })
    const b = defineAutomation({ on: ['deal.stage_changed'], scopes: ['events:read'], becomes: { currency: 'EUR' } })
    expect(Object.keys(b).sort()).toEqual(['becomes', 'client', 'fetch', 'kind', 'on', 'scopes', 'version'])
    expect(b.becomes).toEqual({ currency: ['eq.EUR'] })
    const none = defineAutomation({ on: ['deal.stage_changed'], scopes: ['events:read'], where: {}, becomes: {} })
    expect(Object.keys(none).sort()).toEqual(['client', 'fetch', 'kind', 'on', 'scopes', 'version'])
  })
  it('copies the lists: the declaration does not change when the caller edits the arrays it passed', () => {
    const on = ['contact.created'] as ['contact.created']
    const scopes = ['events:read', 'contacts:read']
    const a = defineAutomation({ on, scopes: scopes as ['events:read', 'contacts:read'] })
    on.push('contact.created')
    scopes.push('deals:write')
    expect(a.on).toEqual(['contact.created'])
    expect(a.scopes).toEqual(['events:read', 'contacts:read'])
    expect(Object.isFrozen(a.on)).toBe(true)
    expect(Object.isFrozen(a.scopes)).toBe(true)
  })
  it.each([
    ['an empty on', { on: [], scopes: ['x'] }, /on/],
    ['a repeated type', { on: ['contact.created', 'contact.created'], scopes: ['x'] }, /on.*contact\.created/],
    ['an on that is not a list', { on: 'contact.created', scopes: ['x'] }, /on/],
    ['a scopes that is not a list', { on: ['contact.created'], scopes: 'contacts:read' }, /scopes/],
    ['a scopes with a non-string', { on: ['contact.created'], scopes: ['contacts:read', 3] }, /scopes/],
    ['a missing scopes', { on: ['contact.created'] }, /scopes/],
  ])('throws at load on %s, naming the field', (_name, config, field) => {
    expect(() => defineAutomation(config as never)).toThrow(field)
    expect(() => defineAutomation(config as never)).toThrow(/defineAutomation/)
  })
})

// DX1035 D9a: the declaration carries the wire form, serialised at define time.
describe('defineAutomation: where and becomes (DX1035 D9a, group 4)', () => {
  const def = (conditions: { where?: object; becomes?: object }) =>
    defineAutomation({ on: ['deal.stage_changed'], scopes: ['events:read'], ...conditions } as never)

  it('writes a bare operand as eq, and an operator object one condition per operator', () => {
    expect(def({ where: { amount_minor: 100, name: 'Acme', currency: { gte: 'A', lt: 'Z' } } }).where).toEqual({
      amount_minor: ['eq.100'],
      name: ['eq.Acme'],
      currency: ['gte.A', 'lt.Z'],
    })
  })
  it('writes in with the grammar quoting, not with its own prefix, and is with null and booleans', () => {
    expect(def({ where: { stage_id: { in: ['a', 'b,c', 'd"e'] }, owner_id: { is: null } } }).where).toEqual({
      stage_id: ['in.(a,"b,c","d\\"e")'],
      owner_id: ['is.null'],
    })
  })
  it('writes not with a not. prefix on each of its conditions, beside the field own conditions', () => {
    expect(def({ where: { name: { like: 'Acme*', not: { eq: 'Acme Test', like: 'Test*' } } } }).where).toEqual({
      name: ['like.Acme*', 'not.eq.Acme Test', 'not.like.Test*'],
    })
  })
  it('writes a Date as its ISO instant', () => {
    expect(def({ where: { closed_at: { gte: new Date('2026-12-01T10:00:00.000Z') } } }).where).toEqual({
      closed_at: ['gte.2026-12-01T10:00:00.000Z'],
    })
  })
  it('keeps where and becomes apart and leaves a key the file does not give absent', () => {
    const a = def({ where: { amount_minor: { gt: 1 } }, becomes: { stage_id: { in: ['s1'] } } })
    expect(a.where).toEqual({ amount_minor: ['gt.1'] })
    expect(a.becomes).toEqual({ stage_id: ['in.(s1)'] })
    expect(def({ becomes: { stage_id: 's1' } }).where).toBeUndefined()
    expect('where' in def({ becomes: { stage_id: 's1' } })).toBe(false)
  })
  it('freezes the conditions, and the caller editing the object it passed does not change them', () => {
    const where = { stage_id: { in: ['s1'] } }
    const a = def({ where })
    where.stage_id.in.push('s2')
    expect(a.where).toEqual({ stage_id: ['in.(s1)'] })
    expect(Object.isFrozen(a.where)).toBe(true)
    expect(Object.isFrozen(a.where!.stage_id)).toBe(true)
  })
  it('throws at define time, naming the field, for more conditions than the field takes', () => {
    const five = { gte: 1, gt: 0, lte: 9, lt: 10, neq: 5 }
    expect(() => def({ where: { amount_minor: five } })).toThrow(/defineAutomation: where\.amount_minor .*at most 4/)
    expect(() => def({ becomes: { amount_minor: { gte: 1, gt: 0, not: { eq: 2, neq: 3, lt: 4 } } } })).toThrow(
      /defineAutomation: becomes\.amount_minor .*at most 4/,
    )
  })
  it.each([
    ['an object as an operand', { amount_minor: { eq: {} } }],
    ['a null operand', { amount_minor: { eq: null } }],
    ['a field that is an array', { amount_minor: [1, 2] }],
    ['a nested not', { amount_minor: { not: { not: { eq: 1 } } } }],
    ['in that is not a list', { stage_id: { in: 'a' } }],
  ])('throws at define time, naming the field, for %s', (_name, where) => {
    const field = Object.keys(where)[0]!
    expect(() => def({ where })).toThrow(new RegExp(`defineAutomation: where\\.${field} `))
  })
  it('throws for a where that is not an object', () => {
    expect(() => def({ where: 'big' as never })).toThrow(/defineAutomation: where must be an object/)
    expect(() => def({ becomes: [] as never })).toThrow(/defineAutomation: becomes must be an object/)
  })
  it('takes the field limit from the list the events table names, and refuses a limit the table lowers', () => {
    const events = { 'project__c.created': { resource_type: 'project__c', action: 'created', list: 'projects.list' } }
    const operations = {
      'projects.list': { filters: { budget: { kind: 'integer', operators: ['eq', 'gte'], max: 2 } } },
    }
    const config = (where: object) =>
      defineAutomation({ on: ['project__c.created'], scopes: ['events:read'], events, operations, where } as never)
    expect(config({ budget: { gte: 1, eq: 2 } }).where).toEqual({ budget: ['gte.1', 'eq.2'] })
    expect(() => config({ budget: { gte: 1, eq: 2, not: { eq: 3 } } })).toThrow(/where\.budget .*at most 2/)
  })
})
