import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

// [[CHN858]] P5 ([[CHN857]] D10, D12): only the purge chunk may stage ids or change a stored event. The database refuses a delete of captured rows and an
// update of `events` unless the id is staged, so a writer of `purge_staged` is what can lift the guards: this scan fails on any non-test file under a
// package's `src/` or `scripts/` that inserts into or deletes from `purge_staged`, or updates `events`. The allow-list holds the purge engine's module
// alone ([[CHN859]]).
// [[CORE875]] P5 adds a second set with an EMPTY allow-list: no such file hard-deletes `contacts` or `identities` (the database guards them as it guards captured
// rows), or writes `erasures` or `erasure_objects`. The erasure engine ([[CORE878]]) is on both lists and the job runner ([[CORE900]]) on this one, and the request that queues an
// erasure ([[CORE898]], `erasures/request.ts`) on this one.
// It also refuses REPLACE conflict resolution on ANY table, with no allow-list (decision 858.15): SQLite fires no delete or update trigger for the row a
// REPLACE removes (recursive triggers are off), so such a write would pass every guard.
const PACKAGES = fileURLToPath(new URL('../../', import.meta.url))

/** Files (relative to `packages/`) allowed to write `purge_staged` or `events`, each with its reason. */
const ALLOWED: Record<string, string> = {
  'api/src/connections/purge-engine.ts':
    "the purge chunk (CHN857 D10, D12, D15): it stages and unstages its ids in purge_staged and scrubs the removed records' events, nothing else",
  'api/src/erasures/engine.ts':
    'the erasure chunk (CORE875 D14, D18): it stages and unstages its ids in purge_staged and scrubs the events of removed records, of kept interactions and of connections that listed a removed blocked address (CORE875 D31), nothing else',
}

const TABLE = (name: string) => `["'\`]?(?:main\\.)?["'\`]?${name}["'\`]?(?![\\w])`
const PATTERNS: readonly RegExp[] = [
  // SQL text: INSERT [OR x] INTO purge_staged, DELETE FROM, UPDATE [OR x] events
  new RegExp(`\\binsert(?:\\s+or\\s+\\w+)?\\s+into\\s+${TABLE('purge_staged')}`, 'i'),
  new RegExp(`\\bdelete\\s+from\\s+${TABLE('purge_staged')}`, 'i'),
  new RegExp(`\\bupdate(?:\\s+or\\s+\\w+)?\\s+${TABLE('events')}(?:\\s+set\\b|\\s*$)`, 'im'),
  // Kysely
  /\b(?:insertInto|deleteFrom)\(\s*['"`]purge_staged\b/,
  /\bupdateTable\(\s*['"`]events\b/,
]
/** [[CORE875]] P5: files allowed to hard-delete `contacts` or `identities`, or to write the erasure tables. */
const ERASURE_ALLOWED: Record<string, string> = {
  'api/src/erasures/request.ts':
    'erasures.create (CORE875 D12, D13, CORE898): its one unit inserts the queued record of an erasure; it soft-deletes the person and hard-deletes nothing',
  'api/src/erasures/engine.ts':
    "the erasure engine (CORE875 D16, D18): its chunks record the removed rows' R2 keys in erasure_objects and write progress, the one column of erasures it may; its objects phase forgets each key once R2 confirms",
  'api/src/jobs/job-runner.ts':
    'the job runner (CORE875 D24, CORE900 900.2): the lease and error columns of an erasure, and at its finish status, finished_at and updated_at; never progress, an id or a choice',
}

const ERASURE_TABLES = ['erasures', 'erasure_objects'] as const
const ERASURE_PATTERNS: readonly RegExp[] = [
  // SQL text: a hard delete of a contact or an identity
  ...['contacts', 'identities'].map((table) => new RegExp(`\\bdelete\\s+from\\s+${TABLE(table)}`, 'i')),
  // SQL text: any write of the erasure tables
  ...ERASURE_TABLES.flatMap((table) => [
    new RegExp(`\\binsert(?:\\s+or\\s+\\w+)?\\s+into\\s+${TABLE(table)}`, 'i'),
    new RegExp(`\\bdelete\\s+from\\s+${TABLE(table)}`, 'i'),
    new RegExp(`\\bupdate(?:\\s+or\\s+\\w+)?\\s+${TABLE(table)}(?:\\s+set\\b|\\s*$)`, 'im'),
  ]),
  // Kysely
  /\bdeleteFrom\(\s*['"`](?:contacts|identities)\b/,
  /\b(?:insertInto|updateTable|deleteFrom)\(\s*['"`](?:erasures|erasure_objects)\b/,
]
/** REPLACE conflict resolution, in SQL text (`INSERT OR REPLACE INTO` and `REPLACE INTO`, `UPDATE OR REPLACE`) and in Kysely. Refused everywhere. */
const REPLACE_PATTERNS: readonly RegExp[] = [
  /\breplace\s+into\b/i,
  /\bupdate\s+or\s+replace\b/i,
  /\breplaceInto\(/,
  /\.orReplace\(/,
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
    for (const folder of ['src', 'scripts']) {
      try {
        walk(join(root, pkg.name, folder))
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
      }
    }
  }
  return out
}

const matching = (root: string, patterns: readonly RegExp[]): string[] =>
  sources(root)
    .filter((path) => !isTestFile(relative(root, path)))
    .filter((path) => {
      const text = readFileSync(path, 'utf-8')
      return patterns.some((p) => p.test(text))
    })
    .map((path) => relative(root, path).split(sep).join('/'))
    .sort()
const writers = (root: string) => matching(root, PATTERNS)
const replacers = (root: string) => matching(root, REPLACE_PATTERNS)
const erasers = (root: string) => matching(root, ERASURE_PATTERNS)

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

describe('only the purge and erasure chunks write purge_staged or update events (P5)', () => {
  it('no source or script file of any package does', () => {
    expect(sources(PACKAGES).length).toBeGreaterThan(200)
    expect(writers(PACKAGES)).toEqual(Object.keys(ALLOWED).sort())
  })

  it.each([
    ['a Kysely insert', "qc.db.insertInto('purge_staged').values({ id })"],
    ['a Kysely delete', "qc.db.deleteFrom('purge_staged').where('id', '=', id)"],
    ['a Kysely event update', "qc.db.updateTable('events').set({ before: null })"],
    ['a raw insert', "d1.prepare('INSERT INTO purge_staged (id) VALUES (?)')"],
    ['a quoted insert or ignore', 'sql`insert or ignore into "purge_staged" select id from messages`'],
    ['a raw delete', 'sql`delete from purge_staged where id = 1`'],
    ['a raw event update', 'sql`update "events" set "after" = null`'],
    ['an event update split over lines', 'const q = `UPDATE events\n  SET scrubbed_at = ?`'],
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

  it('catches a writer under scripts/, and leaves its tests out', () => {
    const line = "qc.db.deleteFrom('purge_staged')"
    const root = sandbox({
      'server-d1/scripts/setup/repair.ts': line,
      'server-d1/scripts/setup/repair.test.ts': line,
      'server-d1/scripts/test/seed.ts': line,
    })
    expect(writers(root)).toEqual(['server-d1/scripts/setup/repair.ts'])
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

describe('nothing hard-deletes a contact or an identity, or writes the erasure tables ([[CORE875]] P5)', () => {
  it('no source or script file of any package does', () => {
    expect(erasers(PACKAGES)).toEqual(Object.keys(ERASURE_ALLOWED).sort())
  })

  it.each([
    ['a Kysely contact delete', "qc.db.deleteFrom('contacts').where('id', '=', id)"],
    ['a Kysely identity delete', 'L.deleteFrom("identities as i")'],
    ['a raw contact delete', "d1.prepare('DELETE FROM contacts WHERE id = ?')"],
    ['a quoted identity delete', 'sql`delete from "identities" where own = 1`'],
    ['a qualified delete split over lines', 'const q = `DELETE\n  FROM main.contacts`'],
    ['a Kysely erasure insert', "qc.db.insertInto('erasures').values(row)"],
    ['a Kysely erasure update', "qc.db.updateTable('erasures').set({ status: 'done' })"],
    ['a Kysely object delete', "qc.db.deleteFrom('erasure_objects').where('key', '=', key)"],
    ['a raw erasure insert or ignore', 'sql`insert or ignore into "erasures" (id) values (1)`'],
    ['a raw object insert', "d1.prepare('INSERT INTO erasure_objects (erasure_id) VALUES (?)')"],
    ['a raw erasure update split over lines', 'const q = `UPDATE erasures\n  SET status = ?`'],
  ])('catches %s', (_name, line) => {
    expect(erasers(sandbox({ 'api/src/erasure/chunk.ts': line }))).toEqual(['api/src/erasure/chunk.ts'])
    expect(erasers(sandbox({ 'server-d1/scripts/repair.ts': line }))).toEqual(['server-d1/scripts/repair.ts'])
  })

  it('reads nothing into a read, a soft delete, a contact insert, or a table whose name only starts the same', () => {
    const root = sandbox({
      'api/src/a.ts': [
        "qc.db.selectFrom('contacts').selectAll()",
        "qc.db.updateTable('contacts').set({ deleted_at: now })",
        "qc.db.insertInto('identities').values(row)",
        'sql`update contacts set deleted_at = 1`',
        'sql`delete from contacts_search where rowid = 1`',
        "qc.db.deleteFrom('contacts_search')",
        'sql`select id from erasures`',
        "qc.db.deleteFrom('erasures_archive')",
      ].join('\n'),
    })
    expect(erasers(root)).toEqual([])
  })

  it('leaves test files out', () => {
    const line = "qc.db.deleteFrom('contacts')"
    const root = sandbox({
      'api/src/a.test.ts': line,
      'server-d1/scripts/test/seed.ts': line,
      'storage-d1/src/test-like.ts': line,
    })
    expect(erasers(root)).toEqual(['storage-d1/src/test-like.ts'])
  })
})

describe('no source or script file resolves a conflict with REPLACE, on any table (858.15)', () => {
  it('none does', () => {
    expect(replacers(PACKAGES)).toEqual([])
  })

  it.each([
    ['insert or replace into', "d1.prepare('INSERT OR REPLACE INTO messages (id) VALUES (?)')"],
    ['replace into', 'sql`replace into files (id) values (1)`'],
    ['update or replace', 'sql`update or replace\n  threads set subject = 1`'],
    ['Kysely replaceInto', "qc.db.replaceInto('interactions').values(row)"],
    ['Kysely orReplace', "qc.db.insertInto('message_sources').orReplace().values(row)"],
  ])('catches %s', (_name, line) => {
    expect(replacers(sandbox({ 'api/src/a.ts': line }))).toEqual(['api/src/a.ts'])
    expect(replacers(sandbox({ 'api/scripts/a.ts': line }))).toEqual(['api/scripts/a.ts'])
  })

  it("does not catch a string's replace", () => {
    const root = sandbox({ 'api/src/a.ts': "const into = name.replace('into', '').replace(/or/g, 'replace')" })
    expect(replacers(root)).toEqual([])
  })
})
