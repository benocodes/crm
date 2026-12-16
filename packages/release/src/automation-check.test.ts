// [[DX991]] D13, [[DX997]] group 6: the automation steps of `release:check`, each shown refusing its fault on a doctored copy of a real built tarball (extract, edit, `npm pack`).
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { automationBuildFixture } from './automation-build.fixture.js'
import {
  automationDependencyProblems,
  automationInstalledProblems,
  checkAutomationTarball,
} from './automation-check.js'
import { ReleaseRefusal } from './errors.js'
import { stageSdk } from './stage.js'
import { buildSdk } from './sdk-build.js'
import { readReleaseVersion } from './version.js'

const REPO = fileURLToPath(new URL('../../..', import.meta.url))
const version = readReleaseVersion(REPO)
let scratch: string
let real: string
let sdk: string
let fixtureRoot: string
const mk = (name: string) => {
  const d = join(scratch, name)
  mkdirSync(d)
  return d
}
const pack = (dir: string, out: string) => {
  execFileSync('npm', ['pack', '--pack-destination', out, '--ignore-scripts', '--silent'], { cwd: dir })
}

beforeAll(async () => {
  scratch = mkdtempSync(join(tmpdir(), 'dx997-check-'))
  const built = await automationBuildFixture()
  fixtureRoot = built.root
  const out = mk('real')
  pack(built.staged, out)
  real = join(out, `vibase-automation-${version}.tgz`)
  const sdkBuild = mk('sdk-build')
  await buildSdk({ outDir: sdkBuild })
  const sdkPkg = mk('sdk-pkg')
  stageSdk({
    outDir: sdkPkg,
    version,
    license: readFileSync(join(REPO, 'LICENSE'), 'utf8'),
    sdkReadme: readFileSync(join(REPO, 'packages', 'sdk', 'README.md'), 'utf8'),
    sdkDistDir: join(sdkBuild, 'dist'),
  })
  const sdkOut = mk('sdk-out')
  pack(sdkPkg, sdkOut)
  sdk = join(sdkOut, `vibase-sdk-${version}.tgz`)
}, 240_000)
afterAll(() => {
  rmSync(scratch, { recursive: true, force: true })
  rmSync(fixtureRoot, { recursive: true, force: true })
})

/** A copy of the real tarball with `edit` applied to its extracted package directory. */
function doctor(name: string, edit: (pkgDir: string) => void): string {
  const x = mk(`x-${name}`)
  execFileSync('tar', ['-xzf', real, '-C', x])
  edit(join(x, 'package'))
  const out = mk(`o-${name}`)
  pack(join(x, 'package'), out)
  return join(out, `vibase-automation-${version}.tgz`)
}
const run = (tarball: string, sdkTarball = sdk) => {
  const lines: string[] = []
  const root = mk(`root-${Math.random().toString(36).slice(2)}`)
  checkAutomationTarball({ tarball, sdkTarball, root, version, databaseIds: [], log: (l) => lines.push(l) })
  return lines
}
const refusal = (tarball: string, sdkTarball = sdk): string => {
  try {
    run(tarball, sdkTarball)
  } catch (e) {
    expect(e).toBeInstanceOf(ReleaseRefusal)
    return (e as Error).message
  }
  throw new Error('the check did not refuse')
}

describe('the real tarball passes every step', () => {
  it('installs with the SDK tarball, loads with cloudflare:* stubbed and typechecks for a consumer in both modes', () => {
    const lines = run(real)
    expect(lines.join('\n')).toMatch(/automation tarball ok/)
    expect(lines.join('\n')).toMatch(/node_modules: @vibase\/sdk and @vibase\/automation only/)
    expect(lines.join('\n')).toMatch(/defineAutomation returns kind vibase\.automation, version 1/)
    expect(lines.join('\n')).toMatch(
      /NodeNext\/NodeNext ok \(read <consumer>\/node_modules\/@vibase\/automation\/dist\/index\.d\.ts\)/,
    )
    expect(lines.join('\n')).toMatch(/ESNext\/Bundler ok/)
  }, 240_000)
})

describe('each fault is refused', () => {
  it('a workspace: specifier left in the dependency is refused by the layout, before any install (absence mutation)', () => {
    const t = doctor('workspace', (p) => {
      const f = join(p, 'package.json')
      const o = JSON.parse(readFileSync(f, 'utf8'))
      o.dependencies = { '@vibase/sdk': 'workspace:*' }
      writeFileSync(f, JSON.stringify(o, null, 2))
    })
    expect(refusal(t)).toMatch(/workspace:/)
  }, 120_000)
  it('a dependency on another SDK version is refused, naming both versions', () => {
    const t = doctor('other-sdk', (p) => {
      const f = join(p, 'package.json')
      const o = JSON.parse(readFileSync(f, 'utf8'))
      o.dependencies = { '@vibase/sdk': '9.9.9' }
      writeFileSync(f, JSON.stringify(o, null, 2))
    })
    const message = refusal(t)
    expect(message).toContain('9.9.9')
    expect(message).toContain(version)
  }, 120_000)
  it('a node: import in dist is refused by the layout', () => {
    const t = doctor('node-import', (p) => {
      writeFileSync(
        join(p, 'dist', 'planted.js'),
        "import { createHash } from 'node:crypto'\nexport const x = createHash\n",
      )
    })
    expect(refusal(t)).toMatch(/dist\/planted\.js imports node:crypto/)
  }, 120_000)
  it('a dist whose index throws when loaded is refused at the runtime step', () => {
    const t = doctor('throws', (p) => {
      writeFileSync(
        join(p, 'dist', 'index.js'),
        "export const Automation = class {}\nexport const defineAutomation = () => {}\nthrow new Error('boom at load')\n",
      )
    })
    expect(refusal(t)).toMatch(/did not load and run from a consumer.*boom at load/)
  }, 120_000)
  it('a dist that exports no createRouter or register is refused at the runtime step (DX1051 absence mutation)', () => {
    const t = doctor('no-router', (p) => {
      const f = join(p, 'dist', 'index.js')
      const text = readFileSync(f, 'utf8')
      if (!text.includes('createRouter')) throw new Error('fixture: createRouter not exported')
      writeFileSync(f, text.replace(/export \{ createRouter \} from '\.\/router\.js'\n?/, ''))
    })
    expect(refusal(t)).toMatch(/createRouter and register/)
  }, 120_000)
  it('a dist whose declaration marker is wrong is refused at the runtime step', () => {
    const t = doctor('marker', (p) => {
      const f = join(p, 'dist', 'define.js')
      const text = readFileSync(f, 'utf8')
      if (!text.includes("kind: 'vibase.automation'")) throw new Error('fixture: marker not found')
      writeFileSync(f, text.replace("kind: 'vibase.automation'", "kind: 'other'"))
    })
    expect(refusal(t)).toMatch(/did not return the declaration marker/)
  }, 120_000)
  it('declarations that do not typecheck for a consumer are refused at the types step', () => {
    const t = doctor('types', (p) => {
      writeFileSync(join(p, 'dist', 'define.d.ts'), 'export declare const defineAutomation: number\n')
    })
    expect(refusal(t)).toMatch(/do not typecheck for a consumer/)
  }, 120_000)
})

describe('the pure checks', () => {
  const tree = (names: string[]) => {
    const d = mk(`nm-${Math.random().toString(36).slice(2)}`)
    for (const n of names) mkdirSync(join(d, n), { recursive: true })
    return d
  }
  it('node_modules holding only the two packages has no problem; anything more or less is named', () => {
    expect(automationInstalledProblems(tree(['@vibase/sdk', '@vibase/automation', '.bin']))).toEqual([])
    expect(automationInstalledProblems(tree(['@vibase/sdk', '@vibase/automation', 'wrangler']))).toEqual([
      expect.stringMatching(/package wrangler/),
    ])
    expect(automationInstalledProblems(tree(['@vibase/sdk', '@vibase/automation', '@vibase/api']))).toEqual([
      expect.stringMatching(/@vibase\/api/),
    ])
    expect(automationInstalledProblems(tree(['@vibase/automation']))).toEqual([
      expect.stringMatching(/does not hold @vibase\/sdk/),
    ])
  })
  it('the SDK beside it must be the version the automation names, and both are in the message', () => {
    const a = mk('dep-a')
    const s = mk('dep-s')
    writeFileSync(join(a, 'package.json'), JSON.stringify({ dependencies: { '@vibase/sdk': '1.0.0' } }))
    writeFileSync(join(s, 'package.json'), JSON.stringify({ version: '1.0.0' }))
    expect(automationDependencyProblems(a, s)).toEqual([])
    writeFileSync(join(s, 'package.json'), JSON.stringify({ version: '1.0.1' }))
    expect(automationDependencyProblems(a, s)[0]).toMatch(/"1\.0\.0".*1\.0\.1/)
  })
})
