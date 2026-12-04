import type { APIRoute, GetStaticPaths } from 'astro'
import { type MarkdownPage, renderMarkdown } from '../lib-markdown'
import { markdownPages } from '../markdown-pages'

export const getStaticPaths: GetStaticPaths = async () => {
  const { all } = await markdownPages()
  return all.map((page) => ({ params: { slug: page.id }, props: { page } }))
}

export const GET: APIRoute = async ({ props, site }) => {
  const { page } = props as { page: MarkdownPage }
  const { ids } = await markdownPages()
  const body = renderMarkdown(page, ids, site ?? new URL('https://docs.vibase.ai'))
  return new Response(body, { headers: { 'Content-Type': 'text/markdown; charset=utf-8' } })
}
