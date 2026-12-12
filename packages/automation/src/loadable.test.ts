import { describe, expect, it } from 'vitest'
import { WorkflowEntrypoint } from 'cloudflare:workers'
import * as sample from '../test/sample-automation.js'
import { Automation } from './index.js'

// DX991 D1, D4, D9 group 8: a file written against the package loads in Node with `cloudflare:*` stubbed and reads as DX992's reader reads it.
const chainReaches = (value: unknown, base: unknown): boolean => {
  for (
    let p = typeof value === 'function' ? Object.getPrototypeOf((value as { prototype: object }).prototype) : null;
    p;
    p = Object.getPrototypeOf(p)
  )
    if (p === (base as { prototype: object }).prototype) return true
  return false
}

describe('an automation file loads under the cloudflare stubs (D1, D4, D9)', () => {
  it('the default export reads kind, version, on and scopes as plain data', () => {
    const d = sample.default as unknown as { kind: unknown; version: unknown; on: unknown; scopes: unknown }
    expect(d.kind).toBe('vibase.automation')
    expect(d.version).toBe(1)
    for (const list of [d.on, d.scopes]) {
      expect(Array.isArray(list)).toBe(true)
      expect((list as unknown[]).every((s) => typeof s === 'string')).toBe(true)
    }
    expect(d.on).toEqual(['contact.created', 'deal.stage_changed'])
    expect(d.scopes).toEqual(['events:read', 'contacts:read', 'deals:request_approval'])
  })
  it('exactly one named export reaches the stub WorkflowEntrypoint, and it is the author class', () => {
    const named = Object.entries(sample).filter(([name]) => name !== 'default')
    const classes = named.filter(([, value]) => chainReaches(value, WorkflowEntrypoint)).map(([name]) => name)
    expect(classes).toEqual(['SampleAutomation'])
    expect(named.map(([name]) => name).sort()).toEqual(['SampleAutomation', 'THRESHOLD'])
  })
  it('Automation itself has no own run and no own constructor', () => {
    expect(chainReaches(Automation, WorkflowEntrypoint)).toBe(true)
    expect(Object.getOwnPropertyNames(Automation.prototype)).toEqual(['constructor'])
    expect(Function.prototype.toString.call(Automation)).not.toMatch(/constructor\s*\(/)
    expect(Object.getOwnPropertyNames(Automation).filter((n) => n === 'run')).toEqual([])
  })
})
