// The automation steps of `release:check` ([[DX991]] D13, [[DX997]] group 6): the `@vibase/automation` tarball is extracted, scanned and laid out, installed with the SDK tarball (and nothing else:
// neither package is on npm at the release version) into its own empty directory outside the repo, loaded in Node with Cloudflare's two runtime modules stubbed by a loader hook (never workerd),
// and a consumer typechecked against it with `@cloudflare/workers-types`.
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { sh } from './check-lib.js'
import { ReleaseRefusal } from './errors.js'
import { assertNoForbidden } from './forbidden.js'
import { assertAutomationLayout } from './layout.js'

const AUTOMATION_PKG = fileURLToPath(new URL('../../automation/', import.meta.url))

/** The installed set must be exactly `@vibase/sdk` and `@vibase/automation` (dot entries, npm's own, are ignored); empty means nothing else was pulled in. */
export function automationInstalledProblems(modulesDir: string): string[] {
  const out: string[] = []
  const top = existsSync(modulesDir) ? readdirSync(modulesDir).filter((n) => !n.startsWith('.')) : []
  for (const n of top) {
    if (n !== '@vibase')
      out.push(`the install holds the package ${n}, expected only @vibase/sdk and @vibase/automation`)
    else
      for (const s of readdirSync(join(modulesDir, n)))
        if (s !== 'sdk' && s !== 'automation')
          out.push(`the install holds the package @vibase/${s}, expected only @vibase/sdk and @vibase/automation`)
  }
  for (const want of ['sdk', 'automation'])
    if (!existsSync(join(modulesDir, '@vibase', want))) out.push(`the install does not hold @vibase/${want}`)
  return out
}

/** The installed `@vibase/automation` must depend on the SDK version that was installed beside it: a mismatch is named by both versions. */
export function automationDependencyProblems(installedAutomation: string, installedSdk: string): string[] {
  const wanted = (
    JSON.parse(readFileSync(join(installedAutomation, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>
    }
  ).dependencies?.['@vibase/sdk']
  const have = (JSON.parse(readFileSync(join(installedSdk, 'package.json'), 'utf8')) as { version?: string }).version
  return wanted === have
    ? []
    : [`@vibase/automation depends on @vibase/sdk ${JSON.stringify(wanted)}, but the SDK tarball is ${have}`]
}

/** The Node loader hook: Cloudflare's two runtime modules are served from stubs, everything else resolves as usual. */
const HOOKS = `const STUBS = {
  'cloudflare:workers': 'data:text/javascript,export class WorkflowEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env } }',
  'cloudflare:workflows': 'data:text/javascript,export class NonRetryableError extends Error {}',
}
export async function resolve(specifier, context, next) {
  if (specifier in STUBS) return { url: STUBS[specifier], shortCircuit: true }
  return next(specifier, context)
}
`
const REGISTER = `import { register } from 'node:module'
register('./hooks.mjs', import.meta.url)
`
const RUNTIME_CONSUMER = `import * as pkg from '@vibase/automation'
import { Automation, defineAutomation } from '@vibase/automation'
import { WorkflowEntrypoint } from 'cloudflare:workers'
const automation = defineAutomation({ on: ['contact.created'], scopes: ['events:read', 'contacts:read'] })
const out = {
  kind: automation.kind,
  version: automation.version,
  on: automation.on,
  scopes: automation.scopes,
  client: typeof automation.client,
  router: typeof pkg.createRouter,
  register: typeof pkg.register,
  base: Object.getPrototypeOf(Automation.prototype) === WorkflowEntrypoint.prototype,
}
console.log(JSON.stringify(out))
`
const TYPES_CONSUMER = `import { Automation, defineAutomation, type AutomationEvent, type WorkflowStep } from '@vibase/automation'

const automation = defineAutomation({ on: ['contact.created'], scopes: ['events:read', 'contacts:read'] })
export default automation

export class CheckAutomation extends Automation<typeof automation> {
  async run(event: AutomationEvent<typeof automation>, step: WorkflowStep) {
    const id = await step.do('read-id', async () => event.payload.resource_id)
    const found = await automation.client(this.env).contacts.get({ id })
    return found.id
  }
}
// @ts-expect-error an event type that does not exist
defineAutomation({ on: ['nope.created'], scopes: ['events:read'] })
// @ts-expect-error scopes is a list of strings
defineAutomation({ on: ['contact.created'], scopes: [1] })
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

/** The `@cloudflare/workers-types` the package itself is developed against: the pinned copy in its own `node_modules`, installed as a copy so the check needs no registry read. */
export function workersTypesDir(): string {
  const dir = join(AUTOMATION_PKG, 'node_modules', '@cloudflare', 'workers-types')
  if (!existsSync(join(dir, 'package.json')))
    throw new ReleaseRefusal(`${dir} is missing: run pnpm install (packages/automation pins @cloudflare/workers-types)`)
  return realpathSync(dir)
}

function typecheckConsumer(dir: string) {
  const ts = createRequire(join(AUTOMATION_PKG, 'package.json'))('typescript') as PackageTypeScript
  const expected = realpathSync(join(dir, 'node_modules', '@vibase', 'automation', 'dist', 'index.d.ts'))
  const shown = (f: string) => f.replace(realpathSync(dir), '<consumer>').replace(dir, '<consumer>')
  const modes = MODES.map((m) => {
    const program = ts.createProgram({
      rootNames: [join(dir, 'consumer.mts')],
      options: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind[m.module],
        moduleResolution: ts.ModuleResolutionKind[m.resolution],
        lib: ['lib.es2022.d.ts'],
        types: ['@cloudflare/workers-types'],
        typeRoots: [join(dir, 'node_modules')],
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

export function checkAutomationTarball(o: {
  tarball: string
  sdkTarball: string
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
  const extract = mkdir('extract-automation')
  sh('tar', ['-xzf', o.tarball, '-C', extract], root)
  const pkgDir = join(extract, 'package')
  assertNoForbidden(pkgDir, { databaseIds: o.databaseIds })
  assertAutomationLayout(pkgDir, version)
  log(
    `automation tarball ok: @vibase/automation ${version}, ${readdirSync(pkgDir).length} top-level entries, one dependency (@vibase/sdk ${version}), imports only cloudflare:workers, cloudflare:workflows and @vibase/sdk`,
  )

  // 2. installed with the SDK tarball, and nothing else, in its own empty directory outside the repo.
  const dir = mkdir('install-automation')
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'vibase-check-automation', private: true }))
  sh('npm', ['install', '--prefer-offline', '--no-audit', '--no-fund', '--no-progress', o.sdkTarball, o.tarball], dir)
  const modules = join(dir, 'node_modules')
  const problems = [
    ...automationInstalledProblems(modules),
    ...automationDependencyProblems(join(modules, '@vibase', 'automation'), join(modules, '@vibase', 'sdk')),
  ]
  if (problems.length > 0) throw new ReleaseRefusal(`the automation install is not as expected: ${problems.join('; ')}`)
  const installed = join(modules, '@vibase', 'automation')
  assertNoForbidden(installed, { databaseIds: o.databaseIds })
  assertAutomationLayout(installed, version)
  log('automation installed with the SDK tarball (node_modules: @vibase/sdk and @vibase/automation only)')

  // 3. runtime: loaded in Node with the two `cloudflare:*` modules stubbed by a loader hook; `defineAutomation` returns the marker.
  writeFileSync(join(dir, 'hooks.mjs'), HOOKS)
  writeFileSync(join(dir, 'register.mjs'), REGISTER)
  writeFileSync(join(dir, 'consumer.mjs'), RUNTIME_CONSUMER)
  let ran: {
    kind: string
    version: number
    on: string[]
    scopes: string[]
    client: string
    router: string
    register: string
    base: boolean
  }
  try {
    ran = JSON.parse(sh('node', ['--import', './register.mjs', 'consumer.mjs'], dir).trim().split('\n').at(-1)!)
  } catch (e) {
    const stderr = String((e as { stderr?: unknown }).stderr ?? '')
    const cause =
      stderr.split('\n').find((l) => /Error/.test(l)) ?? (e instanceof Error ? e.message.split('\n')[0] : String(e))
    throw new ReleaseRefusal(`the installed @vibase/automation did not load and run from a consumer: ${cause}`)
  }
  if (
    ran.kind !== 'vibase.automation' ||
    ran.version !== 1 ||
    ran.on.join() !== 'contact.created' ||
    ran.scopes.join() !== 'events:read,contacts:read' ||
    ran.client !== 'function' ||
    !ran.base
  )
    throw new ReleaseRefusal(
      `the installed defineAutomation did not return the declaration marker: ${JSON.stringify(ran)}`,
    )
  if (ran.router !== 'function' || ran.register !== 'function')
    throw new ReleaseRefusal(
      `the installed @vibase/automation did not export createRouter and register (the shared automations Worker's entry imports both): ${JSON.stringify(ran)}`,
    )
  log(
    'automation runtime: defineAutomation returns kind vibase.automation, version 1, the on and scopes it was given and a client; createRouter and register are exported; Automation extends WorkflowEntrypoint',
  )

  // 4. types: `@cloudflare/workers-types` is the author's own dependency, so it is installed now (not part of the alone check above), then a consumer typechecked in two modes.
  sh(
    'npm',
    ['install', '--no-save', '--install-links', '--no-audit', '--no-fund', '--no-progress', workersTypesDir()],
    dir,
  )
  writeFileSync(join(dir, 'consumer.mts'), TYPES_CONSUMER)
  const { version: tsVersion, modes } = typecheckConsumer(dir)
  const failed = modes.filter((m) => m.problems.length > 0)
  if (failed.length > 0)
    throw new ReleaseRefusal(
      `the automation declarations do not typecheck for a consumer (TypeScript ${tsVersion}): ${failed.map((m) => `${m.name}: ${m.problems.slice(0, 5).join(' | ')}`).join('; ')}`,
    )
  for (const m of modes)
    if (!m.read)
      throw new ReleaseRefusal(
        `under ${m.name} TypeScript did not read the installed node_modules/@vibase/automation/dist/index.d.ts`,
      )
  log(
    `automation types: TypeScript ${tsVersion}, ${modes.map((m) => `${m.name} ok (read ${m.read!.replace(realpathSync(dir), '<consumer>').replace(dir, '<consumer>')})`).join(', ')}`,
  )
}
