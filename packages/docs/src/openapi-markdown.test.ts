import { describe, expect, it } from 'vitest'
import { renderMarkdown } from './lib-markdown'
import { type OpenApiDocument, openApiMarkdownPages, typeLabel } from './openapi-markdown'

const document: OpenApiDocument = {
  info: { title: 'Test API', version: '1.2.3' },
  components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } } },
  paths: {
    '/api/v1/events/{id}': {
      get: {
        operationId: 'events.get',
        summary: 'Get one event',
        tags: ['events'],
        security: [{ bearerAuth: [] }],
        'x-vibase-proposal': { eligible: false, reason: 'read-only operation' },
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        responses: {
          '200': { description: 'Success', content: { 'application/json': { schema: { type: 'object' } } } },
        },
      },
    },
    // Two methods of one path sharing an id: starlight-openapi adds the method to the slug.
    '/things': {
      get: { operationId: 'things', tags: ['things'] },
      post: {
        operationId: 'things',
        tags: ['things'],
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object' } } } },
      },
    },
    // No operationId: the path is the id.
    '/no-id': { delete: { tags: ['things'] } },
  },
  webhooks: { 'record.created': { post: { summary: 'Record created' } } },
}

describe('openApiMarkdownPages', () => {
  const pages = openApiMarkdownPages('api-reference/records', document)
  const byId = new Map(pages.map((page) => [page.id, page]))

  it('gives each page the id starlight-openapi gives its HTML page', () => {
    expect(pages.map((page) => page.id)).toEqual([
      'api-reference/records',
      'api-reference/records/operations/eventsget',
      'api-reference/records/operations/things/get',
      'api-reference/records/operations/things/post',
      'api-reference/records/operations/no-id',
      'api-reference/records/webhooks/recordcreated',
    ])
  })

  it('titles a page by summary, else operationId, with the method when the id is shared', () => {
    expect(byId.get('api-reference/records/operations/eventsget')?.title).toBe('Get one event')
    expect(byId.get('api-reference/records/operations/things/post')?.title).toBe('things (POST)')
  })

  it('renders the endpoint, auth, approval, parameters and response schema of an operation', () => {
    const body = byId.get('api-reference/records/operations/eventsget')?.body ?? ''
    expect(body).toContain('`GET /api/v1/events/{id}`')
    expect(body).toContain('- Authentication: Bearer token')
    expect(body).toContain('- Approval: cannot be proposed for approval (read-only operation)')
    expect(body).toContain('| `id` | string (uuid) | yes |  |')
    expect(body).toContain('### 200 Success')
    expect(body).toContain('"type": "object"')
  })

  it('links the overview to every operation, rewritten to absolute twins when rendered', () => {
    const overview = byId.get('api-reference/records')
    if (!overview) throw new Error('no overview page')
    const rendered = renderMarkdown(overview, new Set(pages.map((p) => p.id)), new URL('https://docs.example'))
    for (const page of pages.slice(1)) expect(rendered).toContain(`](https://docs.example/${page.id}.md)`)
  })
})

describe('typeLabel', () => {
  it('labels unions, arrays, nullable types and formats', () => {
    expect(typeLabel({ anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] })).toBe(
      'string | string[]',
    )
    expect(typeLabel({ type: ['string', 'null'], format: 'uuid' })).toBe('string | null (uuid)')
    expect(typeLabel({ enum: ['asc', 'desc'] })).toBe('"asc" | "desc"')
  })
})
