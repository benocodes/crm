// [[OPS237]] D1/D25: the version source (the two workspace packages), the changesets config, and `changeset version` over a scratch copy.
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { ReleaseRefusal } from './errors.js'
import { readReleaseVersion } from './version.js'

const REPO = fileURLToPath(new URL('../../../', import.meta.url))
const roots: string[] = []
afterEach(() => {
  for (const d of roots.splice(0)) rmSync(d, { recursive: true, force: true })
})
const tmp = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), p))
  roots.push(d)
  return d
}

const workspace = (
  cli: Record<string, unknown> | null,
  server: Record<string, unknown> | null,
  sdk: Record<string, unknown> | null = server === null ? null : { ...server, name: '@vibase/sdk' },
  automation: Record<string, unknown> | null = server === null ? null : { ...server, name: '@vibase/automation' },
  connector: Record<string, unknown> | null = server === null ? null : { ...server, name: '@vibase/connector' },
  sandbox: Record<string, unknown> | null = server === null ? null : { ...server, name: '@vibase/connector-sandbox' },
) => {
  const root = tmp('ops237-ver-')
  for (const [dir, pkg] of [
    ['cli', cli],
    ['server-d1', server],
    ['sdk', sdk],
    ['automation', automation],
    ['connector', connector],
    ['connector-sandbox', sandbox],
  ] as const) {
    if (pkg === null) continue
    mkdirSync(join(root, 'packages', dir), { recursive: true })
    writeFileSync(join(root, 'packages', dir, 'package.json'), JSON.stringify(pkg))
  }
  return root
}

describe('the version reader (D1)', () => {
  it('returns the version the six workspace packages share', () => {
    expect(
      readReleaseVersion(
        workspace(
          { name: '@vibase/cli', version: '0.3.1' },
          { name: '@vibase/server-d1', version: '0.3.1' },
          { name: '@vibase/sdk', version: '0.3.1' },
          { name: '@vibase/automation', version: '0.3.1' },
          { name: '@vibase/connector', version: '0.3.1' },
          { name: '@vibase/connector-sandbox', version: '0.3.1' },
        ),
      ),
    ).toBe('0.3.1')
  })
  it('accepts a prerelease version both share', () => {
    expect(readReleaseVersion(workspace({ version: '0.4.0-rc.0' }, { version: '0.4.0-rc.0' }))).toBe('0.4.0-rc.0')
  })
  it('refuses when a workspace package has no version, naming it', () => {
    expect(() => readReleaseVersion(workspace({ name: '@vibase/cli' }, { version: '0.1.0' }))).toThrow(
      /packages\/cli\/package\.json/,
    )
    expect(() => readReleaseVersion(workspace({ version: '0.1.0' }, { version: '' }))).toThrow(
      /packages\/server-d1\/package\.json/,
    )
    expect(() => readReleaseVersion(workspace({ name: '@vibase/cli' }, { version: '0.1.0' }))).toThrow(ReleaseRefusal)
  })
  it('refuses when a package.json is missing', () => {
    expect(() => readReleaseVersion(workspace(null, { version: '0.1.0' }))).toThrow(ReleaseRefusal)
  })
  it('refuses when the sdk package has no version, or is missing, naming it', () => {
    expect(() =>
      readReleaseVersion(workspace({ version: '0.1.0' }, { version: '0.1.0' }, { name: '@vibase/sdk' })),
    ).toThrow(/packages\/sdk\/package\.json/)
    expect(() => readReleaseVersion(workspace({ version: '0.1.0' }, { version: '0.1.0' }, null))).toThrow(
      ReleaseRefusal,
    )
    expect(() => readReleaseVersion(workspace({ version: '0.1.0' }, { version: '0.1.0' }, null))).toThrow(
      /packages\/sdk\/package\.json/,
    )
  })
  it('refuses when they differ, naming all five packages and all five versions', () => {
    const f = () =>
      readReleaseVersion(
        workspace(
          { version: '0.1.0' },
          { version: '0.1.1' },
          { version: '0.1.2' },
          { version: '0.1.3' },
          { version: '0.1.4' },
          { version: '0.1.5' },
        ),
      )
    for (const re of [
      /0\.1\.0/,
      /0\.1\.1/,
      /0\.1\.2/,
      /0\.1\.3/,
      /0\.1\.4/,
      /0\.1\.5/,
      /packages\/cli/,
      /packages\/server-d1/,
      /packages\/sdk/,
      /packages\/automation/,
      /packages\/connector\//,
      /packages\/connector-sandbox/,
    ])
      expect(f).toThrow(re)
    expect(f).toThrow(ReleaseRefusal)
  })
  it('refuses when only packages/automation differs, naming it and the version the others share', () => {
    const f = () =>
      readReleaseVersion(
        workspace({ version: '0.3.0' }, { version: '0.3.0' }, { version: '0.3.0' }, { version: '0.2.0' }),
      )
    for (const re of [/0\.3\.0/, /0\.2\.0/, /packages\/automation/]) expect(f).toThrow(re)
  })
  it('refuses when only packages/connector differs, naming it and the version the others share', () => {
    const f = () =>
      readReleaseVersion(
        workspace(
          { version: '0.3.0' },
          { version: '0.3.0' },
          { version: '0.3.0' },
          { version: '0.3.0' },
          { version: '0.2.0' },
        ),
      )
    for (const re of [/0\.3\.0/, /0\.2\.0/, /packages\/connector/]) expect(f).toThrow(re)
  })
  it('refuses when packages/connector is missing, naming it', () => {
    expect(() =>
      readReleaseVersion(
        workspace({ version: '0.1.0' }, { version: '0.1.0' }, { version: '0.1.0' }, { version: '0.1.0' }, null),
      ),
    ).toThrow(/packages\/connector\/package\.json/)
  })
  it('refuses when packages/automation is missing, naming it', () => {
    expect(() =>
      readReleaseVersion(workspace({ version: '0.1.0' }, { version: '0.1.0' }, { version: '0.1.0' }, null)),
    ).toThrow(/packages\/automation\/package\.json/)
  })
  it('refuses when only packages/sdk differs, still naming all five files and versions', () => {
    const f = () => readReleaseVersion(workspace({ version: '0.3.0' }, { version: '0.3.0' }, { version: '0.1.0' }))
    for (const re of [/0\.3\.0/, /0\.1\.0/, /packages\/cli/, /packages\/server-d1/, /packages\/sdk/])
      expect(f).toThrow(re)
  })
  it('the real repository has one version in all five packages', () => {
    expect(readReleaseVersion(REPO)).toMatch(/^\d+\.\d+\.\d+/)
  })
})

const pkgDirs = (root: string) =>
  readdirSync(join(root, 'packages')).filter((d) => existsSync(join(root, 'packages', d, 'package.json')))
const json = (f: string) => JSON.parse(readFileSync(f, 'utf8')) as Record<string, any>
const workspaceNames = (root: string) =>
  pkgDirs(root)
    .map((d) => json(join(root, 'packages', d, 'package.json')).name as string)
    .sort()

const RELEASE_PACKAGES = [
  '@vibase/cli',
  '@vibase/server-d1',
  '@vibase/sdk',
  '@vibase/automation',
  '@vibase/connector',
  '@vibase/connector-sandbox',
]

/** What is wrong with the changesets configuration of a repository root ([[OPS237]] D25, [[DX991]] D13). */
export function configProblems(root: string): string[] {
  const out: string[] = []
  const c = json(join(root, '.changeset', 'config.json'))
  if (JSON.stringify(c.fixed) !== JSON.stringify([RELEASE_PACKAGES]))
    out.push(`fixed is ${JSON.stringify(c.fixed)}, expected exactly one group of ${RELEASE_PACKAGES.join(', ')}`)
  const names = workspaceNames(root)
  const others = names.filter((n) => !RELEASE_PACKAGES.includes(n))
  if (others.length !== 13) out.push(`expected 13 other workspace packages, found ${others.length}`)
  const ignore = [...(c.ignore ?? [])].sort()
  if (JSON.stringify(ignore) !== JSON.stringify(others))
    out.push(`ignore is ${JSON.stringify(ignore)}, expected the other workspace packages ${JSON.stringify(others)}`)
  if (JSON.stringify(c.privatePackages) !== JSON.stringify({ version: true, tag: false }))
    out.push('privatePackages must be { version: true, tag: false }')
  if (c.baseBranch !== 'main') out.push('baseBranch must be main')
  if (c.commit !== false) out.push('commit must be false')
  for (const d of ['cli', 'server-d1', 'sdk', 'automation', 'connector', 'connector-sandbox'])
    if (json(join(root, 'packages', d, 'package.json')).private !== true)
      out.push(`packages/${d} must be private: true`)
  return out
}

const START = '0.1.0'
const BUMPED = '0.1.1'

/** Copies the workspace manifests and the changesets config to a scratch git repository, adds one fixture changeset for `@vibase/server-d1`, runs `changeset version`, returns each package.json's version afterwards and the files that changed. */
export function scratchVersion(
  mutate: (c: Record<string, any>) => void = () => {},
  changesetPackage = '@vibase/server-d1',
): {
  versions: Record<string, string | undefined>
  changed: string[]
} {
  const dir = tmp('ops237-scratch-')
  // Only the config: the repository's own pending changesets (a `minor` one among them, OPS249) must not decide the bump the fixture changeset is expected to produce.
  mkdirSync(join(dir, '.changeset'), { recursive: true })
  cpSync(join(REPO, '.changeset', 'config.json'), join(dir, '.changeset', 'config.json'))
  for (const f of ['package.json', 'pnpm-workspace.yaml']) cpSync(join(REPO, f), join(dir, f))
  for (const d of pkgDirs(REPO)) {
    mkdirSync(join(dir, 'packages', d), { recursive: true })
    cpSync(join(REPO, 'packages', d, 'package.json'), join(dir, 'packages', d, 'package.json'))
  }
  // The scratch copy starts from a pinned version, not the repository's: the tests prove the group's behaviour, so they must not depend on where the release is.
  for (const d of ['cli', 'server-d1', 'sdk', 'automation', 'connector', 'connector-sandbox']) {
    const f = join(dir, 'packages', d, 'package.json')
    writeFileSync(f, JSON.stringify({ ...json(f), version: START }))
  }
  const cfg = json(join(dir, '.changeset', 'config.json'))
  mutate(cfg)
  writeFileSync(join(dir, '.changeset', 'config.json'), JSON.stringify(cfg))
  const git = (...a: string[]) =>
    execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...a], { cwd: dir, stdio: 'pipe' })
  git('init', '-q')
  git('add', '-A')
  git('commit', '-qm', 'scratch')
  writeFileSync(join(dir, '.changeset', 'fixture.md'), `---\n"${changesetPackage}": patch\n---\n\nfixture\n`)
  execFileSync(join(REPO, 'node_modules', '.bin', 'changeset'), ['version'], {
    cwd: dir,
    stdio: 'pipe',
    env: { ...process.env, CI: '1' },
  })
  const changed = git('status', '--porcelain', '-uall')
    .toString()
    .split('\n')
    .filter(Boolean)
    .map((l) => l.slice(3))
    .filter((f) => !f.startsWith('.changeset/'))
  const versions: Record<string, string | undefined> = {}
  for (const d of pkgDirs(dir)) {
    const p = json(join(dir, 'packages', d, 'package.json'))
    versions[p.name] = p.version
  }
  return { versions, changed }
}

describe('the changesets configuration (D25)', () => {
  it('has the fixed group of exactly the five names, the other thirteen ignored, all five packages private', () => {
    expect(configProblems(REPO)).toEqual([])
  })
  it('mutation: @vibase/sdk or @vibase/automation in ignore, or out of fixed, is reported', () => {
    for (const mutate of [
      (c: Record<string, any>) => c.ignore.push('@vibase/sdk'),
      (c: Record<string, any>) => c.ignore.push('@vibase/automation'),
      (c: Record<string, any>) => c.ignore.push('@vibase/connector'),
      (c: Record<string, any>) =>
        (c.fixed = [['@vibase/cli', '@vibase/server-d1', '@vibase/sdk', '@vibase/automation']]),
      (c: Record<string, any>) => (c.fixed = [['@vibase/cli', '@vibase/server-d1']]),
      (c: Record<string, any>) => (c.fixed = [['@vibase/cli', '@vibase/server-d1', '@vibase/sdk']]),
      (c: Record<string, any>) => (c.ignore = c.ignore.filter((n: string) => n !== '@vibase/automation-example')),
    ]) {
      const root = tmp('ops693-cfg-')
      cpSync(join(REPO, '.changeset'), join(root, '.changeset'), { recursive: true })
      for (const d of pkgDirs(REPO)) {
        mkdirSync(join(root, 'packages', d), { recursive: true })
        cpSync(join(REPO, 'packages', d, 'package.json'), join(root, 'packages', d, 'package.json'))
      }
      const f = join(root, '.changeset', 'config.json')
      const c = json(f)
      mutate(c)
      writeFileSync(f, JSON.stringify(c))
      expect(configProblems(root).length).toBeGreaterThan(0)
    }
  })
  it('mutation: private: false on one package is reported', () => {
    const root = tmp('ops237-cfg-')
    cpSync(join(REPO, '.changeset'), join(root, '.changeset'), { recursive: true })
    for (const d of pkgDirs(REPO)) {
      mkdirSync(join(root, 'packages', d), { recursive: true })
      const p = json(join(REPO, 'packages', d, 'package.json'))
      if (d === 'cli') p.private = false
      writeFileSync(join(root, 'packages', d, 'package.json'), JSON.stringify(p))
    }
    expect(configProblems(root).join('\n')).toMatch(/packages\/cli must be private/)
  })
})

describe('changeset version in a scratch copy (D25)', () => {
  it('one changeset on @vibase/server-d1 bumps all six packages together and touches no other package.json', () => {
    const { versions, changed } = scratchVersion()
    expect(versions['@vibase/server-d1']).toBe(BUMPED)
    expect(versions['@vibase/cli']).toBe(BUMPED)
    expect(versions['@vibase/sdk']).toBe(BUMPED)
    expect(versions['@vibase/automation']).toBe(BUMPED)
    expect(versions['@vibase/connector']).toBe(BUMPED)
    expect(versions['@vibase/connector-sandbox']).toBe(BUMPED)
    expect(changed.filter((f) => f.endsWith('package.json')).sort()).toEqual([
      'packages/automation/package.json',
      'packages/cli/package.json',
      'packages/connector-sandbox/package.json',
      'packages/connector/package.json',
      'packages/sdk/package.json',
      'packages/server-d1/package.json',
    ])
    expect(changed.filter((f) => !f.endsWith('package.json')).sort()).toEqual([
      'packages/automation/CHANGELOG.md',
      'packages/cli/CHANGELOG.md',
      'packages/connector-sandbox/CHANGELOG.md',
      'packages/connector/CHANGELOG.md',
      'packages/sdk/CHANGELOG.md',
      'packages/server-d1/CHANGELOG.md',
    ])
  })
  it('a changeset on @vibase/automation alone bumps all five packages together (its own changeset moves the group)', () => {
    const { versions } = scratchVersion(undefined, '@vibase/automation')
    for (const name of ['@vibase/automation', '@vibase/connector', '@vibase/sdk', '@vibase/server-d1', '@vibase/cli'])
      expect(versions[name], name).toBe(BUMPED)
  })
  it('a changeset on @vibase/connector-sandbox alone bumps all six packages together (the sandbox is in the group)', () => {
    const { versions } = scratchVersion(undefined, '@vibase/connector-sandbox')
    for (const name of [
      '@vibase/automation',
      '@vibase/connector',
      '@vibase/connector-sandbox',
      '@vibase/sdk',
      '@vibase/server-d1',
      '@vibase/cli',
    ])
      expect(versions[name], name).toBe(BUMPED)
  })
  it('a changeset on @vibase/connector alone bumps all six packages together (the kit is in the group)', () => {
    const { versions } = scratchVersion(undefined, '@vibase/connector')
    for (const name of [
      '@vibase/automation',
      '@vibase/connector',
      '@vibase/connector-sandbox',
      '@vibase/sdk',
      '@vibase/server-d1',
      '@vibase/cli',
    ])
      expect(versions[name], name).toBe(BUMPED)
  })
  it("the repository's changeset config puts @vibase/automation and @vibase/connector in the fixed group (read from the file, true on every commit)", () => {
    const fixed = json(join(REPO, '.changeset', 'config.json')).fixed as string[][]
    expect(fixed).toHaveLength(1)
    expect([...fixed[0]].sort()).toEqual([
      '@vibase/automation',
      '@vibase/cli',
      '@vibase/connector',
      '@vibase/connector-sandbox',
      '@vibase/sdk',
      '@vibase/server-d1',
    ])
  })
  it('mutation: with @vibase/cli dropped from the fixed group the client is left behind (so the check above would be red)', () => {
    const { versions } = scratchVersion((c) => {
      c.fixed = [['@vibase/server-d1']]
    })
    expect(versions['@vibase/server-d1']).toBe(BUMPED)
    expect(versions['@vibase/cli']).toBe(START)
  })
  it('mutation: with @vibase/sdk dropped from the fixed group the SDK is left behind', () => {
    const { versions } = scratchVersion((c) => {
      c.fixed = [['@vibase/cli', '@vibase/server-d1', '@vibase/automation']]
    })
    expect(versions['@vibase/server-d1']).toBe(BUMPED)
    expect(versions['@vibase/sdk']).toBe(START)
  })
})
