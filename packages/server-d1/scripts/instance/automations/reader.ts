// The declaration reader ([[DX991]] D9): bundle the automation file with the folder's pinned wrangler (`cloudflare:*` stays external, as in the
// deploy), import the bundle in a child Node process where `cloudflare:*` are stubs, and read the default export and the one class that
// reaches `WorkflowEntrypoint`. Top-level code runs; no step does. Every refusal is a preflight refusal (exit 2, nothing changed).
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { InstanceRefusal, type InstanceDeps } from '../types.js'
import { baseCompatibilityDate, cacheDir, requireHelper, serverVersion } from './cache.js'
import type { AutomationDeclaration, AutomationFiles, Conditions } from './ports.js'
import { HOOKS, REGISTER, RUN } from './reader-child.js'

/** What the reader found in one file, besides the declaration: the class the Workflow runs ([[DX991]] D9). */
export interface ReadFile extends AutomationDeclaration {
  className: string
}

const CHILD_TIMEOUT_MS = 30_000

/** D4: the `*.ts` files directly in `automations/` (not `*.d.ts`, not `*.test.ts`); subfolders hold shared code. */
export function automationNames(folderDir: string): string[] {
  const dir = join(folderDir, 'automations')
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.d.ts') && !f.endsWith('.test.ts'))
    .filter((f) => statSync(join(dir, f)).isFile())
    .map((f) => f.slice(0, -3))
    .sort()
}

const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === 'string')

/** [[DX1035]] D9: the wire form `defineAutomation` writes (field to a list of condition strings); a hand-written default export may hold anything. */
const isConditions = (v: unknown): v is Conditions =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && Object.values(v).every(isStrings)

/** The whole environment of the child, and of the bundling: no credential and no `VIBASE_*` value of the person's. */
export const readerEnv = (deps: InstanceDeps): Record<string, string> => ({
  CI: '1',
  WRANGLER_SEND_METRICS: 'false',
  NODE_NO_WARNINGS: '1',
  ...(deps.env.PATH ? { PATH: deps.env.PATH } : {}),
  ...(deps.env.HOME ? { HOME: deps.env.HOME } : {}),
})

function bundle(deps: InstanceDeps, folderDir: string, name: string, file: string): string {
  const root = join(cacheDir(folderDir, name), 'read')
  rmSync(root, { recursive: true, force: true })
  mkdirSync(root, { recursive: true })
  writeFileSync(
    join(root, 'wrangler.jsonc'),
    `${JSON.stringify({ name: `read-${name}`, main: file, compatibility_date: baseCompatibilityDate(deps.packageDir) }, null, 2)}\n`,
  )
  const out = join(root, 'out')
  const r = deps.runWrangler(['deploy', '--dry-run', '--outdir', out, '-c', join(root, 'wrangler.jsonc')], {
    cwd: root,
    env: readerEnv(deps),
  })
  if (r.status !== 0)
    throw new InstanceRefusal(
      `automations/${name}.ts: it does not bundle: ${(r.stderr.trim() || r.stdout.trim()).slice(-600)}`,
    )
  const js = readdirSync(out).filter((f) => f.endsWith('.js'))
  const built = js.find((f) => f === `${name}.js`) ?? js[0]
  if (!built) throw new InstanceRefusal(`automations/${name}.ts: the bundler produced no output`)
  return join(out, built)
}

interface ChildResult {
  ok: boolean
  message?: string
  hasDefault?: boolean
  kind?: unknown
  version?: unknown
  on?: unknown
  scopes?: unknown
  where?: unknown
  becomes?: unknown
  classes?: string[]
}

function runChild(deps: InstanceDeps, folderDir: string, name: string, bundlePath: string): ChildResult {
  const root = join(cacheDir(folderDir, name), 'read')
  writeFileSync(join(root, 'hooks.mjs'), HOOKS)
  writeFileSync(join(root, 'register.mjs'), REGISTER)
  writeFileSync(join(root, 'run.mjs'), RUN)
  const resultPath = join(root, 'result.json')
  const r = spawnSync(
    process.execPath,
    ['--import', join(root, 'register.mjs'), join(root, 'run.mjs'), bundlePath, resultPath],
    { cwd: folderDir, env: readerEnv(deps), encoding: 'utf8', timeout: CHILD_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 },
  )
  if (!existsSync(resultPath)) {
    const why = r.error ? r.error.message : (r.stderr || '').trim().split('\n').slice(-3).join(' ')
    throw new InstanceRefusal(`automations/${name}.ts: loading it in Node failed${why ? `: ${why}` : ''}`)
  }
  return JSON.parse(readFileSync(resultPath, 'utf8')) as ChildResult
}

/** The refusal for a failed import: an unknown Cloudflare name or module is named; any other throw is the author's top-level code. */
function loadFailure(name: string, message: string): InstanceRefusal {
  const where = `automations/${name}.ts`
  const missing = /does not provide an export named '([^']+)'/.exec(message)
  if (missing)
    return new InstanceRefusal(
      `${where}: it imports ${missing[1]} from a cloudflare module, which this vibase-server does not know (it provides WorkflowEntrypoint, WorkerEntrypoint, DurableObject, RpcTarget and env from cloudflare:workers, NonRetryableError from cloudflare:workflows)`,
    )
  const unknown = /unknown cloudflare module (\S+)/.exec(message)
  if (unknown)
    return new InstanceRefusal(
      `${where}: it imports ${unknown[1]}, a cloudflare module this vibase-server does not know (it provides cloudflare:workers and cloudflare:workflows)`,
    )
  return new InstanceRefusal(
    `${where}: it throws when it is loaded: ${message} (the file's top-level code runs in Node when it is read: no I/O at module load)`,
  )
}

/** Reads one automation file. */
export function readFile(deps: InstanceDeps, folderDir: string, name: string): ReadFile {
  const where = `automations/${name}.ts`
  const bundlePath = bundle(deps, folderDir, name, join(folderDir, 'automations', `${name}.ts`))
  const r = runChild(deps, folderDir, name, bundlePath)
  if (!r.ok) throw loadFailure(name, r.message ?? 'failed')
  if (!r.hasDefault)
    throw new InstanceRefusal(
      `${where}: it has no default export: export defineAutomation({ on, scopes }) as the default`,
    )
  if (r.kind !== 'vibase.automation')
    throw new InstanceRefusal(
      `${where}: its default export is not a defineAutomation declaration (no kind 'vibase.automation')`,
    )
  if (r.version !== 1)
    throw new InstanceRefusal(
      `${where}: its declaration is version ${JSON.stringify(r.version)}, which this vibase-server does not read: install @vibase/automation@${serverVersion(deps.packageDir)}`,
    )
  if (!isStrings(r.on) || !isStrings(r.scopes))
    throw new InstanceRefusal(`${where}: its declaration's on and scopes must be lists of strings`)
  for (const key of ['where', 'becomes'] as const)
    if (r[key] !== undefined && !isConditions(r[key]))
      throw new InstanceRefusal(
        `${where}: its declaration's ${key} must be an object of string lists (a field to its condition strings): write it with defineAutomation`,
      )
  const classes = r.classes ?? []
  if (classes.length === 0)
    throw new InstanceRefusal(
      `${where}: it exports no class that extends Automation (or WorkflowEntrypoint): export the class that holds the steps`,
    )
  if (classes.length > 1)
    throw new InstanceRefusal(
      `${where}: it exports several classes that extend WorkflowEntrypoint (${classes.join(', ')}): export one`,
    )
  return {
    name,
    on: r.on,
    scopes: r.scopes,
    ...(r.where !== undefined ? { where: r.where as Conditions } : {}),
    ...(r.becomes !== undefined ? { becomes: r.becomes as Conditions } : {}),
    className: classes[0]!,
  }
}

/** The port ([[DX995]] 995.2): only the named files are read (all, with no name); the other files are listed by name. */
export function makeReader(deps: InstanceDeps) {
  const read = new Map<string, ReadFile>()
  return {
    read,
    async declarations(folderDir: string, names: string[]): Promise<AutomationFiles> {
      const files = automationNames(folderDir)
      const wanted = names.length === 0 ? files : files.filter((f) => names.includes(f))
      if (wanted.length > 0) requireHelper(folderDir)
      const declarations: AutomationDeclaration[] = []
      for (const name of wanted) {
        const file = readFile(deps, folderDir, name)
        read.set(name, file)
        declarations.push({
          name: file.name,
          on: file.on,
          scopes: file.scopes,
          ...(file.where ? { where: file.where } : {}),
          ...(file.becomes ? { becomes: file.becomes } : {}),
        })
      }
      return { declarations, files }
    },
  }
}
