import { z } from 'zod'
import type { AnyResource, Registry } from '../registry.js'

// [[DX990]] D1, D3, D4: what each event of the catalog looks like, as zod: the schemas the `api` OpenAPI document publishes in its `webhooks`
// section. The catalog itself (which types there are) is the registry's (`Registry.eventCatalog`).

export interface EventDescription {
  /** `<resource_type>.<action>`. */
  type: string
  resourceType: string
  /** One line: when the event is sent. */
  summary: string
  /** The record `before` and `after` carry, one schema shared by every action of the resource type. */
  image: z.ZodType
  /** The event as `events.get` and a webhook delivery show it. */
  schema: z.ZodObject
  /** [[DX1035]] D10: the operation id of the resource's list (`deals.list`), whose column filters a condition on this event may use; absent when the resource has none. */
  listOperation?: string
}

/**
 * [[DX990]] D3: the record an event of a definition carries: its composed record (a custom object's fields and a built-in's `__c` fields are in it)
 * without the derived fields, which no event holds, and with its content fields optional (absent for a caller below the content scope, [[API514]] D11).
 * A type with no definition has an untyped image.
 */
function imageOf(def: AnyResource | undefined): z.ZodType {
  if (!def) return z.record(z.string(), z.unknown())
  const content = new Set<string>(def.content?.fields)
  return z.object(
    Object.fromEntries(
      Object.entries(def.record.shape as Record<string, z.ZodType>)
        .filter(([field]) => !(field in (def.derived ?? {})))
        .map(([field, schema]) => [
          field,
          content.has(field) && !schema.safeParse(undefined).success ? schema.optional() : schema,
        ]),
    ),
  )
}

/** The actions whose summary says more than the action's name does. */
const SUMMARIES: Record<string, string> = {
  'contact.merged': 'A contact was merged into another and removed (contacts.merge); after is the removed contact.',
  'deal.stage_changed': 'A deal moved to another stage (deals.move_stage).',
}
const summaryOf = (resourceType: string, action: string) =>
  SUMMARIES[`${resourceType}.${action}`] ?? `A ${resourceType} record was ${action}.`

/**
 * [[DX990]] D4: which image may be null, by action. A `created` event has no `before`, a `deleted` one no `after`. Any other may lack a `before`
 * (an erasure's updates carry none: it would name the person) and always has an `after`.
 * A union with null, not `.nullable()`: the document generator writes a nullable reference as an `allOf` that null cannot satisfy.
 */
function imagesOf(action: string, image: z.ZodType) {
  const orNull = z.union([image, z.null()])
  if (action === 'created') return { before: z.null(), after: image }
  if (action === 'deleted') return { before: orNull, after: z.null() }
  return { before: orNull, after: image }
}

/**
 * Every event of the registry's catalog, by type. `name` lets the caller register each resource type's image (as an OpenAPI component) and give
 * back the schema the events then refer to.
 */
export function describeEvents(
  registry: Registry,
  name: (resourceType: string, image: z.ZodType) => z.ZodType = (_, image) => image,
): ReadonlyMap<string, EventDescription> {
  const out = new Map<string, EventDescription>()
  const defs = new Map(registry.resources().map((d) => [d.eventName, d]))
  const operations = new Set(registry.operations().map((o) => o.name))
  for (const [resourceType, actions] of registry.eventCatalog()) {
    const image = imageOf(defs.get(resourceType))
    const named = name(resourceType, image)
    const list = defs.has(resourceType) ? `${defs.get(resourceType)!.name}.list` : undefined
    const listOperation = list !== undefined && operations.has(list) ? list : undefined
    for (const action of actions) {
      const type = `${resourceType}.${action}`
      out.set(type, {
        type,
        resourceType,
        summary: summaryOf(resourceType, action),
        ...(listOperation ? { listOperation } : {}),
        image,
        schema: z.object({
          id: z.uuid(),
          type: z.enum([type]),
          resource_type: z.enum([resourceType]),
          resource_id: z.uuid(),
          actor_id: z.uuid(),
          ...imagesOf(action, named),
          created_at: z.string(),
        }),
      })
    }
  }
  return out
}

/** [[DX1016]]: the `<resource_type>.<action>` names of the catalog, the keys of the `api` document's `webhooks` map: one source for both. */
export function eventTypeNames(registry: Registry): string[] {
  return [...describeEvents(registry).keys()]
}
