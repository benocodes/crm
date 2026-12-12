// The markdown twins of the generated API reference: one page per starlight-openapi HTML page (the schema overview and
// each operation), built from the same OpenAPI document. No Astro imports, so it is unit-testable.
import { slug } from 'github-slugger'
import type { MarkdownPage } from './lib-markdown'

type Json = Record<string, unknown>
type Schema = Json & {
  type?: string | string[]
  format?: string
  anyOf?: Schema[]
  oneOf?: Schema[]
  items?: Schema
  enum?: unknown[]
}
type Parameter = { name: string; in: string; required?: boolean; description?: string; schema?: Schema }
type MediaType = { schema?: Schema }
type Response = { description?: string; content?: Record<string, MediaType> }
type Operation = Json & {
  operationId?: string
  summary?: string
  description?: string
  tags?: string[]
  security?: Record<string, string[]>[]
  parameters?: Parameter[]
  requestBody?: { required?: boolean; description?: string; content?: Record<string, MediaType> }
  responses?: Record<string, Response>
}
export type OpenApiDocument = {
  info: { title: string; version?: string; description?: string }
  paths?: Record<string, Record<string, unknown>>
  webhooks?: Record<string, Record<string, unknown>>
  security?: Record<string, string[]>[]
  components?: { securitySchemes?: Record<string, Json> }
}

// starlight-openapi's order and method list (libs/operation.ts), so duplicate-id slugs come out the same.
const METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'] as const
const DEFAULT_TAG = 'Operations'

type Op = { id: string; method: string; path?: string; operation: Operation; tag: string; title: string }

/**
 * The page ids starlight-openapi gives a document's pages (libs/route.ts, libs/operation.ts): `<base>` for the overview,
 * `<base>/operations/<slug(operationId)>` per operation (plus `/<method>` when two methods of a path share an id), and
 * `<base>/webhooks/<slug(operationId)>`. starlight-openapi does not export these helpers; the build check
 * (scripts/check-markdown-twins.mjs) fails if an HTML page and its twin ever disagree.
 */
function operations(base: string, document: OpenApiDocument): Op[] {
  const basePath = base
    .split('/')
    .map((part) => slug(part))
    .join('/')
  const ops: Op[] = []
  const seen = new Set<string>()
  for (const [path, item] of Object.entries(document.paths ?? {})) {
    const ids = METHODS.map((m) => (item[m] ? ((item[m] as Operation).operationId ?? path) : undefined))
    for (const [index, method] of METHODS.entries()) {
      const operationId = ids[index]
      if (!operationId) continue
      const operation = item[method] as Operation
      const duplicate = ids.filter((id) => id === operationId).length > 1
      const id = `${basePath}/operations/${slug(operationId)}${duplicate ? `/${slug(method)}` : ''}`
      if (seen.has(id)) continue
      seen.add(id)
      const title = operation.summary ?? (duplicate ? `${operationId} (${method.toUpperCase()})` : operationId)
      ops.push({ id, method, path, operation, tag: operation.tags?.[0] ?? DEFAULT_TAG, title })
    }
  }
  for (const [key, item] of Object.entries(document.webhooks ?? {})) {
    for (const method of METHODS) {
      const operation = item[method] as Operation | undefined
      if (!operation) continue
      const operationId = operation.operationId ?? key
      ops.push({
        id: `${basePath}/webhooks/${slug(operationId)}`,
        method,
        operation,
        tag: 'Webhooks',
        title: operation.summary ?? operationId,
      })
    }
  }
  return ops
}

const cell = (text: string | undefined): string =>
  (text ?? '')
    .replace(/\r?\n+/g, ' ')
    .replace(/\|/g, '\\|')
    .trim()
const json = (value: unknown): string => `\`\`\`json\n${JSON.stringify(value, null, 2)}\n\`\`\``
const endpoint = (op: Op): string =>
  `${op.method.toUpperCase()} ${op.path ?? `(webhook ${op.operation.operationId ?? ''})`}`

/** A short type label for a parameter table: `string (uuid)`, `integer`, `string | string[]`. */
export function typeLabel(schema: Schema | undefined): string {
  if (!schema) return ''
  const alternatives = schema.anyOf ?? schema.oneOf
  if (alternatives) return alternatives.map(typeLabel).join(' | ')
  if (schema.enum) return schema.enum.map((v) => JSON.stringify(v)).join(' | ')
  const types = Array.isArray(schema.type) ? schema.type : schema.type ? [schema.type] : []
  const label = types.map((t) => (t === 'array' ? `${typeLabel(schema.items) || 'unknown'}[]` : t)).join(' | ')
  return schema.format ? `${label} (${schema.format})` : label
}

function authentication(document: OpenApiDocument, operation: Operation): string {
  const requirements = operation.security ?? document.security
  if (!requirements || requirements.length === 0) return 'none'
  const schemes = document.components?.securitySchemes ?? {}
  const describe = (name: string): string => {
    const scheme = schemes[name] as { type?: string; scheme?: string; in?: string; name?: string } | undefined
    if (scheme?.type === 'http' && scheme.scheme === 'bearer') return 'Bearer token (`Authorization: Bearer <token>`)'
    if (scheme?.type === 'apiKey') return `API key in ${scheme.in} \`${scheme.name}\``
    return `\`${name}\``
  }
  return requirements.map((r) => Object.keys(r).map(describe).join(' and ') || 'none').join(', or ')
}

function proposal(operation: Operation): string | undefined {
  const p = operation['x-vibase-proposal'] as
    | { eligible?: boolean; request_scope?: string; reason?: string }
    | undefined
  if (!p) return undefined
  if (p.eligible) {
    return `can be proposed for approval instead of run directly${p.request_scope ? ` (scope \`${p.request_scope}\`)` : ''}`
  }
  return `cannot be proposed for approval${p.reason ? ` (${p.reason})` : ''}`
}

function scopeLine(operation: Operation): string | undefined {
  const s = operation['x-vibase-scope'] as { required?: string | null; also?: string } | undefined
  if (!s) return undefined
  if (s.required === null || s.required === undefined) return 'authority decided by the target operation'
  return `\`${s.required}\`${s.also ? `, or \`${s.also}\`` : ''}`
}

function operationBody(document: OpenApiDocument, op: Op): string {
  const { operation } = op
  const lines: string[] = [`\`${endpoint(op)}\``, '']
  const facts = [
    operation.operationId && `- Operation: \`${operation.operationId}\``,
    `- Tag: \`${op.tag}\``,
    `- Authentication: ${authentication(document, operation)}`,
    scopeLine(operation) && `- Scope: ${scopeLine(operation)}`,
    proposal(operation) && `- Approval: ${proposal(operation)}`,
  ].filter(Boolean) as string[]
  lines.push(...facts)
  if (operation.description) lines.push('', operation.description.trim())

  const parameters = operation.parameters ?? []
  for (const location of ['path', 'query', 'header', 'cookie']) {
    const group = parameters.filter((p) => p.in === location)
    if (group.length === 0) continue
    lines.push('', `## ${location[0]?.toUpperCase()}${location.slice(1)} parameters`, '')
    lines.push('| Name | Type | Required | Description |', '| --- | --- | --- | --- |')
    for (const p of group) {
      const description = p.description ?? p.schema?.description
      lines.push(
        `| \`${p.name}\` | ${cell(typeLabel(p.schema))} | ${p.required ? 'yes' : 'no'} | ${cell(description as string | undefined)} |`,
      )
    }
  }

  const body = operation.requestBody
  if (body?.content) {
    lines.push('', '## Request body', '')
    if (body.description) lines.push(body.description.trim(), '')
    for (const [mediaType, media] of Object.entries(body.content)) {
      lines.push(
        `\`${mediaType}\`${body.required ? ', required' : ', optional'}. Schema:`,
        '',
        json(media.schema ?? {}),
        '',
      )
    }
    lines.pop()
  }

  const responses = Object.entries(operation.responses ?? {})
  if (responses.length > 0) {
    lines.push('', '## Responses')
    for (const [status, response] of responses) {
      lines.push('', `### ${status}${response.description ? ` ${response.description}` : ''}`)
      for (const [mediaType, media] of Object.entries(response.content ?? {})) {
        lines.push('', `\`${mediaType}\`. Schema:`, '', json(media.schema ?? {}))
      }
    }
  }

  const vendorFields = Object.entries(operation).filter(
    ([key]) => key.startsWith('x-') && key !== 'x-vibase-proposal' && key !== 'x-vibase-scope',
  )
  for (const [key, value] of vendorFields) lines.push('', `## \`${key}\``, '', json(value))
  return lines.join('\n')
}

function overviewBody(document: OpenApiDocument, ops: Op[]): string {
  const lines: string[] = []
  if (document.info.version) lines.push(`Version: \`${document.info.version}\``, '')
  if (document.info.description) lines.push(document.info.description.trim(), '')
  lines.push('## Operations')
  const tags = [...new Set(ops.map((op) => op.tag))]
  for (const tag of tags) {
    lines.push('', `### ${tag}`, '')
    for (const op of ops.filter((o) => o.tag === tag)) {
      // A site-absolute link to the HTML page: renderMarkdown turns it into the absolute `.md` twin.
      lines.push(`- [${op.title}](/${op.id}/): \`${endpoint(op)}\``)
    }
  }
  return lines.join('\n')
}

/** The markdown twins of one OpenAPI document's reference pages: its overview first, then every operation. */
export function openApiMarkdownPages(base: string, document: OpenApiDocument): MarkdownPage[] {
  const ops = operations(base, document)
  const basePath = base
    .split('/')
    .map((part) => slug(part))
    .join('/')
  return [
    {
      id: basePath,
      title: document.info.title,
      description: `Every operation of the ${document.info.title}, by tag, with a link to its markdown page.`,
      body: overviewBody(document, ops),
    },
    ...ops.map((op) => ({
      id: op.id,
      title: op.title,
      description: `\`${endpoint(op)}\`${op.operation.operationId ? ` (\`${op.operation.operationId}\`)` : ''}`,
      body: operationBody(document, op),
    })),
  ]
}
