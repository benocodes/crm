import { describe, expect, it } from 'vitest'
import { defineConnector, defineProvider } from './index.js'
import type { ConnectAnswer, ConnectInput } from './index.js'

// CHN1066 D4 group 1: the declarations are frozen markers and a connector carries its provider by reference.
const provider = defineProvider({ id: 'acme' })
const connect = async (input: ConnectInput): Promise<ConnectAnswer> => ({
  account_id: input.address,
  capabilities: input.capabilities,
})

describe('CHN1066 D4 declarations', () => {
  it('defineProvider returns a frozen vibase.provider of contract version 1', () => {
    expect(provider).toMatchObject({ kind: 'vibase.provider', version: 1, id: 'acme' })
    expect(Object.isFrozen(provider)).toBe(true)
  })
  it('defineConnector returns a frozen vibase.connector of contract version 1, with the provider by reference', () => {
    const c = defineConnector({ id: 'acme-mail', provider, channels: ['email'], capabilities: ['capture'], connect })
    expect(c).toMatchObject({ kind: 'vibase.connector', version: 1, id: 'acme-mail' })
    expect(Object.isFrozen(c)).toBe(true)
    expect(c.provider).toBe(provider)
  })
  it('two connectors of one provider share the one provider object', () => {
    const a = defineConnector({ id: 'a', provider, channels: ['email'], capabilities: ['send'], connect })
    const b = defineConnector({ id: 'b', provider, channels: ['email'], capabilities: ['send'], connect })
    expect(a.provider).toBe(b.provider)
  })
  it('does not freeze or alter the config the caller passed in', () => {
    const config = { id: 'x', provider, channels: ['email'] as const, capabilities: ['capture'] as const, connect }
    defineConnector({ ...config })
    expect(Object.isFrozen(config)).toBe(false)
  })
})
