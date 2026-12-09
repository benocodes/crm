// After `astro build`: dist/.well-known/agent-skills/ must agree with the repo's skills/ folder. Independent of the generator
// (src/agent-skills.ts): it checks the emitted files, so a route that stops emitting or a stale digest fails the build.
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'

const dist = fileURLToPath(new URL('../dist/.well-known/agent-skills/', import.meta.url))
const skillsDir = fileURLToPath(new URL('../../../skills/', import.meta.url))
const problems = []
const folders = readdirSync(skillsDir, { withFileTypes: true })
  .filter((e) => e.isDirectory())
  .map((e) => e.name)
  .sort()

let index = { skills: [] }
if (!existsSync(join(dist, 'index.json'))) problems.push('index.json was not built')
else index = JSON.parse(readFileSync(join(dist, 'index.json'), 'utf8'))
if (index.$schema !== 'https://schemas.agentskills.io/discovery/0.2.0/schema.json')
  problems.push(`$schema is ${index.$schema}`)
const names = index.skills.map((s) => s.name)
if (JSON.stringify(names) !== JSON.stringify(folders)) problems.push(`index lists [${names}], skills/ has [${folders}]`)

for (const entry of index.skills) {
  const skillFile = join(skillsDir, entry.name, 'SKILL.md')
  if (!existsSync(skillFile)) continue
  const fm = parse(/^---\n([\s\S]*?)\n---\n/.exec(readFileSync(skillFile, 'utf8'))[1])
  if (entry.description !== fm.description.trim()) problems.push(`${entry.name}: description differs from SKILL.md`)
  const wantType = readdirSync(join(skillsDir, entry.name)).join() === 'SKILL.md' ? 'skill-md' : 'archive'
  if (entry.type !== wantType) problems.push(`${entry.name}: type ${entry.type}, expected ${wantType}`)
  const served = join(dist, entry.url.replace('/.well-known/agent-skills/', ''))
  if (!existsSync(served)) problems.push(`${entry.name}: ${entry.url} was not built`)
  else if (entry.digest !== `sha256:${createHash('sha256').update(readFileSync(served)).digest('hex')}`)
    problems.push(`${entry.name}: digest does not match ${entry.url}`)
}

if (problems.length > 0) {
  console.error(`Agent skills: ${problems.length} problem(s)\n${problems.map((p) => `  ${p}`).join('\n')}`)
  process.exit(1)
}
console.log(`Agent skills: ${index.skills.length} skills, index and digests match skills/`)
