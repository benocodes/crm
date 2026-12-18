import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  automationPackageJson,
  clientPackageJson,
  connectorPackageJson,
  sandboxPackageJson,
  sdkPackageJson,
  serverPackageJson,
} from './stage.js'

// OPS262 D1, D2: every workspace package is @vibase/<directory>; every one stays private (only the five generated release
// package.json files, @vibase/cli, @vibase/server-d1, @vibase/sdk, @vibase/automation and @vibase/connector, are ever published); the published names equal the workspace names, and the published package.json files
// depend on no @vibase/* package, except `@vibase/automation`, whose one dependency is `@vibase/sdk` at the release version ([[DX991]] D13).
const PACKAGES = new URL('../../', import.meta.url).pathname
const workspace = readdirSync(PACKAGES)
  .filter((d) => existsSync(join(PACKAGES, d, 'package.json')))
  .map((d) => ({
    dir: d,
    pkg: JSON.parse(readFileSync(join(PACKAGES, d, 'package.json'), 'utf8')) as {
      name: string
      private?: boolean
      dependencies?: Record<string, string>
    },
  }))

describe('OPS262 workspace package names', () => {
  it('finds the 19 workspace packages', () => {
    expect(workspace.map((w) => w.dir).sort()).toEqual([
      'api',
      'approvals-app',
      'auth',
      'automation',
      'automation-example',
      'browser-app-example',
      'cli',
      'connector',
      'connector-sandbox',
      'db',
      'docs',
      'release',
      'sdk',
      'server-d1',
      'server-postgres',
      'storage',
      'storage-d1',
      'storage-postgres',
      'ui',
    ])
  })
  it('every package is named @vibase/<directory>', () => {
    expect(workspace.map((w) => [w.dir, w.pkg.name])).toEqual(workspace.map((w) => [w.dir, `@vibase/${w.dir}`]))
  })
  it('every workspace package is private: true, so none can be published under the @vibase scope', () => {
    expect(workspace.filter((w) => w.pkg.private !== true).map((w) => w.dir)).toEqual([])
  })
  it('the published package names equal the workspace names of cli, server-d1, sdk, automation, connector and connector-sandbox', () => {
    const byDir = Object.fromEntries(workspace.map((w) => [w.dir, w.pkg.name]))
    expect(clientPackageJson('1.2.3').name).toBe(byDir.cli)
    expect(serverPackageJson('1.2.3', '4.5.6', {}).name).toBe(byDir['server-d1'])
    expect(sdkPackageJson('1.2.3').name).toBe(byDir.sdk)
    expect(automationPackageJson('1.2.3').name).toBe(byDir.automation)
    expect(connectorPackageJson('1.2.3').name).toBe(byDir.connector)
    expect(sandboxPackageJson('1.2.3').name).toBe(byDir['connector-sandbox'])
  })
  it('none of the published package.json files depends on any @vibase/* package, except @vibase/automation on @vibase/sdk and @vibase/server-d1 on @vibase/cli, each at its own version (AGT1045 D8)', () => {
    expect(serverPackageJson('1.2.3', '4.5.6', {}).dependencies).toMatchObject({ '@vibase/cli': '1.2.3' })
    for (const p of [clientPackageJson('1.2.3'), sdkPackageJson('1.2.3'), connectorPackageJson('1.2.3')]) {
      const deps = Object.keys({
        ...(p.dependencies as object),
        ...(p.devDependencies as object),
        ...(p.peerDependencies as object),
        ...(p.optionalDependencies as object),
      })
      expect(deps.filter((d) => d.startsWith('@vibase/'))).toEqual([])
    }
    const server = serverPackageJson('1.2.3', '4.5.6', {})
    expect(Object.keys(server.dependencies as object).filter((d) => d.startsWith('@vibase/'))).toEqual(['@vibase/cli'])
    for (const field of ['devDependencies', 'peerDependencies', 'optionalDependencies'])
      expect(Object.keys((server[field] as object) ?? {})).toEqual([])
    // CHN1071 D4: the sandbox depends on the kit at its own version, and on nothing else.
    expect(sandboxPackageJson('1.2.3').dependencies).toEqual({ '@vibase/connector': '1.2.3' })
    const automation = automationPackageJson('1.2.3')
    expect(automation.dependencies).toEqual({ '@vibase/sdk': '1.2.3' })
    for (const field of ['devDependencies', 'optionalDependencies'])
      expect(Object.keys((automation[field] as object) ?? {})).toEqual([])
    expect(Object.keys(automation.peerDependencies as object)).toEqual(['@cloudflare/workers-types'])
  })
  it("each published package.json's repository.directory is the workspace folder of that package", () => {
    for (const p of [
      clientPackageJson('1.2.3'),
      serverPackageJson('1.2.3', '4.5.6', {}),
      sdkPackageJson('1.2.3'),
      automationPackageJson('1.2.3'),
      connectorPackageJson('1.2.3'),
      sandboxPackageJson('1.2.3'),
    ]) {
      const { directory } = p.repository as { directory: string }
      const own = workspace.find((w) => w.pkg.name === p.name)
      expect(directory).toBe(`packages/${own?.dir}`)
    }
  })
})
