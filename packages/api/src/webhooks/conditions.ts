import { ApiError } from '../errors.js'
import type { FeedEvent } from '../events/feed.js'
import type { Registry } from '../registry.js'
import { plainEqualities } from '../resources/define.js'
import {
  matchCondition,
  parseConditions,
  type ColumnFilterSpec,
  type Condition,
  type FieldConditions,
} from '../storage/column-filters.js'
import { agentScopeSet } from './crm-reads.js'
import type { WebhookConditionSet, WebhookConditions } from './port.js'

// [[API1032]] D2 to D5: a subscription's `where` and `becomes`. Written in the list filter grammar and parsed by the list's own parser with each field's `ColumnFilterSpec`; `checkConditions` is
// the write-time check (what a subscription may filter on), `conditionMatcher` the dispatch-time evaluation on the event as the agent may read it.

/** [[API1032]] D2: at most this many fields in one condition set; the list grammar's own limit of 4 conditions a field applies inside it. */
export const MAX_CONDITION_FIELDS = 10
/** The keys of a subscription's conditions, in the order they are stored; a later `changed` sits beside them ([[API1032]] D1). */
export const CONDITION_KEYS = ['where', 'becomes'] as const
type ConditionKey = (typeof CONDITION_KEYS)[number]

const resourceOf = (type: string): string => type.slice(0, Math.max(0, type.indexOf('.')))
const actionOf = (type: string, resourceType: string): string => type.slice(resourceType.length + 1)
const definitionOf = (registry: Registry, resourceType: string) =>
  registry.resources().find((d) => d.eventName === resourceType)
const specOf = (registry: Registry, resourceType: string, field: string): ColumnFilterSpec | undefined => {
  const filters = definitionOf(registry, resourceType)?.columnFilters as
    | Readonly<Record<string, ColumnFilterSpec>>
    | undefined
  return filters !== undefined && Object.hasOwn(filters, field) ? filters[field] : undefined
}
const listOf = (c: FieldConditions): readonly Condition[] => (Array.isArray(c) ? c : [c as Condition])

/**
 * [[API1032]] D4: what a subscription may filter on, judged when it is created or updated, for every type in `types`: each field is a column filter of the type's resource and in the event image (no
 * derived field), its conditions parse for that field's spec as a list call's would (siblings: the plain equalities of the same set), a content field needs the scope the owning agent holds, and
 * `becomes` needs an `after` image (the `deleted` action has none). Every refusal is `400 validation_error` naming the key, the type and the field. `agent` holds the grants the subscription is judged by.
 */
export function checkConditions(
  registry: Registry,
  agent: { id: string; scopes: readonly string[] },
  types: readonly string[],
  conditions: WebhookConditions | null,
): void {
  if (conditions === null) return
  const scopes = agentScopeSet(registry, agent.scopes)
  for (const key of CONDITION_KEYS) {
    const set = conditions[key]
    if (set === undefined) continue
    const fields = Object.keys(set)
    if (fields.length === 0)
      throw new ApiError(400, 'validation_error', `${key} is empty: name at least one field, or send null for none`)
    const siblings = plainEqualities(set)
    for (const type of types) {
      const resourceType = resourceOf(type)
      const refuse = (message: string) => new ApiError(400, 'validation_error', `${key} on ${type}: ${message}`)
      if (fields.length > MAX_CONDITION_FIELDS) throw refuse(`${fields.length} fields, at most ${MAX_CONDITION_FIELDS}`)
      if (key === 'becomes' && actionOf(type, resourceType) === 'deleted')
        throw refuse('a deleted event has no after image, so nothing can become true on it')
      const def = definitionOf(registry, resourceType)
      for (const field of fields) {
        if (def !== undefined && Object.hasOwn(def.derived ?? {}, field))
          throw refuse(`filter ${field}: a derived field is in no event image`)
        const spec = specOf(registry, resourceType, field)
        if (spec === undefined) throw refuse(`filter ${field}: not a filterable column of ${resourceType} events`)
        const content = def?.content
        if (content?.fields.includes(field) && !scopes.has(content.requires))
          throw refuse(
            `filter ${field}: the owning agent needs ${content.requires.resource}:${content.requires.action} to read it`,
          )
        try {
          parseConditions(field, spec, set[field], siblings)
        } catch (err) {
          if (err instanceof ApiError) throw refuse(err.message)
          throw err
        }
      }
    }
  }
}

/**
 * [[API1032]] D3: whether one event satisfies a subscription's conditions. `event` is the event as the subscribing agent may read it (`eventFor`), so a field it cannot read is absent and matches
 * nothing. `where` holds when the record (`after`, or `before` when `after` is null) matches every condition; `becomes` when `after` matches and the event is a `created` one, or has a `before`
 * that does not match (an event with an `after`, no `before` and another action is not a business change); with both keys both must hold. Stored conditions that no longer parse, or name no
 * filter of the event's resource, match nothing: dispatch must move on, never throw. Parsing is cached per resource type.
 */
export function conditionMatcher(registry: Registry, conditions: WebhookConditions): (event: FeedEvent) => boolean {
  type Parsed = ReadonlyArray<{ field: string; spec: ColumnFilterSpec; list: readonly Condition[] }>
  const cache = new Map<string, Parsed | null>()
  const parsedFor = (key: ConditionKey, resourceType: string): Parsed | null => {
    const at = `${key}:${resourceType}`
    if (cache.has(at)) return cache.get(at)!
    let out: Parsed | null = null
    try {
      const set: WebhookConditionSet = conditions[key] ?? {}
      const siblings = plainEqualities(set)
      out = Object.entries(set).map(([field, raw]) => {
        const spec = specOf(registry, resourceType, field)
        if (spec === undefined) throw new Error('no such filter')
        return { field, spec, list: listOf(parseConditions(field, spec, raw, siblings)) }
      })
    } catch {
      out = null
    }
    cache.set(at, out)
    return out
  }
  const holds = (key: ConditionKey, resourceType: string, image: unknown): boolean => {
    const parsed = parsedFor(key, resourceType)
    if (parsed === null || typeof image !== 'object' || image === null) return false
    const record = image as Record<string, unknown>
    return parsed.every(({ field, spec, list }) => list.every((c) => matchCondition(spec, c, record[field])))
  }
  return (event) => {
    const resourceType = event.resource_type
    if (conditions.where !== undefined && !holds('where', resourceType, event.after ?? event.before)) return false
    if (conditions.becomes !== undefined) {
      if (!holds('becomes', resourceType, event.after)) return false
      if (actionOf(event.type, resourceType) !== 'created') {
        if (event.before === null || event.before === undefined) return false
        if (holds('becomes', resourceType, event.before)) return false
      }
    }
    return true
  }
}
