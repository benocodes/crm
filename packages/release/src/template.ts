// The Deploy to Cloudflare template ([[OPS241]] D10, D11, [[OPS784]] P1-P3): its source rules, its staging with the release pin, and the check's template step. The source is `packages/release/template/`; it is not a workspace
// package. One rule function (`templateProblems`) runs on the source (pin `0.0.0`, a value no release has) and on the staged copy (pin = the release version).
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { type ParseError, parse } from 'jsonc-parser'
import { ReleaseRefusal } from './errors.js'
import { scanForbidden } from './forbidden.js'

export const TEMPLATE_FILES: readonly string[] = [
  '.gitignore',
  'README.md',
  'package.json',
  'vibase.schema.json',
  'wrangler.jsonc',
  'wrangler.overrides.jsonc',
]
/** The source's pin on `@vibase/server-d1`: no release has this version; staging replaces it (P2). */
export const TEMPLATE_SOURCE_PIN = '0.0.0'
export const DEPLOY_SCRIPT = 'vibase-server deploy'
const PACKAGE = '@vibase/server-d1'
const NAMES = { worker: 'vibase', db: 'vibase-crm', control: 'vibase-control', bucket: 'vibase-bodies' }
const MAIN = 'node_modules/@vibase/server-d1/worker/worker.js'
const BINDINGS = ['DB', 'CONTROL_DB', 'BODIES']
const REFUSED_KEYS = ['vars', 'workflows', 'routes', 'route', 'triggers', 'env', 'account_id', 'ratelimits', 'assets']

export interface TemplateRules {
  /** The version `@vibase/server-d1` must be pinned to: `0.0.0` for the source, the release version for a staged copy. */
  pin: string
  /** `packages/server-d1/wrangler.jsonc`: the binding names and the compatibility settings the template must equal. */
  baseConfigText: string
  /** `EMPTY_SCHEMA_FILE`: the bytes `vibase.schema.json` must hold. */
  emptySchemaFile: string
  /** [[OPS927]] D1: the keys `wrangler.overrides.jsonc` may hold: the server's `OVERRIDABLE_KEYS`, passed in (this package does not depend on the server). */
  overridableKeys: readonly string[]
}

type Json = Record<string, any>
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

/** Every way the template directory breaks D10, P1 and P2, each naming the file and the rule; empty when it holds them. */
export function templateProblems(dir: string, rules: TemplateRules): string[] {
  const out: string[] = []
  const found = existsSync(dir) ? readdirSync(dir) : []
  for (const f of TEMPLATE_FILES) if (!found.includes(f)) out.push(`${f} is missing`)
  for (const f of found)
    if (!TEMPLATE_FILES.includes(f)) out.push(`${f} is extra: the template holds exactly ${TEMPLATE_FILES.join(', ')}`)
  const read = (f: string) => (found.includes(f) ? readFileSync(join(dir, f), 'utf8') : null)

  const pkgText = read('package.json')
  if (pkgText !== null) {
    let pkg: Json = {}
    try {
      pkg = JSON.parse(pkgText)
    } catch {
      out.push('package.json is not JSON')
    }
    if (pkg.private !== true) out.push('package.json: private must be true')
    if (pkg.scripts?.deploy !== DEPLOY_SCRIPT) out.push(`package.json: scripts.deploy must be exactly ${DEPLOY_SCRIPT}`)
    if (pkg.scripts && 'build' in pkg.scripts)
      out.push('package.json: there must be no build script (nothing compiles)')
    if (!same(Object.keys(pkg.dependencies ?? {}), [PACKAGE]))
      out.push(`package.json: the one dependency must be ${PACKAGE}`)
    else if (pkg.dependencies[PACKAGE] !== rules.pin)
      out.push(`package.json: ${PACKAGE} must be pinned to ${rules.pin}, found ${pkg.dependencies[PACKAGE]}`)
    if (pkg.engines?.node !== '>=22') out.push('package.json: engines.node must be >=22')
    if (!same(Object.keys(pkg.cloudflare?.bindings ?? {}).sort(), [...BINDINGS].sort()))
      out.push(`package.json: cloudflare.bindings must describe ${BINDINGS.join(', ')}`)
  }

  const cfgText = read('wrangler.jsonc')
  if (cfgText !== null) {
    const cfg = (parse(cfgText) ?? {}) as Json
    const base = parse(rules.baseConfigText) as Json
    if (cfg.name !== NAMES.worker) out.push(`wrangler.jsonc: name must be ${NAMES.worker}`)
    if (cfg.main !== MAIN) out.push(`wrangler.jsonc: main must be ${MAIN}`)
    if (cfg.compatibility_date !== base.compatibility_date)
      out.push(`wrangler.jsonc: compatibility_date must equal the base config's (${base.compatibility_date})`)
    if (!same(cfg.compatibility_flags, base.compatibility_flags))
      out.push(
        `wrangler.jsonc: compatibility_flags must equal the base config's (${JSON.stringify(base.compatibility_flags)})`,
      )
    if (cfg.workers_dev !== true) out.push('wrangler.jsonc: workers_dev must be true')
    if (cfg.preview_urls !== false) out.push('wrangler.jsonc: preview_urls must be false')
    // [[OPS1044]] D6, D10: no `previews` block, so `wrangler preview` cannot deploy a Preview of an instance (other branches deploy nothing).
    if ('previews' in cfg)
      out.push('wrangler.jsonc: previews must not be set (other branches deploy nothing, and a Preview would)')
    for (const k of REFUSED_KEYS)
      if (k in cfg) out.push(`wrangler.jsonc: ${k} must not be set (nothing for the button to ask)`)
    const dbs: Json[] = cfg.d1_databases ?? []
    const baseDbs: Json[] = base.d1_databases ?? []
    if (!same(dbs.map((d) => d.binding).sort(), baseDbs.map((d) => d.binding).sort()))
      out.push(
        `wrangler.jsonc: d1_databases bindings must equal the base config's (${baseDbs.map((d) => d.binding).join(', ')})`,
      )
    const dbName = (b: string) => dbs.find((d) => d.binding === b)?.database_name
    if (dbName('DB') !== NAMES.db) out.push(`wrangler.jsonc: DB database_name must be ${NAMES.db}`)
    if (dbName('CONTROL_DB') !== NAMES.control)
      out.push(`wrangler.jsonc: CONTROL_DB database_name must be ${NAMES.control}`)
    for (const d of dbs)
      for (const k of Object.keys(d))
        if (k !== 'binding' && k !== 'database_name')
          out.push(`wrangler.jsonc: ${d.binding}.${k} must not be set (the button writes ids; no migrations_dir)`)
    const r2: Json[] = cfg.r2_buckets ?? []
    const baseR2: Json[] = base.r2_buckets ?? []
    if (
      !same(
        r2.map((b) => b.binding),
        baseR2.map((b) => b.binding),
      )
    )
      out.push(
        `wrangler.jsonc: r2_buckets bindings must equal the base config's (${baseR2.map((b) => b.binding).join(', ')})`,
      )
    if (r2[0]?.bucket_name !== NAMES.bucket) out.push(`wrangler.jsonc: BODIES bucket_name must be ${NAMES.bucket}`)
  }

  const overridesText = read('wrangler.overrides.jsonc')
  if (overridesText !== null) {
    const errors: ParseError[] = []
    const root = parse(overridesText, errors, { allowTrailingComma: true }) as unknown
    if (errors.length > 0 || typeof root !== 'object' || root === null || Array.isArray(root))
      out.push('wrangler.overrides.jsonc is not a JSONC object')
    else
      for (const k of Object.keys(root))
        if (!rules.overridableKeys.includes(k))
          out.push(
            `wrangler.overrides.jsonc: ${k} is not an overridable key; the overridable keys are ${rules.overridableKeys.join(', ')}`,
          )
  }

  const schema = read('vibase.schema.json')
  if (schema !== null && schema !== rules.emptySchemaFile)
    out.push('vibase.schema.json must be byte-equal to the empty schema file')
  return out
}

/**
 * D10, D11: copy the source to `outDir` (a stale copy removed first), pin `@vibase/server-d1` at `version`, and scan the result like the packages. The source is never written. A source holding a file
 * beyond the six, or a staged copy with a forbidden finding, refuses, naming it; the D10 rules themselves are held by the source test and `release:check`, not here. `wrangler.jsonc` is the template's own manifest, so that file name is not a finding here.
 */
export function stageTemplate(o: {
  srcDir: string
  outDir: string
  version: string
  databaseIds: readonly string[]
}): void {
  const extra = readdirSync(o.srcDir).filter((f) => !TEMPLATE_FILES.includes(f))
  if (extra.length > 0)
    throw new ReleaseRefusal(`the template source holds ${extra.join(', ')} beyond ${TEMPLATE_FILES.join(', ')}`)
  rmSync(o.outDir, { recursive: true, force: true })
  mkdirSync(o.outDir, { recursive: true })
  for (const f of TEMPLATE_FILES) cpSync(join(o.srcDir, f), join(o.outDir, f))
  const pkgPath = join(o.outDir, 'package.json')
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as Json
  pkg.dependencies = { ...pkg.dependencies, [PACKAGE]: o.version }
  writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`)
  const findings = scanForbidden(o.outDir, { databaseIds: o.databaseIds }).filter(
    (f) => !(f.kind === 'wrangler-config' && f.file === 'wrangler.jsonc'),
  )
  if (findings.length > 0) {
    rmSync(o.outDir, { recursive: true, force: true })
    throw new ReleaseRefusal(
      `forbidden content in the template: ${findings.map((f) => `${f.file} (${f.kind})`).join(', ')}`,
    )
  }
}

/** P3: `template/` sits in the directory of the server tarball; absent, the check refuses, naming it. */
export function stagedTemplateDir(serverTarball: string): string {
  const dir = join(dirname(serverTarball), 'template')
  if (!existsSync(dir))
    throw new ReleaseRefusal(`template/ is missing beside ${serverTarball}: release:build stages it in dist/template`)
  return dir
}

/** P3: the staged copy under the same rules as the source, with the pin required to equal the release version. */
export function assertStagedTemplate(dir: string, version: string, rules: Omit<TemplateRules, 'pin'>): void {
  const problems = templateProblems(dir, { ...rules, pin: version })
  if (problems.length > 0)
    throw new ReleaseRefusal(`the staged template ${dir} breaks its rules: ${problems.join('; ')}`)
}
