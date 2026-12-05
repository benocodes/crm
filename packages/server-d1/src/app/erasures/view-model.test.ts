import { describe, expect, it } from 'vitest'
import { confirms } from './view-model.js'

// [[CORE880]] group 3 ([[CORE875]] D12, 898.7): the typed confirmation by the server's rule.
describe('confirms', () => {
  it('equals one of the values ignoring ASCII case only, nothing trimmed', () => {
    const values = ['ada@x.test', '+15550100']
    expect(confirms('ADA@X.test', values)).toBe(true)
    expect(confirms('+15550100', values)).toBe(true)
    for (const no of ['', ' ', 'ada@x.test ', '\tada@x.test', 'ada@x', 'ada@x.test.'])
      expect(confirms(no, values), no).toBe(false)
  })
  it('folds no letter outside ASCII', () => {
    expect(confirms('Kim@x.test', ['kim@x.test'])).toBe(false)
    expect(confirms('Émile', ['émile'])).toBe(false)
  })
})
