// The one-bundle build of the shared automations Worker ([[DX1051]] D2, D6): one generated entry that imports every automation file of the folder, re-exports each
// author class, registers each declaration (so `client(env)` finds its key by name) and exports the router; one config; bundled once by the package's wrangler.
// [[DX1052]]: the reconciler's one builder; the per-automation builder is gone.
import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { InstanceRefusal, type InstanceDeps } from '../types.js'
import { baseCompatibilityDate, requireHelper, sharedCacheDir } from './cache.js'
import type { WorkerPlacement } from './placement.js'
import { automationNames, entryPath, readerEnv, readFile, type ReadFile } from './reader.js'

/**
 * [[DX1015]] D7: what a Worker is, as one hash: its bundle, the generated config (`main` is a path in this machine's cache, so it is left out), and the
 * `VIBASE_URL` it is uploaded with. The same folder built twice gives the same digest.
 */
export function workerDigest(bundle: string | Uint8Array, config: Record<string, unknown>, vibaseUrl: string): string {
  const { main: _main, ...fields } = config
  return createHash('sha256')
    .update(bundle)
    .update('\0')
    .update(JSON.stringify({ config: fields, vibase_url: vibaseUrl }))
    .digest('hex')
}

/** [[DX1051]] D4: the most automations one shared Worker holds. */
export const MAX_AUTOMATIONS = 60

export interface SharedBuildRequest {
  folderDir: string
  /** The instance's environment name: the Worker is `vb-automations-<env>`, each Workflow `vb-auto-<name>-<env>`. */
  env: string
  /** The instance's API origin, the Worker's `VIBASE_URL`. */
  vibaseUrl: string
  /** [[DX1054]] D10: names left out of this build though their files are there: `remove` uploads the folder's Worker without the automation it removes. */
  exclude?: readonly string[]
  /** [[DX1059]] D7: the Worker this build is for and the automations it hosts; absent, the one Worker of every automation. */
  placement?: WorkerPlacement
}

/** [[DX1052]] D7: the instance's service binding to the shared Worker; the name `@vibase/api` reads (`env.AUTOMATIONS`). */
export const BINDING = 'AUTOMATIONS'
export const sharedWorkerName = (env: string): string => `vb-automations-${env}`
export const workflowName = (name: string, env: string): string => `vb-auto-${name}-${env}`
/** D2: `deal-stage` binds as `WORKFLOW_DEAL_STAGE`. */
export const workflowBinding = (name: string): string => `WORKFLOW_${name.toUpperCase().replaceAll('-', '_')}`

/** The cap, as a refusal; the count is all it looks at, so it is checked before any file is read or bundled. */
export function assertWithinCap(names: readonly string[]): void {
  if (names.length > MAX_AUTOMATIONS)
    throw new InstanceRefusal(
      `automations/ holds ${names.length} automation files, and one automations Worker holds at most ${MAX_AUTOMATIONS}: remove some`,
    )
}

/** D2: two classes of one name in two files would collide in the one entry (and in the Workflow's class table). */
function assertUniqueClasses(folderDir: string, files: readonly ReadFile[]): void {
  const byClass = new Map<string, string[]>()
  for (const file of files)
    byClass.set(file.className, [...(byClass.get(file.className) ?? []), entryPath(folderDir, file.name)])
  for (const [className, where] of byClass)
    if (where.length > 1)
      throw new InstanceRefusal(
        `${where.join(' and ')} both export a class named ${className}: class names must be unique across automations/`,
      )
}

export function makeSharedBuilder(deps: InstanceDeps, read: Map<string, ReadFile>) {
  return async function buildShared(
    request: SharedBuildRequest,
  ): Promise<{ configPath: string; digest: string; digests: Record<string, string> }> {
    // [[DX1059]] D7: a Worker of the placement has a build folder of its own; the default Worker keeps the one it always had.
    const worker = request.placement?.worker ?? sharedWorkerName(request.env)
    const dir = sharedCacheDir(request.folderDir, worker === sharedWorkerName(request.env) ? undefined : worker)
    // A refusal leaves no upload config behind, not even the one of an earlier build.
    rmSync(join(dir, 'upload.jsonc'), { force: true })
    const all = automationNames(request.folderDir)
    assertWithinCap(all)
    const names = all.filter(
      (n) => !(request.exclude ?? []).includes(n) && (request.placement?.names.includes(n) ?? true),
    )
    // [[DX1052]] D1 (1052.7): with no automation file the Worker is an entry that imports nothing, so the folder needs no `@vibase/automation`.
    if (names.length > 0) requireHelper(request.folderDir)
    const files = names.map((name) => read.get(name) ?? readFile(deps, request.folderDir, name))
    assertUniqueClasses(request.folderDir, files)

    rmSync(join(dir, 'out'), { recursive: true, force: true })
    mkdirSync(dir, { recursive: true })
    const imports = files.map((file, i) => {
      const source = JSON.stringify(join(request.folderDir, entryPath(request.folderDir, file.name)))
      return `import automation${i} from ${source}\nexport { ${file.className} } from ${source}`
    })
    const registrations = files.map((file, i) => `register(${JSON.stringify(file.name)}, automation${i})`)
    const routes = files.map(
      (file, i) =>
        `  { name: ${JSON.stringify(file.name)}, declaration: automation${i}, binding: ${JSON.stringify(workflowBinding(file.name))} },`,
    )
    writeFileSync(
      join(dir, 'index.ts'),
      files.length === 0
        ? [
            '// Generated by vibase-server: the automations Worker of a folder with no automation file. It names no Workflow, and answers what the router answers for an unknown name.',
            'export default {',
            '  async fetch(): Promise<Response> {',
            "    return Response.json({ error: 'not_found' }, { status: 404 })",
            '  },',
            '}',
            '',
          ].join('\n')
        : [
            '// Generated by vibase-server automations deploy: the one Worker of every automation of this folder.',
            "import { createRouter, register } from '@vibase/automation'",
            ...imports,
            '',
            ...registrations,
            '',
            `export default createRouter([\n${routes.join('\n')}\n])`,
            '',
          ].join('\n'),
    )
    const config = {
      name: worker,
      main: 'index.ts',
      compatibility_date: baseCompatibilityDate(deps.packageDir),
      workers_dev: false,
      preview_urls: false,
      workflows: files.map((file) => ({
        binding: workflowBinding(file.name),
        name: workflowName(file.name, request.env),
        class_name: file.className,
      })),
    }
    const sourceConfig = join(dir, 'wrangler.jsonc')
    writeFileSync(sourceConfig, `${JSON.stringify(config, null, 2)}\n`)
    const out = join(dir, 'out')
    const r = deps.runWrangler(['deploy', '--dry-run', '--outdir', out, '-c', sourceConfig], {
      cwd: dir,
      env: readerEnv(deps),
    })
    if (r.status !== 0)
      throw new InstanceRefusal(
        `the automations Worker does not bundle: ${(r.stderr.trim() || r.stdout.trim()).slice(-600)}`,
      )
    const built = readdirSync(out).find((f) => f === 'index.js') ?? readdirSync(out).find((f) => f.endsWith('.js'))
    if (!built) throw new InstanceRefusal('the automations Worker: the bundler produced no output')
    const bundle = readFileSync(join(out, built))
    const configPath = join(dir, 'upload.jsonc')
    writeFileSync(configPath, `${JSON.stringify({ ...config, main: join('out', built) }, null, 2)}\n`)
    return {
      configPath,
      digest: workerDigest(bundle, config, request.vibaseUrl),
      digests: Object.fromEntries(files.map((file) => [file.name, file.digest])),
    }
  }
}
