// The public skills (`skills/` at the repo root) as an Agent Skills discovery index, built at docs build time.
// Format: Cloudflare Agent Skills Discovery RFC v0.2.0, https://github.com/cloudflare/agent-skills-discovery-rfc
// Node only (no Astro imports) so a unit test can run it over a fixture folder.
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { parse } from 'yaml'

export const SCHEMA = 'https://schemas.agentskills.io/discovery/0.2.0/schema.json'
export const WELL_KNOWN = '.well-known/agent-skills'

export type SkillEntry = {
  name: string
  type: 'skill-md' | 'archive'
  description: string
  url: string
  digest: string
}
export type BuiltSkills = {
  index: { $schema: string; skills: SkillEntry[] }
  /** Served files, by path under `/.well-known/agent-skills/`, with the exact bytes. */
  files: Map<string, Buffer>
}

const sha256 = (bytes: Buffer) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`

/** Every file under `dir`, as POSIX paths relative to it, sorted by byte order so the archive is deterministic. */
function listFiles(dir: string, prefix = ''): string[] {
  const out: string[] = []
  for (const entry of readdirSync(join(dir, prefix), { withFileTypes: true })) {
    // Dotfiles (`.DS_Store`, editor files) are not part of a skill and would turn it into an archive.
    if (entry.name.startsWith('.')) continue
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) out.push(...listFiles(dir, rel))
    else if (entry.isFile()) out.push(rel)
  }
  return out.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
}

const octal = (value: number, width: number) => `${value.toString(8).padStart(width - 1, '0')}\0`

/** One ustar entry: fixed owner, mode and mtime 0, so the same files always give the same bytes. */
function tarEntry(path: string, content: Buffer): Buffer {
  const name = Buffer.from(path)
  let namePart = name
  let prefixPart = Buffer.alloc(0)
  if (name.length > 100) {
    const cut = path.lastIndexOf('/', 155)
    if (cut < 1 || name.length - cut - 1 > 100) throw new Error(`path too long for a tar archive: ${path}`)
    prefixPart = Buffer.from(path.slice(0, cut))
    namePart = Buffer.from(path.slice(cut + 1))
  }
  const header = Buffer.alloc(512)
  namePart.copy(header, 0)
  header.write(octal(0o644, 8), 100, 'ascii')
  header.write(octal(0, 8), 108, 'ascii') // uid
  header.write(octal(0, 8), 116, 'ascii') // gid
  header.write(octal(content.length, 12), 124, 'ascii')
  header.write(octal(0, 12), 136, 'ascii') // mtime
  header.fill(0x20, 148, 156) // checksum placeholder
  header.write('0', 156, 'ascii') // regular file
  header.write('ustar\0', 257, 'ascii')
  header.write('00', 263, 'ascii')
  prefixPart.copy(header, 345)
  const sum = header.reduce((total, byte) => total + byte, 0)
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii')
  const padding = Buffer.alloc((512 - (content.length % 512)) % 512)
  return Buffer.concat([header, content, padding])
}

/** A `.tar.gz` of `files` (paths relative to the skill folder, so `SKILL.md` is at the archive root). */
export function skillArchive(dir: string, files: string[]): Buffer {
  const tar = Buffer.concat([...files.map((file) => tarEntry(file, readFileSync(join(dir, file)))), Buffer.alloc(1024)])
  // Node writes gzip mtime 0 and no file name, so the compressed bytes are stable too.
  return gzipSync(tar, { level: 9 })
}

export function frontmatterOf(text: string): Record<string, unknown> {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text)
  if (!match) throw new Error('SKILL.md has no frontmatter block')
  return parse(match[1] as string) as Record<string, unknown>
}

/** Build the index and the files it points at from a skills folder (`skills/<name>/SKILL.md`). */
export function buildSkills(skillsRoot: string): BuiltSkills {
  const files = new Map<string, Buffer>()
  const skills: SkillEntry[] = []
  const folders = readdirSync(skillsRoot)
    .filter((name) => statSync(join(skillsRoot, name)).isDirectory())
    .sort()
  for (const folder of folders) {
    const dir = join(skillsRoot, folder)
    const skillMd = readFileSync(join(dir, 'SKILL.md'))
    const fm = frontmatterOf(skillMd.toString('utf8'))
    if (fm.name !== folder) throw new Error(`skills/${folder}: frontmatter name is ${String(fm.name)}`)
    if (typeof fm.description !== 'string' || !fm.description.trim())
      throw new Error(`skills/${folder}: no description`)
    const all = listFiles(dir)
    const archive = all.some((file) => file !== 'SKILL.md')
    const path = archive ? `${folder}.tar.gz` : `${folder}/SKILL.md`
    const bytes = archive ? skillArchive(dir, all) : skillMd
    files.set(path, bytes)
    skills.push({
      name: folder,
      type: archive ? 'archive' : 'skill-md',
      description: fm.description.trim(),
      url: `/${WELL_KNOWN}/${path}`,
      digest: sha256(bytes),
    })
  }
  return { index: { $schema: SCHEMA, skills }, files }
}
