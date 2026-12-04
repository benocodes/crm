// The one list of pages that have a `.md` twin. The `.md` endpoint builds exactly these, and every link to a twin (the
// "View as Markdown" buttons, rel="alternate", llms.txt) checks this list, so no page links to a twin that was not built.
// The route entry's `filePath` cannot decide it: Starlight's `<StarlightPage>`, which starlight-openapi renders the API
// reference with, gives every virtual page a fabricated `<docs>/<id>.md` filePath (#846).
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { getCollection } from 'astro:content'
import { type DocEntry, fromEntry, isMarkdownEntry, type MarkdownPage } from './lib-markdown'
import { type OpenApiDocument, openApiMarkdownPages } from './openapi-markdown'
import { openApiSchemas } from './openapi-schemas.mjs'

export type MarkdownPages = {
  /** The hand-written pages, in collection order. */
  content: MarkdownPage[]
  /** The API reference twins, one group per OpenAPI document, in `openApiSchemas` order. */
  api: { label: string; base: string; pages: MarkdownPage[] }[]
  all: MarkdownPage[]
  ids: ReadonlySet<string>
}

let cached: Promise<MarkdownPages> | undefined

async function load(): Promise<MarkdownPages> {
  const content = (await getCollection('docs'))
    .map((e) => e as unknown as DocEntry)
    .filter(isMarkdownEntry)
    .map(fromEntry)
  // Paths in openApiSchemas are relative to the docs package root, as starlight-openapi reads them; Astro runs there.
  const api = await Promise.all(
    openApiSchemas.map(async ({ label, base, schema }) => {
      const document = JSON.parse(await readFile(resolve(process.cwd(), schema), 'utf8')) as OpenApiDocument
      return { label, base, pages: openApiMarkdownPages(base, document) }
    }),
  )
  const all = [...content, ...api.flatMap((group) => group.pages)]
  return { content, api, all, ids: new Set(all.map((page) => page.id)) }
}

export const markdownPages = (): Promise<MarkdownPages> => {
  cached ??= load()
  return cached
}

export const hasMarkdownTwin = async (id: string): Promise<boolean> => (await markdownPages()).ids.has(id)
