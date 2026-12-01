import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { ALLOW, checkSqlBoundary, scanSql, stripComments, type AllowList, type SqlRule } from './test/sql-boundary.js'

const PACKAGES = fileURLToPath(new URL('../../', import.meta.url))
const NONE: AllowList = { 'handwritten-statement': {}, 'sqlite-only': {}, 'direct-d1': {} }

const sandbox = (files: Record<string, string>) => {
  const root = mkdtempSync(join(tmpdir(), 'sql-boundary-'))
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, path, '..'), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  return root
}
const rulesFired = (files: Record<string, string>) =>
  checkSqlBoundary(sandbox(files), NONE).map((v) => `${v.rule}:${v.file}:${v.found}`)

describe('sql boundary (#769)', () => {
  it('the repository passes: every hit is pinned in the allow-list, exactly', () => {
    expect(checkSqlBoundary(PACKAGES)).toEqual([])
  })

  it('every allow-list entry has a real reason', () => {
    for (const entries of Object.values(ALLOW))
      for (const [file, e] of Object.entries(entries)) {
        expect(e.count, file).toBeGreaterThan(0)
        expect(e.reason.length, file).toBeGreaterThan(30)
      }
  })

  it.each<[string, string, string, SqlRule, number]>([
    ['a whole select template', 'api/src/a.ts', 'export const q = sql`select 1`', 'handwritten-statement', 1],
    ['a typed template', 'storage/src/a.ts', 'const q = sql<Row>`select id from t`', 'handwritten-statement', 1],
    [
      'a template whose statement starts on the next line',
      'auth/src/a.ts',
      'const q = sql`\n   INSERT into t values (1)`',
      'handwritten-statement',
      1,
    ],
    [
      'an update and a delete and a with',
      'auth/src/a.ts',
      'sql`update t set a = 1`; sql`delete from t`; sql`with x as (select 1) select * from x`',
      'handwritten-statement',
      3,
    ],
    [
      'a plain-string select',
      'api/src/a.ts',
      "export const Q = 'select id from t where a = ?'",
      'handwritten-statement',
      1,
    ],
    [
      'an untagged template insert and a select 1',
      'auth/src/a.ts',
      'const a = `insert into t (a) values (?)`; const b = "SELECT 1"',
      'handwritten-statement',
      2,
    ],
    ['json_each', 'api/src/a.ts', 'const q = "select value from json_each(?)"', 'sqlite-only', 1],
    [
      'strftime and unixepoch',
      'storage/src/a.ts',
      "const q = sql`${a} = strftime('%s', x) or unixepoch(y)`",
      'sqlite-only',
      2,
    ],
    ['insert or replace', 'auth/src/a.ts', 'const q = "insert or replace into t values (1)"', 'sqlite-only', 1],
    ['collate nocase and glob', 'auth/src/a.ts', "const q = `a collate nocase and b GLOB 'x*'`", 'sqlite-only', 2],
    [
      'a pragma and sqlite_master',
      'api/src/a.ts',
      'const q = "pragma table_info(t)"; const r = "select * from sqlite_master"',
      'sqlite-only',
      2,
    ],
    [
      'a guard that only throws on a non-D1 dialect',
      'api/src/a.ts',
      "if (qc.dialect !== 'd1') throw new Error('D1 only')\nconst q = 'json_each'",
      'sqlite-only',
      1,
    ],
    ['a prepare with a literal', 'api/src/a.ts', "await d1.prepare('select 1').first()", 'direct-d1', 1],
    [
      'a prepare with a template and with a constant',
      'auth/src/a.ts',
      'db.prepare(`select 1`); db.prepare(OWNERS_SQL)',
      'direct-d1',
      2,
    ],
    ['a prepare with the sql parameter', 'auth/src/a.ts', 'await d1.prepare(sql).all()', 'direct-d1', 1],
    ['a prepare with a lowercase variable', 'auth/src/a.ts', 'await env.DB.prepare(query).first()', 'direct-d1', 1],
    ['a batch on a handle', 'api/src/a.ts', 'await d1.batch(statements)', 'direct-d1', 1],
  ])('%s fires its rule', (_name, file, text, rule, n) => {
    const fired = checkSqlBoundary(sandbox({ [file]: text }), NONE).filter((v) => v.rule === rule)
    expect(fired.map((v) => [v.file, v.kind, v.found])).toEqual([[file, 'not-allowed', n]])
  })

  it('each rule fires alone on its own planted file (no cross-talk)', () => {
    expect(rulesFired({ 'api/src/a.ts': 'sql`select 1`' })).toEqual(['handwritten-statement:api/src/a.ts:1'])
    expect(rulesFired({ 'api/src/a.ts': "const q = 'json_each'" })).toEqual(['sqlite-only:api/src/a.ts:1'])
    expect(rulesFired({ 'api/src/a.ts': "d1.prepare('x')" })).toEqual(['direct-d1:api/src/a.ts:1'])
  })

  it.each<[string, Record<string, string>]>([
    [
      'a line comment naming the construct',
      { 'api/src/a.ts': "// json_each, strftime(, sql`select 1`, d1.prepare('x')\nexport const a = 1" },
    ],
    [
      'a block comment and a JSDoc',
      {
        'api/src/a.ts':
          '/* json_each */\n/**\n * `sql\\`select 1\\``, db.batch(x), insert or replace\n */\nexport const a = 1',
      },
    ],
    ['a zod date-time call', { 'api/src/a.ts': 'const s = z.iso.datetime({ offset: true })' }],
    [
      'a sub-expression fragment',
      { 'api/src/a.ts': 'const f = sql`${a} collate binary`; const g = sql`(select 1)`; const h = sql`${x} = ${y}`' },
    ],
    [
      'a scalar subquery template starting with a paren',
      { 'api/src/a.ts': 'const f = sql<string>`(select max(x) from t)`' },
    ],
    [
      'the operation registry prepare',
      {
        'api/src/a.ts':
          'const p = op.prepare(env, input, ctx); target.prepare(env, input); op.prepare({ ...env, scopes }, input)',
      },
    ],
    [
      'prose that starts with a statement word',
      { 'api/src/a.ts': "const m = 'Select a stage'; const n = 'update the record'; const o = 'with care'" },
    ],
    ['a comment after code on the same line', { 'api/src/a.ts': 'const a = 1 // sql`select 1`' }],
    ['a // inside a string is not a comment start', { 'api/src/a.ts': "const u = 'http://x'; const b = 2" }],
    [
      'a test file',
      { 'api/src/a.test.ts': 'sql`select 1`; d1.prepare("x"); "json_each"', 'api/src/a.test.tsx': 'sql`select 1`' },
    ],
    [
      'a suite and a typecheck file',
      { 'api/src/a.suite.ts': 'sql`select 1`', 'api/src/a.typecheck.ts': 'sql`select 1`' },
    ],
    ['a /test/ directory', { 'api/src/test/helper.ts': 'sql`select 1`; d1.batch(x)' }],
    ['direct-d1 in storage-d1, which is the adapter', { 'storage-d1/src/a.ts': "d1.prepare('x'); d1.batch(y)" }],
    [
      'anything in server-d1, the D1 composition',
      { 'server-d1/src/a.ts': "sql`select 1`; d1.prepare('select 1 from t'); d1.batch(y); const q = 'json_each'" },
    ],
    ['a package outside the scope', { 'ui/src/a.ts': 'sql`select 1`' }],
    [
      'a file with a dialect branch using json_each',
      { 'storage/src/a.ts': "export const f = (qc) => qc.dialect === 'd1' ? \"json_each(?)\" : 'unnest($1)'" },
    ],
    [
      'a file branching on postgres using json_extract',
      { 'api/src/a.ts': "if (qc.dialect !== 'postgres') { const q = 'json_extract(a, b)' }" },
    ],
  ])('stays quiet on %s', (_name, files) => {
    expect(rulesFired(files)).toEqual([])
  })

  it('direct-d1 is not scanned in storage, and handwritten is not scanned in storage-d1', () => {
    expect(rulesFired({ 'storage/src/a.ts': "d1.prepare('x')" })).toEqual([])
    expect(rulesFired({ 'storage-d1/src/a.ts': 'sql`select 1`' })).toEqual([])
  })

  it('a template nested in an interpolation is still read after the comment stripper leaves it', () => {
    const text =
      'const a = sql`select ${sql`x`} from t` // trailing\nconst b = `${"}"}` /* c */ // d\nconst c = sql`insert into t`'
    expect(stripComments(text).includes('trailing')).toBe(false)
    expect(rulesFired({ 'api/src/a.ts': text })).toEqual(['handwritten-statement:api/src/a.ts:2'])
  })

  describe('the allow-list is exact in both directions', () => {
    const files = { 'api/src/a.ts': 'sql`select 1`; sql`select 2`' }
    const allow = (count: number, file = 'api/src/a.ts'): AllowList => ({
      ...NONE,
      'handwritten-statement': { [file]: { count, reason: 'a planted file' } },
    })
    it('passes at the pinned count', () => {
      expect(checkSqlBoundary(sandbox(files), allow(2))).toEqual([])
    })
    it('fails when a file has more hits than pinned', () => {
      expect(checkSqlBoundary(sandbox(files), allow(1))).toEqual([
        { rule: 'handwritten-statement', file: 'api/src/a.ts', kind: 'more-than-pinned', found: 2, pinned: 1 },
      ])
    })
    it('fails when a file has fewer hits than pinned (a stale entry)', () => {
      expect(checkSqlBoundary(sandbox(files), allow(3))).toEqual([
        { rule: 'handwritten-statement', file: 'api/src/a.ts', kind: 'fewer-than-pinned', found: 2, pinned: 3 },
      ])
    })
    it('fails when a listed file no longer exists', () => {
      expect(checkSqlBoundary(sandbox(files), allow(1, 'api/src/gone.ts')).map((v) => [v.file, v.kind])).toEqual([
        ['api/src/a.ts', 'not-allowed'],
        ['api/src/gone.ts', 'missing-file'],
      ])
    })
    it('fails when a listed file exists but has no hit', () => {
      expect(checkSqlBoundary(sandbox({ 'api/src/a.ts': 'export const a = 1' }), allow(1))).toEqual([
        { rule: 'handwritten-statement', file: 'api/src/a.ts', kind: 'fewer-than-pinned', found: 0, pinned: 1 },
      ])
    })
    it('fails when a file not on the list has a hit', () => {
      expect(checkSqlBoundary(sandbox(files), NONE).map((v) => v.kind)).toEqual(['not-allowed'])
    })
    it('an entry under one rule does not cover another rule', () => {
      const both = { 'api/src/a.ts': "sql`select 1`; const q = 'json_each'" }
      expect(checkSqlBoundary(sandbox(both), allow(1)).map((v) => [v.rule, v.kind])).toEqual([
        ['sqlite-only', 'not-allowed'],
      ])
    })
  })

  it('scanSql reports counts per rule and file', () => {
    expect(scanSql(sandbox({ 'api/src/a.ts': "sql`select 1`; d1.prepare('x')" }))).toEqual({
      'handwritten-statement': { 'api/src/a.ts': 1 },
      'sqlite-only': {},
      'direct-d1': { 'api/src/a.ts': 1 },
    })
  })
})
