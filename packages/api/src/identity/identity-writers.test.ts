import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// [[CORE721]] D14: only the two doors write `identities` rows' kind and value. A new writer is added to `IDENTITY_DOORS` on purpose, with its own normalisation proof.
const ROOT = fileURLToPath(new URL('../../../../', import.meta.url))
// The parked Postgres packages are not part of the D1 product (D11).
const PARKED = ['db', 'storage-postgres', 'server-postgres']

/** The two modules that may write `identities` rows' kind and value; a third is added here on purpose, with its own normalisation proof. */
const DOORS = ['packages/api/src/identity/resolve.ts', 'packages/api/src/resources/identities.ts']

/**
 * The sources that write `identities` rows' kind or value: a SQL or Kysely insert into the table, an update of it whose
 * SET clause names `kind` or `value`, or a second prepared resource definition over it. A text scan: it sees the
 * table named literally, not one built at run time.
 */
function findIdentityWriters(
  sources: readonly { path: string; text: string }[],
): Array<{ path: string; match: string }> {
  const WRITES = [
    /\binsert\s+(?:or\s+\w+\s+)?into\s+["'`]?identities\b(?!_)/gi,
    /\binsertInto\(\s*['"`]identities['"`]\s*\)/g,
    /\bdefine(?:Prepared)?Resource\(\{[^}]{0,300}?\btable:\s*['"]identities['"]/g,
  ]
  // The SET clause: from the match to the statement's WHERE, so a filter on `value` is not an update of it.
  const UPDATES = [/\bupdate\s+["'`]?identities["'`]?\s+set\b/gi, /\bupdateTable\(\s*['"`]identities['"`]\s*\)/g]
  const found: Array<{ path: string; match: string }> = []
  for (const { path, text } of sources) {
    for (const re of WRITES) for (const m of text.matchAll(re)) found.push({ path, match: m[0] })
    for (const re of UPDATES)
      for (const m of text.matchAll(re)) {
        const clause = text.slice(m.index + m[0].length, m.index + m[0].length + 600).split(/\bwhere\b|\.where\(/i)[0]!
        if (/\b(kind|value)\b/.test(clause)) found.push({ path, match: m[0] })
      }
  }
  return found
}

function sources(): Array<{ path: string; text: string }> {
  const out: Array<{ path: string; text: string }> = []
  const walk = (dir: string) => {
    for (const d of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, d.name)
      if (d.isDirectory()) {
        if (!['node_modules', 'dist', 'test', 'fixtures', 'e2e'].includes(d.name)) walk(full)
      } else if (/\.tsx?$/.test(d.name) && !/\.(test|suite|e2e|typecheck)\.tsx?$|\.d\.ts$/.test(d.name))
        out.push({ path: relative(ROOT, full), text: readFileSync(full, 'utf-8') })
    }
  }
  for (const pkg of readdirSync(join(ROOT, 'packages'))) {
    if (PARKED.includes(pkg)) continue
    for (const sub of ['src', 'scripts']) {
      try {
        walk(join(ROOT, 'packages', pkg, sub))
      } catch (err) {
        if (!['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException).code ?? '')) throw err
      }
    }
  }
  return out
}

describe('D14: no third writer of identities', () => {
  it('the writers found in the sources are exactly the two doors', () => {
    const found = findIdentityWriters(sources())
    expect([...new Set(found.map((f) => f.path))].sort()).toEqual(DOORS)
  })

  const plant = (text: string) => [{ path: 'packages/api/src/planted.ts', text }]
  it.each([
    ['raw insert', 'sql`insert into "identities" ("id", "kind", "value") values (1, 2, 3)`'],
    ['unquoted upper-case insert', "db.prepare('INSERT INTO identities (id) VALUES (?)')"],
    ['insert or ignore', "db.prepare('INSERT OR IGNORE INTO identities (id) VALUES (?)')"],
    ['kysely insert', "qc.db.insertInto('identities').values(row)"],
    ['raw update of value', 'sql`update "identities" set "value" = ? where "id" = ?`'],
    ['raw update of kind', "db.prepare('UPDATE identities SET kind = ? WHERE id = ?')"],
    [
      'kysely update of value',
      "loose(qc).updateTable('identities').set({ updated_at: at, value }).where('id', '=', id)",
    ],
    [
      'a second resource definition over the table',
      "definePreparedResource({ name: 'x', table: 'identities', create })",
    ],
  ])('flags a planted writer: %s', (_name, text) => {
    expect(findIdentityWriters(plant(text)).map((f) => f.path)).toEqual(['packages/api/src/planted.ts'])
  })

  it.each([
    ['a read', 'sql`select "value" from "identities" where "kind" = ?`'],
    ['an update of another column', 'sql`update "identities" set "contact_id" = ? where "kind" = ? and "value" = ?`'],
    ['a kysely update of another column', "db.updateTable('identities').set({ contact_id: c }).where('value', '=', v)"],
    ['another table', "db.insertInto('identities_backup').values(r)"],
    ['a merge reference entry', "{ def: identities, table: 'identities', column: 'contact_id', liveOnly: true }"],
  ])('does not flag %s', (_name, text) => {
    expect(findIdentityWriters(plant(text))).toEqual([])
  })
})
