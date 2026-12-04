import { codecs, type ColumnKind } from '@vibase/storage'
import type { Actor } from '../auth/types.js'
import { ApiError } from '../errors.js'
import { parseInput, parseListQuery } from '../resources/define.js'
import type { SortRequest } from '../resources/sort-cursor.js'
import { applyBagPatch, type BagPatch } from './additional-props.js'
import { columnKindsOf, type PreparedResource, type Values } from './definition.js'

// Pure preparation of a write or a list query: validation, the agent-field check and normalization.
// No I/O, no clock, synchronous ([[CORE35]] D3 extension 1). Messages and statuses are the old ones.

const kindsOf = (def: PreparedResource): Record<string, ColumnKind> => columnKindsOf(def) as Record<string, ColumnKind>

/** Canonical stored forms: lowercase UUID text, ISO-8601 UTC timestamps. Other values are untouched. */
function normalize(def: PreparedResource, values: Values): Values {
  const kinds = kindsOf(def)
  const out: Values = {}
  for (const [key, value] of Object.entries(values)) {
    if (typeof value === 'string' && kinds[key] === 'uuid') out[key] = value.toLowerCase()
    else if (typeof value === 'string' && kinds[key] === 'timestamp') out[key] = codecs.timestamp.write(value)
    else out[key] = value
  }
  return out
}

function checkAgentFields(def: PreparedResource, actor: Actor, input: Values): void {
  if (actor.kind !== 'agent') return
  const writable = new Set(
    def.agentWritable ?? [...Object.keys(def.create?.shape ?? {}), ...Object.keys(def.update?.shape ?? {})],
  )
  const denied = Object.keys(input).filter((k) => !writable.has(k))
  if (denied.length > 0) throw new ApiError(400, 'field_not_writable', `agents may not write: ${denied.join(', ')}`)
}

export function prepareCreate(def: PreparedResource, actor: Actor, input: unknown): Values {
  if (!def.create) throw new Error(`${def.name} has no create schema`)
  const parsed = parseInput(def.create, input)
  checkAgentFields(def, actor, parsed)
  const values = normalize(def, parsed)
  // [[CORE318]] D4: on create the bag patch applies to an empty bag, so a key given null is simply absent.
  if (values.additional_props !== undefined)
    values.additional_props = applyBagPatch({}, values.additional_props as BagPatch)
  return values
}

/** [[CORE130]] D3, D9: a create-only field in an update body is refused by name, before the (strict) update schema sees it. */
export function checkCreateOnly(def: PreparedResource, input: unknown): void {
  if (!def.createOnly || input === null || typeof input !== 'object' || Array.isArray(input)) return
  for (const [field, hint] of Object.entries(def.createOnly)) {
    if (field in input)
      throw new ApiError(400, 'validation_error', `${field} cannot be changed after creation${hint ? `; ${hint}` : ''}`)
  }
}

export function prepareUpdate(def: PreparedResource, actor: Actor, input: unknown): Values {
  if (!def.update) throw new Error(`${def.name} has no update schema`)
  checkCreateOnly(def, input)
  const parsed = parseInput(def.update, input)
  checkAgentFields(def, actor, parsed)
  return normalize(def, parsed)
}

export function prepareListQuery(
  def: PreparedResource,
  raw: {
    after?: unknown
    limit?: unknown
    sort?: unknown
    order?: unknown
    state?: unknown
    filters?: Record<string, string | readonly string[]>
  },
): {
  after: string | null
  limit: number
  filters: Record<string, unknown>
  sort: SortRequest | null
  deleted?: true
} {
  const q = parseListQuery(def, raw)
  return {
    after: q.after === null ? null : q.after.toLowerCase(),
    limit: q.limit,
    filters: normalize(def, q.filters),
    sort: q.sort,
    ...(q.deleted ? { deleted: q.deleted } : {}),
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** A path id that is not a UUID is simply "not found" (old behaviour); the canonical form is lowercase. */
export function canonicalId(def: PreparedResource, id: string): string {
  if (!UUID.test(id)) throw new ApiError(404, 'not_found', `${def.eventName} not found`)
  return id.toLowerCase()
}
