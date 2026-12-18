// The connector steps of `release:check` ([[CHN1066]] D4, as [[DX991]] D13 for the automation package): the `@vibase/connector` tarball is extracted, scanned and laid out, installed ALONE
// (it has no dependency) into its own empty directory outside the repo, loaded in Node, its exports used from a consumer, and the consumer typechecked against it.
import { existsSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { sh } from './check-lib.js'
import { ReleaseRefusal } from './errors.js'
import { assertNoForbidden } from './forbidden.js'
import { assertConnectorLayout } from './layout.js'

const CONNECTOR_PKG = fileURLToPath(new URL('../../connector/', import.meta.url))

/** The installed set must be exactly `@vibase/connector` (dot entries, npm's own, are ignored); empty means nothing else was pulled in. */
export function connectorInstalledProblems(modulesDir: string): string[] {
  const out: string[] = []
  const top = existsSync(modulesDir) ? readdirSync(modulesDir).filter((n) => !n.startsWith('.')) : []
  for (const n of top) {
    if (n !== '@vibase') out.push(`the install holds the package ${n}, expected only @vibase/connector`)
    else
      for (const s of readdirSync(join(modulesDir, n)))
        if (s !== 'connector') out.push(`the install holds the package @vibase/${s}, expected only @vibase/connector`)
  }
  if (!existsSync(join(modulesDir, '@vibase', 'connector'))) out.push('the install does not hold @vibase/connector')
  return out
}

const RUNTIME_CONSUMER = `import * as kit from '@vibase/connector'
const provider = kit.defineProvider({ id: 'acme' })
const connector = kit.defineConnector({ id: 'acme-mail', provider, channels: ['email'], capabilities: ['capture'], receives: { where: { platform: ['x'] } }, connect: async () => undefined, handle: async () => undefined })
const out = {
  kind: connector.kind,
  version: connector.version,
  provider: connector.provider === provider,
  providerKind: provider.kind,
  frozen: Object.isFrozen(connector) && Object.isFrozen(provider),
  match: kit.matchesClaim(connector.receives, { platform: 'x' }),
  noMatch: kit.matchesClaim(connector.receives, { platform: 'y' }),
  intersect: kit.claimsIntersect({}, { where: { platform: ['x'] } }),
  disjoint: kit.claimsIntersect({ where: { platform: ['a'] } }, { where: { platform: ['b'] } }),
  capabilities: kit.CAPABILITIES.join(),
  channels: kit.CONNECTOR_CHANNELS.join(),
}
console.log(JSON.stringify(out))
`
const TYPES_CONSUMER = `import { defineConnector, defineProvider, type ConnectorHost } from '@vibase/connector'

const provider = defineProvider({ id: 'acme' })
export default defineConnector({
  id: 'acme-mail',
  provider,
  channels: ['email'],
  capabilities: ['capture'],
  connect: ({ address, capabilities }) => ({ account_id: address, capabilities }),
  handle: async (event, host: ConnectorHost) => {
    await host.capture('c', [
      {
        provider_message_id: String(event.type),
        provider_thread_id: 't',
        external_id: 'e',
        in_reply_to: null,
        thread_hints: [],
        occurred_at: '2026-12-01T10:00:00.000Z',
        subject: null,
        participants: [{ kind: 'email', value: 'a@b.test', role: 'from' }],
        sent_by_connection: false,
        text: 'hi',
        attachments: [],
        original: { bytes: new Uint8Array(), ext: 'eml', content_type: 'message/rfc822' },
      },
    ])
  },
})
defineConnector({
  id: 'x',
  provider,
  // @ts-expect-error not a channel
  channels: ['form'],
  capabilities: ['capture'],
  connect: ({ address, capabilities }) => ({ account_id: address, capabilities }),
})
defineConnector({
  id: 'x',
  provider,
  channels: ['email'],
  // @ts-expect-error at least one capability
  capabilities: [],
  connect: ({ address, capabilities }) => ({ account_id: address, capabilities }),
})
`

interface PackageTypeScript {
  version: string
  ScriptTarget: { ES2022: number }
  ModuleKind: Record<string, number>
  ModuleResolutionKind: Record<string, number>
  createProgram(o: { rootNames: string[]; options: Record<string, unknown> }): {
    getSourceFiles(): readonly { fileName: string }[]
  }
  getPreEmitDiagnostics(program: unknown): readonly unknown[]
  flattenDiagnosticMessageText(m: unknown, nl: string): string
}

const MODES = [
  { name: 'NodeNext/NodeNext', module: 'NodeNext', resolution: 'NodeNext' },
  { name: 'ESNext/Bundler', module: 'ESNext', resolution: 'Bundler' },
] as const

function typecheckConsumer(dir: string) {
  const ts = createRequire(join(CONNECTOR_PKG, 'package.json'))('typescript') as PackageTypeScript
  const expected = realpathSync(join(dir, 'node_modules', '@vibase', 'connector', 'dist', 'index.d.ts'))
  const shown = (f: string) => f.replace(realpathSync(dir), '<consumer>').replace(dir, '<consumer>')
  const modes = MODES.map((m) => {
    const program = ts.createProgram({
      rootNames: [join(dir, 'consumer.mts')],
      options: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind[m.module],
        moduleResolution: ts.ModuleResolutionKind[m.resolution],
        lib: ['lib.es2022.d.ts', 'lib.dom.d.ts'],
        types: [],
        strict: true,
        skipLibCheck: true,
        noEmit: true,
      },
    })
    const problems = ts.getPreEmitDiagnostics(program).map((d) => {
      const x = d as { code: number; messageText: unknown; file?: { fileName: string } }
      return `TS${x.code}: ${ts.flattenDiagnosticMessageText(x.messageText, ' ')}${x.file ? ` (${shown(x.file.fileName)})` : ''}`
    })
    const read = program.getSourceFiles().find((f) => {
      try {
        return realpathSync(f.fileName) === expected
      } catch {
        return false
      }
    })
    return { name: m.name, problems, read: read?.fileName }
  })
  return { version: ts.version, modes }
}

export function checkConnectorTarball(o: {
  tarball: string
  root: string
  version: string
  databaseIds: string[]
  log: (line: string) => void
}): void {
  const { root, version, log } = o
  const mkdir = (name: string) => {
    const d = join(root, name)
    mkdirSync(d)
    return d
  }
  // 1. extract, refuse forbidden content, the exact file list, fields and imports.
  const extract = mkdir('extract-connector')
  sh('tar', ['-xzf', o.tarball, '-C', extract], root)
  const pkgDir = join(extract, 'package')
  assertNoForbidden(pkgDir, { databaseIds: o.databaseIds })
  assertConnectorLayout(pkgDir, version)
  log(
    `connector tarball ok: @vibase/connector ${version}, ${readdirSync(pkgDir).length} top-level entries, no dependency, imports only its own files`,
  )

  // 2. installed alone, in its own empty directory outside the repo.
  const dir = mkdir('install-connector')
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'vibase-check-connector', private: true }))
  sh('npm', ['install', '--prefer-offline', '--no-audit', '--no-fund', '--no-progress', o.tarball], dir)
  const modules = join(dir, 'node_modules')
  const problems = connectorInstalledProblems(modules)
  if (problems.length > 0) throw new ReleaseRefusal(`the connector install is not as expected: ${problems.join('; ')}`)
  const installed = join(modules, '@vibase', 'connector')
  assertNoForbidden(installed, { databaseIds: o.databaseIds })
  assertConnectorLayout(installed, version)
  log('connector installed alone (node_modules: @vibase/connector only)')

  // 3. runtime: loaded in Node from a consumer; the declarations and the claim functions work.
  writeFileSync(join(dir, 'consumer.mjs'), RUNTIME_CONSUMER)
  let ran: Record<string, unknown>
  try {
    ran = JSON.parse(sh('node', ['consumer.mjs'], dir).trim().split('\n').at(-1)!)
  } catch (e) {
    const stderr = String((e as { stderr?: unknown }).stderr ?? '')
    const cause =
      stderr.split('\n').find((l) => /Error/.test(l)) ?? (e instanceof Error ? e.message.split('\n')[0] : String(e))
    throw new ReleaseRefusal(`the installed @vibase/connector did not load and run from a consumer: ${cause}`)
  }
  if (
    ran.kind !== 'vibase.connector' ||
    ran.version !== 1 ||
    ran.providerKind !== 'vibase.provider' ||
    ran.provider !== true ||
    ran.frozen !== true ||
    ran.match !== true ||
    ran.noMatch !== false ||
    ran.intersect !== true ||
    ran.disjoint !== false ||
    ran.capabilities !== 'capture,send,bulk_send,delivery_events' ||
    ran.channels !== 'email'
  )
    throw new ReleaseRefusal(
      `the installed @vibase/connector did not behave as the contract says: ${JSON.stringify(ran)}`,
    )
  log(
    'connector runtime: defineConnector returns a frozen kind vibase.connector, version 1 carrying its provider; matchesClaim and claimsIntersect answer the D8 cases',
  )

  // 4. types: a consumer typechecked in two modes.
  writeFileSync(join(dir, 'consumer.mts'), TYPES_CONSUMER)
  const { version: tsVersion, modes } = typecheckConsumer(dir)
  const failed = modes.filter((m) => m.problems.length > 0)
  if (failed.length > 0)
    throw new ReleaseRefusal(
      `the connector declarations do not typecheck for a consumer (TypeScript ${tsVersion}): ${failed.map((m) => `${m.name}: ${m.problems.slice(0, 5).join(' | ')}`).join('; ')}`,
    )
  for (const m of modes)
    if (!m.read)
      throw new ReleaseRefusal(
        `under ${m.name} TypeScript did not read the installed node_modules/@vibase/connector/dist/index.d.ts`,
      )
  log(
    `connector types: TypeScript ${tsVersion}, ${modes.map((m) => `${m.name} ok (read ${m.read!.replace(realpathSync(dir), '<consumer>').replace(dir, '<consumer>')})`).join(', ')}`,
  )
}
