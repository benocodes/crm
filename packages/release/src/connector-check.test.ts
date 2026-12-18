// [[CHN1066]] D4: the connector steps of `release:check`, each shown refusing its fault on a doctored copy of a real built tarball (extract, edit, `npm pack`).
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { connectorBuildFixture } from './connector-build.fixture.js'
import { checkConnectorTarball, connectorInstalledProblems } from './connector-check.js'
import { ReleaseRefusal } from './errors.js'
import { readReleaseVersion } from './version.js'

const REPO = fileURLToPath(new URL('../../..', import.meta.url))
const version = readReleaseVersion(REPO)
let scratch: string
let real: string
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
  scratch = mkdtempSync(join(tmpdir(), 'chn1066-check-'))
  const built = await connectorBuildFixture()
  fixtureRoot = built.root
  const out = mk('real')
  pack(built.staged, out)
  real = join(out, `vibase-connector-${version}.tgz`)
}, 180_000)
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
  return join(out, `vibase-connector-${version}.tgz`)
}
const run = (tarball: string) => {
  const lines: string[] = []
  checkConnectorTarball({
    tarball,
    root: mk(`root-${Math.random().toString(36).slice(2)}`),
    version,
    databaseIds: [],
    log: (l) => lines.push(l),
  })
  return lines
}
const refusal = (tarball: string): string => {
  try {
    run(tarball)
  } catch (e) {
    expect(e).toBeInstanceOf(ReleaseRefusal)
    return (e as Error).message
  }
  throw new Error('the check did not refuse')
}

describe('the installed set', () => {
  it('only @vibase/connector is allowed, and it must be there', () => {
    const d = mkdtempSync(join(tmpdir(), 'chn1066-inst-'))
    try {
      expect(connectorInstalledProblems(d)).toEqual(['the install does not hold @vibase/connector'])
      mkdirSync(join(d, '@vibase', 'connector'), { recursive: true })
      expect(connectorInstalledProblems(d)).toEqual([])
      mkdirSync(join(d, '@vibase', 'sdk'))
      mkdirSync(join(d, 'zod'))
      expect(connectorInstalledProblems(d).join('\n')).toMatch(
        /@vibase\/sdk[\s\S]*package zod|package zod[\s\S]*@vibase\/sdk/,
      )
    } finally {
      rmSync(d, { recursive: true, force: true })
    }
  })
})

describe('the real tarball passes every step', () => {
  it('installs alone, loads in Node, answers the claim cases and typechecks for a consumer in both modes', () => {
    const text = run(real).join('\n')
    expect(text).toMatch(/connector tarball ok/)
    expect(text).toMatch(/node_modules: @vibase\/connector only/)
    expect(text).toMatch(/defineConnector returns a frozen kind vibase\.connector, version 1/)
    expect(text).toMatch(
      /NodeNext\/NodeNext ok \(read <consumer>\/node_modules\/@vibase\/connector\/dist\/index\.d\.ts\)/,
    )
    expect(text).toMatch(/ESNext\/Bundler ok/)
  }, 240_000)
})

describe('each fault is refused', () => {
  it('a dependency in package.json is refused by the layout, before any install', () => {
    const t = doctor('dep', (p) => {
      const f = join(p, 'package.json')
      const o = JSON.parse(readFileSync(f, 'utf8'))
      o.dependencies = { zod: '1.0.0' }
      writeFileSync(f, JSON.stringify(o, null, 2))
    })
    expect(refusal(t)).toMatch(/package\.json dependencies/)
  }, 120_000)
  it('a node: import in dist is refused by the layout', () => {
    const t = doctor('node-import', (p) => {
      writeFileSync(
        join(p, 'dist', 'planted.js'),
        "import { createHash } from 'node:crypto'\nexport const x = createHash\n",
      )
      writeFileSync(join(p, 'dist', 'planted.d.ts'), 'export declare const x: unknown\n')
    })
    expect(refusal(t)).toMatch(/dist\/planted\.js imports node:crypto/)
  }, 120_000)
  it('a dist whose index throws when loaded is refused at the runtime step', () => {
    const t = doctor('throws', (p) => {
      writeFileSync(join(p, 'dist', 'index.js'), "throw new Error('boom at load')\n")
    })
    expect(refusal(t)).toMatch(/did not load and run from a consumer.*boom at load/)
  }, 120_000)
  it('a defineConnector that does not freeze is refused at the runtime step', () => {
    const t = doctor('unfrozen', (p) => {
      const f = join(p, 'dist', 'define.js')
      writeFileSync(f, readFileSync(f, 'utf8').replaceAll('Object.freeze(', '('))
    })
    expect(refusal(t)).toMatch(/did not behave as the contract says/)
  }, 120_000)
  it('a claimsIntersect that always says disjoint is refused at the runtime step', () => {
    const t = doctor('claims', (p) => {
      const f = join(p, 'dist', 'claims.js')
      writeFileSync(
        f,
        `${readFileSync(f, 'utf8')}\nexport const claimsIntersect = () => false\n`.replace(
          'export function claimsIntersect',
          'function claimsIntersectOld',
        ),
      )
    })
    expect(refusal(t)).toMatch(/did not behave as the contract says/)
  }, 120_000)
  it('declarations that no longer refuse a bad channel are refused at the types step (absence mutation)', () => {
    const t = doctor('types', (p) => {
      const f = join(p, 'dist', 'types.d.ts')
      writeFileSync(
        f,
        readFileSync(f, 'utf8')
          .replace(
            'export declare const CONNECTOR_CHANNELS: readonly ["email"]',
            'export declare const CONNECTOR_CHANNELS: readonly string[]',
          )
          .replace(
            'export type ConnectorChannel = (typeof CONNECTOR_CHANNELS)[number];',
            'export type ConnectorChannel = string;',
          ),
      )
    })
    expect(refusal(t)).toMatch(/do not typecheck for a consumer/)
  }, 120_000)
})
