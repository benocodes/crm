import { z } from 'zod'
import type { Scope } from '../scopes.js'
import { ASSOCIATION_RELATIONS } from '../vocabularies.js'
import { readActionOf, scopeResourceOf } from '../resources/define.js'
import { columnKindsOf, definePreparedResource, type PreparedResource } from '../storage/definition.js'

/**
 * The `associations` rows as a prepared definition ([[CORE62]] D12): the record, the table and the event name. It is NOT
 * registered as a generic resource (no generated CRUD): the four operations are hand-written because their shapes differ
 * (canonicalised create, oriented list, endpoint-aware reads). The definition serves their reads, events and the cascades.
 */
export const associations = definePreparedResource({
  surface: 'api',
  name: 'associations',
  eventName: 'association',
  table: 'associations',
  scopeResource: 'associations',
  operations: [],
  record: z.object({
    id: z.uuid(),
    a_type: z.string(),
    a_id: z.uuid(),
    b_type: z.string(),
    b_id: z.uuid(),
    relation: z.enum(ASSOCIATION_RELATIONS),
    created_by: z.uuid(),
    created_at: z.string(),
    updated_at: z.string(),
  }),
})
export type AssociationRecord = {
  id: string
  a_type: string
  a_id: string
  b_type: string
  b_id: string
  relation: (typeof ASSOCIATION_RELATIONS)[number]
  created_by: string
  created_at: string
  updated_at: string
}

/** One allowed endpoint type: a table of the registry whose definition says `associable: true`. */
export interface EndpointType {
  /** The table name: stored in `a_type`/`b_type`, and the only text that ever reaches SQL as an identifier. */
  readonly type: string
  /** The read scope needed to see rows of the type (a thread's is `messages:read_metadata`). */
  readonly read: Scope
  /** Whether rows have `deleted_at` (a thread has none: it is live when it exists). */
  readonly softDeletes: boolean
  /** [[CORE129]] D8: the only types this one may be linked to; absent means any associable type. */
  readonly neighbours?: readonly string[]
}

export type EndpointTypes = ReadonlyMap<string, EndpointType>

/** The associable set, derived from the definitions: the registry is the one list of allowed types (D4, D9). */
export function endpointTypesOf(defs: readonly PreparedResource<any, any>[]): EndpointTypes {
  // [[CORE915]] D2: the taggable set is read off the whole set of definitions, so a tag definition seen with a registry that serves a custom object has that object as a neighbour.
  const taggable = defs
    .filter((d) => d.associable && d.taggable)
    .map((d) => d.table as string)
    .sort()
  const out = new Map<string, EndpointType>()
  for (const def of defs) {
    if (!def.associable) continue
    const kinds = columnKindsOf(def)
    const neighbours = def.taggableNeighbours ? taggable : def.neighbours
    out.set(def.table, {
      type: def.table,
      read: { resource: scopeResourceOf(def), action: readActionOf(def) },
      softDeletes: 'deleted_at' in kinds,
      ...(neighbours ? { neighbours } : {}),
    })
  }
  return out
}

/** Canonical order of two endpoints ([[CORE62]] D2): by type, then id (ASCII lowercase UUIDs, so code-unit order is byte order). */
export type Endpoint = { type: string; id: string }
export const isBefore = (x: Endpoint, y: Endpoint): boolean => x.type < y.type || (x.type === y.type && x.id < y.id)

/** Whether the declared neighbour rules allow the pair: each end that lists neighbours must list the other. */
export const mayLink = (x: EndpointType, y: EndpointType): boolean =>
  (x.neighbours?.includes(y.type) ?? true) && (y.neighbours?.includes(x.type) ?? true)

/** Load-time check ([[CORE129]] D8): every declared neighbour is itself an associable type, so a typo or a dropped resource fails at startup. */
export function assertNeighbours(types: EndpointTypes): void {
  for (const t of types.values()) {
    for (const n of t.neighbours ?? [])
      if (!types.has(n)) throw new Error(`${t.type}: neighbour "${n}" is not an associable type`)
  }
}
