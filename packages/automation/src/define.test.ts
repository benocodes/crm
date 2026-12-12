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
  it('carries when only when one was given', () => {
    const when = () => true
    const a = defineAutomation({ on: ['contact.created'], scopes: ['events:read'], when })
    expect(Object.keys(a).sort()).toEqual(['client', 'fetch', 'kind', 'on', 'scopes', 'version', 'when'])
    expect(a.when).toBe(when)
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
