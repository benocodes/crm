import { describe, expect, it } from 'vitest'
import {
  buildConsentModel,
  defaultState,
  effectiveOn,
  grantedScopes,
  locked,
  partlyOn,
  setSwitch,
} from './consent-model.js'

// [[UI455]] group 1 (the matrix): request shape x areas, switches, defaults and the body with the defaults untouched ([[UI449]] D3 to D6).
const DEFAULT_SET = [
  'openid',
  'profile',
  'email',
  'offline_access',
  'contacts:read',
  'contacts:request_approval',
  'contacts:write',
  'companies:read',
  'companies:write',
  'interactions:read',
  'messages:read',
  'messages:write',
  'events:read',
  'webhooks:read',
  'webhooks:write',
]
const shape = (requested: string[]) => {
  const m = buildConsentModel(requested)
  const s = defaultState(m)
  return {
    m,
    s,
    areas: m.areas.map((a) => a.key),
    switches: (key: string) =>
      m.areas.find((a) => a.key === key)!.switches.map((w) => [w.kind, effectiveOn(m, s, w)] as const),
    body: grantedScopes(m, s),
  }
}

describe('buildConsentModel', () => {
  it('the scope-less default set: the sign-in line, four areas in catalogue order, no Administration, every write off', () => {
    const r = shape(DEFAULT_SET)
    expect(r.m.signIn).toEqual(['openid', 'profile', 'email', 'offline_access'])
    expect(r.areas).toEqual(['crm', 'messages', 'activity', 'integrations'])
    expect(r.switches('crm')).toEqual([
      ['read', true],
      ['request_approval', true],
      ['write', false],
    ])
    // a switch exists only where the request holds a scope of that action: messages has no *:request_approval
    expect(r.switches('messages')).toEqual([
      ['read', true],
      ['write', false],
    ])
    expect(r.switches('activity')).toEqual([['read', true]])
    expect(r.body).toBe(
      'openid profile email offline_access contacts:read contacts:request_approval companies:read interactions:read messages:read events:read webhooks:read',
    )
  })

  it('[[CORE543]] P6: every <key>__c scope sits in the one custom area, its switches shaped like any area, after the catalogue and before Other', () => {
    const r = shape([
      'openid',
      'projects__c:read',
      'projects__c:request_approval',
      'projects__c:write',
      'milestones__c:read',
      'ghosts:read',
    ])
    expect(r.areas).toEqual(['custom', 'other'])
    const custom = r.m.areas.find((a) => a.key === 'custom')!
    expect(custom.name).toBe('Custom records')
    expect(custom.requested).toEqual([
      'projects__c:read',
      'projects__c:request_approval',
      'projects__c:write',
      'milestones__c:read',
    ])
    expect(r.switches('custom')).toEqual([
      ['read', true],
      ['request_approval', true],
      ['write', false],
    ])
    expect(r.body).toBe('openid projects__c:read projects__c:request_approval milestones__c:read ghosts:read')
  })

  it('a narrow named request: one area, one Read switch, on', () => {
    const r = shape(['openid', 'contacts:read'])
    expect(r.areas).toEqual(['crm'])
    expect(r.switches('crm')).toEqual([['read', true]])
    expect(r.body).toBe('openid contacts:read')
  })

  it('audit:read alone: Administration shown, its Read off (NOT_DEFAULT_GRANT)', () => {
    const r = shape(['openid', 'audit:read'])
    expect(r.areas).toEqual(['admin'])
    expect(r.switches('admin')).toEqual([['read', false]])
    expect(r.body).toBe('openid')
  })

  it('audit:read beside a default-on read of its area: a separate sensitive switch, off, while the area Read is on', () => {
    const r = shape(['members:read', 'audit:read'])
    expect(r.switches('admin')).toEqual([
      ['read', true],
      ['read_sensitive', false],
    ])
    expect(r.body).toBe('members:read')
  })

  it('one area with only *:write requested: only a Write switch, off, and no Propose switch', () => {
    const r = shape(['openid', 'contacts:write'])
    expect(r.switches('crm')).toEqual([['write', false]])
    expect(r.body).toBe('openid')
  })

  it('a sign-in-only request: the line, no areas, a body of the line', () => {
    const r = shape(['openid', 'offline_access'])
    expect(r.m.signIn).toEqual(['openid', 'offline_access'])
    expect(r.areas).toEqual([])
    expect(r.body).toBe('openid offline_access')
  })

  it('an unknown-but-parseable name sits under Other with the D4 defaults; an unparseable name is off, by name', () => {
    const r = shape(['foo:read', 'foo:write', 'Bad Name<b>'])
    expect(r.areas).toEqual(['other'])
    const other = r.m.areas[0]!
    expect(other.name).toBe('Other')
    expect(other.requested).toEqual(['foo:read', 'foo:write', 'Bad Name<b>'])
    expect(r.switches('other')).toEqual([
      ['read', true],
      ['write', false],
      ['name', false],
    ])
    expect(other.switches.at(-1)!.label).toBe('Bad Name<b>')
    expect(r.body).toBe('foo:read')
  })

  it('the body keeps request order, not catalogue order, and drops repeats', () => {
    const r = shape(['messages:read', 'contacts:read', 'openid', 'contacts:read', 'companies:read'])
    expect(r.body).toBe('messages:read contacts:read openid companies:read')
  })

  it('the areas list only the requested scopes of each, in request order', () => {
    const r = shape(['companies:read', 'messages:read', 'contacts:read'])
    expect(r.m.areas.find((a) => a.key === 'crm')!.requested).toEqual(['companies:read', 'contacts:read'])
  })
})

describe('Write forces Propose', () => {
  it('Write on makes the effective Propose on and puts the area write and request_approval scopes in the body; off releases it to what it was', () => {
    const m = buildConsentModel(['contacts:read', 'contacts:request_approval', 'contacts:write'])
    const id = (k: string) => m.areas[0]!.switches.find((w) => w.kind === k)!
    const s = setSwitch(defaultState(m), id('request_approval'), false)
    expect(grantedScopes(m, s)).toBe('contacts:read')
    const on = setSwitch(s, id('write'), true)
    expect(effectiveOn(m, on, id('request_approval'))).toBe(true)
    expect(locked(m, on, id('request_approval'))).toBe(true)
    expect(grantedScopes(m, on)).toBe('contacts:read contacts:request_approval contacts:write')
    const off = setSwitch(on, id('write'), false)
    expect(effectiveOn(m, off, id('request_approval'))).toBe(false)
    expect(grantedScopes(m, off)).toBe('contacts:read')
  })
})

// [[API518]] D2 (consent grouping): a requested `<area resource>:read_metadata` rides on its area's Read switch and adds no switch of its own.
describe('read_metadata rides on the Read switch', () => {
  it('lands on the area Read switch beside the read scope, with the same default, and the shown switches are unchanged', () => {
    const plain = shape(['messages:read'])
    const r = shape(['messages:read', 'messages:read_metadata'])
    expect(r.switches('messages')).toEqual(plain.switches('messages'))
    expect(r.m.areas.find((a) => a.key === 'messages')!.switches.map((w) => [w.kind, w.scopes])).toEqual([
      ['read', ['messages:read', 'messages:read_metadata']],
    ])
    expect(r.body).toBe('messages:read messages:read_metadata')
  })
  it('requested alone it still gets the Read switch, and turning Read off drops it', () => {
    const r = shape(['contacts:read_metadata'])
    expect(r.switches('crm')).toEqual([['read', true]])
    const read = r.m.areas[0]!.switches.find((w) => w.kind === 'read')!
    expect(grantedScopes(r.m, setSwitch(r.s, read, false))).toBe('')
  })
  it('every requested scope lands in exactly one switch (nothing dropped, nothing doubled)', () => {
    const requested = [
      'contacts:read',
      'contacts:read_metadata',
      'contacts:write',
      'messages:read_metadata',
      'ghosts:read_metadata',
      'ghosts:read',
      'foo:bar',
    ]
    const m = buildConsentModel(requested)
    const landed = m.areas.flatMap((a) => a.switches.flatMap((w) => w.scopes))
    expect([...landed].sort()).toEqual([...requested].sort())
  })
  it('a malformed near-miss is not a read action: it gets a name switch, never the Read switch', () => {
    const r = shape(['contacts:read', 'contacts:read_meta'])
    const crm = r.m.areas.find((a) => a.key === 'crm')!
    expect(crm.switches.find((w) => w.kind === 'read')!.scopes).toEqual(['contacts:read'])
  })
})

// [[CORE673]] D11 (the page's model): the switches the approving account cannot approve are disabled, a partly-held switch grants only its held scopes.
describe('buildConsentModel with the approving account bound (CORE673)', () => {
  const MEMBER = { kind: 'person' as const, scopes: ['contacts:read', 'contacts:write', 'contacts:request_approval'] }
  const REQUEST = ['openid', 'contacts:read', 'contacts:write', 'webhooks:read']
  const find = (m: ReturnType<typeof buildConsentModel>, id: string) =>
    m.areas.flatMap((a) => a.switches).find((w) => w.id === id)!

  it('a switch none of whose scopes is held is disabled, and a held one is not', () => {
    const m = buildConsentModel(REQUEST, MEMBER)
    expect(find(m, 'integrations:read').disabled).toBe(true)
    expect(find(m, 'crm:read').disabled).toBe(false)
    expect(find(m, 'crm:write').disabled).toBe(false)
  })

  it('a disabled switch is never on, even when its state says on, and never reaches the granted scope', () => {
    const m = buildConsentModel(REQUEST, MEMBER)
    const on = Object.fromEntries(Object.keys(defaultState(m)).map((k) => [k, true]))
    expect(effectiveOn(m, on, find(m, 'integrations:read'))).toBe(false)
    expect(grantedScopes(m, on)).toBe('openid contacts:read contacts:write')
  })

  it('a partly-held switch is enabled and grants only its held scopes (read_metadata rides on Read, API518 D2)', () => {
    const m = buildConsentModel(['messages:read', 'messages:read_metadata'], {
      kind: 'agent',
      scopes: ['messages:read_metadata'],
    })
    const read = find(m, 'messages:read')
    expect(read.disabled).toBe(false)
    expect(grantedScopes(m, defaultState(m))).toBe('messages:read_metadata')
  })

  it('a disabled Write never forces Propose on', () => {
    const m = buildConsentModel(['webhooks:read', 'webhooks:request_approval', 'webhooks:write'], {
      kind: 'person',
      scopes: ['webhooks:request_approval'],
    })
    let state = setSwitch(defaultState(m), find(m, 'integrations:write'), true)
    expect(find(m, 'integrations:write').disabled).toBe(true)
    expect(find(m, 'integrations:request_approval').disabled).toBe(false)
    state = setSwitch(state, find(m, 'integrations:request_approval'), false)
    expect(effectiveOn(m, state, find(m, 'integrations:request_approval'))).toBe(false)
    expect(grantedScopes(m, state)).toBe('')
  })

  it('no bound means every switch is held (the model for a page that has not asked)', () => {
    const m = buildConsentModel(REQUEST)
    expect(m.areas.flatMap((a) => a.switches).some((w) => w.disabled)).toBe(false)
  })

  it('all_permissions is held by a person: it passes the hook untouched', () => {
    const m = buildConsentModel(['all_permissions'], { kind: 'person', scopes: [] })
    expect(m.areas.flatMap((a) => a.switches).every((w) => !w.disabled)).toBe(true)
  })
})

// [[UI913]]: an area switch is made of one part per resource; the parts hold the state, so one resource's Write can be granted without another's.
describe('per-resource parts (UI913)', () => {
  const REQ = [
    'openid',
    'interactions:read',
    'interactions:write',
    'messages:read',
    'messages:request_approval',
    'messages:write',
  ]
  const parts = (m: ReturnType<typeof buildConsentModel>, kind: string) =>
    m.areas[0]!.switches.find((w) => w.kind === kind)!.parts!
  const part = (m: ReturnType<typeof buildConsentModel>, kind: string, resource: string) =>
    parts(m, kind).find((p) => p.resource === resource)!

  it('each area switch has one part per resource, in request order, and the area lists the resources with their labels', () => {
    const m = buildConsentModel(REQ)
    const messages = m.areas[0]!
    expect(parts(m, 'write').map((p) => [p.id, p.scopes])).toEqual([
      ['messages:write:interactions', ['interactions:write']],
      ['messages:write:messages', ['messages:write']],
    ])
    expect(messages.resources.map((r) => [r.resource, r.parts.map((p) => p.kind)])).toEqual([
      ['interactions', ['read', 'write']],
      ['messages', ['read', 'request_approval', 'write']],
    ])
    expect(messages.resources[0]!.label).toMatch(/^Interactions/)
  })

  it('the acceptance: interactions:write on alone sends interactions:write and not messages:write; the area Write reads as partly on', () => {
    const m = buildConsentModel(REQ)
    const s = setSwitch(defaultState(m), part(m, 'write', 'interactions'), true)
    expect(grantedScopes(m, s)).toBe(
      'openid interactions:read interactions:write messages:read messages:request_approval',
    )
    const write = m.areas[0]!.switches.find((w) => w.kind === 'write')!
    expect(effectiveOn(m, s, write)).toBe(false)
    expect(partlyOn(m, s, write)).toBe(true)
  })

  it('the area switch moves every part, and reads on only when all are on', () => {
    const m = buildConsentModel(REQ)
    const write = m.areas[0]!.switches.find((w) => w.kind === 'write')!
    const all = setSwitch(defaultState(m), write, true)
    expect(effectiveOn(m, all, write)).toBe(true)
    expect(partlyOn(m, all, write)).toBe(false)
    expect(grantedScopes(m, all).split(' ')).toEqual(expect.arrayContaining(['interactions:write', 'messages:write']))
    const none = setSwitch(all, write, false)
    expect(grantedScopes(m, none)).not.toMatch(/:write/)
  })

  it('Write forces Propose per resource: interactions Write leaves messages Propose free', () => {
    const m = buildConsentModel(REQ)
    let s = setSwitch(defaultState(m), part(m, 'request_approval', 'messages'), false)
    s = setSwitch(s, part(m, 'write', 'interactions'), true)
    expect(effectiveOn(m, s, part(m, 'request_approval', 'messages'))).toBe(false)
    expect(locked(m, s, part(m, 'request_approval', 'messages'))).toBe(false)
    s = setSwitch(s, part(m, 'write', 'messages'), true)
    expect(effectiveOn(m, s, part(m, 'request_approval', 'messages'))).toBe(true)
    expect(locked(m, s, part(m, 'request_approval', 'messages'))).toBe(true)
  })

  it('a bound disables single parts; the area switch reads and moves over the held parts only', () => {
    const m = buildConsentModel(REQ, {
      kind: 'agent',
      scopes: ['interactions:read', 'interactions:write', 'messages:read'],
    })
    expect(part(m, 'write', 'messages').disabled).toBe(true)
    expect(part(m, 'write', 'interactions').disabled).toBe(false)
    const write = m.areas[0]!.switches.find((w) => w.kind === 'write')!
    expect(write.disabled).toBe(false)
    const s = setSwitch(defaultState(m), write, true)
    expect(effectiveOn(m, s, write)).toBe(true)
    expect(grantedScopes(m, s)).toBe('openid interactions:read interactions:write messages:read')
  })

  it('sensitive reads and unparseable names stay single switches outside the parts', () => {
    const m = buildConsentModel(['members:read', 'audit:read'])
    const admin = m.areas[0]!
    expect(admin.switches.map((w) => [w.kind, w.parts?.length])).toEqual([
      ['read', 1],
      ['read_sensitive', undefined],
    ])
    expect(admin.resources.map((r) => r.resource)).toEqual(['members'])
  })
})
