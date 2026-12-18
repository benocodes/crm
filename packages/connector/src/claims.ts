import type { Claim, ProviderEvent } from './types.js'

/** A dotted path into the event: `a.b` is `event.a.b`; anything that is not an object on the way is no value. */
function valueAt(event: ProviderEvent, path: string): unknown {
  let at: unknown = event
  for (const part of path.split('.')) {
    if (at === null || typeof at !== 'object' || Array.isArray(at)) return undefined
    at = (at as Record<string, unknown>)[part]
  }
  return at
}

const isScalar = (v: unknown): v is string | number | boolean =>
  typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean'

/**
 * D8: an event matches a claim when every `where` key's value (a dotted path into the event) is in its list. A claim with no `where` matches every event of its
 * provider; no claim at all (a connector with no `receives`) matches none. Only scalars match, compared as their string.
 */
export function matchesClaim(claim: Claim | undefined, event: ProviderEvent): boolean {
  if (claim === undefined) return false
  return Object.entries(claim.where ?? {}).every(([path, accepted]) => {
    const value = valueAt(event, path)
    return isScalar(value) && accepted.includes(String(value))
  })
}

/**
 * D8: two claims of one provider intersect unless some key appears in both with disjoint lists (then no event can match both). A key in only one claim does not
 * separate them. A connector with no claim never intersects. The caller compares only the connectors of one provider.
 */
export function claimsIntersect(a: Claim | undefined, b: Claim | undefined): boolean {
  if (a === undefined || b === undefined) return false
  const left = a.where ?? {}
  const right = b.where ?? {}
  for (const [key, list] of Object.entries(left)) {
    const other = right[key]
    if (other !== undefined && !list.some((v) => other.includes(v))) return false
  }
  return true
}

/**
 * D18: the one connector whose claim matches the event, or undefined when nobody claims it. The deploy refuses intersecting claims of one provider (D8), so at most one of a provider's connectors matches; given
 * an intersecting list anyway, the first in list order answers. The caller passes the connectors of ONE provider.
 */
export function routeEvent<C extends { readonly id: string; readonly receives?: Claim }>(
  connectors: readonly C[],
  event: ProviderEvent,
): C | undefined {
  return connectors.find((c) => matchesClaim(c.receives, event))
}
