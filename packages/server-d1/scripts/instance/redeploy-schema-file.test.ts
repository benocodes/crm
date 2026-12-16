// [[CORE543]] groups 1, 2 and 4 at the command: `redeploy --schema` and `upgrade` over the fake wrangler on a real SQLite (schema-file-kit). Remote apply (D30, P2), the place and the staging (D26, D27, P3, P7),
// and the digest guard matrix (D29, P1, P4).
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { relative } from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { applySchemaFile } from '../../../api/src/custom/apply.js'
import { parseSchemaFile } from '../../../api/src/custom/schema-file.js'
import { COMMIT_LINE } from './settings.js'
import { runStatus } from './status.js'
import { runRedeploy, runUpgrade } from './upgrade.js'
import { cleanup, captureHealthBody, validSettings, type World, type WorldOptions } from './test-kit.js'
import {
  ext,
  extFile,
  extSim,
  extWorld,
  healthOfModule,
  sha256,
  sqliteD1,
  treeHash,
  type ExtSim,
  type HealthExt,
} from './schema-file-kit.js'

afterEach(cleanup)
let HEALTH: Record<string, any>
beforeAll(async () => {
  HEALTH = await captureHealthBody()
}, 60_000)

const WRITE = (c: { args: string[] }) =>
  c.args[0] === 'deploy' || c.args.includes('--file') || (c.args[1] === 'migrations' && c.args[2] === 'apply')
const writes = (w: World) => w.wrangler.filter(WRITE)
const order = (w: World) =>
  w.wrangler
    .filter(WRITE)
    .map((c) => (c.args[0] === 'deploy' ? 'deploy' : c.args.includes('--file') ? 'file' : `migrate:${c.args[3]}`))
const noTemp = (w: World) => expect(readdirSync(w.tmpRoot)).toEqual([])
const settingsOf = (w: World) => JSON.parse(readFileSync(w.settingsPath, 'utf8')) as Record<string, any>
const digestOf = (j: unknown) => sha256(`${JSON.stringify(j, null, 2)}\n`)

async function go(
  mode: 'redeploy' | 'upgrade',
  s: ExtSim,
  argv: string[] = [],
  o: WorldOptions = {},
): Promise<{ w: World; code: number }> {
  const w = extWorld(s, HEALTH, o)
  const run = mode === 'redeploy' ? runRedeploy : runUpgrade
  return { w, code: await run([...argv], w.deps) }
}

describe('group 1: remote apply (D30, P2)', () => {
  it('the order is the core migrations, the --file statements, then the deploy; the tables exist after', async () => {
    const s = extSim({ crm: ['0001_a.sql'] })
    const p = extFile('a.json', ext.a())
    const { w, code } = await go('redeploy', s, ['--schema', p, '--yes'])
    expect(w.err).toEqual([])
    expect(code).toBe(0)
    expect(order(w)).toEqual(['migrate:DB', 'file', 'deploy'])
    const tables = (
      s.db.prepare(`select name from sqlite_master where type='table' and name like '%\\_\\_c' escape '\\'`).all() as {
        name: string
      }[]
    ).map((t) => t.name)
    expect(tables.sort()).toEqual(['milestones__c', 'projects__c'])
    // The file command is the package's wrangler, remote, on the generated config.
    const file = w.wrangler.find((c) => c.args.includes('--file'))!
    expect(file.args.slice(0, 4)).toEqual(['d1', 'execute', 'DB', '--remote'])
    expect(file.args).toContain('-c')
    noTemp(w)
  })
  it('a D32 refusal (a kind change) is exit 2 with no write call, even with migrations pending and a yes', async () => {
    const s = extSim({ crm: ['0001_a.sql'] })
    await applySchemaFile(
      (await import('./schema-file-kit.js')).sqliteD1(s.db),
      parseSchemaFile(JSON.stringify(ext.a())).objects,
    )
    const { w, code } = await go('redeploy', s, ['--schema', extFile('c.json', ext.c()), '--yes'])
    expect(code).toBe(2)
    expect(w.err.join('\n')).toMatch(/kind_changed/)
    expect(w.err.join('\n')).toMatch(/projects__c\.code/)
    expect(writes(w)).toEqual([])
    expect(settingsOf(w).schema).toBeUndefined()
    noTemp(w)
  })
  it('a unique violation in live rows is exit 2 with no write call, naming the value and the ids', async () => {
    const s = extSim({ crm: ['0001_a.sql'] })
    const loose = { ...ext.a(), define: { projects__c: { fields: { code: { kind: 'text' } } } } }
    await applySchemaFile(
      (await import('./schema-file-kit.js')).sqliteD1(s.db),
      parseSchemaFile(JSON.stringify(loose)).objects,
    )
    for (const id of ['0190b2c4-0000-7000-8000-000000000001', '0190b2c4-0000-7000-8000-000000000002'])
      s.db
        .prepare(
          `insert into projects__c (id, created_by, created_at, updated_at, code) values (?, 'u', '2026-11-24T09:00:00.000Z', '2026-11-24T09:00:00.000Z', 'DUP')`,
        )
        .run(id)
    const withUnique = { version: 1, define: { projects__c: { fields: { code: { kind: 'text', unique: true } } } } }
    const { w, code } = await go('redeploy', s, ['--schema', extFile('u.json', withUnique), '--yes'])
    expect(code).toBe(2)
    expect(w.err.join('\n')).toMatch(/unique_violation/)
    expect(w.err.join('\n')).toContain('DUP')
    expect(w.err.join('\n')).toContain('0190b2c4-0000-7000-8000-000000000002')
    expect(writes(w)).toEqual([])
  })
  it('--dry-run writes nothing and prints the statements, created, added, indexed and the drop lines with their counts', async () => {
    const s = extSim()
    await applySchemaFile(
      (await import('./schema-file-kit.js')).sqliteD1(s.db),
      parseSchemaFile(JSON.stringify({ version: 1, define: { old__c: { fields: {} } } })).objects,
    )
    s.db.exec(
      `insert into old__c (id, created_by, created_at, updated_at) values ('0190b2c4-0000-7000-8000-000000000001', 'u', '2026-11-24T09:00:00.000Z', '2026-11-24T09:00:00.000Z'), ('0190b2c4-0000-7000-8000-000000000002', 'u', '2026-11-24T09:00:00.000Z', '2026-11-24T09:00:00.000Z')`,
    )
    s.db.exec(
      `insert into associations (id, a_type, a_id, b_type, b_id) values ('s1', 'contacts', 'c', 'old__c', '0190b2c4-0000-7000-8000-000000000001')`,
    )
    const dropOld = { ...ext.a(), drop: { objects: ['old__c', 'never__c'] } }
    const { w, code } = await go('redeploy', s, ['--schema', extFile('a.json', dropOld), '--dry-run'])
    expect(code).toBe(0)
    expect(writes(w)).toEqual([])
    const out = w.out.join('\n')
    expect(out).toMatch(/create: projects__c, milestones__c/)
    expect(out).toMatch(/drop: old__c \(2 rows, 1 association row\)/)
    expect(out).not.toMatch(/never__c/)
    expect(out).not.toMatch(/archived:/)
    expect(out).toMatch(/CREATE TABLE/)
    expect(out).toMatch(/sql: DROP TABLE "old__c"/)
    expect(settingsOf(w).schema).toBeUndefined()
    expect(s.fileRuns).toEqual([])
    // the counts are reads, and every one of them came before any statement ran
    expect(w.wrangler.some((c) => c.args.some((a) => /select count\(\*\) as n from "old__c"/.test(a)))).toBe(true)
  })
  it('a live table the file neither declares nor drops is exit 2 with no write call ([[CORE1042]] D2)', async () => {
    const s = extSim()
    await applySchemaFile(
      (await import('./schema-file-kit.js')).sqliteD1(s.db),
      parseSchemaFile(JSON.stringify({ version: 1, define: { old__c: { fields: {} } } })).objects,
    )
    const { w, code } = await go('redeploy', s, ['--schema', extFile('a.json', ext.a()), '--yes'])
    expect(code).toBe(2)
    expect(w.err.join('\n')).toMatch(/removed_without_drop: old__c is live and the file neither declares nor drops it/)
    expect(writes(w)).toEqual([])
    expect(settingsOf(w).schema).toBeUndefined()
    noTemp(w)
  })
  it('a run that drops reports what went with it, after the apply and before the deploy, counts read before the statements', async () => {
    const s = extSim()
    const d1 = (await import('./schema-file-kit.js')).sqliteD1(s.db)
    await applySchemaFile(
      d1,
      parseSchemaFile(JSON.stringify({ version: 1, define: { old__c: { fields: {} } } })).objects,
    )
    s.db.exec(
      `insert into old__c (id, created_by, created_at, updated_at, deleted_at) values ('0190b2c4-0000-7000-8000-000000000001', 'u', '2026-11-24T09:00:00.000Z', '2026-11-24T09:00:00.000Z', null), ('0190b2c4-0000-7000-8000-000000000002', 'u', '2026-11-24T09:00:00.000Z', '2026-11-24T09:00:00.000Z', '2026-11-24T10:00:00.000Z')`,
    )
    const dropOld = { ...ext.a(), drop: { objects: ['old__c'] } }
    const { w, code } = await go('redeploy', s, ['--schema', extFile('a.json', dropOld), '--yes'])
    expect(w.err).toEqual([])
    expect(code).toBe(0)
    const out = w.out.join('\n')
    expect(out).toMatch(/apply: dropped old__c \(2 rows, 0 association rows\)/)
    expect(out.indexOf('apply: dropped')).toBeGreaterThan(out.indexOf('drop: old__c'))
    expect(out.indexOf('apply: dropped')).toBeLessThan(out.indexOf('deploy: '))
    const calls = w.wrangler.map((c) =>
      c.args.includes('--file') ? 'file' : c.args.some((a) => /count\(\*\)/.test(a)) ? 'count' : 'other',
    )
    expect(calls.indexOf('count')).toBeGreaterThanOrEqual(0)
    expect(calls.lastIndexOf('count')).toBeLessThan(calls.indexOf('file'))
    expect((s.db.prepare(`select name from sqlite_master where name = 'old__c'`).all() as unknown[]).length).toBe(0)
  })
  it('a failing --file is exit 3 at the step apply, no deploy; the rerun plans what is left', async () => {
    const s = extSim({ failFile: true })
    const p = extFile('a.json', ext.a())
    const first = await go('redeploy', s, ['--schema', p, '--yes'])
    expect(first.code).toBe(3)
    expect(first.w.err.join('\n')).toMatch(/apply failed/)
    expect(order(first.w)).toEqual(['file'])
    s.failFile = false
    const second = await go('redeploy', s, ['--schema', p, '--dry-run'])
    expect(second.code).toBe(0)
    const left = second.w.out.join('\n')
    // The first statement ran; what is left is planned, the first table is not created again.
    expect(left).toMatch(/create: milestones__c$/m)
    expect(s.fileRuns[0]).toHaveLength(1)
  })
})

describe('[[CORE1062]] group 8: a rebuild in the plan, the report and the statements file (D4, D9)', () => {
  const row = (n: number, extra = '') =>
    `insert into projects__c (id, created_by, created_at, updated_at, name${extra ? ', note' : ''}) values ('0190b2c4-0000-7000-8000-00000000000${n}', 'u', '2026-11-24T09:00:00.000Z', '2026-11-24T09:00:00.000Z', 'n${n}'${extra ? `, ${extra}` : ''})`
  const seeded = async (base: unknown = ext.a()) => {
    const s = extSim()
    await applySchemaFile(sqliteD1(s.db), parseSchemaFile(JSON.stringify(base)).objects)
    s.db.exec(row(1))
    s.db.exec(row(2))
    return s
  }
  const optionalName = () => {
    const a = ext.a()
    return {
      ...a,
      define: {
        ...a.define,
        projects__c: { ...a.define.projects__c, fields: { ...a.define.projects__c.fields, name: { kind: 'text' } } },
      },
    }
  }
  it('--dry-run prints the rebuild line (table, reason, rows) and writes nothing; the counts are read', async () => {
    const s = await seeded()
    const { w, code } = await go('redeploy', s, ['--schema', extFile('o.json', optionalName()), '--dry-run'])
    expect(code).toBe(0)
    expect(writes(w)).toEqual([])
    expect(w.out.join('\n')).toMatch(/rebuild: projects__c \(2 rows\): name required -> optional/)
    expect(s.fileRuns).toEqual([])
    expect(w.wrangler.some((c) => c.args.some((a) => /select count\(\*\) as n from "projects__c"/.test(a)))).toBe(true)
  })
  it('the run reports the rebuild; the statements file starts the rebuild with defer_foreign_keys; the reads came before the file', async () => {
    const s = await seeded()
    const { w, code } = await go('redeploy', s, ['--schema', extFile('o.json', optionalName()), '--yes'])
    expect(w.err).toEqual([])
    expect(code).toBe(0)
    const out = w.out.join('\n')
    expect(out).toMatch(/apply: rebuilt projects__c \(2 rows\)/)
    expect(out.indexOf('apply: rebuilt')).toBeLessThan(out.indexOf('deploy: '))
    const run = s.fileRuns[0]!
    expect(run[0]).toBe('PRAGMA defer_foreign_keys = on')
    expect(run.findIndex((x) => /__hold/.test(x))).toBeGreaterThan(0)
    const calls = w.wrangler.map((c) =>
      c.args.includes('--file') ? 'file' : c.args.some((a) => /count\(\*\)/.test(a)) ? 'count' : 'other',
    )
    expect(calls.lastIndexOf('count')).toBeLessThan(calls.indexOf('file'))
    expect((s.db.prepare(`select count(*) as n from projects__c`).get() as { n: number }).n).toBe(2)
    expect(s.db.prepare(`select name from sqlite_master where name like '%__hold'`).all()).toEqual([])
  })
  it('the fill count is in the plan; a null with no default is exit 2 naming field and rows, with no write', async () => {
    const s = await seeded(ext.b())
    s.db.exec(row(3, `'x'`))
    const tight = (extra: Record<string, unknown>) => {
      const b = ext.b()
      return {
        ...b,
        define: {
          ...b.define,
          projects__c: {
            ...b.define.projects__c,
            fields: { ...b.define.projects__c.fields, note: { kind: 'text', required: true, ...extra } },
          },
        },
      }
    }
    const refused = await go('redeploy', s, ['--schema', extFile('t.json', tight({})), '--yes'])
    expect(refused.code).toBe(2)
    expect(refused.w.err.join('\n')).toMatch(/required_violation: projects__c\.note .*2 rows/)
    expect(writes(refused.w)).toEqual([])
    const dry = await go('redeploy', s, ['--schema', extFile('t2.json', tight({ default: 'x' })), '--dry-run'])
    expect(dry.code).toBe(0)
    expect(dry.w.out.join('\n')).toMatch(/fill: projects__c\.note \(2 rows get default 'x'\)/)
    expect(writes(dry.w)).toEqual([])
    s.db.exec(`update projects__c set note = 'v' where id = '0190b2c4-0000-7000-8000-000000000001'`)
    const one = await go('redeploy', s, ['--schema', extFile('t3.json', tight({ default: 'x' })), '--dry-run'])
    expect(one.w.out.join('\n')).toMatch(/fill: projects__c\.note \(1 row gets default 'x'\)/)
  })
})

describe('group 2: the place and the staging (D26, D27, P3, P7)', () => {
  it('an invalid file is exit 2 with its rule code before any call, and the settings stay byte-equal', async () => {
    const s = extSim()
    const w = extWorld(s, HEALTH)
    const before = readFileSync(w.settingsPath, 'utf8')
    const code = await runRedeploy(
      ['--schema', extFile('bad.json', '{"version":1,"define":{},"extend":{"messages":{"fields":{}}}}')],
      w.deps,
    )
    expect(code).toBe(2)
    expect(w.err.join('\n')).toMatch(/object_closed at extend\.messages/)
    expect(w.wrangler).toEqual([])
    expect(w.fetchUrls).toEqual([])
    expect(readFileSync(w.settingsPath, 'utf8')).toBe(before)
  })
  it.each(['count', 'sum', 'avg', 'min', 'max', 'group_by', 'or', 'and', 'not', 'select'])(
    '[[CORE615]] D6 and [[CORE570]] D1: a custom field named %s is exit 2 with reserved_name before any call',
    async (name) => {
      const s = extSim()
      const w = extWorld(s, HEALTH)
      const before = readFileSync(w.settingsPath, 'utf8')
      const code = await runRedeploy(
        [
          '--schema',
          extFile(
            'reserved.json',
            JSON.stringify({ version: 1, define: { projects__c: { fields: { [name]: { kind: 'integer' } } } } }),
          ),
        ],
        w.deps,
      )
      expect(code).toBe(2)
      expect(w.err.join('\n')).toMatch(new RegExp(`reserved_name at define.projects__c.fields.${name}`))
      expect(w.wrangler).toEqual([])
      expect(w.fetchUrls).toEqual([])
      expect(readFileSync(w.settingsPath, 'utf8')).toBe(before)
    },
  )
  it("--schema deploys the given file for this run only: vibase.json is byte-identical, nothing is recorded, and the success says the folder's file differs (DX956 D4)", async () => {
    const s = extSim()
    const p = extFile('a.json', ext.a())
    const first = await go('redeploy', s, ['--schema', relative(process.cwd(), p), '--yes'])
    expect(first.code, first.w.all()).toBe(0)
    expect(readFileSync(first.w.settingsPath, 'utf8')).toBe(JSON.stringify(validSettings()))
    expect(settingsOf(first.w).schema).toBeUndefined()
    expect(s.staged!.module).toBe(readFileSync(p, 'utf8'))
    expect(s.staged!.moduleBytes!.equals(readFileSync(p))).toBe(true)
    expect(first.w.out.join('\n')).toMatch(
      /was deployed for this run only; vibase\.schema\.json in the instance folder differs \(it is missing\)/,
    )
    expect(first.w.out.join('\n')).not.toContain(COMMIT_LINE)
    // The folder's own file (here the same content: nothing differs, nothing is said), run again with no flag.
    const s2 = extSim({ live: healthOfModule(readFileSync(p, 'utf8')) })
    const second = await go('redeploy', s2, ['--yes'], { folderSchema: readFileSync(p, 'utf8') })
    expect(second.code).toBe(0)
    expect(s2.staged!.module).toBe(readFileSync(p, 'utf8'))
    expect(second.w.out.join('\n')).toContain(digestOf(ext.a()))
    expect(second.w.out.join('\n')).not.toContain('differs')
    // --schema with another file than the folder's: the differs line, and the folder's file is not touched.
    const third = await go('redeploy', extSim(), ['--schema', extFile('b.json', ext.b()), '--yes'], {
      folderSchema: readFileSync(p, 'utf8'),
    })
    expect(third.code, third.w.all()).toBe(0)
    expect(third.w.out.join('\n')).toMatch(/vibase\.schema\.json in the instance folder differs and was not changed/)
    expect(readFileSync(third.w.schemaPath, 'utf8')).toBe(readFileSync(p, 'utf8'))
  })
  it('a folder file that is invalid is exit 2 naming its path, before any write; a missing one is the empty declaration', async () => {
    const invalid = await go('redeploy', extSim(), ['--yes'], { folderSchema: '{nope' })
    expect(invalid.code).toBe(2)
    expect(invalid.w.err.join('\n')).toContain(invalid.w.schemaPath)
    expect(writes(invalid.w)).toEqual([])
    const bad = await go('upgrade', extSim(), ['--yes'], { folderSchema: '{nope' })
    expect(bad.code).toBe(2)
    expect(bad.w.err.join('\n')).toContain(bad.w.schemaPath)
    expect(writes(bad.w)).toEqual([])
    const s = extSim()
    const missing = await go('upgrade', s, ['--yes'])
    expect(missing.code, missing.w.all()).toBe(0)
    expect(existsSync(missing.w.schemaPath)).toBe(false)
    expect(s.staged!.module).toBe('{"version":1,"define":{}}\n')
  })
  it('the staged directory holds worker.js and the module (the default with no file), the config has the Text rule, and the package is untouched', async () => {
    const s = extSim()
    const w = extWorld(s, HEALTH)
    const before = treeHash(w.pkg.dir)
    expect(await runRedeploy(['--yes'], w.deps)).toBe(0)
    expect(s.staged!.files).toEqual(expect.arrayContaining(['worker.js', 'vibase.schema.json', 'wrangler.jsonc']))
    expect(s.staged!.module).toBe('{"version":1,"define":{}}\n')
    expect(s.staged!.config!.main).toMatch(/worker\.js$/)
    expect(s.staged!.config!.main.startsWith(w.pkg.dir)).toBe(false)
    expect(JSON.stringify(s.staged!.config!.rules)).toMatch(/Text/)
    expect(JSON.stringify(s.staged!.config!.rules)).toMatch(/vibase\.schema\.json/)
    expect(treeHash(w.pkg.dir)).toBe(before)
    noTemp(w)
    // With a file: the module is the file's bytes and the package is still untouched.
    const p = extFile('a.json', ext.a())
    const s2 = extSim()
    const w2 = extWorld(s2, HEALTH)
    const before2 = treeHash(w2.pkg.dir)
    expect(await runRedeploy(['--schema', p, '--yes'], w2.deps)).toBe(0)
    expect(s2.staged!.module).toBe(readFileSync(p, 'utf8'))
    expect(treeHash(w2.pkg.dir)).toBe(before2)
  })
  it('the old flag is an unknown option: exit 2, and no fetch or wrangler call (CORE569 D8)', async () => {
    const { w, code } = await go('redeploy', extSim(), ['--extensions', '/x.json'])
    expect(code).toBe(2)
    expect(w.err.join('\n')).toMatch(/Unknown option/)
    expect(w.fetchCalls).toEqual([])
    expect(w.wrangler).toEqual([])
  })
  it("upgrade has no --schema flag; it uses the folder's file", async () => {
    const refused = await go('upgrade', extSim(), ['--schema', '/x.json'])
    expect(refused.code).toBe(2)
    expect(refused.w.err.join('\n')).toMatch(/usage: vibase-server upgrade/)
    const p = extFile('a.json', ext.a())
    const s = extSim()
    const used = await go('upgrade', s, ['--yes'], { folderSchema: readFileSync(p, 'utf8') })
    expect(used.code).toBe(0)
    expect(s.staged!.module).toBe(readFileSync(p, 'utf8'))
  })
  it('a refusal never records the path', async () => {
    const s = extSim({ live: { digest: 'd'.repeat(64), objects: ['x__c'] } })
    const w = extWorld(s, HEALTH)
    const before = readFileSync(w.settingsPath, 'utf8')
    // The given file is missing: refusal. (The guard case is in the matrix.)
    expect(await runRedeploy(['--schema', '/nonexistent/e.json', '--yes'], w.deps)).toBe(2)
    expect(readFileSync(w.settingsPath, 'utf8')).toBe(before)
  })
})

describe('group 4: the digest guard matrix (D29, P1, P4)', () => {
  const A = digestOf(ext.a())
  const E = digestOf(ext.x())
  const lives: [string, HealthExt][] = [
    ['no key', 'absent'],
    ['null', null],
    ['digest A', { digest: A, objects: ['milestones__c', 'projects__c'] }],
    ['digest E', { digest: E, objects: [], fields: ['contacts.code__c', 'contacts.tier__c'] }],
    ['error', { digest: 'e'.repeat(64), error: 'schema_invalid' }],
  ]
  const runs: [string, (() => unknown) | null][] = [
    ['no file', null],
    ['file A', ext.a],
    ['file B', ext.b],
    ['file E', ext.x],
    ['a file with no objects', ext.empty],
  ]
  const refuses = (live: string, run: string) =>
    (live === 'digest A' || live === 'digest E' || live === 'error') && run === 'no file'
  for (const [liveName, live] of lives)
    for (const [runName, file] of runs)
      it(`redeploy: live ${liveName} x run ${runName}: ${refuses(liveName, runName) ? 'refused before any write' : 'proceeds and verifies'}`, async () => {
        const s = extSim({ live })
        const argv = file ? ['--schema', extFile('x.json', file()), '--yes'] : ['--yes']
        const { w, code } = await go('redeploy', s, argv)
        if (refuses(liveName, runName)) {
          expect(code).toBe(2)
          expect(w.err.join('\n')).toContain('--schema <path>')
          expect(w.err.join('\n')).toContain('{"version":1,"define":{}}')
          expect(writes(w)).toEqual([])
        } else {
          expect(w.err).toEqual([])
          expect(code).toBe(0)
          expect(s.staged).not.toBeNull()
        }
      })
  it('upgrade refuses live digest A with no file in the folder, naming `redeploy --schema`; a folder file passes', async () => {
    const live = { digest: A, objects: ['milestones__c', 'projects__c'] }
    const s = extSim({ live })
    const { w, code } = await go('upgrade', s, ['--yes'])
    expect(code).toBe(2)
    expect(w.err.join('\n')).toContain('redeploy --schema')
    expect(writes(w)).toEqual([])
    const p = extFile('a.json', ext.a())
    const ok = await go('upgrade', extSim({ live }), ['--yes'], { folderSchema: readFileSync(p, 'utf8') })
    expect(ok.code).toBe(0)
  })
  it('the plan prints both digests, live and run, for redeploy and upgrade', async () => {
    const live = { digest: A, objects: ['milestones__c', 'projects__c'] }
    const p = extFile('b.json', ext.b())
    const B = digestOf(ext.b())
    const r = await go('redeploy', extSim({ live }), ['--schema', p, '--dry-run'])
    expect(r.w.out.join('\n')).toContain(A)
    expect(r.w.out.join('\n')).toContain(B)
    const u = await go('upgrade', extSim({ live }), ['--dry-run'], { folderSchema: readFileSync(p, 'utf8') })
    expect(u.w.out.join('\n')).toContain(A)
    expect(u.w.out.join('\n')).toContain(B)
  })
  it('status prints the live digest, never names from /health (#1000)', async () => {
    const live = { digest: A, objects: ['milestones__c', 'projects__c'] }
    const w = extWorld(extSim({ live }), HEALTH)
    await runStatus([], w.deps)
    expect(w.out.join('\n')).toMatch(new RegExp(`schema: ${A}`))
    expect(w.out.join('\n')).not.toContain('projects__c')
    const none = extWorld(extSim({ live: null }), HEALTH)
    await runStatus([], none.deps)
    expect(none.out.join('\n')).toMatch(/schema: none/)
  })
  it('verify passes only the matching cell: a Worker that shows another digest, or an error, ends the run at verify (exit 3)', async () => {
    const p = extFile('a.json', ext.a())
    const other = { digest: 'f'.repeat(64), objects: ['projects__c'] }
    for (const after of [other, { digest: A, error: 'schema_invalid' }, null] as HealthExt[]) {
      const { w, code } = await go('redeploy', extSim({ after }), ['--schema', p, '--yes'])
      expect(code, JSON.stringify(after)).toBe(3)
      expect(w.err.join('\n')).toMatch(/verify/)
      expect(w.clock.t).toBeGreaterThanOrEqual(300_000)
    }
    // No file: the run expects none; a Worker that still shows a file never matches.
    const none = await go('redeploy', extSim({ after: other }), ['--yes'])
    expect(none.code).toBe(3)
    expect(none.w.err.join('\n')).toMatch(/verify/)
  })
})

describe('group 3 (CORE561): remote apply of extend (P4, D30)', () => {
  const COLS = (s: ExtSim, t = 'contacts') =>
    (s.db.prepare(`select name from pragma_table_info('${t}')`).all() as { name: string }[]).map((c) => c.name)
  const applyX = async (s: ExtSim, j: unknown = ext.x()) => {
    const f = parseSchemaFile(JSON.stringify(j))
    return applySchemaFile(sqliteD1(s.db), f.objects, f.extend)
  }
  it('extend alone: the columns and the unique index come after the migrations and before the deploy', async () => {
    const s = extSim({ crm: ['0001_a.sql'] })
    const { w, code } = await go('redeploy', s, ['--schema', extFile('x.json', ext.x()), '--yes'])
    expect(w.err).toEqual([])
    expect(code).toBe(0)
    expect(order(w)).toEqual(['migrate:DB', 'file', 'deploy'])
    expect(COLS(s)).toEqual(expect.arrayContaining(['tier__c', 'code__c']))
    const idx = s.db.prepare(`select name from sqlite_master where type='index' and tbl_name='contacts'`).all()
    expect(JSON.stringify(idx)).toMatch(/code__c/)
    expect(w.out.join('\n')).toMatch(
      /add: contacts\.code__c, contacts\.tier__c|add: contacts\.tier__c, contacts\.code__c/,
    )
    expect(s.staged!.module).toBe(`${JSON.stringify(ext.x(), null, 2)}\n`)
  })
  it('objects and extend plan together in one apply', async () => {
    const s = extSim()
    const { code } = await go('redeploy', s, ['--schema', extFile('ax.json', ext.ax()), '--yes'])
    expect(code).toBe(0)
    expect(s.fileRuns).toHaveLength(1)
    expect(COLS(s)).toContain('tier__c')
    expect((s.db.prepare(`select name from sqlite_master where name='projects__c'`).all() as unknown[]).length).toBe(1)
  })
  it('a kind change on an applied built-in field is exit 2, no write call, settings unrecorded', async () => {
    const s = extSim({ crm: ['0001_a.sql'] })
    await applyX(s)
    const { w, code } = await go('redeploy', s, ['--schema', extFile('k.json', ext.k()), '--yes'])
    expect(code).toBe(2)
    expect(w.err.join('\n')).toMatch(/kind_changed/)
    expect(w.err.join('\n')).toMatch(/contacts\.tier__c/)
    expect(writes(w)).toEqual([])
    expect(settingsOf(w).schema).toBeUndefined()
  })
  it('a unique violation in live contacts is exit 2, no write call', async () => {
    const s = extSim({ crm: ['0001_a.sql'] })
    await applyX(s, { version: 1, define: {}, extend: { contacts: { fields: { code__c: { kind: 'text' } } } } })
    for (const id of ['c1', 'c2'])
      s.db.prepare(`insert into contacts (id, name, code__c) values (?, 'n', 'DUP')`).run(id)
    const { w, code } = await go('redeploy', s, ['--schema', extFile('x.json', ext.x()), '--yes'])
    expect(code).toBe(2)
    expect(w.err.join('\n')).toMatch(/unique_violation/)
    expect(w.err.join('\n')).toContain('DUP')
    expect(writes(w)).toEqual([])
  })
  it('--dry-run writes nothing and prints the add: lines for built-in fields', async () => {
    const s = extSim()
    const { w, code } = await go('redeploy', s, ['--schema', extFile('x.json', ext.x()), '--dry-run'])
    expect(code).toBe(0)
    expect(writes(w)).toEqual([])
    expect(s.fileRuns).toEqual([])
    expect(w.out.join('\n')).toMatch(/add: .*contacts\.tier__c/)
    expect(w.out.join('\n')).toMatch(/index: .*code__c/)
    expect(COLS(s)).not.toContain('tier__c')
    expect(settingsOf(w).schema).toBeUndefined()
  })
  it('a later run with no flag uses the folder file and plans nothing', async () => {
    const s = extSim()
    const p = extFile('x.json', ext.x())
    expect((await go('redeploy', s, ['--schema', p, '--yes'])).code).toBe(0)
    const s2 = extSim({ live: healthOfModule(readFileSync(p, 'utf8')) })
    await applyX(s2)
    const again = await go('redeploy', s2, ['--yes'], { folderSchema: readFileSync(p, 'utf8') })
    expect(again.code).toBe(0)
    expect(s2.fileRuns).toEqual([])
    expect(again.w.out.join('\n')).toMatch(/add: none/)
  })
  it('a file without the field is exit 2 with no write call, the column and its values stay ([[CORE1042]] D2)', async () => {
    const s = extSim()
    await applyX(s)
    s.db.exec(`insert into contacts (id, name, tier__c) values ('c1', 'n', 'gold')`)
    const live = healthOfModule(`${JSON.stringify(ext.x(), null, 2)}\n`)
    const s2 = Object.assign(s, { live })
    const { w, code } = await go('redeploy', s2, ['--schema', extFile('e.json', ext.empty()), '--yes'])
    expect(code).toBe(2)
    expect(w.err.join('\n')).toMatch(/removed_without_drop: contacts\.tier__c is live/)
    expect(writes(w)).toEqual([])
    expect(COLS(s)).toContain('tier__c')
    expect(s.db.prepare(`select tier__c from contacts`).all()).toEqual([{ tier__c: 'gold' }])
  })
  it('with the field under drop the column goes, nulls are not counted, and the plan says how many values', async () => {
    const s = extSim()
    await applyX(s)
    s.db.exec(`insert into contacts (id, name, code__c) values ('c1', 'n', 'A'), ('c2', 'n', null), ('c3', 'n', 'B')`)
    const live = healthOfModule(`${JSON.stringify(ext.x(), null, 2)}\n`)
    const s2 = Object.assign(s, { live })
    const file = { ...ext.empty(), drop: { fields: { contacts: ['tier__c', 'code__c', 'ghost__c'] } } }
    const dry = await go('redeploy', s2, ['--schema', extFile('e.json', file), '--dry-run'])
    expect(dry.code).toBe(0)
    expect(dry.w.out.join('\n')).toMatch(/drop: contacts\.tier__c \(3 values\)/)
    expect(dry.w.out.join('\n')).toMatch(/drop: contacts\.code__c \(2 values\)/)
    expect(dry.w.out.join('\n')).not.toMatch(/ghost__c/)
    expect(COLS(s)).toContain('tier__c')
    const { w, code } = await go('redeploy', s2, ['--schema', extFile('e.json', file), '--yes'])
    expect(code).toBe(0)
    expect(w.out.join('\n')).toMatch(/apply: dropped contacts\.tier__c \(3 values\)/)
    expect(COLS(s)).not.toContain('tier__c')
    expect(s.staged!.module).toBe(`${JSON.stringify(file, null, 2)}\n`)
  })
})

describe('group 4 (CORE561): the extend-only file is a file (P3)', () => {
  const X = digestOf(ext.x())
  const live = { digest: X, objects: [], fields: ['contacts.code__c', 'contacts.tier__c'] }
  it('the guard refuses an extend-only live file with no run file, naming both fixes', async () => {
    const { w, code } = await go('redeploy', extSim({ live }), ['--yes'])
    expect(code).toBe(2)
    expect(w.err.join('\n')).toContain('--schema <path>')
    expect(w.err.join('\n')).toContain('{"version":1,"define":{}}')
    expect(w.err.join('\n')).not.toContain('contacts.tier__c')
    expect(writes(w)).toEqual([])
  })
  it('an extend with no fields is the deliberate drop and passes the guard', async () => {
    const { code } = await go('redeploy', extSim({ live }), ['--schema', extFile('nf.json', ext.noFields()), '--yes'])
    expect(code).toBe(0)
  })
  it('upgrade refuses it with no folder file; a folder file passes', async () => {
    const { w, code } = await go('upgrade', extSim({ live }), ['--yes'])
    expect(code).toBe(2)
    expect(w.err.join('\n')).toContain('redeploy --schema')
    const p = extFile('x.json', ext.x())
    const s = extSim({ live })
    await applySchemaFile(sqliteD1(s.db), {}, parseSchemaFile(JSON.stringify(ext.x())).extend)
    expect((await go('upgrade', s, ['--yes'], { folderSchema: readFileSync(p, 'utf8') })).code).toBe(0)
  })
  it('status and the plan line name the live digest and the run file fields, not live names (#1000)', async () => {
    const w = extWorld(extSim({ live }), HEALTH)
    await runStatus([], w.deps)
    expect(w.out.join('\n')).toMatch(new RegExp(`schema: ${X}`))
    const r = await go('redeploy', extSim({ live }), ['--schema', extFile('y.json', ext.y()), '--dry-run'])
    const out = r.w.out.join('\n')
    expect(out).toContain(X)
    expect(out).toContain(digestOf(ext.y()))
    expect(out).toMatch(/schema: live [0-9a-f]{64} -> run .*contacts\.note__c/)
  })
  it('verify passes only the matching cell for an extend-only run', async () => {
    const p = extFile('x.json', ext.x())
    const cases: [HealthExt | undefined, number][] = [
      [undefined, 0],
      [null, 3],
      [{ digest: 'f'.repeat(64), objects: [], fields: ['contacts.tier__c'] }, 3],
      [{ digest: X, error: 'schema_invalid' }, 3],
    ]
    for (const [after, want] of cases) {
      const { code } = await go('redeploy', extSim(after === undefined ? {} : { after }), ['--schema', p, '--yes'])
      expect(code, JSON.stringify(after)).toBe(want)
    }
  })
})

describe('OPS736 group 3: redeploy --schema on a linked file', () => {
  it('ends with repo_notice gone, nothing recorded and the commit line last, the notice printed once', async () => {
    const p = extFile('a.json', ext.a())
    const { w, code } = await go('redeploy', extSim(), ['--schema', p, '--yes'], {
      settings: validSettings({ repo_notice: true }),
    })
    expect(code, w.all()).toBe(0)
    expect(w.out.filter((l) => /deploys on every push/.test(l))).toHaveLength(1)
    expect(settingsOf(w)).toEqual(validSettings())
    expect(w.out.at(-1)).toBe(COMMIT_LINE)
  })
})
