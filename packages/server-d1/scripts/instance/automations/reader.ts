// The declaration reader ([[DX991]] D9): bundle the automation file with the folder's pinned wrangler (`cloudflare:*` stays external, as in the
// deploy), import the bundle in a child Node process where `cloudflare:*` are stubs, and read the default export and the one class that
// reaches `WorkflowEntrypoint`. Top-level code runs; no step does. Every refusal is a preflight refusal (exit 2, nothing changed).
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { InstanceRefusal, type InstanceDeps } from '../types.js'
import { baseCompatibilityDate, cacheDir, requireHelper, serverVersion } from './cache.js'
import type { AutomationDeclaration, AutomationFiles, Conditions } from './ports.js'
import { HOOKS, REGISTER, RUN } from './reader-child.js'

/** What the reader found in one file, besides the declaration: the class the Workflow runs ([[DX991]] D9). */
export interface ReadFile extends AutomationDeclaration {
  className: string
  /** [[DX1059]] D8: the automation's own digest: a hash of its own bundle and its class name, cut to 16 hex characters. */
  digest: string
}

const CHILD_TIMEOUT_MS = 30_000

/** An automation of the folder: its name, and its entry (the file that holds the declaration and the class) relative to the folder. */
export interface AutomationEntry {
  name: string
  entry: string
}

const isSourceFile = (f: string) => f.endsWith('.ts') && !f.endsWith('.d.ts') && !f.endsWith('.test.ts')

/**
 * [[DX1059]] D1, D2: the automations of the folder. `automations/<name>.ts` and `automations/<name>/index.ts` are automations; a `_` folder is shared code whatever it holds; hidden entries,
 * `*.d.ts` and `*.test.ts` are skipped. A folder with neither `index.ts` nor a leading `_`, `<name>.ts` beside `<name>/`, and a `_x.ts` directly in `automations/` are refusals, found here, before any file is bundled.
 * [[CHN1066]] D5: the same rule reads `connectors/` (`noun` is how its refusals call one entry).
 */
export function folderEntries(folderDir: string, dirName: string, noun: string): AutomationEntry[] {
  const dir = join(folderDir, dirName)
  if (!existsSync(dir)) return []
  const found = new Map<string, AutomationEntry>()
  const folders = new Set<string>()
  for (const f of readdirSync(dir)
    .filter((f) => !f.startsWith('.'))
    .sort()) {
    const full = join(dir, f)
    if (statSync(full).isDirectory()) {
      if (f.startsWith('_')) continue
      if (!existsSync(join(full, 'index.ts')))
        throw new InstanceRefusal(
          `${dirName}/${f}/ is a folder with no index.ts and no leading _: add ${dirName}/${f}/index.ts to make it ${/^[aeiou]/.test(noun) ? 'an' : 'a'} ${noun}, or rename it _${f} to make it shared code`,
        )
      folders.add(f)
      found.set(f, { name: f, entry: `${dirName}/${f}/index.ts` })
    } else if (isSourceFile(f)) {
      const name = f.slice(0, -3)
      if (name.startsWith('_'))
        throw new InstanceRefusal(
          `${dirName}/${f}: shared code lives in a _ folder, not in a file directly in ${dirName}/: move it to ${dirName}/_shared/${f.slice(1)} (a file here is ${/^[aeiou]/.test(noun) ? 'an' : 'a'} ${noun}, and a name does not start with _)`,
        )
      found.set(name, { name, entry: `${dirName}/${f}` })
    }
  }
  // `<name>.ts` and `<name>/` can be met in either order, so the collision is checked once both are known.
  for (const f of folders)
    if (existsSync(join(dir, `${f}.ts`)))
      throw new InstanceRefusal(`${dirName}/${f}.ts and ${dirName}/${f}/index.ts are both the ${noun} ${f}: keep one`)
  return [...found.values()].sort((a, b) => (a.name < b.name ? -1 : 1))
}

export const automationEntries = (folderDir: string): AutomationEntry[] =>
  folderEntries(folderDir, 'automations', 'automation')

/** D4 of [[DX992]], as amended: the names of the folder's automations. */
export const automationNames = (folderDir: string): string[] => automationEntries(folderDir).map((e) => e.name)

/** D1, D3: the real entry of an automation, relative to the folder, for every message and for the build; a name with no file (a removed one) shows the one-file form. */
export function entryPath(folderDir: string, name: string): string {
  const file = `automations/${name}.ts`
  if (existsSync(join(folderDir, file))) return file
  const index = `automations/${name}/index.ts`
  return existsSync(join(folderDir, index)) ? index : file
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

/**
 * [[DX1059]] D4, D5: what the automation's own bundle pulled in, from esbuild's metafile, must not hold another automation's file (a file under a name
 * `automationNames` returns, other than its own); everything else is allowed. A violation names the importing entry and the imported path.
 */
function assertNoCrossImports(folderDir: string, root: string, name: string, entry: string, metafile: string): void {
  const automationsOf = new Set(automationNames(folderDir))
  const inputs = Object.keys((JSON.parse(readFileSync(metafile, 'utf8')) as { inputs: Record<string, unknown> }).inputs)
  const automations = join(folderDir, 'automations')
  for (const input of inputs) {
    const abs = resolve(root, input)
    const inside = relative(automations, abs)
    if (inside.startsWith('..') || isAbsolute(inside)) continue
    const [top = ''] = inside.split(sep)
    const owner = top.endsWith('.ts') ? top.slice(0, -3) : top
    // Only a file of another automation of the layout counts; a loose data file, a `_` folder or a hidden entry is nobody's.
    if (owner === name || !automationsOf.has(owner)) continue
    throw new InstanceRefusal(
      `${entry} imports automations/${inside.split(sep).join('/')}, which is automation ${owner}'s: an automation may not import another; move shared code into a _ folder (automations/_shared/)`,
    )
  }
}

/** What differs between reading an automation and reading a connector ([[CHN1066]] D5): the build folder, and whether imports across entries are refused. */
export interface BundleKind {
  root: string
  crossImports: boolean
}

export function bundle(
  deps: InstanceDeps,
  folderDir: string,
  name: string,
  entry: string,
  kind: BundleKind = { root: join(cacheDir(folderDir, name), 'read'), crossImports: true },
): string {
  const file = join(folderDir, entry)
  const root = kind.root
  rmSync(root, { recursive: true, force: true })
  mkdirSync(root, { recursive: true })
  writeFileSync(
    join(root, 'wrangler.jsonc'),
    `${JSON.stringify({ name: `read-${name}`, main: file, compatibility_date: baseCompatibilityDate(deps.packageDir) }, null, 2)}\n`,
  )
  const out = join(root, 'out')
  const metafile = join(root, 'meta.json')
  const r = deps.runWrangler(
    ['deploy', '--dry-run', '--outdir', out, '--metafile', metafile, '-c', join(root, 'wrangler.jsonc')],
    { cwd: root, env: readerEnv(deps) },
  )
  if (r.status !== 0)
    throw new InstanceRefusal(`${entry}: it does not bundle: ${(r.stderr.trim() || r.stdout.trim()).slice(-600)}`)
  // Fail closed: a bundle that exits 0 and wrote no metafile leaves the import rule unchecked, which is a refusal, not a pass.
  if (!existsSync(metafile))
    throw new InstanceRefusal(
      `${entry}: the bundler wrote no metafile, so imports across automations cannot be checked`,
    )
  if (kind.crossImports) assertNoCrossImports(folderDir, root, name, entry, metafile)
  const js = readdirSync(out).filter((f) => f.endsWith('.js'))
  const built = js.find((f) => f === `${name}.js`) ?? js[0]
  if (!built) throw new InstanceRefusal(`${entry}: the bundler produced no output`)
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

/** Imports the bundle in a child Node process where `cloudflare:*` are stubs and answers what `script` wrote to the result file ([[CHN1066]] D5: the connectors' reader runs its own `script`). */
export function runChild<R = ChildResult>(
  deps: InstanceDeps,
  folderDir: string,
  entry: string,
  bundlePath: string,
  root: string,
  script: string = RUN,
): R {
  writeFileSync(join(root, 'hooks.mjs'), HOOKS)
  writeFileSync(join(root, 'register.mjs'), REGISTER)
  writeFileSync(join(root, 'run.mjs'), script)
  const resultPath = join(root, 'result.json')
  const r = spawnSync(
    process.execPath,
    ['--import', join(root, 'register.mjs'), join(root, 'run.mjs'), bundlePath, resultPath],
    { cwd: folderDir, env: readerEnv(deps), encoding: 'utf8', timeout: CHILD_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 },
  )
  if (!existsSync(resultPath)) {
    const why = r.error ? r.error.message : (r.stderr || '').trim().split('\n').slice(-3).join(' ')
    throw new InstanceRefusal(`${entry}: loading it in Node failed${why ? `: ${why}` : ''}`)
  }
  return JSON.parse(readFileSync(resultPath, 'utf8')) as R
}

/** The refusal for a failed import: an unknown Cloudflare name or module is named; any other throw is the author's top-level code. */
export function loadFailure(where: string, message: string): InstanceRefusal {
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
  const where = entryPath(folderDir, name)
  const bundlePath = bundle(deps, folderDir, name, where)
  const r = runChild(deps, folderDir, where, bundlePath, join(cacheDir(folderDir, name), 'read'))
  if (!r.ok) throw loadFailure(where, r.message ?? 'failed')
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
    digest: createHash('sha256')
      .update(readFileSync(bundlePath))
      .update('\0')
      .update(classes[0]!)
      .digest('hex')
      .slice(0, 16),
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
