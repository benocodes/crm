import { describe, expect, it } from 'vitest'
import { railHealthOk, railKeyOf } from './e2e-rail.js'
import { RemoteRefusal } from './remote.js'

describe('railKeyOf ([[OPS265]] D15)', () => {
  it('prefers VIBASE_SMOKED1_VB_RAIL_KEY, else VIBASE_SMOKED1_VB_OPERATOR_KEY', () => {
    expect(railKeyOf({ VIBASE_SMOKED1_VB_RAIL_KEY: 'r', VIBASE_SMOKED1_VB_OPERATOR_KEY: 'o' })).toBe('r')
    expect(railKeyOf({ VIBASE_SMOKED1_VB_OPERATOR_KEY: 'o' })).toBe('o')
  })
  it('refuses when only the old VAULT_ names are set, and the refusal names the new variables', () => {
    const old = { VAULT_SMOKED1_RAIL_KEY: 'r', VAULT_SMOKED1_OPERATOR_KEY: 'o' }
    expect(() => railKeyOf(old)).toThrow(RemoteRefusal)
    expect(() => railKeyOf(old)).toThrow('VIBASE_SMOKED1_VB_RAIL_KEY or VIBASE_SMOKED1_VB_OPERATOR_KEY must be set')
  })
})

describe('railHealthOk (#1018)', () => {
  const sha = 'a'.repeat(40)
  const h = { version: '0.6.1', commit: sha, migrations: { status: 'current' } }
  it('accepts the sha as commit or version, refuses a short sha and behind migrations', () => {
    expect(railHealthOk(200, h, sha)).toBe(true)
    expect(railHealthOk(200, { ...h, version: sha, commit: 'dev' }, sha)).toBe(true)
    expect(railHealthOk(200, h, sha.slice(0, 7))).toBe(false)
    expect(railHealthOk(200, { ...h, migrations: { status: 'behind' } }, sha)).toBe(false)
  })
})
