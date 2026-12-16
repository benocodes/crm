// [[DX1059]] group 1 (D1, D2): which entries of `automations/` are automations, and the three refusals of the layout, each found before any file is bundled.
import { afterAll, describe, expect, it, vi } from 'vitest'
import { InstanceRefusal } from '../types.js'
import { automationNames, makeReader } from './reader.js'
import { cleanupFolders, realFolder, VALID } from './real-kit.js'

afterAll(cleanupFolders)

/** A wrangler that records every call: a layout refusal must leave it uncalled. */
const spy = () => vi.fn(() => ({ status: 1, stdout: '', stderr: 'no bundler here' }))

async function refusalOf(files: Record<string, string>) {
  const f = realFolder(files)
  const runWrangler = spy()
  const error = await makeReader({ ...f.deps, runWrangler })
    .declarations(f.dir, [])
    .then(
      () => undefined,
      (e: unknown) => e,
    )
  return { error, runWrangler, dir: f.dir }
}

describe('what is an automation (D1)', () => {
  it('a one-file automation is found by its file name', () => {
    const f = realFolder({ 'alpha.ts': VALID })
    expect(automationNames(f.dir)).toEqual(['alpha'])
  })

  it('a folder automation is found by its index.ts, beside a one-file one', () => {
    const f = realFolder({ 'alpha.ts': VALID, 'beta/index.ts': VALID, 'beta/steps.ts': 'export {}\n' })
    expect(automationNames(f.dir)).toEqual(['alpha', 'beta'])
  })

  it('a _ folder is shared code even with an index.ts that re-exports', () => {
    const f = realFolder({
      'alpha.ts': VALID,
      '_shared/index.ts': `export * from './util.js'\n`,
      '_shared/util.ts': 'export {}\n',
    })
    expect(automationNames(f.dir)).toEqual(['alpha'])
  })

  it('a hidden folder and a hidden file are skipped, as are *.d.ts and *.test.ts', () => {
    const f = realFolder({
      'alpha.ts': VALID,
      '.cache/index.ts': 'x',
      '.hidden.ts': 'x',
      'types.d.ts': 'x',
      'alpha.test.ts': 'x',
    })
    expect(automationNames(f.dir)).toEqual(['alpha'])
  })
})

describe('the refusals of the layout (D2), before any bundle', () => {
  it('a folder with no index.ts and no leading _ names both ways out', async () => {
    const { error, runWrangler } = await refusalOf({ 'alpha.ts': VALID, 'helpers/util.ts': 'export {}\n' })
    expect(error).toBeInstanceOf(InstanceRefusal)
    const message = (error as Error).message
    expect(message).toContain('automations/helpers')
    expect(message).toContain('index.ts')
    expect(message).toContain('_helpers')
    expect(runWrangler).not.toHaveBeenCalled()
  })

  it('<name>.ts beside <name>/ with an index.ts is a collision naming both', async () => {
    const { error, runWrangler } = await refusalOf({ 'foo.ts': VALID, 'foo/index.ts': VALID })
    expect(error).toBeInstanceOf(InstanceRefusal)
    const message = (error as Error).message
    expect(message).toContain('automations/foo.ts')
    expect(message).toContain('automations/foo/index.ts')
    expect(runWrangler).not.toHaveBeenCalled()
  })

  it('a _x.ts directly in automations/ is refused with the hint to move it into a _ folder', async () => {
    const { error, runWrangler } = await refusalOf({ 'alpha.ts': VALID, '_x.ts': 'export {}\n' })
    expect(error).toBeInstanceOf(InstanceRefusal)
    const message = (error as Error).message
    expect(message).toContain('automations/_x.ts')
    expect(message).toMatch(/_ folder/)
    expect(runWrangler).not.toHaveBeenCalled()
  })
})
