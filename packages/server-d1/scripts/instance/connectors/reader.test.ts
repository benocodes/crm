// CHN1066 groups 4 and 5: the real reader over a folder on disk (the package's own wrangler bundles, a real node child reads), D5 discovery and the file-level refusals.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { realDeps } from '../main.js'
import { connectorEntries, readConnectors } from './reader.js'

const SERVER = fileURLToPath(new URL('../../..', import.meta.url))
const KIT = fileURLToPath(new URL('../../../../connector', import.meta.url))
const V = (JSON.parse(readFileSync(join(SERVER, 'package.json'), 'utf8')) as { version: string }).version
const VRE = V.replace(/\./g, '\\.')
const dirs: string[] = []
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const SIMPLE = (id: string, extra = '') => `import { defineConnector, defineProvider } from '@vibase/connector'
const provider = defineProvider({ id: 'acme' })
export default defineConnector({ id: '${id}', provider, channels: ['email'], capabilities: ['capture'], connect: async () => undefined, inject: async () => undefined${extra} })
`

function folder(
  files: Record<string, string>,
  o: { kit?: boolean; packages?: Record<string, Record<string, string>> } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'chn1066-'))
  dirs.push(dir)
  writeFileSync(join(dir, 'package.json'), '{"name":"folder","private":true,"type":"module"}\n')
  if (o.kit !== false) {
    mkdirSync(join(dir, 'node_modules', '@vibase'), { recursive: true })
    symlinkSync(KIT, join(dir, 'node_modules', '@vibase', 'connector'), 'dir')
  }
  for (const [name, pkgFiles] of Object.entries(o.packages ?? {}))
    for (const [f, text] of Object.entries(pkgFiles)) {
      const full = join(dir, 'node_modules', name, f)
      mkdirSync(dirname(full), { recursive: true })
      writeFileSync(full, text)
    }
  for (const [path, text] of Object.entries(files)) {
    const full = join(dir, 'connectors', path)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, text)
  }
  const deps = {
    ...realDeps(
      { stdout: () => {}, stderr: () => {}, env: { PATH: process.env.PATH, HOME: process.env.HOME } },
      SERVER,
    ),
    cwd: dir,
  }
  return { dir, deps }
}

describe('CHN1066 D5 discovery', () => {
  it('finds connectors/<id>.ts and connectors/<id>/index.ts, sorted, and skips a _ folder', () => {
    const { dir } = folder({ 'b.ts': '', 'a/index.ts': '', '_shared/x.ts': '', 'c.test.ts': '', 'd.d.ts': '' })
    expect(connectorEntries(dir)).toEqual([
      { name: 'a', entry: 'connectors/a/index.ts' },
      { name: 'b', entry: 'connectors/b.ts' },
    ])
  })
  it('a missing connectors folder, and an empty one, answer no connectors', () => {
    const { dir, deps } = folder({})
    expect(connectorEntries(dir)).toEqual([])
    expect(readConnectors(deps, dir)).toEqual({ connectors: [], problems: [] })
    mkdirSync(join(dir, 'connectors'))
    expect(readConnectors(deps, dir)).toEqual({ connectors: [], problems: [] })
  })
  it('a folder with no index.ts, a file beside its folder and a _ file are refused naming the path', () => {
    expect(() => connectorEntries(folder({ 'x/y.ts': '' }).dir)).toThrow(
      /connectors\/x\/ is a folder with no index\.ts/,
    )
    expect(() => connectorEntries(folder({ 'x.ts': '', 'x/index.ts': '' }).dir)).toThrow(
      /connectors\/x\.ts and connectors\/x\/index\.ts are both the connector x/,
    )
    expect(() => connectorEntries(folder({ '_x.ts': '' }).dir)).toThrow(
      /connectors\/_x\.ts: shared code lives in a _ folder/,
    )
  })
})

describe('CHN1066 D5 the real read', () => {
  it('reads a file connector and a folder connector, with provider, claims and Workflow class names', () => {
    const { dir, deps } = folder({
      'one.ts': SIMPLE('one', ", receives: { where: { platform: ['x'] } }, workflows: { sync: class SyncWorkflow {} }"),
      'two/index.ts': SIMPLE('two'),
    })
    const r = readConnectors(deps, dir)
    expect(r.problems).toEqual([])
    expect(r.connectors.map((c) => c.id)).toEqual(['one', 'two'])
    expect(r.connectors[0]).toMatchObject({
      id: 'one',
      file: 'connectors/one.ts',
      provider: 'acme',
      channels: ['email'],
      capabilities: ['capture'],
      receives: { where: { platform: ['x'] } },
      workflows: [{ key: 'sync', className: 'SyncWorkflow' }],
    })
    expect(r.connectors[0]?.digest).toMatch(/^[0-9a-f]{16}$/)
    expect(r.connectors[1]?.workflows).toEqual([])
    expect(r.connectors[1]?.tick).toBeUndefined()
  })
  it('resolves the one-line re-export of a package', () => {
    const { dir, deps } = folder(
      { 'pkg.ts': "export { default } from '@vibase/connector-fixture'\n" },
      {
        packages: {
          '@vibase/connector-fixture': {
            'package.json': '{"name":"@vibase/connector-fixture","type":"module","main":"index.js"}',
            'index.js': SIMPLE('pkg'),
          },
        },
      },
    )
    const r = readConnectors(deps, dir)
    expect(r.problems).toEqual([])
    expect(r.connectors.map((c) => c.id)).toEqual(['pkg'])
  })
})

describe('CHN1066 D7 a provider shared through _shared, from the real read', () => {
  const PROVIDER = `import { defineProvider } from '@vibase/connector'
import { verify } from './verify.js'
export const provider = defineProvider({
  id: 'acme',
  settings: [{ name: 'key', secret: true, required: true, check: (v: string) => (v.length > 3 ? undefined : 'short') }],
  ingress: async (request, settings) => ({ events: [{ type: verify(settings.key ?? '', String(request.url)) }] }),
})
`
  const CONNECTOR = (id: string, platform: string, extra = '') => `${extra}
import { defineConnector } from '@vibase/connector'
import { provider } from './_shared/provider.js'
export default defineConnector({ id: '${id}', provider, channels: ['email'], capabilities: ['capture'], receives: { where: { platform: ['${platform}'] } }, connect: async () => undefined, handle: async () => undefined })
`
  it('two connectors with disjoint claims importing one _shared provider (its ingress calls a helper) are not refused as two providers', () => {
    const { dir, deps } = folder({
      '_shared/provider.ts': PROVIDER,
      '_shared/verify.ts': 'export const verify = (a: string, b: string) => `${a}:${b}`\n',
      // another _shared module with the same helper name: esbuild renames one of them (verify, verify2) in this connector's bundle only
      '_shared/other.ts': 'export const verify = () => 1\n',
      'one.ts': CONNECTOR('one', 'x'),
      'two.ts': CONNECTOR(
        'two',
        'y',
        "import { verify as other } from './_shared/other.js'\nexport const unused = other",
      ),
    })
    const r = readConnectors(deps, dir)
    expect(r.problems).toEqual([])
    expect(r.connectors.map((c) => c.id)).toEqual(['one', 'two'])
  })
  it('two providers with the same id and different settings are still refused', () => {
    const provider = (setting: string) => `import { defineConnector, defineProvider } from '@vibase/connector'
const provider = defineProvider({ id: 'acme', settings: [{ name: '${setting}', secret: true }] })
export default defineConnector({ id: '__ID__', provider, channels: ['email'], capabilities: ['capture'], connect: async () => undefined, inject: async () => undefined })
`
    const { dir, deps } = folder({
      'one.ts': provider('key').replace('__ID__', 'one'),
      'two.ts': provider('token').replace('__ID__', 'two'),
    })
    expect(readConnectors(deps, dir).problems.join('\n')).toMatch(
      /connectors\/one\.ts and connectors\/two\.ts declare different definitions of provider "acme"/,
    )
  })
})

describe('CHN1066 D7 file-level refusals, from the real read', () => {
  const FILE_CASES: [string, string, RegExp[]][] = [
    ['a file that does not build', 'export default (\n', [/connectors\/bad\.ts/, /it does not bundle/]],
    [
      'a top-level throw',
      "throw new Error('boom at load')\n",
      [/connectors\/bad\.ts/, /throws when it is loaded: boom at load/],
    ],
    ['no default export', 'export const a = 1\n', [/connectors\/bad\.ts/, /no default export/]],
    [
      'a default export that is not a declaration',
      'export default { id: "bad" }\n',
      [/not a defineConnector declaration/],
    ],
    [
      'a hand-written declaration of another version',
      "export default { kind: 'vibase.connector', version: 7, id: 'bad' }\n",
      [/version 7/, new RegExp(`install @vibase/connector@${VRE}`)],
    ],
  ]
  it.each(FILE_CASES)('%s names the file and the cause', (_n, file, says) => {
    const { dir, deps } = folder({ 'bad.ts': file })
    const r = readConnectors(deps, dir)
    for (const re of says) expect(r.problems.join('\n')).toMatch(re)
  })
  it('a folder with two problems reports both, and a fine connector still reads', () => {
    const { dir, deps } = folder({
      'bad.ts': 'export default (\n',
      'bad2.ts': 'export const a = 1\n',
      'fine.ts': SIMPLE('fine'),
    })
    const r = readConnectors(deps, dir)
    expect(r.problems.some((p) => p.includes('connectors/bad.ts'))).toBe(true)
    expect(r.problems.some((p) => p.includes('connectors/bad2.ts'))).toBe(true)
    expect(r.connectors.map((c) => c.id)).toEqual(['fine'])
  })
  it('a cross-connector problem (an id that is not the file name) comes from the real read too', () => {
    const { dir, deps } = folder({ 'one.ts': SIMPLE('other') })
    expect(readConnectors(deps, dir).problems.join('\n')).toMatch(/connectors\/one\.ts.*id "other"/)
  })
})

describe('CHN1066 D7 the kit in the folder', () => {
  it('a connector file with no @vibase/connector installed is refused naming the install', () => {
    const { dir, deps } = folder({ 'a.ts': SIMPLE('a') }, { kit: false })
    expect(readConnectors(deps, dir).problems.join('\n')).toMatch(
      new RegExp(`@vibase/connector is not installed in this folder: run .npm install @vibase/connector@${VRE}.`),
    )
  })
  it('an installed kit at another version is refused naming both', () => {
    const { dir, deps } = folder(
      { 'a.ts': SIMPLE('a') },
      {
        kit: false,
        packages: {
          '@vibase/connector': { 'package.json': '{"name":"@vibase/connector","version":"0.1.0"}', 'index.js': '' },
        },
      },
    )
    expect(readConnectors(deps, dir).problems.join('\n')).toMatch(new RegExp(`@vibase/connector 0\\.1\\.0.*${VRE}`))
  })
  it('a folder with no connector file needs no kit', () => {
    const { dir, deps } = folder({}, { kit: false })
    expect(readConnectors(deps, dir).problems).toEqual([])
  })
})
