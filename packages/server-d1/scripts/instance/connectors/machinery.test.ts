// CHN1072 group 1: the reader's refusals for connector machinery (D7's additions, #1073), over a real folder with the package's own wrangler and a real child. Each is exit 2 (an InstanceRefusal) naming the file, before the composed
// bundle is built (the wrangler spy never sees the composed bundle's config), and a good fixture with a Workflow and a tick passes.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { realDeps } from '../main.js'
import { InstanceRefusal } from '../types.js'
import { prepareWorker } from '../worker-build.js'
import { readConnectors } from './reader.js'

const SERVER = fileURLToPath(new URL('../../..', import.meta.url))
const KIT = fileURLToPath(new URL('../../../../connector', import.meta.url))
const V = (JSON.parse(readFileSync(join(SERVER, 'package.json'), 'utf8')) as { version: string }).version
const dirs: string[] = []
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const source = (
  id: string,
  extra = '',
  top = '',
) => `import { defineConnector, defineProvider } from '@vibase/connector'
${top}
const provider = defineProvider({ id: 'acme' })
export default defineConnector({ id: '${id}', provider, channels: ['email'], capabilities: ['capture'], connect: async () => undefined, inject: async () => undefined${extra} })
`
const FLOW = 'class Flow { async run() {} }'

function folder(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'chn1072-'))
  dirs.push(dir)
  writeFileSync(join(dir, 'package.json'), '{"name":"folder","private":true,"type":"module"}\n')
  mkdirSync(join(dir, 'node_modules', '@vibase'), { recursive: true })
  symlinkSync(KIT, join(dir, 'node_modules', '@vibase', 'connector'), 'dir')
  for (const [path, text] of Object.entries(files)) {
    const full = join(dir, 'connectors', path)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, text)
  }
  // A package stand-in with a core file, so that a composed build, if anything reached it, would be configured (and seen by the spy).
  const pkg = mkdtempSync(join(tmpdir(), 'chn1072-pkg-'))
  dirs.push(pkg)
  mkdirSync(join(pkg, 'worker'))
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: '@vibase/server-d1', version: V }))
  writeFileSync(join(pkg, 'wrangler.base.jsonc'), JSON.stringify({ compatibility_date: '2026-07-30' }))
  writeFileSync(join(pkg, 'worker', 'core.js'), 'export default {}\n')
  const built: string[] = []
  const real = realDeps(
    { stdout: () => {}, stderr: () => {}, env: { PATH: process.env.PATH, HOME: process.env.HOME } },
    SERVER,
  )
  const deps = {
    ...real,
    cwd: dir,
    packageDir: pkg,
    runWrangler: (args: string[], o: Parameters<typeof real.runWrangler>[1]) => {
      const config = args[args.indexOf('-c') + 1] ?? ''
      if (config.endsWith('bundle.jsonc')) built.push(config)
      return real.runWrangler(args, o)
    },
  }
  return { dir, deps, built }
}

/** Runs prepareWorker for `env` and answers the refusal, or null when it did not refuse. */
function refusal(f: ReturnType<typeof folder>, env?: string): string | null {
  try {
    ;(prepareWorker as (...a: unknown[]) => unknown)(f.deps, f.dir, env)
  } catch (e) {
    if (e instanceof InstanceRefusal) return e.message
    // Anything but a refusal (the composed build over the repo's package, which has no core) means no refusal came first.
    return null
  }
  return null
}

describe('CHN1072 group 1: refusals before the composed bundle', () => {
  const cases: Array<[string, Record<string, string>, RegExp, string?]> = [
    ['a file stem with a capital (Bad.ts)', { 'Bad.ts': source('bad') }, /connectors\/Bad\.ts: .*file name "Bad"/],
    [
      'a folder stem with a capital (Bad/index.ts)',
      { 'Bad/index.ts': source('bad') },
      /connectors\/Bad\/index\.ts: .*file name "Bad"/,
    ],
    [
      'a Workflow key that breaks the id rule',
      { 'acme.ts': source('acme', ', workflows: { Bad_Key: Flow }', FLOW) },
      /connectors\/acme\.ts: .*Workflow key "Bad_Key"/,
    ],
    [
      'a Workflow name over 64 characters for the env',
      { 'acme.ts': source('acme', `, workflows: { ${'k'.repeat(31)}: Flow }`, FLOW) },
      /connectors\/acme\.ts: .*vb-acme-k{31}-averyverylongenvnameaverylongenv .*64/,
      'averyverylongenvnameaverylongenv',
    ],
    [
      'every_minutes 0',
      { 'acme.ts': source('acme', ', tick: { every_minutes: 0, run: async () => undefined }') },
      /connectors\/acme\.ts: .*every_minutes/,
    ],
    [
      'every_minutes 1.5',
      { 'acme.ts': source('acme', ', tick: { every_minutes: 1.5, run: async () => undefined }') },
      /connectors\/acme\.ts: .*every_minutes/,
    ],
    [
      'every_minutes 1441',
      { 'acme.ts': source('acme', ', tick: { every_minutes: 1441, run: async () => undefined }') },
      /connectors\/acme\.ts: .*every_minutes/,
    ],
    [
      'every_minutes a string',
      { 'acme.ts': source('acme', ", tick: { every_minutes: '5', run: async () => undefined }") },
      /connectors\/acme\.ts: .*every_minutes/,
    ],
    [
      'a tick run that is not a function',
      { 'acme.ts': source('acme', ', tick: { every_minutes: 5, run: 7 }') },
      /connectors\/acme\.ts: .*run/,
    ],
    [
      'an anonymous class under a hyphenated key (its name is not an identifier)',
      { 'acme.ts': source('acme', ", workflows: { 'sync-all': class {} }") },
      /connectors\/acme\.ts: .*Workflow class name "sync-all".*identifier/,
    ],
    [
      'an anonymous class under the key default',
      { 'acme.ts': source('acme', ', workflows: { default: class {} }') },
      /connectors\/acme\.ts: .*Workflow class name "default".*identifier/,
    ],
    [
      'a class named like an entry name (connector0)',
      { 'acme.ts': source('acme', ', workflows: { sync: connector0 }', 'class connector0 { async run() {} }') },
      /connectors\/acme\.ts: .*Workflow class name "connector0".*entry/,
    ],
    [
      'a class named connectorWorkflow',
      {
        'acme.ts': source(
          'acme',
          ', workflows: { sync: connectorWorkflow }',
          'class connectorWorkflow { async run() {} }',
        ),
      },
      /connectors\/acme\.ts: .*Workflow class name "connectorWorkflow".*entry/,
    ],
    [
      'one class under two keys',
      { 'acme.ts': source('acme', ', workflows: { a: Flow, b: Flow }', FLOW) },
      /connectors\/acme\.ts: .*Flow.*both "a" and "b"/,
    ],
  ]
  it.each(cases)(
    '%s is refused naming the file, before any composed bundle',
    (_name, files, expected, env) => {
      const f = folder(files)
      const message = refusal(f, env ?? 'smoked1')
      expect(message, 'a refusal').not.toBeNull()
      expect(message).toMatch(expected)
      expect(message, '#1073: the reader’s own words, not wrangler’s').not.toMatch(/read-Bad/)
      expect(f.built, 'the composed bundle was never configured').toEqual([])
    },
    60_000,
  )

  it('a good fixture with a Workflow and a tick passes and records the Workflow’s key with its class name and the tick', () => {
    const f = folder({
      'acme.ts': source(
        'acme',
        ', workflows: { sync: Flow, other: Flow2 }, tick: { every_minutes: 15, run: async () => undefined }',
        `${FLOW}\nclass Flow2 { async run() {} }`,
      ),
    })
    const read = readConnectors(f.deps, f.dir)
    expect(read.problems).toEqual([])
    expect(read.connectors).toHaveLength(1)
    expect(read.connectors[0]).toMatchObject({
      id: 'acme',
      workflows: [
        { key: 'sync', className: 'Flow' },
        { key: 'other', className: 'Flow2' },
      ],
      tick: { every_minutes: 15 },
    })
    expect(V).toBeTruthy()
  }, 60_000)
})
