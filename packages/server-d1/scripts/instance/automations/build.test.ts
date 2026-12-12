// [[DX995]] groups 4 and 5 ([[DX992]] D11): the generated Worker of one automation, and the real wrangler bundling it with no network.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse } from 'jsonc-parser'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { cleanup } from '../test-kit.js'
import { makeBuilder } from './build.js'
import { runAutomations } from './command.js'
import { cacheDir } from './cache.js'
import { cleanupFolders, listFolder, realFolder, SERVER_PACKAGE, withRealPorts, VALID } from './real-kit.js'
import { makeReader } from './reader.js'
import { isWrite, makeAutomations } from './test-kit.js'

afterEach(cleanup)
afterAll(cleanupFolders)

const request = (dir: string) => ({
  folderDir: dir,
  name: 'probe',
  worker: 'vb-auto-probe-demo',
  vibaseUrl: 'https://api.demo.invalid',
})

describe('the Worker build (D11)', () => {
  it('writes the entry and the config under the cache folder, with the class the reader found', async () => {
    const f = realFolder({ 'probe.ts': VALID })
    const reader = makeReader(f.deps)
    await reader.declarations(f.dir, [])
    const { configPath } = await makeBuilder(f.deps, reader.read)(request(f.dir))
    const dir = cacheDir(f.dir, 'probe')
    expect(configPath).toBe(join(dir, 'wrangler.jsonc'))
    expect(readFileSync(join(dir, 'index.ts'), 'utf8')).toContain(
      `export { default, Probe } from ${JSON.stringify(join(f.dir, 'automations', 'probe.ts'))}`,
    )
    const base = parse(readFileSync(join(SERVER_PACKAGE, 'wrangler.jsonc'), 'utf8')) as { compatibility_date: string }
    expect(parse(readFileSync(configPath, 'utf8'))).toEqual({
      name: 'vb-auto-probe-demo',
      main: 'index.ts',
      compatibility_date: base.compatibility_date,
      workers_dev: true,
      preview_urls: false,
      workflows: [{ binding: 'AUTOMATION', name: 'vb-auto-probe-demo', class_name: 'Probe' }],
    })
  })

  it('reads the file itself when the declarations were not read in this run', async () => {
    const f = realFolder({ 'probe.ts': VALID })
    await makeBuilder(f.deps, new Map())(request(f.dir))
    expect(readFileSync(join(cacheDir(f.dir, 'probe'), 'wrangler.jsonc'), 'utf8')).toContain('"class_name": "Probe"')
  })

  it('writes nothing outside the cache folder, on a real run of the command and on a dry run', async () => {
    for (const flag of ['--dry-run', '--yes']) {
      const w = makeAutomations([])
      withRealPorts(w, { 'probe.ts': VALID })
      const before = listFolder(w.world.folder)
      await runAutomations(['deploy', flag], w.deps)
      expect(listFolder(w.world.folder).filter((p) => p !== join('automations', 'deployed.json'))).toEqual(
        before.filter((p) => p !== join('automations', 'deployed.json')),
      )
      expect(existsSync(join(cacheDir(w.world.folder, 'probe'), 'wrangler.jsonc'))).toBe(true)
    }
  })

  it('refuses a folder without @vibase/automation, naming the install command, and changes nothing', async () => {
    for (const flag of ['--dry-run', '--yes']) {
      const w = makeAutomations([])
      withRealPorts(w, { 'probe.ts': VALID }, { helper: false })
      expect(await runAutomations(['deploy', flag], w.deps)).toBe(2)
      expect(w.err()).toContain('npm install @vibase/automation')
      expect(w.calls.filter(isWrite)).toEqual([])
      expect(w.stateText()).toBeNull()
    }
  })
})

describe('the real wrangler builds it (group 5)', () => {
  const bundle = async () => {
    const f = realFolder({ 'probe.ts': VALID })
    const reader = makeReader(f.deps)
    await reader.declarations(f.dir, [])
    const { configPath } = await makeBuilder(f.deps, reader.read)(request(f.dir))
    const out = join(cacheDir(f.dir, 'probe'), 'out')
    const r = f.deps.runWrangler(['deploy', '--dry-run', '--outdir', out, '-c', configPath], {
      cwd: cacheDir(f.dir, 'probe'),
      env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', CI: '1', WRANGLER_SEND_METRICS: 'false' },
    })
    return {
      r,
      js: existsSync(out) ? readFileSync(join(out, readdirSync(out).find((n) => n.endsWith('.js'))!), 'utf8') : '',
    }
  }

  it('bundles the generated Worker, and the output exports a default with fetch and the class', async () => {
    const { r, js } = await bundle()
    expect(r.status).toBe(0)
    const exported = /export\s*\{([^}]*)\}/.exec(js)?.[1] ?? ''
    expect(exported).toMatch(/\bdefault\b/)
    expect(exported).toMatch(/\bProbe\b/)
    expect(js).toContain('fetch')
  })
})
