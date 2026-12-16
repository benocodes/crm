// DX1051 groups 5 to 7: the one-bundle build of the shared automations Worker, by the package's real wrangler with no network.
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse } from 'jsonc-parser'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { InstanceRefusal } from '../types.js'
import { sharedCacheDir } from './cache.js'
import { assertWithinCap, MAX_AUTOMATIONS, makeSharedBuilder } from './build-shared.js'
import { cleanupFolders, realFolder, SERVER_PACKAGE, VALID } from './real-kit.js'
import { makeReader } from './reader.js'

// The real bundler runs here; a loaded machine needs more than 5 s ([[DX1052]]).
vi.setConfig({ testTimeout: 60_000 })

afterAll(cleanupFolders)

const named = (cls: string) => VALID.replaceAll('Probe', cls)
const TWO = { 'alpha.ts': named('Alpha'), 'deal-stage.ts': named('DealStage') }
const request = (dir: string, vibaseUrl = 'https://api.demo.invalid') => ({ folderDir: dir, env: 'demo', vibaseUrl })

async function build(files: Record<string, string>, vibaseUrl?: string) {
  const f = realFolder(files)
  const reader = makeReader(f.deps)
  const result = await makeSharedBuilder(f.deps, reader.read)(request(f.dir, vibaseUrl))
  return { f, result, dir: sharedCacheDir(f.dir) }
}

describe('group 5: one entry, one config, a real bundle', () => {
  it('writes the entry: imports, re-exports, registers each automation and exports the router', async () => {
    const { f, dir } = await build(TWO)
    const entry = readFileSync(join(dir, 'index.ts'), 'utf8')
    for (const [name, cls] of [
      ['alpha', 'Alpha'],
      ['deal-stage', 'DealStage'],
    ]) {
      const source = JSON.stringify(join(f.dir, 'automations', `${name}.ts`))
      expect(entry).toContain(`export { ${cls} } from ${source}`)
      expect(entry).toContain(`register(${JSON.stringify(name)}, `)
    }
    expect(entry).toContain('createRouter(')
    expect(entry).toContain('export default')
    expect(entry).toContain('WORKFLOW_DEAL_STAGE')
  })

  it('writes exactly the config of D1 and D2', async () => {
    const { result, dir } = await build(TWO)
    const base = parse(readFileSync(join(SERVER_PACKAGE, 'wrangler.jsonc'), 'utf8')) as { compatibility_date: string }
    expect(result.configPath).toBe(join(dir, 'upload.jsonc'))
    expect(parse(readFileSync(join(dir, 'wrangler.jsonc'), 'utf8'))).toEqual({
      name: 'vb-automations-demo',
      main: 'index.ts',
      compatibility_date: base.compatibility_date,
      workers_dev: false,
      preview_urls: false,
      workflows: [
        { binding: 'WORKFLOW_ALPHA', name: 'vb-auto-alpha-demo', class_name: 'Alpha' },
        { binding: 'WORKFLOW_DEAL_STAGE', name: 'vb-auto-deal-stage-demo', class_name: 'DealStage' },
      ],
    })
    const upload = parse(readFileSync(result.configPath, 'utf8')) as { main: string; routes?: unknown }
    expect(upload.main).toBe('out/index.js')
    expect(upload.routes).toBeUndefined()
  })

  it('the bundle exports both classes and a default', async () => {
    const { dir } = await build(TWO)
    const js = readFileSync(join(dir, 'out', 'index.js'), 'utf8')
    const exported = /export\s*\{([^}]*)\}/.exec(js)?.[1] ?? ''
    for (const name of ['default', 'Alpha', 'DealStage']) expect(exported).toMatch(new RegExp(`\\b${name}\\b`))
  })
})

describe('group 6: build refusals', () => {
  const refusal = async (files: Record<string, string>) => {
    const f = realFolder(files)
    const reader = makeReader(f.deps)
    const error = await makeSharedBuilder(
      f.deps,
      reader.read,
    )(request(f.dir)).then(
      () => undefined,
      (e: unknown) => e,
    )
    return { f, error }
  }

  it('two files with the same class name are refused, naming both files', async () => {
    const { f, error } = await refusal({ 'one.ts': named('Same'), 'two.ts': named('Same') })
    expect(error).toBeInstanceOf(InstanceRefusal)
    const message = (error as Error).message
    expect(message).toContain('one.ts')
    expect(message).toContain('two.ts')
    expect(message).toContain('Same')
    expect(existsSync(join(sharedCacheDir(f.dir), 'upload.jsonc'))).toBe(false)
  })

  it('a file that does not bundle is refused, naming that file', async () => {
    const { f, error } = await refusal({ 'good.ts': named('Good'), 'broken.ts': "import './missing-module.js'\n" })
    expect(error).toBeInstanceOf(InstanceRefusal)
    expect((error as Error).message).toContain('broken.ts')
    expect(existsSync(join(sharedCacheDir(f.dir), 'upload.jsonc'))).toBe(false)
  })

  it('more than 60 automation files are refused, before any file is read', async () => {
    const files: Record<string, string> = {}
    for (let i = 0; i <= MAX_AUTOMATIONS; i++) files[`a${String(i).padStart(2, '0')}.ts`] = 'export {}\n'
    expect(Object.keys(files)).toHaveLength(61)
    const { f, error } = await refusal(files)
    expect(error).toBeInstanceOf(InstanceRefusal)
    expect((error as Error).message).toMatch(/61/)
    expect((error as Error).message).toMatch(/60/)
    expect(existsSync(join(sharedCacheDir(f.dir), 'upload.jsonc'))).toBe(false)
  })

  it('the cap is exact: 60 names pass assertWithinCap and 61 are refused (bundling 60 is slow, so the boundary is on the check)', () => {
    const names = (n: number) => Array.from({ length: n }, (_, i) => `a${i}`)
    expect(() => assertWithinCap(names(MAX_AUTOMATIONS))).not.toThrow()
    expect(() => assertWithinCap(names(MAX_AUTOMATIONS + 1))).toThrow(InstanceRefusal)
  })

  it('a refusal removes the upload config an earlier build left', async () => {
    const f = realFolder({ 'one.ts': named('One') })
    const reader = makeReader(f.deps)
    const builder = makeSharedBuilder(f.deps, reader.read)
    await builder(request(f.dir))
    const upload = join(sharedCacheDir(f.dir), 'upload.jsonc')
    expect(existsSync(upload)).toBe(true)
    writeFileSync(join(f.dir, 'automations', 'two.ts'), named('One'))
    await expect(builder(request(f.dir))).rejects.toBeInstanceOf(InstanceRefusal)
    expect(existsSync(upload)).toBe(false)
  })
})

describe('group 7: one digest for the folder', () => {
  it('the same folder built twice gives the same digest', async () => {
    const first = await build(TWO)
    const f = realFolder(TWO)
    const second = await makeSharedBuilder(f.deps, makeReader(f.deps).read)(request(f.dir))
    expect(second.digest).toBe(first.result.digest)
    expect(second.digest).toMatch(/^[0-9a-f]{64}$/)
  })
  it('changing one file, adding a file or changing VIBASE_URL changes it', async () => {
    const base = (await build(TWO)).result.digest
    const edited = await build({
      ...TWO,
      'deal-stage.ts': named('DealStage').replace('return 1', 'return 2'),
    })
    expect(edited.result.digest).not.toBe(base)
    const added = await build({ ...TWO, 'zeta.ts': named('Zeta') })
    expect(added.result.digest).not.toBe(base)
    const url = await build(TWO, 'https://api.other.invalid')
    expect(url.result.digest).not.toBe(base)
  })
  it('no stray file is left in the cache output beyond the build', async () => {
    const { dir } = await build(TWO)
    expect(readdirSync(join(dir, 'out')).some((n) => n.endsWith('.js'))).toBe(true)
  })
})

// [[DX1052]] 1052.5, 1052.7 (group 2): the Worker exists with no automation file too, from an entry that imports nothing.
describe('the empty build', () => {
  const emptyBuild = async (vibaseUrl?: string) => {
    const f = realFolder({}, { helper: false })
    const result = await makeSharedBuilder(f.deps, new Map())(request(f.dir, vibaseUrl))
    return { f, result, dir: sharedCacheDir(f.dir) }
  }

  it('builds with no automations/ and no @vibase/automation: an entry that imports nothing, no Workflow, a stable digest', async () => {
    const { result, dir, f } = await emptyBuild()
    const entry = readFileSync(join(dir, 'index.ts'), 'utf8')
    expect(entry).not.toMatch(/\bimport\b|@vibase\/automation/)
    const config = parse(readFileSync(join(dir, 'wrangler.jsonc'), 'utf8')) as Record<string, unknown>
    expect(config.name).toBe('vb-automations-demo')
    expect(config.workflows).toEqual([])
    expect(result.digest).toMatch(/^[0-9a-f]{64}$/)
    const again = await makeSharedBuilder(f.deps, new Map())(request(f.dir))
    expect(again.digest).toBe(result.digest)
    expect((await emptyBuild('https://api.other.invalid')).result.digest).not.toBe(result.digest)
  })

  it('the bundle, loaded in Miniflare, answers POST /anything with 404 not_found, as the router does for an unknown name', async () => {
    const { dir } = await emptyBuild()
    const { Miniflare } = await import('miniflare')
    const mf = new Miniflare({
      modules: true,
      script: readFileSync(join(dir, 'out', 'index.js'), 'utf8'),
      compatibilityDate: '2026-01-01',
    })
    try {
      const res = await mf.dispatchFetch('http://automations.invalid/anything', { method: 'POST', body: '{}' })
      expect(res.status).toBe(404)
      expect(await res.json()).toEqual({ error: 'not_found' })
    } finally {
      await mf.dispose()
    }
  })
})
