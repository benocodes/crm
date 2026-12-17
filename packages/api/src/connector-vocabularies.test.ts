import { readFileSync } from 'node:fs'
import { CAPABILITIES, CONNECTOR_CHANNELS as KIT_CHANNELS } from '@vibase/connector'
import { describe, expect, it } from 'vitest'
import {
  CHANNELS,
  CONNECTION_PROVIDERS,
  CONNECTOR_CAPABILITIES,
  CONNECTOR_CHANNELS,
  RESERVED_PROVIDER_NAMES,
} from './vocabularies.js'

// CHN1066 group 6 (1066.37): what the connectors reader checks names against.
describe('CHN1066 connector vocabularies', () => {
  it('the connector channels are core channels, and form is not one of them', () => {
    expect([...CONNECTOR_CHANNELS]).toEqual(['email'])
    for (const c of CONNECTOR_CHANNELS) expect(CHANNELS as readonly string[]).toContain(c)
    expect(CONNECTOR_CHANNELS as readonly string[]).not.toContain('form')
  })
  it("the kit's channel list is the same list at runtime", () => {
    expect([...KIT_CHANNELS]).toEqual([...CONNECTOR_CHANNELS])
  })
  it("every CONNECTION_PROVIDERS entry, gmail and core's form channel are reserved", () => {
    for (const p of CONNECTION_PROVIDERS) expect(RESERVED_PROVIDER_NAMES as readonly string[]).toContain(p)
    expect([...RESERVED_PROVIDER_NAMES].sort()).toEqual(['form', 'gmail', 'google'])
  })
  it('the kit names four capabilities', () => {
    expect([...CAPABILITIES]).toEqual(['capture', 'send', 'bulk_send', 'delivery_events'])
  })
  it("core's capability list is the kit's", () => {
    expect([...CONNECTOR_CAPABILITIES]).toEqual([...CAPABILITIES])
  })
  it("vocabularies.ts spells the built-in provider 'google' once", () => {
    const source = readFileSync(new URL('./vocabularies.ts', import.meta.url), 'utf8')
    expect(source.match(/'google'/g)).toHaveLength(1)
  })
})
