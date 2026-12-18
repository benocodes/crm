// CHN1068 group 7: where the bundle is staged, the committed file and the template name the core, and the kits' fake build stands in for the bundler everywhere.
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { FOLDER_PATHS } from './committed-config.js'
import { withGeneratedConfig } from './config.js'
import { parseSettings } from './settings.js'
import { cleanup, makeWorld, mkTmp, stagedPackage, validSettings } from './test-kit.js'

afterEach(cleanup)
const settings = () => parseSettings(JSON.stringify(validSettings()), '/s.json')

describe('CHN1068 group 7: the folder paths and the instance test world', () => {
  it('an upload stages the bundle as the Worker beside the schema module, which keeps its Text rule', () => {
    const pkg = stagedPackage()
    const root = mkTmp()
    const bundle = join(root, 'bundle.js')
    writeFileSync(bundle, '// the composed bundle\nimport s from "./vibase.schema.json"\n')
    const schemaFile = new TextEncoder().encode('{"version":1,"define":{}}\n')
    withGeneratedConfig(
      { packageDir: pkg.dir, settings: settings(), tmpRoot: root, workerBundle: bundle, schemaFile },
      (configPath) => {
        const dir = join(configPath, '..')
        const config = JSON.parse(readFileSync(configPath, 'utf8'))
        expect(config.main).toBe(join(dir, 'worker.js'))
        expect(readFileSync(config.main, 'utf8')).toBe(readFileSync(bundle, 'utf8'))
        expect(readFileSync(join(dir, 'vibase.schema.json'), 'utf8')).toBe('{"version":1,"define":{}}\n')
        expect(config.rules).toEqual([{ type: 'Text', globs: ['vibase.schema.json'], fallthrough: true }])
      },
    )
  })
  it('a call that uploads nothing stages the package’s core.js, the package holds no worker.js', () => {
    const pkg = stagedPackage()
    expect(readdirSync(join(pkg.dir, 'worker')).sort()).toEqual(['core.js', 'vibase.schema.schema.json'])
    withGeneratedConfig({ packageDir: pkg.dir, settings: settings(), tmpRoot: mkTmp() }, (configPath) => {
      const main = JSON.parse(readFileSync(configPath, 'utf8')).main
      expect(readFileSync(main, 'utf8')).toBe(readFileSync(join(pkg.dir, 'worker', 'core.js'), 'utf8'))
    })
  })
  it('the committed file’s worker path names worker/core.js of the installed package', () => {
    expect(FOLDER_PATHS.worker).toBe('node_modules/@vibase/server-d1/worker/core.js')
  })
  it('the kits’ default build is the fake: the real bundler runs only in the suites that ask for it', () => {
    const w = makeWorld()
    const out = mkTmp()
    writeFileSync(join(w.folder, 'index.ts'), 'export default {}\n')
    const r = w.deps.runWrangler(['deploy', '--dry-run', '--outdir', join(out, 'o'), '-c', join(w.folder, 'x.jsonc')], {
      cwd: w.folder,
      env: {},
    })
    expect(r.status).toBe(0)
    expect(readFileSync(join(out, 'o', 'index.js'), 'utf8')).toContain('// fake bundle')
    // Never recorded: the suites that count wrangler calls count remote and config calls only.
    expect(w.wrangler).toEqual([])
    const asking = (dir: string): string[] =>
      readdirSync(dir).flatMap((n) => {
        const p = join(dir, n)
        if (statSync(p).isDirectory()) return n === 'node_modules' ? [] : asking(p)
        return /\.ts$/.test(n) && /bundler: 'real'/.test(readFileSync(p, 'utf8')) ? [n] : []
      })
    const here = fileURLToPath(new URL('.', import.meta.url))
    expect(
      asking(here)
        .filter((n) => n !== 'bundled-config.test.ts')
        .sort(),
    ).toEqual(['bundled-paths.test.ts', 'connector-workflow-plan.test.ts'])
  })
})
