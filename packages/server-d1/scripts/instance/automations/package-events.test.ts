// [[DX1016]] D11: the package's own event types are the dotted `<resource>.<action>` names the server publishes in its `webhooks`, not the registry's resource names.
import { createVibaseRegistry, eventTypeNames } from '@vibase/api'
import { describe, expect, it } from 'vitest'
import type { InstanceDeps } from '../types.js'
import { automationDeps } from './wire.js'

describe('packageEventTypes over the real registry', () => {
  const types = automationDeps({} as InstanceDeps).packageEventTypes(null)

  it('holds the dotted event types and no bare resource name', () => {
    expect(types).toContain('contact.created')
    expect(types).toContain('deal.stage_changed')
    expect(types).not.toContain('contact')
    expect(types.every((t) => t.includes('.'))).toBe(true)
  })

  it('is the list the server derives its webhooks map from', () => {
    expect(types).toEqual(eventTypeNames(createVibaseRegistry()))
  })
})
