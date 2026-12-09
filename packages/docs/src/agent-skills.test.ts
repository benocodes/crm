import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { gunzipSync } from 'node:zlib'
import { parse } from 'yaml'
import { buildSkills, SCHEMA } from './agent-skills'

const SKILLS = new URL('../../../skills/', import.meta.url).pathname
const sha = (bytes: Buffer) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`
const folders = readdirSync(SKILLS, { withFileTypes: true })
  .filter((e) => e.isDirectory())
  .map((e) => e.name)
  .sort()

describe('the discovery index over the repo skills', () => {
  const { index, files } = buildSkills(SKILLS)

  it('has the exact schema and one entry per skill folder', () => {
    expect(index.$schema).toBe('https://schemas.agentskills.io/discovery/0.2.0/schema.json')
    expect(SCHEMA).toBe(index.$schema)
    expect(index.skills.map((s) => s.name)).toEqual(folders)
  })

  it.each(folders)('%s: name, description, type, url and digest match the skill', (folder) => {
    const entry = index.skills.find((s) => s.name === folder)
    expect(entry).toBeDefined()
    const text = readFileSync(join(SKILLS, folder, 'SKILL.md'), 'utf8')
    const fm = parse(/^---\n([\s\S]*?)\n---\n/.exec(text)?.[1] as string) as { name: string; description: string }
    expect(entry?.name).toBe(fm.name)
    expect(entry?.description).toBe(fm.description.trim())
    const single = readdirSync(join(SKILLS, folder)).join() === 'SKILL.md'
    expect(entry?.type).toBe(single ? 'skill-md' : 'archive')
    expect(entry?.url).toBe(
      single ? `/.well-known/agent-skills/${folder}/SKILL.md` : `/.well-known/agent-skills/${folder}.tar.gz`,
    )
    const bytes = files.get(entry?.url.replace('/.well-known/agent-skills/', '') as string) as Buffer
    expect(entry?.digest).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(entry?.digest).toBe(sha(bytes))
    if (single) expect(bytes.equals(readFileSync(join(SKILLS, folder, 'SKILL.md')))).toBe(true)
  })
})

describe('an archive skill', () => {
  const root = mkdtempSync(join(tmpdir(), 'skills-fixture-'))
  const dir = join(root, 'fixture-skill')
  mkdirSync(join(dir, 'references'), { recursive: true })
  writeFileSync(
    join(dir, 'SKILL.md'),
    '---\nname: fixture-skill\ndescription: A fixture with a reference file.\n---\n\nBody.\n',
  )
  writeFileSync(join(dir, 'references', 'more.md'), 'Reference text.\n')

  it('is a .tar.gz with SKILL.md at the root and the supporting file beside it', () => {
    const { index, files } = buildSkills(root)
    expect(index.skills).toEqual([
      {
        name: 'fixture-skill',
        type: 'archive',
        description: 'A fixture with a reference file.',
        url: '/.well-known/agent-skills/fixture-skill.tar.gz',
        digest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
      },
    ])
    const bytes = files.get('fixture-skill.tar.gz') as Buffer
    expect(index.skills[0]?.digest).toBe(sha(bytes))
    expect(bytes.subarray(0, 2)).toEqual(Buffer.from([0x1f, 0x8b]))
    expect(gunzipSync(bytes).length % 512).toBe(0)

    // The system tar reads it: SKILL.md and references/more.md, no wrapper directory.
    const scratch = mkdtempSync(join(tmpdir(), 'skills-extract-'))
    const out = join(scratch, 'extracted')
    mkdirSync(out)
    const archive = join(scratch, 'a.tar.gz')
    writeFileSync(archive, bytes)
    expect(execFileSync('tar', ['-tzf', archive]).toString().trim().split('\n')).toEqual([
      'SKILL.md',
      'references/more.md',
    ])
    execFileSync('tar', ['-xzf', archive, '-C', out])
    expect(readFileSync(join(out, 'references', 'more.md'), 'utf8')).toBe('Reference text.\n')
    expect(readFileSync(join(out, 'SKILL.md'), 'utf8')).toContain('name: fixture-skill')
  })

  it('has the same bytes every time, and different bytes when a file changes', () => {
    const first = buildSkills(root).index.skills[0]?.digest
    expect(buildSkills(root).index.skills[0]?.digest).toBe(first)
    writeFileSync(join(dir, 'references', 'more.md'), 'Changed.\n')
    expect(buildSkills(root).index.skills[0]?.digest).not.toBe(first)
  })
})
