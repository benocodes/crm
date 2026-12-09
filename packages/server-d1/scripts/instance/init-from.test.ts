// [[DX961]] group 6 ([[DX956]] D10): `init --from <env>` moves `instances/<env>.json` into an empty folder. Local only: the fetch and wrangler fakes record nothing.
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runInit } from './init.js'
import { cleanup, makeWorld, mkTmp, validSettings, type World } from './test-kit.js'

afterEach(() => cleanup())

const SCHEMA =
  '{\n  "version": 1,\n  "define": {\n    "campaign__c": { "fields": { "name": { "kind": "text" } } }\n  }\n}\n'
const INIT_RECORD = { env: 'demo', stage: 'init', api_host: 'api.demo.invalid', auth: 'none' }

function mover(record: Record<string, unknown>, opts: { schemaText?: string | null; schemaKey?: boolean } = {}) {
  const w = makeWorld({ settings: null })
  const dir = join(w.config, 'vibase', 'instances')
  const source = join(dir, 'demo.json')
  const schemaFile = join(mkTmp(), 'campaign.schema.json')
  if (opts.schemaText !== null && opts.schemaText !== undefined) writeFileSync(schemaFile, opts.schemaText)
  const full = { version: 1, ...record, ...(opts.schemaKey ? { schema: schemaFile } : {}) }
  writeFileSync(source, `${JSON.stringify(full, null, 2)}\n`)
  return { w, source, schemaFile, secrets: w.secretsPath }
}
const listing = (dir: string): string[] => readdirSync(dir, { recursive: true, encoding: 'utf8' }).sort()
const move = (w: World, extra: string[] = []) => runInit(['--from', 'demo', '--yes', ...extra], w.deps)
const noNetwork = (w: World) => {
  expect(w.fetchUrls).toEqual([])
  expect(w.wrangler).toEqual([])
  expect(w.openD1Calls).toEqual([])
}

describe('6. init --from (D10)', () => {
  it('a full record: vibase.json without version and schema, the schema file copied byte for byte, the old json deleted last, <env>.env kept', async () => {
    const m = mover(validSettings(), { schemaText: SCHEMA, schemaKey: true })
    expect(await move(m.w), m.w.all()).toBe(0)
    const written = JSON.parse(readFileSync(m.w.settingsPath, 'utf8'))
    expect(written).toEqual(validSettings())
    expect(written).not.toHaveProperty('version')
    expect(written).not.toHaveProperty('schema')
    expect(readFileSync(m.w.schemaPath)).toEqual(Buffer.from(SCHEMA))
    expect(existsSync(m.source)).toBe(false)
    expect(existsSync(m.secrets)).toBe(true)
    expect(listing(m.w.folder)).toEqual([
      '.gitignore',
      'AGENTS.md',
      'CLAUDE.md',
      'package.json',
      'vibase.json',
      'vibase.schema.json',
    ])
    expect(m.w.spawned).toEqual([{ command: 'npm', args: ['install'], cwd: m.w.folder }])
    noNetwork(m.w)
    expect(m.w.out.join('\n')).toContain('vibase.json is new here: commit it')
    expect(
      JSON.parse(readFileSync(join(m.w.folder, 'package.json'), 'utf8')).dependencies['@vibase/server-d1'],
    ).toMatch(/^\d/)
  })
  it('an init-shape record moves the same way, with no schema named: the empty declaration', async () => {
    const m = mover(INIT_RECORD)
    expect(await move(m.w), m.w.all()).toBe(0)
    expect(JSON.parse(readFileSync(m.w.settingsPath, 'utf8'))).toEqual(INIT_RECORD)
    expect(readFileSync(m.w.schemaPath, 'utf8')).toBe('{"version":1,"define":{}}\n')
    expect(existsSync(m.source)).toBe(false)
  })
  it('a record with no version key and a relative schema path (against the instances folder) also moves', async () => {
    const m = mover(validSettings())
    writeFileSync(join(m.w.config, 'vibase', 'instances', 'rel.schema.json'), SCHEMA)
    writeFileSync(m.source, JSON.stringify({ ...validSettings(), schema: 'rel.schema.json' }))
    expect(await move(m.w), m.w.all()).toBe(0)
    expect(readFileSync(m.w.schemaPath, 'utf8')).toBe(SCHEMA)
  })
  // Each refusal is made by a record that is wrong in one way; `prepare` builds the world, `from` is the env asked for.
  const REFUSALS: {
    name: string
    message: RegExp
    from?: string
    prepare?: (m: ReturnType<typeof mover>) => void
    opts?: Parameters<typeof mover>[1]
    record?: Record<string, unknown>
  }[] = [
    { name: 'no such env', from: 'ghost', message: /there is no .*ghost\.json/ },
    {
      name: 'the named schema file is missing',
      opts: { schemaText: null, schemaKey: true },
      message: /cannot read the schema file/,
    },
    {
      name: 'the named schema file is invalid',
      opts: { schemaText: '{"version":1,"define":{"bad name":{}}}', schemaKey: true },
      message: /campaign\.schema\.json/,
    },
    {
      name: 'the record is not valid JSON',
      prepare: (m) => writeFileSync(m.source, '{nope'),
      message: /not valid JSON/,
    },
    {
      name: 'the record has an unknown key',
      record: { ...validSettings(), surprise: 1 },
      message: /unknown key "surprise"/,
    },
    {
      name: 'the record has another version',
      record: { ...validSettings(), version: 2 },
      message: /version 2 is not known/,
    },
  ]
  it.each(REFUSALS)(
    'refusal: $name leaves the folder and <env>.json untouched (nothing written, nothing deleted)',
    async (r) => {
      const m = mover(r.record ?? validSettings(), r.opts)
      r.prepare?.(m)
      const before = readFileSync(m.source, 'utf8')
      expect(await runInit(['--from', r.from ?? 'demo', '--yes'], m.w.deps), m.w.all()).toBe(2)
      expect(m.w.err.join('\n')).toMatch(r.message)
      expect(listing(m.w.folder)).toEqual([])
      expect(readFileSync(m.source, 'utf8')).toBe(before)
      expect(m.w.spawned).toEqual([])
      noNetwork(m.w)
    },
  )
  it('a non-empty folder is refused before anything is read or written', async () => {
    const m = mover(validSettings())
    writeFileSync(join(m.w.folder, 'notes.txt'), 'x')
    expect(await move(m.w)).toBe(2)
    expect(m.w.err.join('\n')).toContain('notes.txt')
    expect(existsSync(m.source)).toBe(true)
    expect(listing(m.w.folder)).toEqual(['notes.txt'])
  })
  it('--from takes no new-instance flags and no --secrets-file; --package and --yes are fine', async () => {
    const m = mover(validSettings())
    expect(await runInit(['--from', 'demo', '--env', 'demo'], m.w.deps)).toBe(2)
    expect(await runInit(['--from', 'demo', '--secrets-file', '/x'], m.w.deps)).toBe(2)
    expect(m.w.err.join('\n')).toMatch(/--from moves an existing instance/)
    expect(existsSync(m.source)).toBe(true)
    expect(await move(m.w, ['--package', '/abs/x.tgz']), m.w.all()).toBe(0)
    expect(JSON.parse(readFileSync(join(m.w.folder, 'package.json'), 'utf8')).dependencies).toEqual({
      '@vibase/server-d1': '/abs/x.tgz',
    })
  })
  it('a failed install is finished by running init again: the old json is already gone, the folder is a Vibase folder', async () => {
    const m = mover(validSettings())
    m.w.deps.spawn = () => ({ status: 1 })
    expect(await move(m.w)).toBe(3)
    expect(existsSync(m.source)).toBe(false)
    expect(listing(m.w.folder)).toEqual([
      '.gitignore',
      'AGENTS.md',
      'CLAUDE.md',
      'package.json',
      'vibase.json',
      'vibase.schema.json',
    ])
    expect(statSync(m.secrets).isFile()).toBe(true)
  })
})
