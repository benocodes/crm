// Shared by the `.md` endpoint, llms.txt and llms-full.txt: turn a page into the markdown an agent reads.
export type DocEntry = { id: string; filePath?: string; body?: string; data: { title: string; description?: string } }

/** One markdown twin: a content page, or a page of the generated API reference (src/openapi-markdown.ts). */
export type MarkdownPage = { id: string; title: string; description?: string; body: string }

/** Only plain markdown pages get a `.md` twin; `.mdx` pages (the splash home) hold components. */
export const isMarkdownEntry = (e: DocEntry): boolean => (e.filePath ?? '').endsWith('.md')

export const fromEntry = (e: DocEntry): MarkdownPage => ({
  id: e.id,
  title: e.data.title,
  description: e.data.description,
  body: e.body ?? '',
})

export const mdPath = (id: string): string => `/${id}.md`

/** Rewrites site-absolute links to other twin pages (`/guides/cli/#x`) to their `.md` form, and makes them absolute. */
export function renderMarkdown(page: MarkdownPage, ids: ReadonlySet<string>, site: URL): string {
  const body = page.body.replace(/\]\((\/[^)\s#]*?)\/?(#[^)\s]*)?\)/g, (whole, path: string, hash?: string) => {
    const id = path.replace(/^\//, '')
    return ids.has(id) ? `](${new URL(mdPath(id), site).href}${hash ?? ''})` : whole
  })
  const html = new URL(`/${page.id}/`, site).href
  const description = page.description ? `\n> ${page.description}\n` : ''
  return `# ${page.title}\n${description}\nHTML version: ${html}\nDocs index for agents: ${new URL('/llms.txt', site).href}\n\n---\n\n${body.trim()}\n`
}
