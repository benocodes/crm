// #778: `golden:check` compares fixture data, not layout. Biome formats the committed files, the generator does not.
import { describe, expect, it } from 'vitest'
import { fixtureText } from '../src/test/golden/runner.js'
import { isCurrent } from './golden.js'

const data = {
  format: 1,
  scenarios: [{ name: 'a', steps: [{ status: 201, scopes: ['x:read', 'x:write'], owner: null }] }],
}
const generated = fixtureText(data)
const step = data.scenarios[0]!.steps[0]!
const withStep = (patch: Record<string, unknown>) =>
  fixtureText({ ...data, scenarios: [{ name: 'a', steps: [{ ...step, ...patch }] }] })

describe('golden:check comparison', () => {
  it('accepts the generator text itself', () => {
    expect(isCurrent(generated, generated)).toBe(true)
  })

  it('accepts a committed file that differs only in layout (a short array on one line, as Biome writes it)', () => {
    const formatted = generated.replace(/\[\s+"x:read",\s+"x:write"\s+\]/, '["x:read", "x:write"]')
    expect(formatted).not.toBe(generated)
    expect(isCurrent(formatted, generated)).toBe(true)
  })

  it.each([
    ['a changed value', withStep({ status: 200 })],
    ['a changed type', withStep({ status: '201' })],
    ['a reordered array', withStep({ scopes: ['x:write', 'x:read'] })],
    ['a shorter array', withStep({ scopes: ['x:read'] })],
    ['a missing key that was null', withStep({ owner: undefined })],
    ['an added key', withStep({ extra: null })],
    ['whitespace inside a string', withStep({ scopes: ['x:read', 'x:write '] })],
  ])('reports %s', (_what, committed) => {
    expect(isCurrent(committed, generated)).toBe(false)
  })

  it('reports a missing committed file', () => {
    expect(isCurrent(undefined, generated)).toBe(false)
  })

  it.each([
    ['an empty file', ''],
    ['a file with merge conflict markers', `<<<<<<< HEAD\n${generated}`],
  ])('reports %s as stale rather than throwing', (_what, committed) => {
    expect(isCurrent(committed, generated)).toBe(false)
  })
})
