import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  clearRepoNotice,
  loadAnySettings,
  loadSettings,
  parseAnySettings,
  parseSettings,
  recordHostMove,
  recordJobsWorkflow,
} from './settings.js'
import { PLACEHOLDER_DATABASE_ID, CONTROL_PLACEHOLDER_DATABASE_ID } from '../remote.js'
import { CONTROL_D1, cleanup, controlSettings, mkTmp, noControlSettings, UUID, validSettings } from './test-kit.js'
import { InstanceRefusal } from './types.js'

afterEach(cleanup)
const parse = (o: Record<string, unknown>) => parseSettings(JSON.stringify(o), '/s/vibase.json')
const refuses = (o: Record<string, unknown> | string, re: RegExp) => {
  const text = typeof o === 'string' ? o : JSON.stringify(o)
  expect(() => parseSettings(text, '/s/vibase.json')).toThrow(InstanceRefusal)
  expect(() => parseSettings(text, '/s/vibase.json')).toThrow(re)
}

describe('DX956 D2: the format of vibase.json', () => {
  const INIT = { env: 'demo', stage: 'init', api_host: 'api.demo.invalid', auth: 'better-auth' }
  it('both shapes parse: the full record, and the init shape (with or without an owner email)', () => {
    expect(parseAnySettings(JSON.stringify(validSettings()), '/s/vibase.json').kind).toBe('full')
    const init = parseAnySettings(JSON.stringify({ ...INIT, owner_email: 'o@example.com' }), '/s/vibase.json')
    expect(init).toEqual({ kind: 'init', init: { ...INIT, owner_email: 'o@example.com' } })
    expect(parseAnySettings(JSON.stringify(INIT), '/s/vibase.json').kind).toBe('init')
  })
  it('the instance names itself: env comes from the file, and an unusable name is refused', () => {
    expect(parse(validSettings({ env: 'other' })).env).toBe('other')
    refuses(validSettings({ env: 'Bad_Name' }), /env "Bad_Name" must be lower-case/)
    expect(() => parseAnySettings(JSON.stringify({ ...INIT, env: 'Bad_Name' }), '/s/vibase.json')).toThrow(
      /env "Bad_Name"/,
    )
  })
  it.each(['version', 'schema'])('a file carrying %s is refused naming the key, in either shape', (key) => {
    refuses(validSettings({ [key]: key === 'version' ? 1 : '/abs/schema.json' }), new RegExp(`unknown key "${key}"`))
    expect(() => parseAnySettings(JSON.stringify({ ...INIT, [key]: 1 }), '/s/vibase.json')).toThrow(
      new RegExp(`unknown key "${key}"`),
    )
  })
  it('the init shape with workers_dev records the choice and no host; both together are refused', () => {
    const { api_host: _h, ...rest } = INIT
    expect(parseAnySettings(JSON.stringify({ ...rest, workers_dev: true }), '/s/vibase.json')).toEqual({
      kind: 'init',
      init: { ...rest, workers_dev: true },
    })
    expect(() => parseAnySettings(JSON.stringify({ ...INIT, workers_dev: true }), '/s/vibase.json')).toThrow(
      /api_host is not allowed/,
    )
    expect(() => parseAnySettings(JSON.stringify({ ...rest, workers_dev: false }), '/s/vibase.json')).toThrow(
      /workers_dev must be true/,
    )
  })
})

describe('D9 settings validation', () => {
  it('a valid file parses to the documented shape', () => {
    const s = parse(validSettings({ crons: ['* * * * *'] }))
    expect(s).toEqual({ ...validSettings(), crons: ['* * * * *'] })
  })
  it('a missing file names its path', () => {
    const p = join(mkTmp(), 'nope', 'vibase.json')
    expect(() => loadSettings(p)).toThrow(InstanceRefusal)
    expect(() => loadSettings(p)).toThrow(p)
  })
  it('loadSettings reads a file from disk', () => {
    const d = mkTmp()
    mkdirSync(join(d, 'a'))
    const p = join(d, 'a', 'x.json')
    writeFileSync(p, JSON.stringify(validSettings()))
    expect(loadSettings(p).worker).toBe('vault-demo')
  })
  it('refuses text that is not JSON, naming the path', () => refuses('{nope', /\/s\/vibase\.json.*JSON/))
  it('refuses an unknown top-level key by name', () => refuses(validSettings({ extra: 1 }), /unknown key "extra"/))
  it('refuses an unknown key inside d1 by name', () =>
    refuses(validSettings({ d1: { name: 'a', id: UUID, extra: 1 } }), /d1\.extra/))
  it.each(['https://api.demo.invalid', 'api.demo.invalid/path', 'api.demo.invalid:8787', '', 'api demo'])(
    'refuses api_host %j (a bare host only)',
    (h) => refuses(validSettings({ api_host: h }), /api_host/),
  )
  it('refuses a d1.id that is not a UUID', () => refuses(validSettings({ d1: { name: 'a', id: 'nope' } }), /d1\.id/))
  it('refuses the local placeholder d1.id', () =>
    refuses(validSettings({ d1: { name: 'a', id: '00000000-0000-0000-0000-000000000000' } }), /d1\.id.*placeholder/))
  it.each(['worker', 'r2_bucket'])('refuses a missing %s', (k) =>
    refuses({ ...validSettings(), [k]: undefined }, new RegExp(k)),
  )
  // [[CORE931]] P3: a record written before the field parses; one that has it is checked as `workflow` is.
  it('jobs_workflow: absent parses, present is strict (an object with a string name, no unknown key)', () => {
    const { jobs_workflow: _j, ...old } = validSettings() as Record<string, unknown>
    expect(parseSettings(JSON.stringify(old), '/s.json')).not.toHaveProperty('jobs_workflow')
    expect(parseSettings(JSON.stringify(validSettings()), '/s.json').jobs_workflow).toEqual({
      name: 'vault-demo-jobs',
    })
    refuses(validSettings({ jobs_workflow: { name: 'a', extra: 1 } }), /unknown key "jobs_workflow\.extra"/)
    refuses(validSettings({ jobs_workflow: {} }), /jobs_workflow\.name/)
    refuses(validSettings({ jobs_workflow: { name: 3 } }), /jobs_workflow\.name/)
    refuses(validSettings({ jobs_workflow: 'x' }), /jobs_workflow must be an object/)
  })
  it('refuses workflow without a name and vars that are not strings', () => {
    refuses(validSettings({ workflow: {} }), /workflow\.name/)
    refuses(validSettings({ vars: { A: 1 } }), /vars\.A/)
  })
  it('refuses crons that are not a list of strings', () => refuses(validSettings({ crons: 'x' }), /crons/))
  it('holds no version of the deployed release: a "release" or "deployed_version" key is an unknown key', () =>
    refuses(validSettings({ deployed_version: '0.1.0' }), /deployed_version/))
})

describe('OPS275 control_d1 (P1, P2, D16)', () => {
  it('absent is refused in every auth mode, naming vibase-server setup ([[CORE326]] P5)', () => {
    for (const vars of [{ AUTH_PROVIDER: '' }, { AUTH_PROVIDER: 'clerk' }, { AUTH_PROVIDER: 'better-auth' }, {}])
      refuses(noControlSettings({ vars }), /control_d1 is missing.*vibase-server setup/)
  })
  it('absent loads only for setup (allowNoControl), which records it', () => {
    const text = JSON.stringify(noControlSettings())
    expect(parseSettings(text, '/s/vibase.json', { allowNoControl: true }).control_d1).toBeUndefined()
  })
  it("present loads and round-trips through the settings writer's JSON text", () => {
    const s = parse(controlSettings())
    expect(s.control_d1).toEqual(CONTROL_D1)
    expect(parse(JSON.parse(JSON.stringify(s, null, 2)))).toEqual(s)
  })
  it('present with better-auth loads', () => {
    expect(parse(controlSettings({ vars: { AUTH_PROVIDER: 'better-auth' } })).control_d1).toEqual(CONTROL_D1)
  })
  it('refuses, naming the key: an unknown nested key, a non-UUID id, either placeholder, the CRM id, the CRM name, a non-object', () => {
    refuses(controlSettings({ control_d1: { ...CONTROL_D1, extra: 1 } }), /control_d1\.extra/)
    refuses(controlSettings({ control_d1: { ...CONTROL_D1, id: 'nope' } }), /control_d1\.id.*UUID/)
    refuses(
      controlSettings({ control_d1: { ...CONTROL_D1, id: PLACEHOLDER_DATABASE_ID } }),
      /control_d1\.id.*placeholder/,
    )
    refuses(
      controlSettings({ control_d1: { ...CONTROL_D1, id: CONTROL_PLACEHOLDER_DATABASE_ID } }),
      /control_d1\.id.*placeholder/,
    )
    refuses(controlSettings({ control_d1: { ...CONTROL_D1, id: UUID } }), /control_d1\.id.*d1\.id/)
    refuses(controlSettings({ control_d1: { ...CONTROL_D1, name: 'vault-demo' } }), /control_d1\.name.*d1\.name/)
    refuses(controlSettings({ control_d1: { id: CONTROL_D1.id } }), /control_d1\.name/)
    refuses(controlSettings({ control_d1: 'x' }), /control_d1 must be an object/)
  })
})

describe('OPS736 D10: repo_notice, an optional boolean of the full record', () => {
  it.each([true, false])('%s parses and round-trips', (v) => {
    const s = parse(validSettings({ repo_notice: v }))
    expect(s.repo_notice).toBe(v)
    expect(parse(JSON.parse(JSON.stringify(s)))).toEqual(s)
  })
  it('absent stays absent', () => expect(parse(validSettings())).not.toHaveProperty('repo_notice'))
  it.each([
    ['a string', 'true'],
    ['a number', 1],
    ['null', null],
  ])('refuses %s, naming the key', (_n, v) =>
    refuses(validSettings({ repo_notice: v }), /repo_notice must be true or false/),
  )
  it('clearRepoNotice keeps every other key, and the rewrite is atomic (no temp file is left)', () => {
    const d = mkTmp()
    const p = join(d, 'vibase.json')
    const before = validSettings({ repo_notice: true })
    writeFileSync(p, JSON.stringify(before))
    clearRepoNotice(p)
    const { repo_notice: _r, ...rest } = before as Record<string, unknown>
    expect(JSON.parse(readFileSync(p, 'utf8'))).toEqual(rest)
    expect(readdirSync(d)).toEqual(['vibase.json'])
  })
  it('recordHostMove and recordJobsWorkflow change nothing but their keys', () => {
    const p = join(mkTmp(), 'vibase.json')
    const { jobs_workflow: _j, ...before } = validSettings() as Record<string, unknown>
    writeFileSync(p, JSON.stringify(before))
    recordJobsWorkflow(p, 'vb-jobs-demo')
    expect(JSON.parse(readFileSync(p, 'utf8'))).toEqual({ ...before, jobs_workflow: { name: 'vb-jobs-demo' } })
    recordHostMove(p, 'new.demo.invalid', { A: 'b' })
    expect(JSON.parse(readFileSync(p, 'utf8'))).toMatchObject({
      api_host: 'new.demo.invalid',
      vars: { A: 'b' },
      worker: 'vault-demo',
    })
  })
})

describe('loadAnySettings', () => {
  it('reads the init shape without a control database', () => {
    const p = join(mkTmp(), 'vibase.json')
    writeFileSync(p, JSON.stringify({ env: 'demo', stage: 'init', api_host: 'api.demo.invalid', auth: 'none' }))
    expect(loadAnySettings(p, { allowNoControl: true }).kind).toBe('init')
    expect(() => loadSettings(p)).toThrow(/not set up yet.*run vibase-server setup$/)
  })
})
