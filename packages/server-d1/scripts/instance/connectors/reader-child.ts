// The module the connectors reader's child process runs (CHN1066 D5), beside the automations' stubs (`automations/reader-child.ts`): it imports one connector's bundle
// and writes what its default export holds as plain data. Top-level code runs; no handler does.
export const CONNECTOR_RUN = `
import { writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
const [bundle, resultPath] = process.argv.slice(2)
const finish = (result) => {
  writeFileSync(resultPath, JSON.stringify(result))
  process.exit(0)
}
const isFn = (v) => typeof v === 'function'
const HANDLERS = ['connect', 'send', 'reconcile', 'inject', 'disconnected', 'handle']
try {
  const mod = await import(pathToFileURL(bundle).href)
  const d = mod.default
  const isObject = d !== null && typeof d === 'object'
  const p = isObject && d.provider !== null && typeof d.provider === 'object' ? d.provider : undefined
  const settings = p && Array.isArray(p.settings) ? p.settings.map((s) => ({ name: s && s.name, secret: s && s.secret, required: s && s.required, check: !!(s && isFn(s.check)) })) : null
  finish({
    ok: true,
    hasDefault: 'default' in mod && d !== undefined,
    kind: isObject ? d.kind : undefined,
    version: isObject ? d.version : undefined,
    id: isObject ? d.id : undefined,
    provider: p
      ? { kind: p.kind, version: p.version, id: p.id, fingerprint: JSON.stringify({ id: p.id, settings, ingress: isFn(p.ingress) }) }
      : null,
    channels: isObject ? d.channels : undefined,
    capabilities: isObject ? d.capabilities : undefined,
    receives: isObject ? d.receives : undefined,
    handlers: isObject ? Object.fromEntries(HANDLERS.map((h) => [h, isFn(d[h])])) : {},
    workflows: isObject && d.workflows !== null && typeof d.workflows === 'object'
      ? Object.values(d.workflows).map((c) => (isFn(c) && typeof c.name === 'string' && c.name !== '' ? c.name : null))
      : null,
    workflowKeys: isObject && d.workflows !== null && typeof d.workflows === 'object' ? Object.keys(d.workflows) : null,
    tick: isObject && d.tick !== undefined
      ? (d.tick !== null && typeof d.tick === 'object' ? { every_minutes: d.tick.every_minutes, run: isFn(d.tick.run) } : { invalid: true })
      : undefined,
  })
} catch (e) {
  finish({ ok: false, message: e instanceof Error ? e.message : String(e) })
}
`
