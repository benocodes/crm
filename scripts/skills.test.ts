import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'

// The public skills (#938): every `skills/<name>/SKILL.md` meets the Agent Skills spec (https://agentskills.io/specification),
// so `npx skills add benocodes/crm` and every client that reads the format load it, and our own rules in skills/README.md.
const ROOT = new URL('../skills/', import.meta.url).pathname
const SPEC_FIELDS = new Set(['name', 'description', 'license', 'compatibility', 'metadata', 'allowed-tools'])
const NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/

const skills = readdirSync(ROOT, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)

const frontmatterOf = (text: string) => {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(text)
  if (!match) throw new Error('no frontmatter block')
  return parse(match[1] as string) as Record<string, unknown>
}

// Internal to the people who build Vibase: spec IDs, wiki links, paths into this repo or the knowledge repo, named deployments.
const INTERNAL = [
  /\b(?:CORE|API|CHN|AGT|UI|DX|OPS)\d+\b/,
  /\[\[/,
  /\b(?:packages|knowledge|agent-skills|scripts)\//,
  /\bAGENTS\.md\b/,
  /\b(?:smoked1|hq-staging)\b/,
  /`hq`/,
]

describe('public skills', () => {
  it('finds the skills', () => {
    expect(skills).toEqual(
      expect.arrayContaining([
        'vibase-connect',
        'vibase-crm',
        'vibase-build-app',
        'vibase-deploy',
        'vibase-schema',
        'vibase-claim-agent-invite',
      ]),
    )
  })

  describe.each(skills)('%s', (folder) => {
    const file = join(ROOT, folder, 'SKILL.md')

    it('has a SKILL.md whose frontmatter meets the spec', () => {
      expect(existsSync(file)).toBe(true)
      const fm = frontmatterOf(readFileSync(file, 'utf8'))
      expect(Object.keys(fm).filter((key) => !SPEC_FIELDS.has(key))).toEqual([])

      expect(typeof fm.name).toBe('string')
      const name = fm.name as string
      expect(name).toBe(folder)
      expect(name.length).toBeLessThanOrEqual(64)
      expect(name).toMatch(NAME)

      expect(typeof fm.description).toBe('string')
      const description = (fm.description as string).trim()
      expect(description.length).toBeGreaterThan(0)
      expect(description.length).toBeLessThanOrEqual(1024)

      if (fm.compatibility !== undefined) {
        expect(typeof fm.compatibility).toBe('string')
        expect((fm.compatibility as string).length).toBeLessThanOrEqual(500)
      }
      if (fm.license !== undefined) expect(typeof fm.license).toBe('string')
      if (fm['allowed-tools'] !== undefined) expect(typeof fm['allowed-tools']).toBe('string')
      if (fm.metadata !== undefined) {
        expect(typeof fm.metadata).toBe('object')
        for (const value of Object.values(fm.metadata as object)) expect(typeof value).toBe('string')
      }
    })

    it('stays under 500 lines', () => {
      expect(readFileSync(file, 'utf8').split('\n').length).toBeLessThan(500)
    })

    it('names nothing internal to the people who build Vibase', () => {
      const text = readFileSync(file, 'utf8')
      for (const pattern of INTERNAL) expect(text, String(pattern)).not.toMatch(pattern)
    })
  })
})
