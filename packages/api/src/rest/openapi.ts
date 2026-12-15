import type { OpenAPIHono } from '@hono/zod-openapi'
import { describeEvents } from '../events/catalog.js'
import type { Operation, Registry } from '../registry.js'
import { fullPath } from '../surfaces.js'
import { aggregateDocument } from '../storage/aggregate.js'
import { proposalMeta } from '../proposal.js'
import { formatScope } from '../scopes.js'
import type { AppEnv } from './app.js'

/** `/tasks/{id}` -> `/tasks/:id`. */
export const honoPath = (path: string): string => path.replace(/\{(\w+)\}/g, ':$1')

/**
 * [[DX993]] D1: the scope an operation requires, for the generator and the API reference. `required` is `null` when the authority is the
 * target's and is decided in `prepare`; `also` is the second scope that passes the gate. Account operations need no scope and carry none.
 */
export function scopeMeta(op: Operation): { required: string | null; also?: string } | undefined {
  if (op.kind === 'account') return undefined
  return {
    required: op.scope === null ? null : formatScope(op.scope),
    ...(op.kind === 'tenant' && op.alsoScope ? { also: formatScope(op.alsoScope) } : {}),
  }
}

/** Describes one operation in the OpenAPI document; routing and validation live in the adapter. */
export function documentOperation(app: OpenAPIHono<AppEnv>, op: Operation): void {
  const { request, response } = op
  const json = (schema: unknown) => ({ content: { 'application/json': { schema } } })
  app.openAPIRegistry.registerPath({
    method: op.method,
    path: fullPath(op),
    operationId: op.name,
    summary: op.summary,
    description: op.description,
    tags: op.tags,
    security: [{ bearerAuth: [] }],
    // [[AGT8]] D40: every tenant operation says whether it can be proposed, and with which scope.
    ...(op.kind === 'tenant' ? { 'x-vibase-proposal': proposalMeta(op) } : {}),
    ...(op.kind === 'account' ? {} : { 'x-vibase-scope': scopeMeta(op) }),
    ...(op.aggregate ? { 'x-vibase-aggregate': aggregateDocument(op.aggregate) } : {}),
    request: {
      params: request?.params,
      query: request?.query,
      body: request?.body ? { required: op.optionalBody !== true, ...json(request.body) } : undefined,
    },
    responses: {
      [response.status]: {
        description: response.status === 204 ? 'No content' : 'Success',
        ...(op.output === 'binary'
          ? { content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } } }
          : response.schema
            ? json(response.schema)
            : {}),
      },
    },
  } as never)
}

/** [[DX990]] D3: the prefix of the component that holds a resource type's event image. */
const EVENT_IMAGE = 'event_image.'

/**
 * [[DX990]] D1: the event catalog in the document's OpenAPI 3.1 `webhooks` section: one `post` per event type, with no `operationId` (nothing here is
 * an operation of this API), its images named once per resource type.
 */
export function documentEvents(app: OpenAPIHono<AppEnv>, registry: Registry): void {
  const events = describeEvents(registry, (resourceType, image) =>
    app.openAPIRegistry.register(`${EVENT_IMAGE}${resourceType}`, image),
  )
  for (const event of events.values()) {
    app.openAPIRegistry.registerWebhook({
      method: 'post',
      path: event.type,
      summary: event.summary,
      // [[DX1035]] D10: the resource's list operation, which the SDK generator links the event type to.
      ...(event.listOperation ? { 'x-vibase-list': event.listOperation } : {}),
      request: { body: { required: true, content: { 'application/json': { schema: event.schema } } } },
      responses: { 200: { description: 'Any 2xx answer acknowledges the delivery.' } },
    } as never)
  }
}

/** The document without the event catalog and its image components: for a surface that has no events ([[DX990]] D1). */
export function withoutEvents<D extends { webhooks?: unknown; components?: { schemas?: Record<string, unknown> } }>(
  doc: D,
): D {
  const schemas = Object.entries(doc.components?.schemas ?? {}).filter(([name]) => !name.startsWith(EVENT_IMAGE))
  return { ...doc, webhooks: {}, components: { ...doc.components, schemas: Object.fromEntries(schemas) } }
}

export function registerSecurityScheme(app: OpenAPIHono<AppEnv>): void {
  app.openAPIRegistry.registerComponent('securitySchemes', 'bearerAuth', { type: 'http', scheme: 'bearer' })
}
