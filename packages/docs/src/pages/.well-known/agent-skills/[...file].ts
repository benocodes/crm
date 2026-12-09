import { resolve } from 'node:path'
import type { APIRoute, GetStaticPaths } from 'astro'
import { buildSkills } from '../../../agent-skills'

// The Agent Skills discovery index and the skills it lists, generated from the repo's `skills/` folder (the one source).
// Astro runs from the docs package root, as in markdown-pages.ts.
const built = () => buildSkills(resolve(process.cwd(), '../../skills'))

const TYPES: [string, string][] = [
  ['.json', 'application/json'],
  ['.md', 'text/markdown; charset=utf-8'],
  ['.tar.gz', 'application/gzip'],
]

export const getStaticPaths: GetStaticPaths = () => [
  { params: { file: 'index.json' } },
  ...[...built().files.keys()].map((file) => ({ params: { file } })),
]

export const GET: APIRoute = ({ params }) => {
  const file = params.file as string
  const { index, files } = built()
  const body = file === 'index.json' ? `${JSON.stringify(index, null, 2)}\n` : files.get(file)
  if (body === undefined) return new Response('Not found', { status: 404 })
  const type = TYPES.find(([ext]) => file.endsWith(ext))?.[1] ?? 'application/octet-stream'
  return new Response(body, { headers: { 'Content-Type': type } })
}
