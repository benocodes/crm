// [[DX1016]] group 1 ([[DX1015]] D7), on the one build of the folder ([[DX1052]] D1): the build digest is the SHA-256 of the uploaded bundle plus the generated config and `VIBASE_URL`, with the real bundler.
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, mkTmp } from '../test-kit.js'
import { sharedCacheDir } from './cache.js'
import { makeSharedBuilder, workerDigest } from './build-shared.js'
import { cleanupFolders, realFolder, SERVER_PACKAGE, VALID } from './real-kit.js'
import { makeReader } from './reader.js'

// The real bundler runs here; a loaded machine needs more than 5 s ([[DX1052]]).
vi.setConfig({ testTimeout: 60_000 })

afterEach(cleanup)
afterAll(cleanupFolders)

const request = (dir: string, over: Partial<{ env: string; vibaseUrl: string }> = {}) => ({
  folderDir: dir,
  env: 'demo',
  vibaseUrl: 'https://api.demo.invalid',
  ...over,
})
const SHA256 = /^[0-9a-f]{64}$/

async function build(f: ReturnType<typeof realFolder>, over: Parameters<typeof request>[1] = {}, packageDir?: string) {
  const reader = makeReader(f.deps)
  await reader.declarations(f.dir, [])
  const deps = packageDir === undefined ? f.deps : { ...f.deps, packageDir }
  return makeSharedBuilder(deps, reader.read)(request(f.dir, over))
}

describe('the build digest', () => {
  it('is a SHA-256 hex, and the same folder built twice gives the same digest', async () => {
    const f = realFolder({ 'probe.ts': VALID })
    const a = await build(f)
    const b = await build(f)
    expect(a.digest).toMatch(SHA256)
    expect(b.digest).toBe(a.digest)
  })

  it('answers an upload config whose main is the built bundle, and the digest covers exactly the bytes of that file', async () => {
    const f = realFolder({ 'probe.ts': VALID })
    const { configPath, digest } = await build(f)
    const config = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>
    const main = join(sharedCacheDir(f.dir), String(config.main))
    expect(existsSync(main)).toBe(true)
    expect(String(config.main)).toMatch(/\.js$/)
    const { main: _main, ...fields } = config
    expect(workerDigest(readFileSync(main), fields, 'https://api.demo.invalid')).toBe(digest)
  })

  it('changes when the automation file changes', async () => {
    const f = realFolder({ 'probe.ts': VALID })
    const before = (await build(f)).digest
    writeFileSync(join(f.dir, 'automations', 'probe.ts'), VALID.replace('return 1', 'return 2'))
    expect((await build(f)).digest).not.toBe(before)
  })

  it('changes when a generated config field changes (the Worker and Workflow names through the env, the compatibility date)', async () => {
    const f = realFolder({ 'probe.ts': VALID })
    const before = (await build(f)).digest
    expect((await build(f, { env: 'other' })).digest).not.toBe(before)
    const pkg = mkTmp('dx1016-pkg-')
    mkdirSync(pkg, { recursive: true })
    writeFileSync(join(pkg, 'wrangler.jsonc'), '{ "compatibility_date": "2020-01-01" }\n')
    expect((await build(f, {}, pkg)).digest).not.toBe(before)
    expect(existsSync(join(SERVER_PACKAGE, 'wrangler.jsonc'))).toBe(true)
  }, 30_000)

  it('changes when VIBASE_URL changes', async () => {
    const f = realFolder({ 'probe.ts': VALID })
    const before = (await build(f)).digest
    expect((await build(f, { vibaseUrl: 'https://api.other.invalid' })).digest).not.toBe(before)
  })

  it('workerDigest is a function of all three inputs', () => {
    const base = workerDigest('a', { name: 'w' }, 'https://x')
    expect(workerDigest('b', { name: 'w' }, 'https://x')).not.toBe(base)
    expect(workerDigest('a', { name: 'v' }, 'https://x')).not.toBe(base)
    expect(workerDigest('a', { name: 'w' }, 'https://y')).not.toBe(base)
    expect(workerDigest('a', { name: 'w', main: 'out/index.js' }, 'https://x')).toBe(base)
  })
})
