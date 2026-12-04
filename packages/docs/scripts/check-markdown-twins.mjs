// After `astro build`: every markdown twin a built page links to must exist in dist/, and every API reference page must
// have one. Guards #846 (the API reference linked to `.md` twins that were never built) and drift between
// starlight-openapi's page slugs and the ones src/openapi-markdown.ts derives.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const dist = fileURLToPath(new URL('../dist/', import.meta.url))
const htmlFiles = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? htmlFiles(join(dir, e.name)) : e.name.endsWith('.html') ? [join(dir, e.name)] : [],
  )

const problems = []
let links = 0
let apiPages = 0
for (const file of htmlFiles(dist)) {
  const html = readFileSync(file, 'utf8')
  const page = `/${relative(dist, file).split(sep).join('/')}`
  for (const [, target] of html.matchAll(/(?:href|data-md)="(\/[^"#?]*\.md)"/g)) {
    links++
    if (!existsSync(join(dist, target))) problems.push(`${page} links to ${target}, which was not built`)
  }
  if (page.startsWith('/api-reference/') && page !== '/api-reference/overview/index.html') {
    apiPages++
    const twin = `${page.replace(/\/index\.html$/, '')}.md`
    if (!existsSync(join(dist, twin))) problems.push(`${page} has no markdown twin ${twin}`)
  }
}

if (problems.length > 0) {
  console.error(`Markdown twins: ${problems.length} problem(s)\n${problems.map((p) => `  ${p}`).join('\n')}`)
  process.exit(1)
}
console.log(`Markdown twins: ${links} links resolve; all ${apiPages} API reference pages have a twin`)
