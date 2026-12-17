import { describe, expect, it } from 'vitest'
import { claimsIntersect, matchesClaim } from './index.js'

// CHN1066 D8 groups 2 and 3: the matcher and the intersection check.
describe('CHN1066 D8 the claim matcher', () => {
  it('no where claims every event of the provider', () => {
    expect(matchesClaim({}, { type: 'anything' })).toBe(true)
  })
  it('no receives claims none', () => {
    expect(matchesClaim(undefined, { type: 'anything' })).toBe(false)
  })
  it('every where key must hold a value in its list', () => {
    const claim = { where: { platform: ['whatsapp', 'instagram'], kind: ['dm'] } }
    expect(matchesClaim(claim, { platform: 'whatsapp', kind: 'dm' })).toBe(true)
    expect(matchesClaim(claim, { platform: 'whatsapp', kind: 'post' })).toBe(false)
    expect(matchesClaim(claim, { platform: 'tiktok', kind: 'dm' })).toBe(false)
  })
  it('a key absent from the event does not match', () => {
    expect(matchesClaim({ where: { platform: ['whatsapp'] } }, { kind: 'dm' })).toBe(false)
  })
  it('a dotted path reaches a nested value', () => {
    const claim = { where: { 'account.platform': ['tiktok'] } }
    expect(matchesClaim(claim, { account: { platform: 'tiktok' } })).toBe(true)
    expect(matchesClaim(claim, { account: { platform: 'x' } })).toBe(false)
    expect(matchesClaim(claim, { account: null })).toBe(false)
    expect(matchesClaim(claim, { account: 'tiktok' })).toBe(false)
  })
  it('a non-scalar value never matches, and a number is compared as its string', () => {
    expect(matchesClaim({ where: { a: ['1'] } }, { a: { b: 1 } })).toBe(false)
    expect(matchesClaim({ where: { a: ['1'] } }, { a: ['1'] })).toBe(false)
    expect(matchesClaim({ where: { a: ['1'] } }, { a: 1 })).toBe(true)
    expect(matchesClaim({ where: { a: ['true'] } }, { a: true })).toBe(true)
  })
  it('an empty list matches nothing', () => {
    expect(matchesClaim({ where: { a: [] } }, { a: 'x' })).toBe(false)
  })
})

describe('CHN1066 D8 claims intersect', () => {
  const dms = { where: { platform: ['whatsapp', 'instagram'] } }
  const tiktok = { where: { platform: ['tiktok'] } }
  it("the spec's example: zernio-dms and zernio-tiktok pass, a bare zernio beside either fails", () => {
    expect(claimsIntersect(dms, tiktok)).toBe(false)
    expect(claimsIntersect({}, dms)).toBe(true)
    expect(claimsIntersect(tiktok, {})).toBe(true)
  })
  it('two claims with no where intersect', () => {
    expect(claimsIntersect({}, {})).toBe(true)
  })
  it('a key in only one claim does not separate them', () => {
    expect(claimsIntersect(dms, { where: { kind: ['dm'] } })).toBe(true)
    expect(claimsIntersect(dms, { where: { platform: ['tiktok'], kind: ['dm'] } })).toBe(false)
  })
  it('overlapping lists on a shared key intersect, disjoint lists on any shared key do not', () => {
    expect(claimsIntersect(dms, { where: { platform: ['instagram', 'x'] } })).toBe(true)
    expect(claimsIntersect({ where: { a: ['1'], b: ['1'] } }, { where: { a: ['1'], b: ['2'] } })).toBe(false)
  })
  it('a claimless connector (no receives) never intersects', () => {
    expect(claimsIntersect(undefined, {})).toBe(false)
    expect(claimsIntersect({}, undefined)).toBe(false)
    expect(claimsIntersect(undefined, undefined)).toBe(false)
  })
})
