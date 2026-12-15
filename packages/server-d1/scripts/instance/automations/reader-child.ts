// The three small modules the reader's child process runs ([[DX991]] D9): they are written into the automation's cache folder, so the published
// package needs no file of its own for them. `cloudflare:workers` and `cloudflare:workflows` resolve to stubs of the names D9 lists; any other
// `cloudflare:` module is refused, and a name the stub lacks fails the link ("does not provide an export named").
export const HOOKS = `
const STUBS = {
  'vibase-stub:workers': \`
    export class WorkflowEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env } }
    export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env } }
    export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env } }
    export class RpcTarget {}
    export const env = {}
  \`,
  'vibase-stub:workflows': \`
    export class NonRetryableError extends Error {}
  \`,
}
export async function resolve(specifier, context, next) {
  if (specifier === 'cloudflare:workers') return { url: 'vibase-stub:workers', shortCircuit: true }
  if (specifier === 'cloudflare:workflows') return { url: 'vibase-stub:workflows', shortCircuit: true }
  if (specifier.startsWith('cloudflare:')) throw new Error('unknown cloudflare module ' + specifier)
  return next(specifier, context)
}
export async function load(url, context, next) {
  if (url in STUBS) return { format: 'module', source: STUBS[url], shortCircuit: true }
  return next(url, context)
}
`

export const REGISTER = `
import { register } from 'node:module'
register('./hooks.mjs', import.meta.url)
`

/** Imports the bundle, and writes what it found to the result file (the author's code may print anything to stdout). */
export const RUN = `
import { writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
const [bundle, resultPath] = process.argv.slice(2)
const finish = (result) => {
  writeFileSync(resultPath, JSON.stringify(result))
  process.exit(0)
}
try {
  const { WorkflowEntrypoint } = await import('cloudflare:workers')
  const mod = await import(pathToFileURL(bundle).href)
  const reaches = (value) => {
    if (typeof value !== 'function' || typeof value.prototype !== 'object') return false
    for (let p = Object.getPrototypeOf(value.prototype); p; p = Object.getPrototypeOf(p)) if (p === WorkflowEntrypoint.prototype) return true
    return false
  }
  const d = mod.default
  const isObject = d !== null && (typeof d === 'object' || typeof d === 'function')
  finish({
    ok: true,
    hasDefault: 'default' in mod && d !== undefined,
    kind: isObject ? d.kind : undefined,
    version: isObject ? d.version : undefined,
    on: isObject ? d.on : undefined,
    scopes: isObject ? d.scopes : undefined,
    where: isObject ? d.where : undefined,
    becomes: isObject ? d.becomes : undefined,
    classes: Object.keys(mod).filter((k) => k !== 'default' && reaches(mod[k])),
  })
} catch (e) {
  finish({ ok: false, message: e instanceof Error ? e.message : String(e) })
}
`
