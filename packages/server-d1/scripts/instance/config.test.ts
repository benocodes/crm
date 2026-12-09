import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parse } from 'jsonc-parser'
import { PLACEHOLDER_DATABASE_ID, RemoteRefusal, resolveTarget } from '../remote.js'
import { generateConfig, withGeneratedConfig } from './config.js'
import { parseSettings } from './settings.js'
import { unstable_readConfig } from 'wrangler'
import {
  ACCOUNT,
  CONTROL_D1,
  cleanup,
  controlSettings,
  mkTmp,
  stagedPackage,
  TOKEN,
  UUID,
  noControlSettings,
  validSettings,
} from './test-kit.js'

afterEach(cleanup)
const settings = (over: Record<string, unknown> = {}) =>
  parseSettings(JSON.stringify(validSettings(over)), 'demo', '/s.json')
/** Settings as `setup` still loads them before it records the control database ([[CORE326]] P5): the generated config then carries the DB entry alone. */
const settingsNoControl = (over: Record<string, unknown> = {}) =>
  parseSettings(JSON.stringify(noControlSettings(over)), 'demo', '/s.json', { allowNoControl: true })
const paths = {
  worker: '/pkg/worker/worker.js',
  assets: '/pkg/assets',
  migrations: '/pkg/migrations',
  controlMigrations: '/pkg/control-migrations',
}
const base = () => parse(readFileSync(join(stagedPackage().dir, 'wrangler.base.jsonc'), 'utf8')) as Record<string, any>

describe('D11 generated config', () => {
  it('carries the settings and the installed absolute paths, with remote: true on DB', () => {
    const c = generateConfig(base(), settingsNoControl(), paths)
    expect(c.name).toBe('vault-demo')
    expect(c.main).toBe(paths.worker)
    expect(c.assets.directory).toBe(paths.assets)
    expect(c.d1_databases).toEqual([
      { binding: 'DB', database_name: 'vault-demo', database_id: UUID, migrations_dir: paths.migrations, remote: true },
    ])
    expect(c.r2_buckets).toEqual([{ binding: 'BODIES', bucket_name: 'vault-demo-bodies' }])
    expect(c.workflows).toEqual([
      { binding: 'GMAIL_SYNC', name: 'vault-demo-mail-sync', class_name: 'GmailSyncWorkflow' },
      { binding: 'JOBS', name: 'vault-demo-jobs', class_name: 'JobWorkflow' },
    ])
    expect(c.vars).toEqual({ AUTH_PROVIDER: '' })
    expect(c.compatibility_date).toBe(base().compatibility_date)
    expect(c.triggers).toEqual(base().triggers)
    expect(c.env).toBeUndefined()
  })
  // [[CORE931]] P2, group 3: each Workflow is found by its binding name, never by position (a first-entry-only build is red here).
  it('holds both Workflows whichever order the base config lists them, found by binding', () => {
    const swapped = {
      ...base(),
      workflows: [
        { binding: 'JOBS', name: 'x', class_name: 'JobWorkflow' },
        { binding: 'GMAIL_SYNC', name: 'y', class_name: 'GmailSyncWorkflow' },
      ],
    }
    expect(generateConfig(swapped, settings(), paths).workflows).toEqual([
      { binding: 'GMAIL_SYNC', name: 'vault-demo-mail-sync', class_name: 'GmailSyncWorkflow' },
      { binding: 'JOBS', name: 'vault-demo-jobs', class_name: 'JobWorkflow' },
    ])
  })
  it('a record without jobs_workflow derives vb-jobs-<env>; a recorded name wins', () => {
    const { jobs_workflow: _j, ...old } = validSettings() as Record<string, unknown>
    expect(
      generateConfig(base(), parseSettings(JSON.stringify(old), 'demo', '/s.json'), paths).workflows,
    ).toContainEqual({
      binding: 'JOBS',
      name: 'vb-jobs-demo',
      class_name: 'JobWorkflow',
    })
    expect(generateConfig(base(), settings({ jobs_workflow: { name: 'mine' } }), paths).workflows).toContainEqual({
      binding: 'JOBS',
      name: 'mine',
      class_name: 'JobWorkflow',
    })
  })
  it("keeps the base config's nodejs_compat flag: the config a deploy uses has it (CORE243 D2)", () => {
    expect(base().compatibility_flags).toContain('nodejs_compat')
    expect(generateConfig(base(), settings(), paths).compatibility_flags).toContain('nodejs_compat')
  })
  it('settings crons replace the base crons; api_host becomes the custom-domain route', () => {
    const c = generateConfig(base(), settings({ crons: ['* * * * *'] }), paths)
    expect(c.triggers).toEqual({ crons: ['* * * * *'] })
    expect(c.routes).toEqual([{ pattern: 'api.demo.invalid', custom_domain: true }])
  })
  it('passes resolveTarget (D11: the OPS4 C4 refusals apply)', () => {
    expect(resolveTarget(generateConfig(base(), settings(), paths), 'demo')).toMatchObject({
      workerName: 'vault-demo',
      databaseId: UUID,
    })
  })
  it('resolveTarget refuses a generated config with the placeholder id', () => {
    const s = settings()
    s.d1.id = PLACEHOLDER_DATABASE_ID
    expect(() => resolveTarget(generateConfig(base(), s, paths), 'demo')).toThrow(RemoteRefusal)
    expect(() => resolveTarget(generateConfig(base(), s, paths), 'demo')).toThrow(/placeholder/)
  })
  it('resolveTarget refuses a non-remote binding and the local worker name', () => {
    const c = generateConfig(base(), settings(), paths)
    c.d1_databases[0].remote = false
    expect(() => resolveTarget(c, 'demo')).toThrow(/remote: true/)
    expect(() => resolveTarget(generateConfig(base(), settings({ worker: 'vb' }), paths), 'demo')).toThrow(
      /unknown env/,
    )
  })
  it('contains no secret value', () => {
    const text = JSON.stringify(generateConfig(base(), settings(), paths))
    expect(text).not.toContain(TOKEN)
    expect(text).not.toContain(ACCOUNT)
  })
})

describe('D11 temp directory', () => {
  it('writes the config with absolute installed paths into a fresh temp dir and deletes it after success', () => {
    const pkg = stagedPackage()
    const root = mkTmp()
    let seen = ''
    let dir = ''
    const r = withGeneratedConfig({ packageDir: pkg.dir, settings: settings(), tmpRoot: root }, (p) => {
      dir = join(p, '..')
      expect(dir.startsWith(root)).toBe(true)
      seen = readFileSync(p, 'utf8')
      return 42
    })
    expect(r).toBe(42)
    const c = JSON.parse(seen)
    // [[CORE543]] D27: the Worker is the package's, copied beside the schema module in the temp directory.
    expect(c.main).toBe(join(dir, 'worker.js'))
    expect(c.assets.directory).toBe(join(pkg.dir, 'assets'))
    expect(c.d1_databases[0].migrations_dir).toBe(join(pkg.dir, 'migrations'))
    expect(c.d1_databases[0].remote).toBe(true)
    expect(existsSync(dir)).toBe(false)
    expect(readdirSync(root)).toEqual([])
  })
  it('the resources-only config of `setup` also refuses the local top-level worker name (OPS262 D3), and a real name passes', () => {
    const root = mkTmp()
    const run = (worker: string) =>
      withGeneratedConfig(
        { packageDir: stagedPackage().dir, settings: settings({ worker }), tmpRoot: root, resourcesOnly: true },
        () => 'ran',
      )
    expect(() => run('vb')).toThrow(/unknown env demo/)
    expect(run('vb-demo')).toBe('ran')
    expect(readdirSync(root)).toEqual([])
  })
  it('deletes it when the callback throws', () => {
    const root = mkTmp()
    expect(() =>
      withGeneratedConfig({ packageDir: stagedPackage().dir, settings: settings(), tmpRoot: root }, () => {
        throw new Error('boom')
      }),
    ).toThrow('boom')
    expect(readdirSync(root)).toEqual([])
  })
  it('never writes into the package or the settings directory', () => {
    const pkg = stagedPackage()
    const before = readdirSync(pkg.dir).sort()
    withGeneratedConfig({ packageDir: pkg.dir, settings: settings(), tmpRoot: mkTmp() }, () => 0)
    expect(readdirSync(pkg.dir).sort()).toEqual(before)
  })
  it('refuses (resolveTarget) a settings object with the placeholder id before any file is written', () => {
    const root = mkTmp()
    const s = settings()
    s.d1.id = PLACEHOLDER_DATABASE_ID
    expect(() => withGeneratedConfig({ packageDir: stagedPackage().dir, settings: s, tmpRoot: root }, () => 0)).toThrow(
      RemoteRefusal,
    )
    expect(readdirSync(root)).toEqual([])
  })
})

describe('OPS275 CONTROL_DB in the generated config', () => {
  const cpaths = paths
  it('with control_d1: two entries by binding, the recorded name and id, each its own directory; resolveTarget carries it', () => {
    const c = generateConfig(base(), settings(controlSettings()), cpaths)
    const by = (b: string) => c.d1_databases.find((d: any) => d.binding === b)
    expect(c.d1_databases).toHaveLength(2)
    expect(by('DB')).toEqual({
      binding: 'DB',
      database_name: 'vault-demo',
      database_id: UUID,
      migrations_dir: '/pkg/migrations',
      remote: true,
    })
    expect(by('CONTROL_DB')).toEqual({
      binding: 'CONTROL_DB',
      database_name: CONTROL_D1.name,
      database_id: CONTROL_D1.id,
      migrations_dir: '/pkg/control-migrations',
      remote: true,
    })
    expect(by('CONTROL_DB').database_name).not.toBe('vb-control-demo')
    expect(resolveTarget(c, 'demo').control).toEqual({ databaseName: CONTROL_D1.name, databaseId: CONTROL_D1.id })
  })
  it("without control_d1: exactly today's single entry", () => {
    expect(generateConfig(base(), settingsNoControl(), cpaths).d1_databases).toEqual([
      {
        binding: 'DB',
        database_name: 'vault-demo',
        database_id: UUID,
        migrations_dir: '/pkg/migrations',
        remote: true,
      },
    ])
  })
  it("the written config is read back by wrangler's own reader with both bindings and their installed directories", () => {
    const pkg = stagedPackage()
    withGeneratedConfig({ packageDir: pkg.dir, settings: settings(controlSettings()), tmpRoot: mkTmp() }, (p) => {
      const c = unstable_readConfig({ config: p })
      const dbs = c.d1_databases as Array<{
        binding: string
        database_id?: string
        database_name?: string
        migrations_dir?: string
      }>
      const by = (b: string) => dbs.find((d) => d.binding === b)!
      expect(dbs.map((d) => d.binding).sort()).toEqual(['CONTROL_DB', 'DB'])
      expect(by('DB').database_id).toBe(UUID)
      expect(by('CONTROL_DB').database_id).toBe(CONTROL_D1.id)
      expect(by('CONTROL_DB').database_name).toBe(CONTROL_D1.name)
      expect(by('DB').migrations_dir).toBe(join(pkg.dir, 'migrations'))
      expect(by('CONTROL_DB').migrations_dir).toBe(join(pkg.dir, 'control-migrations'))
    })
  })
})
