import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

// [[CHN858]] P5 ([[CHN857]] D10, D12): only the purge chunk may stage ids or change a stored event. The database refuses a delete of captured rows and an
// update of `events` unless the id is staged, so a writer of `purge_staged` is what can lift the guards: this scan fails on any non-test source file that
// inserts into or deletes from `purge_staged`, or updates `events`. The allow-list is empty until the purge engine (#859) adds its chunk.
const PACKAGES = fileURLToPath(new URL('../../', import.meta.url))

/** Files (relative to `packages/`) allowed to write, each with its reason. */
const ALLOWED: Record<string, string> = {}

const TABLE = (name: string) => `["'\`]?(?:main\\.)?["'\`]?${name}["'\`]?(?![\\w])`
const PATTERNS: readonly RegExp[] = [
  // SQL text: INSERT [OR x] INTO purge_staged, REPLACE INTO, DELETE FROM, UPDATE [OR x] events
  new RegExp(`\\b(?:insert(?:\\s+or\\s+\\w+)?|replace)\\s+into\\s+${TABLE('purge_staged')}`, 'i'),
  new RegExp(`\\bdelete\\s+from\\s+${TABLE('purge_staged')}`, 'i'),
  new RegExp(`\\bupdate(?:\\s+or\\s+\\w+)?\\s+${TABLE('events')}(?:\\s+set\\b|\\s*$)`, 'im'),
  // Kysely
  /\b(?:insertInto|replaceInto|deleteFrom)\(\s*['"`]purge_staged\b/,
  /\bupdateTable\(\s*['"`]events\b/,
  // An upsert on events rewrites a stored row.
  /\binsert\s+or\s+replace\s+into\s+["'`]?events\b/i,
]

const isTestFile = (path: string) => /\.(test|suite)\.tsx?$/.test(path) || path.split(sep).includes('test')

function sources(root: string): string[] {
  const out: string[] = []
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (/\.(tsx?|mts|cts|mjs|js|sql)$/.test(entry.name)) out.push(path)
    }
  }
  for (const pkg of readdirSync(root, { withFileTypes: true })) {
    if (!pkg.isDirectory()) continue
    const src = join(root, pkg.name, 'src')
    try {
      walk(src)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    }
  }
  return out
}

const writers = (root: string): string[] =>
  sources(root)
    .filter((path) => !isTestFile(relative(root, path)))
    .filter((path) => {
      const text = readFileSync(path, 'utf-8')
      return PATTERNS.some((p) => p.test(text))
    })
    .map((path) => relative(root, path).split(sep).join('/'))
    .sort()

const sandboxes: string[] = []
function sandbox(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), 'purge-writers-'))
  sandboxes.push(root)
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, path, '..'), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  return root
}
afterEach(() => {
  for (const root of sandboxes.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('only the purge chunk writes purge_staged or updates events (P5)', () => {
  it('no source file of any package does', () => {
    expect(sources(PACKAGES).length).toBeGreaterThan(200)
    expect(writers(PACKAGES)).toEqual(Object.keys(ALLOWED).sort())
  })

  it.each([
    ['a Kysely insert', "qc.db.insertInto('purge_staged').values({ id })"],
    ['a Kysely delete', "qc.db.deleteFrom('purge_staged').where('id', '=', id)"],
    ['a Kysely event update', "qc.db.updateTable('events').set({ before: null })"],
    ['a raw insert', "d1.prepare('INSERT INTO purge_staged (id) VALUES (?)')"],
    ['a quoted insert or ignore', 'sql`insert or ignore into "purge_staged" select id from messages`'],
    ['a raw delete', 'sql`delete from purge_staged where id = ${id}`'],
    ['a raw event update', 'sql`update "events" set "after" = null`'],
    ['an event update split over lines', 'const q = `UPDATE events\n  SET scrubbed_at = ?`'],
    ['an event replace', "d1.prepare('insert or replace into events (id) values (?)')"],
  ])('catches %s', (_name, line) => {
    expect(writers(sandbox({ 'api/src/purge/chunk.ts': line }))).toEqual(['api/src/purge/chunk.ts'])
  })

  it('reads nothing into a read, an event insert, or a table whose name only starts the same', () => {
    const root = sandbox({
      'api/src/a.ts': [
        "qc.db.selectFrom('purge_staged').selectAll()",
        "L.insertInto('events').values(row)",
        'sql`select id from events where id in (select id from purge_staged)`',
        "qc.db.updateTable('events_archive')",
        'sql`update events_archive set a = 1`',
      ].join('\n'),
    })
    expect(writers(root)).toEqual([])
  })

  it('leaves test files out', () => {
    const line = "qc.db.deleteFrom('purge_staged')"
    const root = sandbox({
      'api/src/a.test.ts': line,
      'api/src/a.integration.suite.ts': line,
      'storage-d1/src/test/purge.ts': line,
      'storage-d1/src/test-like.ts': line,
    })
    expect(writers(root)).toEqual(['storage-d1/src/test-like.ts'])
  })
})
