// [[DX1059]] groups 2 and 3 (D3, D4, D5): a folder automation builds and deploys like a file, through the real bundler; no automation imports another.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '../test-kit.js'
import { InstanceRefusal } from '../types.js'
import { sharedCacheDir } from './cache.js'
import { makeSharedBuilder } from './build-shared.js'
import { runAutomations } from './command.js'
import { makeReader } from './reader.js'
import { cleanupFolders, realFolder, VALID, withRealPorts } from './real-kit.js'
import { isWrite, lead, makeAutomations } from './test-kit.js'

vi.setConfig({ testTimeout: 60_000 })
afterEach(cleanup)
afterAll(cleanupFolders)

const named = (cls: string) => VALID.replaceAll('Probe', cls)
const importing = (path: string, cls: string) => `import ${JSON.stringify(path)}\n${named(cls)}`
const request = (dir: string) => ({ folderDir: dir, env: 'demo', vibaseUrl: 'https://api.demo.invalid' })

const FOLDER_B = {
  'b/index.ts': `import { used } from './steps.js'\nimport { shared } from '../_shared/util.js'\nvoid used\nvoid shared\n${named('Beta')}`,
  'b/steps.ts': 'export const used = 1\n',
  '_shared/util.ts': 'export const shared = 2\n',
}

describe('group 2: a folder automation deploys like a file', () => {
  it('builds into the shared Worker beside a one-file automation: its class, Workflow and router entry', async () => {
    const f = realFolder({ 'a.ts': named('Alpha'), ...FOLDER_B })
    const reader = makeReader(f.deps)
    await makeSharedBuilder(f.deps, reader.read)(request(f.dir))
    const dir = sharedCacheDir(f.dir)
    const entry = readFileSync(join(dir, 'index.ts'), 'utf8')
    expect(entry).toContain(`export { Beta } from ${JSON.stringify(join(f.dir, 'automations', 'b', 'index.ts'))}`)
    expect(entry).toContain(`export { Alpha } from ${JSON.stringify(join(f.dir, 'automations', 'a.ts'))}`)
    expect(entry).toContain('WORKFLOW_B')
    const js = readFileSync(join(dir, 'out', 'index.js'), 'utf8')
    for (const name of ['default', 'Alpha', 'Beta'])
      expect(/export\s*\{([^}]*)\}/.exec(js)?.[1] ?? '').toMatch(new RegExp(`\\b${name}\\b`))
  })

  it('a refusal about a folder automation names automations/<name>/index.ts', async () => {
    const w = makeAutomations([lead({ name: 'Bad_Name' })])
    withRealPorts(w, { 'Bad_Name/index.ts': named('Bad') })
    expect(await runAutomations(['deploy', '--yes'], w.deps)).toBe(2)
    expect(w.err()).toContain('automations/Bad_Name/index.ts')
    expect(w.calls.filter(isWrite)).toEqual([])
  })

  it('a class collision between a file and a folder names the real entry of each', async () => {
    const f = realFolder({ 'a.ts': named('Same'), 'b/index.ts': named('Same') })
    const reader = makeReader(f.deps)
    const error = await makeSharedBuilder(
      f.deps,
      reader.read,
    )(request(f.dir)).then(
      () => undefined,
      (e: unknown) => e,
    )
    expect(error).toBeInstanceOf(InstanceRefusal)
    expect((error as Error).message).toContain('automations/a.ts')
    expect((error as Error).message).toContain('automations/b/index.ts')
  })

  it('remove <name> with the folder still there prints the still-there note with the real entry; the file form too', async () => {
    for (const [path, shown] of [
      ['b/index.ts', 'automations/b/index.ts'],
      ['b.ts', 'automations/b.ts'],
    ] as const) {
      const w = makeAutomations([lead({ name: 'b' })])
      expect(await runAutomations(['deploy', '--yes'], w.deps)).toBe(0)
      const full = join(w.world.folder, 'automations', path)
      mkdirSync(join(full, '..'), { recursive: true })
      writeFileSync(full, 'x')
      w.reset()
      expect(await runAutomations(['remove', 'b', '--yes'], w.deps)).toBe(0)
      expect(w.out()).toContain(`note: ${shown} is still there`)
    }
  })
})

describe('group 3: no imports across automations', () => {
  const declarations = (files: Record<string, string>, extra: Record<string, string> = {}) => {
    const f = realFolder(files)
    for (const [path, text] of Object.entries(extra)) {
      mkdirSync(join(f.dir, path, '..'), { recursive: true })
      writeFileSync(join(f.dir, path), text)
    }
    return { f, run: () => makeReader(f.deps).declarations(f.dir, []) }
  }

  it('allowed: its own module, a _ folder, a package, a file outside automations/', async () => {
    const { run } = declarations(
      {
        'a.ts': importing('./_shared/util.js', 'Alpha'),
        '_shared/util.ts': 'export const u = 1\n',
        'b/index.ts': `import './own.js'\nimport '../../lib/outside.js'\nimport { join } from 'node:path'\nvoid join\n${named('Beta')}`,
        'b/own.ts': 'export const o = 1\n',
      },
      { 'lib/outside.ts': 'export const x = 1\n' },
    )
    const got = await run()
    expect(got.declarations.map((d) => d.name)).toEqual(['a', 'b'])
  })

  it('allowed: an automation imports a loose data file in automations/ (it is no automation)', async () => {
    const { run } = declarations({
      'a.ts': `import data from './data.json'\nReflect.set(globalThis, 'data', data)\n${named('Alpha')}`,
      'data.json': '{"x":1}',
    })
    expect((await run()).declarations.map((d) => d.name)).toEqual(['a'])
  })

  it('refused: a bundler that exits 0 and writes no metafile cannot have its imports checked', async () => {
    const f = realFolder({ 'a.ts': named('Alpha') })
    const runWrangler = vi.fn(() => ({ status: 0, stdout: '', stderr: '' }))
    const error = await makeReader({ ...f.deps, runWrangler })
      .declarations(f.dir, [])
      .then(
        () => undefined,
        (e: unknown) => e,
      )
    expect(error).toBeInstanceOf(InstanceRefusal)
    expect((error as Error).message).toContain('automations/a.ts')
    expect((error as Error).message).toMatch(/wrote no metafile/)
  })

  it('refused: a.ts importing b.ts names importer and imported path', async () => {
    const { run } = declarations({ 'a.ts': importing('./b.js', 'Alpha'), 'b.ts': named('Beta') })
    const error = await run().then(
      () => undefined,
      (e: unknown) => e,
    )
    expect(error).toBeInstanceOf(InstanceRefusal)
    expect((error as Error).message).toContain('automations/a.ts')
    expect((error as Error).message).toContain('automations/b.ts')
  })

  it('refused: a/index.ts importing a file inside b/ names importer and imported path', async () => {
    const { run } = declarations({
      'a/index.ts': importing('../b/util.js', 'Alpha'),
      'b/index.ts': named('Beta'),
      'b/util.ts': 'export const u = 1\n',
    })
    const error = await run().then(
      () => undefined,
      (e: unknown) => e,
    )
    expect(error).toBeInstanceOf(InstanceRefusal)
    expect((error as Error).message).toContain('automations/a/index.ts')
    expect((error as Error).message).toContain('automations/b/util.ts')
  })

  it('a refused deploy changes nothing', async () => {
    const w = makeAutomations([lead({ name: 'a' }), lead({ name: 'b' })])
    withRealPorts(w, { 'a.ts': importing('./b.js', 'Alpha'), 'b.ts': named('Beta') })
    expect(await runAutomations(['deploy', '--yes'], w.deps)).toBe(2)
    expect(w.calls.filter(isWrite)).toEqual([])
    expect(existsSync(join(sharedCacheDir(w.world.folder), 'upload.jsonc'))).toBe(false)
  })
})
