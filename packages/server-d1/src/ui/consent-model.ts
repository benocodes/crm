// [[UI455]] P2 ([[UI449]] D3 to D6): the consent page's pure model. `buildConsentModel` groups the requested scope names into the fixed sign-in line and the areas (catalogue order, then "Other"),
// with one switch per requested action; `defaultState` is D4's defaults; `grantedScopes` is the `scope` Allow sends. Imports the catalogue leaf only, never `@vibase/api`'s index.
// [[UI913]]: an area's Read, Propose and Write switches are made of one part per requested resource. The state lives on the parts: an area switch turns all its parts on or off and
// reads as on only when every part it may grant is; the page's "Customize" shows the parts, so an owner can grant `interactions:write` without `messages:write`. Write forces Propose per resource.
import { NOT_DEFAULT_GRANT, SCOPE_AREAS, areaOfScope, resourceLabel } from '@vibase/api/scope-areas'
import { MESSAGES } from './messages.js'

export type SwitchKind = 'read' | 'read_sensitive' | 'request_approval' | 'write' | 'name'
export type SwitchDef = {
  /** Unique on the page: `<area>:<kind>`, `<area>:<kind>:<resource>` for a part, or `<area>:name:<scope>` for an unparseable name. */
  id: string
  areaKey: string
  kind: SwitchKind
  label: string
  /** The requested scopes this switch covers. */
  scopes: string[]
  /** [[CORE673]]: the ones of them the approving account may approve (all of them when the page has no bound); Allow sends only these. */
  held: string[]
  /** [[CORE673]]: none of `scopes` is held: the switch is off and cannot be turned on. */
  disabled: boolean
  defaultOn: boolean
  /** [[UI913]]: a part's resource. */
  resource?: string
  /** [[UI913]]: an area's read, request_approval or write switch is the sum of one part per resource, in request order; its state is theirs. */
  parts?: SwitchDef[]
}
/** [[CORE673]] D11: what the signed-in account may approve for a connector, and whether it is a person or an agent account. */
export type ConsentBound = { kind: 'person' | 'agent'; scopes: readonly string[] }
/** [[UI913]]: one row of "Customize": a resource and its parts, in Read, Propose, Write order. */
export type ResourceRow = { resource: string; label: string; parts: SwitchDef[] }
export type AreaModel = {
  key: string
  name: string
  sentence: string
  requested: string[]
  switches: SwitchDef[]
  /** [[UI913]]: the requested resources with their parts; "Customize" is offered when there are two or more. */
  resources: ResourceRow[]
}
export type ConsentModel = { requested: string[]; signIn: string[]; areas: AreaModel[] }
/** The owner's own position of each switch (each part, for a switch made of parts). A Propose part's value is kept while its resource's Write forces it on, so Write off restores it. */
export type SwitchState = Record<string, boolean>

export const SIGN_IN_SCOPES: readonly string[] = ['openid', 'profile', 'email', 'offline_access']
const PARSEABLE = /^([a-z][a-z0-9_]*):(read|read_metadata|request_approval|write)$/
const ACTIONS = ['read', 'request_approval', 'write'] as const
const OTHER = 'other'

const LABELS = {
  read: MESSAGES.switchRead,
  read_sensitive: MESSAGES.switchReadSensitive,
  request_approval: MESSAGES.switchPropose,
  write: MESSAGES.switchWrite,
} as const

export function buildConsentModel(names: readonly string[], bound?: ConsentBound): ConsentModel {
  // The wildcard passes the consent hook for both kinds ([[CORE673]] D11: a person's untouched, an agent account's expanded to its record), so it is never a switch the bound can disable.
  const holds = (s: string) => bound === undefined || bound.scopes.includes(s) || s === 'all_permissions'
  const make = (w: Omit<SwitchDef, 'held' | 'disabled'>): SwitchDef => {
    const held = w.scopes.filter(holds)
    return { ...w, held, disabled: held.length === 0 }
  }
  /** An area switch over `scopes`, with one part per resource in request order (UI913). */
  const withParts = (w: Omit<SwitchDef, 'held' | 'disabled' | 'parts'>): SwitchDef => {
    const byResource = new Map<string, string[]>()
    for (const s of w.scopes) {
      const r = PARSEABLE.exec(s)![1]!
      byResource.set(r, [...(byResource.get(r) ?? []), s])
    }
    const parts = [...byResource].map(([resource, scopes]) =>
      make({ ...w, id: `${w.id}:${resource}`, scopes, resource }),
    )
    return { ...make(w), parts }
  }
  const requested = [...new Set(names.filter((n) => n !== ''))]
  const signIn = requested.filter((n) => SIGN_IN_SCOPES.includes(n))
  const groups = new Map<string, string[]>()
  for (const name of requested) {
    if (SIGN_IN_SCOPES.includes(name)) continue
    const key = areaOfScope(name) ?? OTHER
    groups.set(key, [...(groups.get(key) ?? []), name])
  }
  const areas: AreaModel[] = []
  const meta = [
    ...SCOPE_AREAS.map((a) => ({ key: a.key, name: a.name, sentence: a.sentence })),
    { key: OTHER, name: MESSAGES.areaOther, sentence: MESSAGES.areaOtherSentence },
  ]
  for (const { key, name, sentence } of meta) {
    const scopes = groups.get(key)
    if (!scopes) continue
    const switches: SwitchDef[] = []
    for (const action of ACTIONS) {
      // [[API518]] D2: a requested `read_metadata` rides on its area's Read switch (a read action); it has no switch of its own.
      const ofAction = scopes.filter((s) => {
        const a = PARSEABLE.exec(s)?.[2]
        return a === action || (action === 'read' && a === 'read_metadata')
      })
      if (ofAction.length === 0) continue
      if (action === 'read') {
        // D4 in the coder's shape (decision 455.8): a scope in NOT_DEFAULT_GRANT never rides on the area's Read switch when that switch is on by default; it gets its own switch, off.
        const sensitive = ofAction.filter((s) => NOT_DEFAULT_GRANT.includes(s))
        const plain = ofAction.filter((s) => !NOT_DEFAULT_GRANT.includes(s))
        if (plain.length > 0)
          switches.push(
            withParts({
              id: `${key}:read`,
              areaKey: key,
              kind: 'read',
              label: LABELS.read,
              scopes: plain,
              defaultOn: true,
            }),
          )
        if (sensitive.length > 0) {
          const alone = plain.length === 0
          switches.push(
            make({
              id: alone ? `${key}:read` : `${key}:read_sensitive`,
              areaKey: key,
              kind: alone ? 'read' : 'read_sensitive',
              label: alone ? LABELS.read : LABELS.read_sensitive,
              scopes: sensitive,
              defaultOn: false,
            }),
          )
        }
        continue
      }
      switches.push(
        withParts({
          id: `${key}:${action}`,
          areaKey: key,
          kind: action,
          label: LABELS[action],
          scopes: ofAction,
          defaultOn: action === 'request_approval',
        }),
      )
    }
    for (const s of scopes)
      if (!PARSEABLE.test(s))
        switches.push(
          make({ id: `${key}:name:${s}`, areaKey: key, kind: 'name', label: s, scopes: [s], defaultOn: false }),
        )
    const rows = new Map<string, SwitchDef[]>()
    for (const w of switches)
      for (const p of w.parts ?? []) rows.set(p.resource!, [...(rows.get(p.resource!) ?? []), p])
    // Rows in the order the request first names each resource.
    const order = [...new Set(scopes.map((s) => PARSEABLE.exec(s)?.[1]).filter((r) => r !== undefined))]
    const resources = order
      .filter((r) => rows.has(r))
      .map((r) => ({ resource: r, label: resourceLabel(r), parts: rows.get(r)! }))
    areas.push({ key, name, sentence, requested: scopes, switches, resources })
  }
  return { requested, signIn, areas }
}

/** Every switch that holds state: the parts of an area switch, or the switch itself. */
const leaves = (m: ConsentModel): SwitchDef[] => m.areas.flatMap((a) => a.switches.flatMap((w) => w.parts ?? [w]))

export function defaultState(m: ConsentModel): SwitchState {
  return Object.fromEntries(leaves(m).map((w) => [w.id, w.defaultOn && !w.disabled]))
}

/** [[UI913]]: the Write part of the same resource as a Propose part, if the request has one. */
const writeOf = (m: ConsentModel, part: SwitchDef): SwitchDef | undefined =>
  m.areas
    .find((a) => a.key === part.areaKey)
    ?.switches.find((w) => w.kind === 'write')
    ?.parts?.find((p) => p.resource === part.resource)

/** A Propose part whose resource's Write is on: it is on and cannot be turned off ([[UI449]] D3, per resource since UI913). */
export function forced(m: ConsentModel, state: SwitchState, sw: SwitchDef): boolean {
  if (sw.kind !== 'request_approval' || sw.parts || sw.resource === undefined) return false
  const write = writeOf(m, sw)
  return !!write && !write.disabled && !!state[write.id]
}

/** What the switch grants now. A part or a single switch: its state, Propose forced on by its resource's Write. An area switch: on when every part it may grant is on (UI913). */
export function effectiveOn(m: ConsentModel, state: SwitchState, sw: SwitchDef): boolean {
  // [[CORE673]]: a disabled switch is never on, and a disabled Write forces nothing ([[UI455]] D3).
  if (sw.disabled) return false
  if (sw.parts) return sw.parts.filter((p) => !p.disabled).every((p) => effectiveOn(m, state, p))
  if (forced(m, state, sw)) return true
  return !!state[sw.id]
}

/** [[UI913]]: an area switch with some, but not all, of its grantable parts on. */
export function partlyOn(m: ConsentModel, state: SwitchState, sw: SwitchDef): boolean {
  if (!sw.parts || sw.disabled) return false
  const on = sw.parts.filter((p) => !p.disabled).map((p) => effectiveOn(m, state, p))
  return on.some(Boolean) && !on.every(Boolean)
}

/** [[UI913]]: a Propose switch (area or part) whose every grantable part is forced by its Write cannot be moved. */
export function locked(m: ConsentModel, state: SwitchState, sw: SwitchDef): boolean {
  if (sw.kind !== 'request_approval') return false
  const parts = (sw.parts ?? [sw]).filter((p) => !p.disabled)
  return parts.length > 0 && parts.every((p) => forced(m, state, p))
}

/** The state after the owner moves a switch: an area switch moves all its parts. */
export function setSwitch(state: SwitchState, sw: SwitchDef, on: boolean): SwitchState {
  const next = { ...state }
  for (const w of sw.parts ?? [sw]) next[w.id] = on
  return next
}

/** D6: the sign-in line plus the scopes of every switched-on switch, request order, single-space separated, no repeats. Empty means nothing would be granted. */
export function grantedScopes(m: ConsentModel, state: SwitchState): string {
  const granted = new Set(m.signIn)
  for (const w of leaves(m)) if (effectiveOn(m, state, w)) for (const s of w.held) granted.add(s)
  return m.requested.filter((s) => granted.has(s)).join(' ')
}

/** [[CORE673]]: the account can approve nothing the app asks for besides signing in: every switch is disabled (and there is at least one). */
export function nothingHeld(m: ConsentModel): boolean {
  const all = m.areas.flatMap((a) => a.switches)
  return all.length > 0 && all.every((w) => w.disabled)
}
