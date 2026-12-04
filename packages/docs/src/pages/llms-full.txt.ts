import type { APIRoute } from 'astro'
import { type MarkdownPage, renderMarkdown } from '../lib-markdown'
import { markdownPages } from '../markdown-pages'
import { sections } from '../nav.mjs'

// Every hand-written page in navigation order, one after another, for an agent that wants the documentation in one fetch.
// The API reference pages are left out (they would multiply the size): llms.txt links each one's markdown twin.
export const GET: APIRoute = async ({ site }) => {
  const origin = site ?? new URL('https://docs.vibase.ai')
  const { content, ids } = await markdownPages()
  const byId = new Map(content.map((page) => [page.id, page]))
  const ordered = sections
    .flatMap((s) => s.items.map((i) => byId.get(i.slug)))
    .filter((page): page is MarkdownPage => !!page)
  const body = ordered.map((page) => renderMarkdown(page, ids, origin)).join('\n\n---\n\n')
  return new Response(`${body}\n`, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } })
}
