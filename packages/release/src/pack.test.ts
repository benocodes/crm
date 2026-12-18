// [[OPS210]] D2/D3 as built (OPS240): five npm tarballs and one SHA256SUMS in dist, the old single tarball gone.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { automationSources, connectorSources, sandboxSources, sdkSources, sources } from './fixtures.js'
import { listFiles } from './manifest.js'
import { packRelease, packTemplate, verifySums } from './pack.js'
import { stageAutomation, stageClient, stageConnector, stageSandbox, stageSdk, stageServer } from './stage.js'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const tmp = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), p))
  dirs.push(d)
  return d
}
const sha = (f: string) => createHash('sha256').update(readFileSync(f)).digest('hex')
const tarList = (tgz: string) =>
  execFileSync('tar', ['-tzf', tgz], { encoding: 'utf8' })
    .split('\n')
    .filter((l) => l !== '')
    .sort()

function built() {
  const s = sources()
  dirs.push(s.root)
  const clientDir = tmp('ops240-c-')
  const serverDir = tmp('ops240-s-')
  stageClient({ ...s, outDir: clientDir })
  stageServer({ ...s, outDir: serverDir })
  const sdkSrc = sdkSources()
  dirs.push(sdkSrc.root)
  const sdkDir = tmp('ops693-sdk-')
  stageSdk({ ...sdkSrc, version: s.version, outDir: sdkDir })
  const automationSrc = automationSources()
  dirs.push(automationSrc.root)
  const automationDir = tmp('dx991-automation-')
  stageAutomation({ ...automationSrc, version: s.version, outDir: automationDir })
  const connectorSrc = connectorSources()
  dirs.push(connectorSrc.root)
  const connectorDir = tmp('chn1066-connector-')
  stageConnector({ ...connectorSrc, version: s.version, outDir: connectorDir })
  const sandboxSrc = sandboxSources()
  dirs.push(sandboxSrc.root)
  const sandboxDir = tmp('chn1071-sandbox-')
  stageSandbox({ ...sandboxSrc, version: s.version, outDir: sandboxDir })
  const dist = tmp('ops240-dist-')
  return { s, clientDir, serverDir, sdkDir, automationDir, connectorDir, sandboxDir, dist }
}

describe('the build output, per package (the matrix: client x server)', () => {
  it('dist holds exactly vibase-cli-<v>.tgz, vibase-server-d1-<v>.tgz, vibase-sdk-<v>.tgz, vibase-automation-<v>.tgz, vibase-connector-<v>.tgz and SHA256SUMS: no vibase-<v>.tgz, and a stale one is removed', () => {
    const { s, clientDir, serverDir, sdkDir, automationDir, connectorDir, sandboxDir, dist } = built()
    writeFileSync(join(dist, `vibase-${s.version}.tgz`), 'stale single tarball')
    const out = packRelease({
      clientDir,
      serverDir,
      sdkDir,
      automationDir,
      connectorDir,
      sandboxDir,
      dist,
      version: s.version,
    })
    expect(readdirSync(dist).sort()).toEqual(
      [
        `vibase-cli-${s.version}.tgz`,
        `vibase-server-d1-${s.version}.tgz`,
        `vibase-sdk-${s.version}.tgz`,
        `vibase-automation-${s.version}.tgz`,
        `vibase-connector-${s.version}.tgz`,
        `vibase-connector-sandbox-${s.version}.tgz`,
        'SHA256SUMS',
      ].sort(),
    )
    expect(out).toEqual({
      client: join(dist, `vibase-cli-${s.version}.tgz`),
      server: join(dist, `vibase-server-d1-${s.version}.tgz`),
      sdk: join(dist, `vibase-sdk-${s.version}.tgz`),
      automation: join(dist, `vibase-automation-${s.version}.tgz`),
      connector: join(dist, `vibase-connector-${s.version}.tgz`),
      sandbox: join(dist, `vibase-connector-sandbox-${s.version}.tgz`),
      sums: join(dist, 'SHA256SUMS'),
    })
  })
  it("each tarball holds D3's list and nothing else", () => {
    const { s, clientDir, serverDir, sdkDir, automationDir, connectorDir, sandboxDir, dist } = built()
    const out = packRelease({
      clientDir,
      serverDir,
      sdkDir,
      automationDir,
      connectorDir,
      sandboxDir,
      dist,
      version: s.version,
    })
    expect(tarList(out.client)).toEqual(
      ['LICENSE', 'README.md', 'cli/vibase.js', 'package.json'].map((f) => `package/${f}`).sort(),
    )
    expect(tarList(out.server)).toEqual(
      listFiles(serverDir)
        .map((f) => `package/${f}`)
        .sort(),
    )
    expect(tarList(out.server)).toContain('package/release.json')
    expect(tarList(out.client)).not.toContain('package/release.json')
    expect(tarList(out.sdk)).toEqual(
      listFiles(sdkDir)
        .map((f) => `package/${f}`)
        .sort(),
    )
    expect(tarList(out.sdk)).toContain('package/dist/index.js')
    expect(tarList(out.automation)).toEqual(
      listFiles(automationDir)
        .map((f) => `package/${f}`)
        .sort(),
    )
    expect(tarList(out.automation)).toContain('package/dist/index.js')
    expect(tarList(out.connector)).toEqual(
      listFiles(connectorDir)
        .map((f) => `package/${f}`)
        .sort(),
    )
    expect(tarList(out.connector)).toContain('package/dist/index.js')
  })
  it('SHA256SUMS lists all six tarballs, by file name, with the right sums, in the `sha256sum` format', () => {
    const { s, clientDir, serverDir, sdkDir, automationDir, connectorDir, sandboxDir, dist } = built()
    const out = packRelease({
      clientDir,
      serverDir,
      sdkDir,
      automationDir,
      connectorDir,
      sandboxDir,
      dist,
      version: s.version,
    })
    const lines = readFileSync(out.sums, 'utf8').trimEnd().split('\n')
    expect(lines).toEqual([
      `${sha(out.client)}  vibase-cli-${s.version}.tgz`,
      `${sha(out.server)}  vibase-server-d1-${s.version}.tgz`,
      `${sha(out.sdk)}  vibase-sdk-${s.version}.tgz`,
      `${sha(out.automation)}  vibase-automation-${s.version}.tgz`,
      `${sha(out.connector)}  vibase-connector-${s.version}.tgz`,
      `${sha(out.sandbox)}  vibase-connector-sandbox-${s.version}.tgz`,
    ])
    expect(verifySums(dist)).toEqual([])
  })
  it('verifySums names a tarball whose bytes changed, one that is missing, and one the file does not list', () => {
    const { s, clientDir, serverDir, sdkDir, automationDir, connectorDir, sandboxDir, dist } = built()
    const out = packRelease({
      clientDir,
      serverDir,
      sdkDir,
      automationDir,
      connectorDir,
      sandboxDir,
      dist,
      version: s.version,
    })
    writeFileSync(out.client, 'tampered')
    expect(verifySums(dist)).toEqual([`vibase-cli-${s.version}.tgz (mismatch)`])
    rmSync(out.server)
    expect(verifySums(dist)).toContain(`vibase-server-d1-${s.version}.tgz (missing)`)
    writeFileSync(join(dist, 'vibase-other-0.1.0.tgz'), 'x')
    expect(verifySums(dist)).toContain('vibase-other-0.1.0.tgz (extra)')
  })
  it('verifySums flags a tampered automation tarball', () => {
    const { s, clientDir, serverDir, sdkDir, automationDir, connectorDir, sandboxDir, dist } = built()
    const out = packRelease({
      clientDir,
      serverDir,
      sdkDir,
      automationDir,
      connectorDir,
      sandboxDir,
      dist,
      version: s.version,
    })
    writeFileSync(out.automation, 'tampered')
    expect(verifySums(dist)).toEqual([`vibase-automation-${s.version}.tgz (mismatch)`])
  })
  it('verifySums flags a tampered connector tarball', () => {
    const { s, clientDir, serverDir, sdkDir, automationDir, connectorDir, sandboxDir, dist } = built()
    const out = packRelease({
      clientDir,
      serverDir,
      sdkDir,
      automationDir,
      connectorDir,
      sandboxDir,
      dist,
      version: s.version,
    })
    writeFileSync(out.connector, 'tampered')
    expect(verifySums(dist)).toEqual([`vibase-connector-${s.version}.tgz (mismatch)`])
  })
  it('verifySums flags a tampered sandbox tarball, and SHA256SUMS lists it', () => {
    const { s, clientDir, serverDir, sdkDir, automationDir, connectorDir, sandboxDir, dist } = built()
    const out = packRelease({
      clientDir,
      serverDir,
      sdkDir,
      automationDir,
      connectorDir,
      sandboxDir,
      dist,
      version: s.version,
    })
    expect(readFileSync(out.sums, 'utf8')).toContain(`${sha(out.sandbox)}  vibase-connector-sandbox-${s.version}.tgz`)
    expect(tarList(out.sandbox)).toContain('package/dist/index.js')
    writeFileSync(out.sandbox, 'tampered')
    expect(verifySums(dist)).toEqual([`vibase-connector-sandbox-${s.version}.tgz (mismatch)`])
  })
  it('verifySums flags a tampered SDK tarball', () => {
    const { s, clientDir, serverDir, sdkDir, automationDir, connectorDir, sandboxDir, dist } = built()
    const out = packRelease({
      clientDir,
      serverDir,
      sdkDir,
      automationDir,
      connectorDir,
      sandboxDir,
      dist,
      version: s.version,
    })
    writeFileSync(out.sdk, 'tampered')
    expect(verifySums(dist)).toEqual([`vibase-sdk-${s.version}.tgz (mismatch)`])
  })
})

describe('the template tarball (OPS784 P5)', () => {
  const stagedTemplate = () => {
    const t = tmp('ops784-tpl-')
    mkdirSync(join(t, 'deep'))
    writeFileSync(join(t, 'package.json'), '{}')
    writeFileSync(join(t, 'vibase.json'), '{}')
    writeFileSync(join(t, 'deep', 'new.txt'), 'n')
    return t
  }
  it('packs every file of the staged template at the archive root, whatever the file set', () => {
    const dist = tmp('ops784-dist-')
    const out = packTemplate(stagedTemplate(), dist, '1.2.3')
    expect(out).toBe(join(dist, 'vibase-template-1.2.3.tgz'))
    const files = tarList(out)
      .map((f) => f.replace(/^\.\//, ''))
      .filter((f) => f && !f.endsWith('/'))
    expect(files).toEqual(['deep/new.txt', 'package.json', 'vibase.json'])
  })
  it('refuses a directory that is not a staged template', () => {
    expect(() => packTemplate(tmp('ops784-empty-'), tmp('ops784-dist-'), '1.2.3')).toThrow(/not a staged template/)
  })
  it('packRelease lists the template tarball in SHA256SUMS and verifySums accepts it', () => {
    const { s, clientDir, serverDir, sdkDir, automationDir, connectorDir, sandboxDir, dist } = built()
    const out = packRelease({
      clientDir,
      serverDir,
      sdkDir,
      automationDir,
      connectorDir,
      sandboxDir,
      dist,
      version: s.version,
      templateDir: stagedTemplate(),
    })
    expect(out.template).toBe(join(dist, `vibase-template-${s.version}.tgz`))
    expect(readFileSync(out.sums, 'utf8')).toContain(`${sha(out.template!)}  vibase-template-${s.version}.tgz`)
    expect(verifySums(dist)).toEqual([])
  })
})
